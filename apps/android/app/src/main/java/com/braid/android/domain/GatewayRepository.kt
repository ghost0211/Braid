package com.braid.android.domain

import com.braid.android.data.mock.MockGatewayClient
import com.braid.android.data.network.GatewayClient
import com.braid.android.data.network.GatewayStreamSignal
import com.braid.android.data.network.HttpGatewayClient
import com.braid.android.data.network.UnauthorizedException
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.CreateTaskInput
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.FileDiff
import com.braid.android.data.protocol.FileDiffSummary
import com.braid.android.data.protocol.FileReadResult
import com.braid.android.data.protocol.GatewayNotification
import com.braid.android.data.protocol.GitBranchList
import com.braid.android.data.protocol.HealthResponse
import com.braid.android.data.protocol.MeResponse
import com.braid.android.data.protocol.ModelInfo
import com.braid.android.data.protocol.PairExchangeRequest
import com.braid.android.data.protocol.PairExchangeResponse
import com.braid.android.data.protocol.PendingApproval
import com.braid.android.data.protocol.PendingQuestion
import com.braid.android.data.protocol.ProviderInfo
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.data.protocol.QuestionReplyMode
import com.braid.android.data.protocol.SearchHit
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskEventEnvelope
import com.braid.android.data.protocol.TaskPatch
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.Workspace
import com.braid.android.data.protocol.WsServerFrame
import com.braid.android.data.storage.AppPreferences
import com.braid.android.data.storage.GatewayMode
import com.braid.android.data.storage.GatewaySessionConfig
import com.braid.android.data.storage.GatewayStorage
import com.braid.android.data.storage.ThemePreference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

sealed interface ConnectionState {
    data object Disconnected : ConnectionState
    data object Connecting : ConnectionState
    data class Connected(val hostName: String) : ConnectionState
    data class Reconnecting(val attempt: Int, val nextDelayMs: Long, val reason: String?) : ConnectionState
    data object Mock : ConnectionState
    data class AuthRevoked(val reason: String) : ConnectionState
}

/**
 * Central repository owning gateway connectivity, session storage, real-time WS frames,
 * and strict zero-loss `afterSeq` catch-up per `docs/contracts/remote-gateway-v1.md` §5.3.
 */
