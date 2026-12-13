package com.braid.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.braid.android.data.network.PairingUriParser
import com.braid.android.data.protocol.ApprovalPolicy
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.CreateTaskInput
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.FileDiff
import com.braid.android.data.protocol.FileDiffSummary
import com.braid.android.data.protocol.FileReadResult
import com.braid.android.data.protocol.GitBranchList
import com.braid.android.data.protocol.HealthResponse
import com.braid.android.data.protocol.MeResponse
import com.braid.android.data.protocol.ModelInfo
import com.braid.android.data.protocol.PendingApproval
import com.braid.android.data.protocol.ProviderInfo
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.data.protocol.SearchHit
import com.braid.android.data.protocol.TaskPatch
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.TaskStatus
import com.braid.android.data.protocol.Workspace
import com.braid.android.data.storage.AppPreferences
import com.braid.android.data.storage.GatewaySessionConfig
import com.braid.android.data.storage.ThemePreference
import com.braid.android.domain.SessionRecovery
import com.braid.android.domain.sessionRecovery
import com.braid.android.domain.ConnectionState
import com.braid.android.domain.GatewayRepository
import com.braid.android.domain.TranscriptState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

enum class TaskFilterTab {
    ALL,
    RUNNING,
    APPROVAL,
    IDLE,
    FAILED,
}

data class PairingUiState(
    val urlInput: String = "",
    val codeInput: String = "",
    val deviceNameInput: String = "Android",
    val hostHint: String? = null,
    val checkedHealth: HealthResponse? = null,
    val isCheckingHealth: Boolean = false,
    val isPairing: Boolean = false,
    val error: String? = null,
    val revokedNotice: Boolean = false,
)

data class DiffUiState(
    val taskId: String? = null,
    val files: List<FileDiffSummary> = emptyList(),
    val selectedPath: String? = null,
    val selectedDiff: FileDiff? = null,
    val selectedFileRead: FileReadResult? = null,
    val isLoadingList: Boolean = false,
    val isLoadingFile: Boolean = false,
    val error: String? = null,
)

data class DiagnosticsUiState(
    val isRunning: Boolean = false,
    val result: MeResponse? = null,
    val latencyMs: Long? = null,
    val error: String? = null,
)

data class NewTaskMetadataState(
    val modelProvider: String? = null,
    val branchWorkspace: String? = null,
    val models: List<ModelInfo> = emptyList(),
    val branches: GitBranchList? = null,
    val isLoadingModels: Boolean = false,
    val isSubmitting: Boolean = false,
    val error: String? = null,
)