class GatewayRepository(
    private val storage: GatewayStorage,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val remoteClientFactory: (
        baseUrlProvider: () -> String?,
        tokenProvider: () -> String?,
        onUnauthorized: (String) -> Unit,
    ) -> GatewayClient = { baseUrlProvider, tokenProvider, onUnauthorized ->
        HttpGatewayClient(
            baseUrlProvider = baseUrlProvider,
            tokenProvider = tokenProvider,
            onUnauthorized = onUnauthorized,
        )
    },
    private val mockClientFactory: () -> GatewayClient = { MockGatewayClient(scope) },
    private val catchUpPageSize: Int = 1000,
) {
    private val _preferences = MutableStateFlow(storage.loadPreferences())
    val preferences: StateFlow<AppPreferences> = _preferences.asStateFlow()

    private val _sessionConfig = MutableStateFlow(storage.loadSessionConfig())
    val sessionConfig: StateFlow<GatewaySessionConfig?> = _sessionConfig.asStateFlow()

    private val _connectionState = MutableStateFlow<ConnectionState>(ConnectionState.Disconnected)
    val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

    private val _tasks = MutableStateFlow<List<TaskRecord>>(emptyList())
    val tasks: StateFlow<List<TaskRecord>> = _tasks.asStateFlow()

    private val _workspaces = MutableStateFlow<List<Workspace>>(emptyList())
    val workspaces: StateFlow<List<Workspace>> = _workspaces.asStateFlow()

    private val _providers = MutableStateFlow<List<ProviderInfo>>(emptyList())
    val providers: StateFlow<List<ProviderInfo>> = _providers.asStateFlow()

    private val questionMutex = Mutex()
    private val _pendingQuestions = MutableStateFlow<List<PendingQuestion>>(emptyList())
    val pendingQuestions = _pendingQuestions.asStateFlow()
    private val _pendingApprovals = MutableStateFlow<List<PendingApproval>>(emptyList())
    val pendingApprovals: StateFlow<List<PendingApproval>> = _pendingApprovals.asStateFlow()

    private val _transcripts = MutableStateFlow<Map<String, TranscriptState>>(emptyMap())
    val transcripts: StateFlow<Map<String, TranscriptState>> = _transcripts.asStateFlow()

    private val _activeTaskId = MutableStateFlow<String?>(null)
    val activeTaskId: StateFlow<String?> = _activeTaskId.asStateFlow()

    private val _notifications = MutableSharedFlow<GatewayNotification>(extraBufferCapacity = 64)
    val notifications: SharedFlow<GatewayNotification> = _notifications.asSharedFlow()

    private val _lastError = MutableStateFlow<String?>(null)
    val lastError: StateFlow<String?> = _lastError.asStateFlow()

    private val remoteClient: GatewayClient = remoteClientFactory(
        { _sessionConfig.value?.baseUrl },
        { storage.loadAccessToken() },
        { reason -> handleAuthRevoked(reason) },
    )
    private var mockClient: GatewayClient = mockClientFactory()

    private val catchUpMutex = Mutex()
    private val _loading = MutableStateFlow<Set<String>>(emptySet())
    val loadingTaskIds = _loading.asStateFlow()
    private val _hydrated = MutableStateFlow<Set<String>>(emptySet())
    val hydratedTaskIds = _hydrated.asStateFlow()
    private val flights = mutableMapOf<String, Deferred<Unit>>()
    private val httpCursors = mutableMapOf<String, Long>()

    // Share work and its result. A cancelled screen does not cancel another caller's fetch.
    private suspend fun singleFlight(key: String, block: suspend () -> Unit) {
        val work = synchronized(flights) {
            flights[key] ?: scope.async(start = CoroutineStart.LAZY) { block() }.also { job ->
                flights[key] = job
                job.invokeOnCompletion { synchronized(flights) { flights.remove(key, job) } }
            }
        }
        work.await()
    }
    private val bufferedEnvelopes = mutableMapOf<String, MutableList<TaskEventEnvelope>>()
    private var streamCollectorJob: Job? = null
    @Volatile private var firstHello = true
    @Volatile private var lastSyncNanos: Long? = null

    val currentClient: GatewayClient
        get() = if (_preferences.value.mode == GatewayMode.MOCK) mockClient else remoteClient

    val isAuthenticatedOrMock: Boolean
        get() = _preferences.value.mode == GatewayMode.MOCK ||
            (_sessionConfig.value != null && !storage.loadAccessToken().isNullOrBlank())

    fun startIfReady() {
        if (isAuthenticatedOrMock) {
            activateCurrentClient()
        }
    }

    suspend fun probeHealth(baseUrl: String): HealthResponse = remoteClient.health(baseUrl)

    suspend fun pairAndConnect(
        baseUrl: String,
        code: String,
        deviceName: String,
        appVersion: String,
    ): GatewaySessionConfig {
        val response: PairExchangeResponse = remoteClient.pairExchange(
            baseUrl = baseUrl,
            request = PairExchangeRequest(
                code = code.trim(),
                deviceName = deviceName.trim().take(64).ifBlank { "Android Device" },
                platform = "android",
                appVersion = appVersion,
            ),
        )
        val config = GatewaySessionConfig(
            baseUrl = baseUrl.trimEnd('/'),
            hostName = response.hostName,
            deviceId = response.deviceId,
            deviceName = deviceName.trim().take(64).ifBlank { "Android Device" },
            serverVersion = response.serverVersion,
            protocolVersion = response.protocolVersion,
        )
        storage.saveCredentials(config, response.accessToken)
        _sessionConfig.value = config
        val nextPrefs = _preferences.value.copy(mode = GatewayMode.REMOTE)
        storage.savePreferences(nextPrefs)
        _preferences.value = nextPrefs
        _lastError.value = null
        clearInMemoryCache()
        activateCurrentClient()
        syncAll()
        return config
    }

    suspend fun enterMockMode() {
        remoteClient.disconnectStream()
        mockClient = mockClientFactory()
        val nextPrefs = _preferences.value.copy(mode = GatewayMode.MOCK)
        storage.savePreferences(nextPrefs)
        _preferences.value = nextPrefs
        _lastError.value = null
        clearInMemoryCache()
        activateCurrentClient()
        syncAll()
    }

    suspend fun switchToRemoteMode(): Boolean {
        if (_sessionConfig.value == null || storage.loadAccessToken().isNullOrBlank()) {
            return false
        }
        mockClient.disconnectStream()
        val nextPrefs = _preferences.value.copy(mode = GatewayMode.REMOTE)
        storage.savePreferences(nextPrefs)
        _preferences.value = nextPrefs
        _lastError.value = null
        clearInMemoryCache()
        activateCurrentClient()
        syncAll()
        return true
    }

    fun updateDensity(density: ConversationDensity) {
        val next = _preferences.value.copy(density = density)
        storage.savePreferences(next)
        _preferences.value = next
    }

    fun updateTheme(theme: ThemePreference) {
        val next = _preferences.value.copy(theme = theme)
        storage.savePreferences(next)
        _preferences.value = next
    }

    fun updateKeepAlive(enabled: Boolean) {
        val next = _preferences.value.copy(keepAliveEnabled = enabled)
        storage.savePreferences(next)
        _preferences.value = next
    }

    fun updateNotificationsEnabled(enabled: Boolean) {
        val next = _preferences.value.copy(notificationsEnabled = enabled)
        storage.savePreferences(next)
        _preferences.value = next
    }

    suspend fun runDiagnostics(): MeResponse = currentClient.me()

    suspend fun unpairAndSignOut() {
        if (_preferences.value.mode == GatewayMode.REMOTE) {
            runCatching { remoteClient.revokeSelf() }
        }
        streamCollectorJob?.cancel()
        streamCollectorJob = null
        remoteClient.disconnectStream()
        mockClient.disconnectStream()
        storage.clearCredentials()
        _sessionConfig.value = null
        val nextPrefs = _preferences.value.copy(mode = GatewayMode.REMOTE, keepAliveEnabled = false)
        storage.savePreferences(nextPrefs)
        _preferences.value = nextPrefs
        clearInMemoryCache()
        _connectionState.value = ConnectionState.Disconnected
    }

    fun onAppForeground() {
        if (!isAuthenticatedOrMock) return
        if (_preferences.value.mode == GatewayMode.REMOTE) {
            currentClient.triggerReconnect()
        }
        scope.launch { runCatching { syncAll() } }
    }

    fun onNetworkAvailable() {
        if (!isAuthenticatedOrMock || _preferences.value.mode != GatewayMode.REMOTE) return
        currentClient.triggerReconnect()
    }

    suspend fun syncAll() = singleFlight("sync") {
        if (!isAuthenticatedOrMock) return@singleFlight
        try {
            coroutineScope {
                val tasksDeferred = async { currentClient.listTasks() }
                launch { refreshQuestions() }
                val approvalsDeferred = async { currentClient.listPendingApprovals() }
                val workspacesDeferred = async { currentClient.listWorkspaces() }
                val providersDeferred = async { currentClient.listProviders() }

                _tasks.value = tasksDeferred.await().sortedByDescending { it.updatedAt }
                _pendingApprovals.value = approvalsDeferred.await().sortedByDescending { it.requestedAt }
                _workspaces.value = workspacesDeferred.await()
                _providers.value = providersDeferred.await()
            }
            lastSyncNanos = System.nanoTime()
            _lastError.value = null
            _activeTaskId.value?.let { taskId ->
                catchUpTaskEvents(taskId)
            }
        } catch (e: UnauthorizedException) {
            handleAuthRevoked(e.apiMessage)
        } catch (e: Exception) {
            _lastError.value = e.message ?: "Sync failed"
        }
    }

    suspend fun openTask(taskId: String) {
        _activeTaskId.value = taskId
        currentClient.subscribeTasks(listOf(taskId))
        catchUpTaskEvents(taskId)

        // Clear unread flag if set.
        val task = _tasks.value.firstOrNull { it.id == taskId }
        if (task != null && task.unread) {
            runCatching {
                val patched = currentClient.patchTask(taskId, TaskPatch(unread = false))
                upsertTask(patched)
            }
        }
    }

    fun closeActiveTask() {
        _activeTaskId.value = null
        currentClient.subscribeTasks(emptyList())
    }

    /**
     * Zero-loss `afterSeq` pagination catch-up (`remote-gateway-v1.md` §5.3).
     *
     * Buffers any WS `taskEvent` frames arriving concurrently while fetching pages,
     * then merges fetched pages + buffered frames via [TranscriptReducer.merge] so every
     * event is deduplicated and strictly ordered by `seq`.
     */
    suspend fun catchUpTaskEvents(taskId: String) = singleFlight("events/$taskId") {
        val client = currentClient
        val buffer = mutableListOf<TaskEventEnvelope>()
        _loading.update { it + taskId }
        try {
            var cursor = catchUpMutex.withLock {
                bufferedEnvelopes[taskId] = buffer
                httpCursors[taskId] ?: 0L
            }
            val fetched = mutableListOf<TaskEventEnvelope>()
            do {
                val page = client.getTaskEvents(taskId, cursor, catchUpPageSize)
                fetched.addAll(page.events)
                // lastSeq is the server high water mark, not the end of this page.
                val maxFetched = page.events.maxOfOrNull { it.seq } ?: cursor
                val hasMore = page.hasMore && page.events.isNotEmpty() && maxFetched > cursor
                cursor = maxFetched
            } while (hasMore)
            catchUpMutex.withLock {
                if (client !== currentClient) return@withLock
                _transcripts.update { map ->
                    val prev = map[taskId] ?: TranscriptState()
                    map + (taskId to TranscriptReducer.merge(prev, fetched + buffer))
                }
                httpCursors[taskId] = cursor
                _hydrated.update { it + taskId }
                bufferedEnvelopes.remove(taskId)
            }
        } catch (e: UnauthorizedException) {
            handleAuthRevoked(e.apiMessage)
        } finally {
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                catchUpMutex.withLock {
                    if (bufferedEnvelopes.remove(taskId) != null && buffer.isNotEmpty() && client === currentClient) {
                        _transcripts.update { map ->
                            map + (taskId to TranscriptReducer.merge(map[taskId] ?: TranscriptState(), buffer))
                        }
                    }
                    _loading.update { it - taskId }
                }
            }
        }
    }

    suspend fun listProviderModels(providerId: String, fresh: Boolean = false): List<ModelInfo> =
        currentClient.listProviderModels(providerId, fresh)

    suspend fun listWorkspaceBranches(workspaceId: String): GitBranchList =
        currentClient.listWorkspaceBranches(workspaceId)

    suspend fun patchTask(id: String, patch: TaskPatch) {
        upsertTask(currentClient.patchTask(id, patch))
    }

    suspend fun deleteTask(id: String) {
        currentClient.deleteTask(id)
        if (_activeTaskId.value == id) closeActiveTask()
        _tasks.update { list -> list.filterNot { it.id == id } }
        _pendingQuestions.update { list -> list.filterNot { it.taskId == id } }
        _pendingApprovals.update { list -> list.filterNot { it.taskId == id } }
        catchUpMutex.withLock {
            httpCursors.remove(id)
            _hydrated.update { it - id }
            _transcripts.update { it - id }
        }
    }

    suspend fun createTask(input: CreateTaskInput): TaskRecord {
        val created = currentClient.createTask(input)
        upsertTask(created)
        return created
    }

    suspend fun sendPrompt(taskId: String, content: List<ContentBlock>): String =
        currentClient.sendPrompt(taskId, content).turnId

    suspend fun cancelTask(taskId: String) {
        currentClient.cancelTask(taskId)
    }

    suspend fun retryTask(taskId: String) {
        currentClient.retryTask(taskId)
    }

    suspend fun setTaskModel(taskId: String, model: String) {
        currentClient.setTaskModel(taskId, model)
        _tasks.update { list -> list.map { if (it.id == taskId) it.copy(model = model) else it } }
    }

    suspend fun setTaskEffort(taskId: String, effort: Effort?) {
        currentClient.setTaskEffort(taskId, effort)
        _tasks.update { list -> list.map { if (it.id == taskId) it.copy(effort = effort) else it } }
    }

    private suspend fun refreshQuestions() = questionMutex.withLock {
        val list = currentClient.listPendingQuestions()
        val blocking = list.filter { it.mode == QuestionReplyMode.BlockingRpc && !it.itemId.isNullOrBlank() }
            .map { it.taskId to it.itemId }.toSet()
        _pendingQuestions.value = list.filterNot {
            it.mode == QuestionReplyMode.PromptReply && (it.taskId to it.itemId) in blocking
        }.sortedByDescending { it.requestedAt }
    }

    suspend fun respondQuestion(taskId: String, requestId: String, answers: List<QuestionAnswer>, dismissed: Boolean) {
        currentClient.respondQuestion(taskId, requestId, answers, dismissed)
        questionMutex.withLock {
            _pendingQuestions.update { list -> list.filterNot { it.taskId == taskId && it.requestId == requestId } }
        }
        runCatching { refreshQuestions() }
        if (taskId in _transcripts.value) runCatching { catchUpTaskEvents(taskId) }
    }

    suspend fun respondApproval(taskId: String, requestId: String, optionId: String) {
        currentClient.respondApproval(taskId, requestId, optionId)
        _pendingApprovals.update { list -> list.filterNot { it.requestId == requestId } }
    }

    suspend fun getTaskDiff(taskId: String): List<FileDiffSummary> =
        currentClient.getTaskDiff(taskId)

    suspend fun getFileDiff(taskId: String, path: String, scope: String = "task"): FileDiff =
        currentClient.getFileDiff(taskId, path, scope)

    suspend fun readTaskFile(taskId: String, path: String): FileReadResult =
        currentClient.readTaskFile(taskId, path)

    suspend fun search(query: String, workspaceId: String? = null): List<SearchHit> =
        currentClient.search(query, workspaceId)

    private fun activateCurrentClient() {
        firstHello = true
        lastSyncNanos = null
        streamCollectorJob?.cancel()
        val client = currentClient
        _connectionState.value = if (client.isMock) ConnectionState.Mock else ConnectionState.Connecting
        streamCollectorJob = scope.launch {
            client.eventStream().collect { signal ->
                handleStreamSignal(signal)
            }
        }
        client.connectStream()
    }

    private suspend fun handleStreamSignal(signal: GatewayStreamSignal) {
        when (signal) {
            GatewayStreamSignal.Connecting -> {
                if (!currentClient.isMock) {
                    _connectionState.value = ConnectionState.Connecting
                }
            }

            GatewayStreamSignal.Connected -> {
                _connectionState.value = if (currentClient.isMock) {
                    ConnectionState.Mock
                } else {
                    ConnectionState.Connected(_sessionConfig.value?.hostName ?: "Braid Host")
                }
            }

            is GatewayStreamSignal.Reconnecting -> {
                if (!currentClient.isMock) {
                    _connectionState.value = ConnectionState.Reconnecting(
                        attempt = signal.attempt,
                        nextDelayMs = signal.nextDelayMs,
                        reason = signal.reason,
                    )
                }
            }

            GatewayStreamSignal.Disconnected -> {
                if (!currentClient.isMock && _connectionState.value !is ConnectionState.AuthRevoked) {
                    _connectionState.value = ConnectionState.Disconnected
                }
            }

            is GatewayStreamSignal.AuthRevoked -> {
                handleAuthRevoked(signal.reason)
            }

            is GatewayStreamSignal.Frame -> handleWsFrame(signal.frame)
        }
    }

    private suspend fun handleWsFrame(frame: WsServerFrame) {
        when (frame) {
            is WsServerFrame.Hello -> {
                _connectionState.value = if (currentClient.isMock) {
                    ConnectionState.Mock
                } else {
                    ConnectionState.Connected(frame.hostName)
                }
                // A fast HTTP startup snapshot can finish before the first WS handshake.
                // Every subsequent Hello still resyncs, even after a short disconnection.
                val fresh = firstHello && lastSyncNanos?.let { System.nanoTime() - it < 1_000_000_000L } == true
                firstHello = false
                scope.launch {
                    runCatching {
                        if (fresh) _activeTaskId.value?.let { catchUpTaskEvents(it) } else syncAll()
                    }
                }
            }

            is WsServerFrame.TaskEvent -> {
                val env = frame.envelope
                val buffered = catchUpMutex.withLock {
                    if (bufferedEnvelopes.containsKey(env.taskId)) {
                        bufferedEnvelopes.getOrPut(env.taskId) { mutableListOf() }.add(env)
                        true
                    } else {
                        false
                    }
                }
                if (!buffered) {
                    _transcripts.update { map ->
                        val prev = map[env.taskId] ?: TranscriptState()
                        map + (env.taskId to TranscriptReducer.apply(prev, env))
                    }
                }
                // Refresh pending approvals if an approval event arrived.
                when (env.event) {
                    is TaskEvent.QuestionRequested, is TaskEvent.QuestionResolved ->
                        scope.launch { runCatching { refreshQuestions() } }
                    is com.braid.android.data.protocol.TaskEvent.PermissionRequested,
                    is com.braid.android.data.protocol.TaskEvent.PermissionResolved,
                    -> scope.launch {
                        runCatching {
                            _pendingApprovals.value = currentClient.listPendingApprovals()
                                .sortedByDescending { it.requestedAt }
                        }
                    }

                    else -> Unit
                }
            }

            is WsServerFrame.TaskUpdated -> upsertTask(frame.task)

            is WsServerFrame.ProviderUpdated -> {
                _providers.update { list ->
                    val existing = list.any { it.id == frame.provider.id }
                    if (existing) {
                        list.map { if (it.id == frame.provider.id) frame.provider else it }
                    } else {
                        list + frame.provider
                    }
                }
            }

            is WsServerFrame.Notification -> {
                _notifications.tryEmit(frame.notification)
                if (frame.notification.kind in setOf("question", "approval")) {
                    scope.launch { runCatching { refreshQuestions() } }
                }
                if (frame.notification.kind == "approval") {
                    scope.launch {
                        runCatching {
                            _pendingApprovals.value = currentClient.listPendingApprovals()
                                .sortedByDescending { it.requestedAt }
                        }
                    }
                }
            }

            is WsServerFrame.Lagged -> {
                // Contract §5.3: trigger snapshot refresh + afterSeq catch-up on lagged frame.
                scope.launch { runCatching { syncAll() } }
            }

            is WsServerFrame.Pong,
            is WsServerFrame.ScheduleUpdated,
            is WsServerFrame.ScheduleDeleted,
            is WsServerFrame.Unknown,
            -> Unit
        }
    }

    private fun upsertTask(task: TaskRecord) {
        _tasks.update { list ->
            val updated = if (list.any { it.id == task.id }) {
                list.map { if (it.id == task.id) task else it }
            } else {
                list + task
            }
            updated.sortedByDescending { it.updatedAt }
        }
    }

    private fun handleAuthRevoked(reason: String) {
        if (_preferences.value.mode == GatewayMode.MOCK) return
        remoteClient.disconnectStream()
        storage.clearCredentials()
        _sessionConfig.value = null
        _connectionState.value = ConnectionState.AuthRevoked(reason)
    }

    private suspend fun clearInMemoryCache() {
        synchronized(flights) {
            flights.values.toList().forEach { it.cancel() }
            flights.clear()
        }
        catchUpMutex.withLock {
            httpCursors.clear()
            _hydrated.value = emptySet()
        }
        _tasks.value = emptyList()
        _workspaces.value = emptyList()
        _providers.value = emptyList()
        _pendingQuestions.value = emptyList()
        _pendingApprovals.value = emptyList()
        _transcripts.value = emptyMap()
        _activeTaskId.value = null
    }
}