class BraidViewModel(
    val repository: GatewayRepository,
    defaultDeviceName: String = "Android",
    private val appVersion: String = "0.4.0",
) : ViewModel() {

    val preferences: StateFlow<AppPreferences> = repository.preferences
    val sessionConfig: StateFlow<GatewaySessionConfig?> = repository.sessionConfig
    val connectionState: StateFlow<ConnectionState> = repository.connectionState
    val tasks: StateFlow<List<TaskRecord>> = repository.tasks
    val workspaces: StateFlow<List<Workspace>> = repository.workspaces
    val providers: StateFlow<List<ProviderInfo>> = repository.providers
    val pendingApprovals: StateFlow<List<PendingApproval>> = repository.pendingApprovals
    val transcripts: StateFlow<Map<String, TranscriptState>> = repository.transcripts
    val lastSyncError by lazy {
        combine(repository.lastError, taskError) { sync, task -> task ?: sync }
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), null)
    }

    private val _selectedFilter = MutableStateFlow(TaskFilterTab.ALL)
    val selectedFilter: StateFlow<TaskFilterTab> = _selectedFilter.asStateFlow()

    private val _searchQuery = MutableStateFlow("")
    val searchQuery: StateFlow<String> = _searchQuery.asStateFlow()

    val filteredTasks: StateFlow<List<TaskRecord>> = combine(
        tasks,
        _selectedFilter,
        _searchQuery,
    ) { allTasks, filter, query ->
        val q = query.trim()
        allTasks
            .filter { !it.archived }
            .filter { task ->
                when (filter) {
                    TaskFilterTab.ALL -> true
                    TaskFilterTab.RUNNING -> task.status == TaskStatus.Running || task.status == TaskStatus.Starting
                    TaskFilterTab.APPROVAL -> task.status == TaskStatus.AwaitingApproval
                    TaskFilterTab.IDLE -> task.status == TaskStatus.Idle ||
                        task.sessionRecovery() == SessionRecovery.AUTO_RESUME
                    TaskFilterTab.FAILED -> task.status == TaskStatus.Failed ||
                        task.status == TaskStatus.Cancelled ||
                        task.sessionRecovery() == SessionRecovery.RECONNECT
                }
            }
            .filter { task ->
                q.isEmpty() ||
                    task.title.contains(q, ignoreCase = true) ||
                    task.provider.contains(q, ignoreCase = true) ||
                    (task.lastActivity?.contains(q, ignoreCase = true) == true)
            }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    private val _pairingState = MutableStateFlow(PairingUiState(deviceNameInput = defaultDeviceName))
    val pairingState: StateFlow<PairingUiState> = _pairingState.asStateFlow()

    private val _submittingApprovals = MutableStateFlow<Set<String>>(emptySet())
    val submittingApprovals: StateFlow<Set<String>> = _submittingApprovals.asStateFlow()

    private val _sendingPromptTaskIds = MutableStateFlow<Set<String>>(emptySet())
    val sendingPromptTaskIds: StateFlow<Set<String>> = _sendingPromptTaskIds.asStateFlow()

    private val _conversationError = MutableStateFlow<String?>(null)
    val conversationError: StateFlow<String?> = _conversationError.asStateFlow()

    private val _diffState = MutableStateFlow(DiffUiState())
    val diffState: StateFlow<DiffUiState> = _diffState.asStateFlow()

    private val _diagnosticsState = MutableStateFlow(DiagnosticsUiState())
    val diagnosticsState: StateFlow<DiagnosticsUiState> = _diagnosticsState.asStateFlow()

    private val _newTaskMeta = MutableStateFlow(NewTaskMetadataState())
    val newTaskMeta: StateFlow<NewTaskMetadataState> = _newTaskMeta.asStateFlow()

    private val _isRefreshing = MutableStateFlow(false)
    val isRefreshing: StateFlow<Boolean> = _isRefreshing.asStateFlow()

    private val _providerModelsCache = MutableStateFlow<Map<String, List<ModelInfo>>>(emptyMap())
    val providerModelsCache: StateFlow<Map<String, List<ModelInfo>>> = _providerModelsCache.asStateFlow()

    init {
        repository.startIfReady()
        if (repository.isAuthenticatedOrMock) {
            refreshAll()
        }
        viewModelScope.launch {
            connectionState.collect { state ->
                if (state is ConnectionState.AuthRevoked) {
                    _pairingState.update {
                        it.copy(revokedNotice = true, error = state.reason)
                    }
                }
            }
        }
    }

    // --- Pairing actions ---

    fun updatePairingUrl(url: String) {
        _pairingState.update { it.copy(urlInput = url, checkedHealth = null, error = null) }
    }

    fun updatePairingCode(code: String) {
        _pairingState.update { it.copy(codeInput = code, error = null) }
    }

    fun updatePairingDeviceName(name: String) {
        _pairingState.update { it.copy(deviceNameInput = name, error = null) }
    }

    fun applyPairingUri(rawUri: String): Boolean {
        val parsed = PairingUriParser.parse(rawUri)
        return parsed.fold(
            onSuccess = { payload ->
                _pairingState.update {
                    it.copy(
                        urlInput = payload.baseUrl,
                        codeInput = payload.code,
                        hostHint = payload.hostName,
                        checkedHealth = null,
                        error = null,
                    )
                }
                checkHostHealth()
                true
            },
            onFailure = { err ->
                _pairingState.update { it.copy(error = err.message ?: "Invalid pairing URI") }
                false
            },
        )
    }

    fun checkHostHealth() {
        val rawUrl = _pairingState.value.urlInput
        val normalized = PairingUriParser.normalizeBaseUrl(rawUrl)
        if (normalized.isFailure) {
            _pairingState.update { it.copy(error = normalized.exceptionOrNull()?.message) }
            return
        }
        val baseUrl = normalized.getOrThrow()
        viewModelScope.launch {
            _pairingState.update { it.copy(urlInput = baseUrl, isCheckingHealth = true, error = null) }
            runCatching { repository.probeHealth(baseUrl) }
                .onSuccess { health ->
                    _pairingState.update {
                        it.copy(
                            isCheckingHealth = false,
                            checkedHealth = health,
                            hostHint = health.hostName,
                            error = null,
                        )
                    }
                }
                .onFailure { err ->
                    _pairingState.update {
                        it.copy(
                            isCheckingHealth = false,
                            checkedHealth = null,
                            error = err.message ?: "Failed to reach gateway",
                        )
                    }
                }
        }
    }

    fun submitPairing(onPaired: () -> Unit = {}) {
        val state = _pairingState.value
        val normalized = PairingUriParser.normalizeBaseUrl(state.urlInput)
        if (normalized.isFailure) {
            _pairingState.update { it.copy(error = normalized.exceptionOrNull()?.message) }
            return
        }
        val code = state.codeInput.trim()
        if (code.isEmpty()) {
            _pairingState.update { it.copy(error = "Pairing code cannot be empty") }
            return
        }
        val baseUrl = normalized.getOrThrow()
        viewModelScope.launch {
            _pairingState.update { it.copy(isPairing = true, error = null) }
            runCatching {
                repository.pairAndConnect(
                    baseUrl = baseUrl,
                    code = code,
                    deviceName = state.deviceNameInput,
                    appVersion = appVersion,
                )
            }.onSuccess {
                _pairingState.update {
                    it.copy(
                        isPairing = false,
                        codeInput = "",
                        revokedNotice = false,
                        error = null,
                    )
                }
                onPaired()
            }.onFailure { err ->
                _pairingState.update {
                    it.copy(
                        isPairing = false,
                        error = err.message ?: "Pairing failed",
                    )
                }
            }
        }
    }

    fun launchMockDemo(onReady: () -> Unit = {}) {
        viewModelScope.launch {
            _pairingState.update { it.copy(isPairing = true, error = null, revokedNotice = false) }
            runCatching { repository.enterMockMode() }
                .onSuccess {
                    _pairingState.update { it.copy(isPairing = false) }
                    onReady()
                }
                .onFailure { err ->
                    _pairingState.update { it.copy(isPairing = false, error = err.message) }
                }
        }
    }

    // --- Task List & Filters ---

    fun selectFilter(tab: TaskFilterTab) {
        _selectedFilter.value = tab
    }

    private val _hits = MutableStateFlow<List<SearchHit>>(emptyList())
    val hits = _hits.asStateFlow()
    private var searchJob: kotlinx.coroutines.Job? = null
    private val taskError = MutableStateFlow<String?>(null)

    fun patchTask(id: String, patch: TaskPatch) {
        viewModelScope.launch {
            taskError.value = runCatching { repository.patchTask(id, patch) }.exceptionOrNull()?.message
        }
    }

    fun deleteTask(id: String, onDeleted: () -> Unit) {
        viewModelScope.launch {
            runCatching { repository.deleteTask(id) }.onFailure { taskError.value = it.message }.onSuccess {
                _hits.update { list -> list.filterNot { it.taskId == id } }
                onDeleted()
            }
        }
    }

    fun updateSearchQuery(query: String) {
        _searchQuery.value = query
        searchJob?.cancel()
        _hits.value = emptyList()
        taskError.value = null
        if (query.isBlank()) return
        searchJob = viewModelScope.launch {
            kotlinx.coroutines.delay(350)
            val result = runCatching { repository.search(query.trim()) }
            if (_searchQuery.value == query) {
                _hits.value = result.getOrDefault(emptyList())
                taskError.value = result.exceptionOrNull()?.message
            }
        }
    }

    fun refreshAll() {
        taskError.value = null
        viewModelScope.launch {
            _isRefreshing.value = true
            runCatching { repository.syncAll() }
            _isRefreshing.value = false
        }
    }

    // --- New Task ---

    fun loadModelsForProvider(providerId: String) {
        viewModelScope.launch {
            _newTaskMeta.update { it.copy(modelProvider = providerId, models = emptyList(), isLoadingModels = true, error = null) }
            runCatching { repository.listProviderModels(providerId) }
                .onSuccess { models ->
                    _providerModelsCache.update { it + (providerId to models) }
                    _newTaskMeta.update { if (it.modelProvider == providerId) it.copy(models = models, isLoadingModels = false) else it }
                }
                .onFailure {
                    _newTaskMeta.update { if (it.modelProvider == providerId) it.copy(isLoadingModels = false) else it }
                }
        }
    }

    fun loadBranchesForWorkspace(workspaceId: String) {
        _newTaskMeta.update { it.copy(branchWorkspace = workspaceId, branches = null) }
        viewModelScope.launch {
            runCatching { repository.listWorkspaceBranches(workspaceId) }
                .onSuccess { branches ->
                    _newTaskMeta.update { if (it.branchWorkspace == workspaceId) it.copy(branches = branches) else it }
                }
                .onFailure {
                    _newTaskMeta.update { if (it.branchWorkspace == workspaceId) it.copy(branches = null) else it }
                }
        }
    }

    fun createTask(
        workspaceId: String,
        provider: String,
        model: String?,
        effort: Effort?,
        approvalPolicy: ApprovalPolicy,
        useWorktree: Boolean,
        baseBranch: String?,
        promptText: String,
        onCreated: (TaskRecord) -> Unit,
    ) {
        val text = promptText.trim()
        if (text.isEmpty()) {
            _newTaskMeta.update { it.copy(error = "Prompt cannot be empty") }
            return
        }
        viewModelScope.launch {
            _newTaskMeta.update { it.copy(isSubmitting = true, error = null) }
            runCatching {
                repository.createTask(
                    CreateTaskInput(
                        workspaceId = workspaceId,
                        provider = provider,
                        model = model,
                        effort = effort,
                        approvalPolicy = approvalPolicy,
                        useWorktree = useWorktree,
                        baseBranch = if (useWorktree) baseBranch else null,
                        initialPrompt = listOf(ContentBlock.Text(text)),
                    ),
                )
            }.onSuccess { created ->
                _newTaskMeta.update { it.copy(isSubmitting = false, error = null) }
                onCreated(created)
            }.onFailure { err ->
                _newTaskMeta.update { it.copy(isSubmitting = false, error = err.message ?: "Failed to create task") }
            }
        }
    }

    // --- Conversation ---

    fun openTask(taskId: String) {
        _conversationError.value = null
        viewModelScope.launch {
            runCatching { repository.openTask(taskId) }
                .onFailure { err -> _conversationError.value = err.message }
            val task = tasks.value.firstOrNull { it.id == taskId }
            if (task != null && !_providerModelsCache.value.containsKey(task.provider)) {
                runCatching { repository.listProviderModels(task.provider) }
                    .onSuccess { models ->
                        _providerModelsCache.update { it + (task.provider to models) }
                    }
            }
        }
    }

    fun refreshConversation(taskId: String) {
        viewModelScope.launch {
            _conversationError.value = null
            runCatching { repository.catchUpTaskEvents(taskId) }
                .onFailure { _conversationError.value = it.message }
        }
    }

    fun closeTask() {
        repository.closeActiveTask()
    }

    fun sendPrompt(taskId: String, blocks: List<ContentBlock>, onSent: () -> Unit = {}) {
        if (blocks.isEmpty()) return
        if (_sendingPromptTaskIds.value.contains(taskId)) return
        viewModelScope.launch {
            _sendingPromptTaskIds.update { it + taskId }
            _conversationError.value = null
            runCatching { repository.sendPrompt(taskId, blocks) }
                .onSuccess { onSent() }
                .onFailure { err -> _conversationError.value = err.message ?: "Failed to send prompt" }
            _sendingPromptTaskIds.update { it - taskId }
        }
    }

    fun cancelTask(taskId: String) {
        viewModelScope.launch {
            runCatching { repository.cancelTask(taskId) }
                .onFailure { err -> _conversationError.value = err.message }
        }
    }

    fun retryTask(taskId: String) {
        viewModelScope.launch {
            _conversationError.value = null
            runCatching { repository.retryTask(taskId) }
                .onFailure { err -> _conversationError.value = err.message }
        }
    }

    fun updateTaskModelAndEffort(taskId: String, model: String?, effort: Effort?) {
        viewModelScope.launch {
            runCatching {
                if (!model.isNullOrBlank()) {
                    repository.setTaskModel(taskId, model)
                }
                repository.setTaskEffort(taskId, effort)
            }.onFailure { err ->
                _conversationError.value = err.message
            }
        }
    }

    // --- Approvals ---

    fun respondQuestion(taskId: String, requestId: String, answers: List<QuestionAnswer>, dismissed: Boolean) {
        val key = "$taskId/$requestId"
        if (key in _submittingApprovals.value) return
        _submittingApprovals.update { it + key }
        viewModelScope.launch {
            _conversationError.value = null
            try {
                repository.respondQuestion(taskId, requestId, answers, dismissed)
            } catch (e: Exception) {
                _conversationError.value = e.message
            } finally {
                _submittingApprovals.update { it - key }
            }
        }
    }

    fun respondApproval(taskId: String, requestId: String, optionId: String) {
        if (_submittingApprovals.value.contains(requestId)) return
        viewModelScope.launch {
            _submittingApprovals.update { it + requestId }
            runCatching { repository.respondApproval(taskId, requestId, optionId) }
                .onFailure { err -> _conversationError.value = err.message ?: "Failed to respond to approval" }
            _submittingApprovals.update { it - requestId }
        }
    }

    // --- Diff ---

    private var listDiffJob: kotlinx.coroutines.Job? = null
    private var fileDiffJob: kotlinx.coroutines.Job? = null

    fun loadTaskDiff(taskId: String, path: String? = null) {
        listDiffJob?.cancel()
        fileDiffJob?.cancel()
        listDiffJob = viewModelScope.launch {
            _diffState.value = DiffUiState(taskId = taskId, isLoadingList = true)
            runCatching { repository.getTaskDiff(taskId) }
                .onSuccess { files ->
                    if (!isActive) return@launch
                    _diffState.update { it.copy(files = files, isLoadingList = false) }
                    (path ?: files.firstOrNull()?.path)?.let { selectDiffFile(taskId, it) }
                }
                .onFailure { err ->
                    if (!isActive) return@launch
                    _diffState.update {
                        it.copy(isLoadingList = false, error = err.message ?: "Failed to load diff")
                    }
                }
        }
    }

    fun selectDiffFile(taskId: String, path: String) {
        fileDiffJob?.cancel()
        fileDiffJob = viewModelScope.launch {
            _diffState.update {
                it.copy(selectedPath = path, isLoadingFile = true, error = null, selectedDiff = null, selectedFileRead = null)
            }
            runCatching {
                val diff = repository.getFileDiff(taskId, path)
                val fileRead = runCatching { repository.readTaskFile(taskId, path) }.getOrNull()
                diff to fileRead
            }.onSuccess { (diff, read) ->
                if (!isActive) return@launch
                _diffState.update {
                    it.copy(
                        selectedDiff = diff,
                        selectedFileRead = read,
                        isLoadingFile = false,
                    )
                }
            }.onFailure { err ->
                if (!isActive) return@launch
                _diffState.update {
                    it.copy(isLoadingFile = false, error = err.message ?: "Failed to load file diff")
                }
            }
        }
    }

    // --- Settings ---

    fun setTheme(theme: ThemePreference) = repository.updateTheme(theme)
    fun setKeepAlive(enabled: Boolean) = repository.updateKeepAlive(enabled)
    fun setNotificationsEnabled(enabled: Boolean) = repository.updateNotificationsEnabled(enabled)

    fun switchToRemoteMode(onNeedPairing: () -> Unit) {
        viewModelScope.launch {
            val ok = repository.switchToRemoteMode()
            if (!ok) {
                onNeedPairing()
            }
        }
    }

    fun runConnectionDiagnostics() {
        viewModelScope.launch {
            _diagnosticsState.value = DiagnosticsUiState(isRunning = true)
            val started = System.currentTimeMillis()
            runCatching { repository.runDiagnostics() }
                .onSuccess { me ->
                    _diagnosticsState.value = DiagnosticsUiState(
                        isRunning = false,
                        result = me,
                        latencyMs = (System.currentTimeMillis() - started).coerceAtLeast(1L),
                    )
                }
                .onFailure { err ->
                    _diagnosticsState.value = DiagnosticsUiState(
                        isRunning = false,
                        error = err.message ?: "Self-check failed",
                    )
                }
        }
    }

    fun unpair(onUnpaired: () -> Unit) {
        viewModelScope.launch {
            repository.unpairAndSignOut()
            _diagnosticsState.value = DiagnosticsUiState()
            _pairingState.update { it.copy(revokedNotice = false, error = null) }
            onUnpaired()
        }
    }

    class Factory(
        private val repository: GatewayRepository,
        private val defaultDeviceName: String,
        private val appVersion: String,
    ) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T =
            BraidViewModel(repository, defaultDeviceName, appVersion) as T
    }
}
