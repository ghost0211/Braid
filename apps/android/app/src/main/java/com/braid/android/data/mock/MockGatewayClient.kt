package com.braid.android.data.mock

import com.braid.android.data.network.GatewayApiException
import com.braid.android.data.network.GatewayClient
import com.braid.android.data.network.GatewayStreamSignal
import com.braid.android.data.protocol.AdoptComparisonInput
import com.braid.android.data.protocol.AdoptComparisonResult
import com.braid.android.data.protocol.ApprovalPolicy
import com.braid.android.data.protocol.Comparison
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.CreateComparisonInput
import com.braid.android.data.protocol.CreateTaskInput
import com.braid.android.data.protocol.DiffStats
import com.braid.android.data.protocol.DiscardComparisonInput
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.FileChangeKind
import com.braid.android.data.protocol.FileDiff
import com.braid.android.data.protocol.FileDiffSummary
import com.braid.android.data.protocol.FileLocation
import com.braid.android.data.protocol.FileReadResult
import com.braid.android.data.protocol.GatewayNotification
import com.braid.android.data.protocol.GitBranchList
import com.braid.android.data.protocol.HealthResponse
import com.braid.android.data.protocol.MeResponse
import com.braid.android.data.protocol.ModeInfo
import com.braid.android.data.protocol.ModelInfo
import com.braid.android.data.protocol.NoticeLevel
import com.braid.android.data.protocol.PairExchangeRequest
import com.braid.android.data.protocol.PairExchangeResponse
import com.braid.android.data.protocol.PendingApproval
import com.braid.android.data.protocol.PendingQuestion
import com.braid.android.data.protocol.PermissionKind
import com.braid.android.data.protocol.PermissionOption
import com.braid.android.data.protocol.PlanEntry
import com.braid.android.data.protocol.PlanStatus
import com.braid.android.data.protocol.ProviderCapabilities
import com.braid.android.data.protocol.ProviderInfo
import com.braid.android.data.protocol.ProviderStatus
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.data.protocol.QuestionItem
import com.braid.android.data.protocol.QuestionOption
import com.braid.android.data.protocol.QuestionReplyMode
import com.braid.android.data.protocol.SearchHit
import com.braid.android.data.protocol.SendPromptResponse
import com.braid.android.data.protocol.StopReason
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskEventEnvelope
import com.braid.android.data.protocol.TaskEventsPage
import com.braid.android.data.protocol.TaskFilterQuery
import com.braid.android.data.protocol.TaskPatch
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.TaskStatus
import com.braid.android.data.protocol.TokenUsage
import com.braid.android.data.protocol.ToolKind
import com.braid.android.data.protocol.ToolOutput
import com.braid.android.data.protocol.ToolStatus
import com.braid.android.data.protocol.Workspace
import com.braid.android.data.protocol.WorktreeInfo
import com.braid.android.data.protocol.WsServerFrame
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure local in-memory mock gateway adhering strictly to `remote-gateway-v1`.
 *
 * Allows experiencing and testing the entire Braid Android workflow (task list,
 * streaming turns, tool calls, one-tap approvals, diff review, new tasks) with zero PC host.
 */
class MockGatewayClient(
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val streamStepDelayMs: Long = 180L,
) : GatewayClient {

    override val isMock: Boolean = true

    private val mutex = Mutex()
    private val _signals = MutableSharedFlow<GatewayStreamSignal>(extraBufferCapacity = 256)
    private val runningJobs = mutableMapOf<String, Job>()

    private val workspaces = mutableListOf<Workspace>()
    private val providers = mutableListOf<ProviderInfo>()
    private val modelsByProvider = mutableMapOf<String, List<ModelInfo>>()
    private val tasks = linkedMapOf<String, TaskRecord>()
    private val eventsByTask = mutableMapOf<String, MutableList<TaskEventEnvelope>>()
    private val questions = mutableListOf<PendingQuestion>()
    private val pendingApprovals = linkedMapOf<String, PendingApproval>()
    private val diffsByTask = mutableMapOf<String, MutableMap<String, FileDiff>>()
    private val diffSummariesByTask = mutableMapOf<String, MutableList<FileDiffSummary>>()

    init {
        seedInitialData()
    }

    override suspend fun health(baseUrl: String): HealthResponse = HealthResponse(
        ok = true,
        protocolVersion = "1",
        serverVersion = "0.4.0-mock",
        hostName = "Mock-Workstation",
        requiresAuth = true,
    )

    override suspend fun pairExchange(
        baseUrl: String,
        request: PairExchangeRequest,
    ): PairExchangeResponse = PairExchangeResponse(
        deviceId = "mock-device-01",
        accessToken = "brd_mock_demo_token",
        hostName = "Mock-Workstation",
        serverVersion = "0.4.0-mock",
        protocolVersion = "1",
    )

    override suspend fun me(): MeResponse = MeResponse(
        deviceId = "mock-device-01",
        deviceName = "Android Demo",
        platform = "android",
        hostName = "Mock-Workstation",
        serverVersion = "0.4.0-mock",
        protocolVersion = "1",
        capabilities = listOf("tasks", "approvals", "diff", "compare", "search", "ws_events"),
    )

    override suspend fun revokeSelf() {
        // No-op in mock mode.
    }

    override suspend fun listProviders(): List<ProviderInfo> = mutex.withLock { providers.toList() }

    override suspend fun probeProvider(providerId: String): ProviderInfo = mutex.withLock {
        providers.firstOrNull { it.id == providerId }
            ?: throw GatewayApiException(404, "not_found", "Unknown provider: $providerId")
    }

    override suspend fun listProviderModels(providerId: String, fresh: Boolean): List<ModelInfo> =
        mutex.withLock {
            modelsByProvider[providerId] ?: modelsByProvider["agy"].orEmpty()
        }

    override suspend fun listWorkspaces(): List<Workspace> = mutex.withLock { workspaces.toList() }

    override suspend fun listWorkspaceBranches(workspaceId: String): GitBranchList = mutex.withLock {
        when (workspaceId) {
            "ws-braid" -> GitBranchList(
                current = "main",
                branches = listOf("main", "wp/87-remote-gateway", "wp/89-android-client"),
                isDirty = false,
            )

            "ws-gateway" -> GitBranchList(
                current = "develop",
                branches = listOf("develop", "main", "feat/ws-resume"),
                isDirty = true,
            )

            else -> GitBranchList(current = "main", branches = listOf("main"), isDirty = false)
        }
    }

    override suspend fun listTasks(filter: TaskFilterQuery): List<TaskRecord> = mutex.withLock {
        tasks.values
            .asSequence()
            .filter { filter.workspaceId == null || it.workspaceId == filter.workspaceId }
            .filter { filter.provider == null || it.provider == filter.provider }
            .filter { filter.status == null || it.status == filter.status }
            .filter { filter.archived == null || it.archived == filter.archived }
            .filter { task ->
                val q = filter.query?.trim().orEmpty()
                q.isEmpty() ||
                    task.title.contains(q, ignoreCase = true) ||
                    (task.lastActivity?.contains(q, ignoreCase = true) == true)
            }
            .sortedByDescending { it.updatedAt }
            .toList()
    }

    override suspend fun createTask(input: CreateTaskInput): TaskRecord {
        val now = System.currentTimeMillis()
        val taskId = "mock-task-${UUID.randomUUID().toString().take(8)}"
        val firstText = input.initialPrompt
            .filterIsInstance<ContentBlock.Text>()
            .joinToString(" ") { it.text }
            .trim()
        val title = input.title?.takeIf { it.isNotBlank() }
            ?: firstText.take(42).ifBlank { "New Remote Task" }

        val workspace = mutex.withLock { workspaces.firstOrNull { it.id == input.workspaceId } }
        val worktree = if (input.useWorktree) {
            WorktreeInfo(
                path = "${workspace?.path ?: "/repo"}/.worktrees/$taskId",
                branch = "wt/$taskId",
                baseBranch = input.baseBranch ?: "main",
                baseCommit = "3d0cc81",
            )
        } else {
            null
        }

        val record = TaskRecord(
            id = taskId,
            workspaceId = input.workspaceId,
            title = title,
            provider = input.provider,
            model = input.model ?: modelsByProvider[input.provider]?.firstOrNull { it.isDefault }?.id,
            mode = input.mode,
            effort = input.effort ?: Effort.Medium,
            approvalPolicy = input.approvalPolicy,
            status = TaskStatus.Running,
            unread = false,
            cwd = worktree?.path ?: workspace?.path ?: "/workspace",
            worktree = worktree,
            providerSessionId = "mock-sess-$taskId",
            diffStats = DiffStats(),
            createdAt = now,
            updatedAt = now,
            lastEventSeq = 0L,
            lastActivity = "Starting session…",
        )

        mutex.withLock {
            tasks[taskId] = record
            eventsByTask[taskId] = mutableListOf()
            diffsByTask[taskId] = mutableMapOf()
            diffSummariesByTask[taskId] = mutableListOf()
        }

        emitTaskUpdated(record)
        launchSimulatedTurn(taskId, input.initialPrompt, requestApproval = input.approvalPolicy == ApprovalPolicy.Ask)
        return mutex.withLock { tasks[taskId] ?: record }
    }

    override suspend fun getTask(taskId: String): TaskRecord = mutex.withLock {
        tasks[taskId] ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
    }

    override suspend fun patchTask(taskId: String, patch: TaskPatch): TaskRecord {
        val updated = mutex.withLock {
            val existing = tasks[taskId]
                ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
            val next = existing.copy(
                title = patch.title ?: existing.title,
                pinned = patch.pinned ?: existing.pinned,
                archived = patch.archived ?: existing.archived,
                unread = patch.unread ?: existing.unread,
                approvalPolicy = patch.approvalPolicy ?: existing.approvalPolicy,
                updatedAt = System.currentTimeMillis(),
            )
            tasks[taskId] = next
            next
        }
        emitTaskUpdated(updated)
        return updated
    }

    override suspend fun deleteTask(taskId: String) {
        mutex.withLock {
            runningJobs.remove(taskId)?.cancel()
            tasks.remove(taskId)
            eventsByTask.remove(taskId)
            questions.removeAll { it.taskId == taskId }
            pendingApprovals.entries.removeAll { it.value.taskId == taskId }
        }
    }

    override suspend fun getTaskEvents(
        taskId: String,
        afterSeq: Long,
        limit: Int,
    ): TaskEventsPage = mutex.withLock {
        val all = eventsByTask[taskId]
            ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
        val filtered = all.filter { it.seq > afterSeq }
        val clamped = limit.coerceIn(1, 1000)
        val page = filtered.take(clamped)
        val hasMore = filtered.size > clamped
        val maxSeq = maxOf(afterSeq, all.lastOrNull()?.seq ?: 0L)
        TaskEventsPage(events = page, lastSeq = maxSeq, hasMore = hasMore)
    }

    override suspend fun sendPrompt(
        taskId: String,
        content: List<ContentBlock>,
    ): SendPromptResponse {
        val turnId = "turn-${UUID.randomUUID().toString().take(8)}"
        mutex.withLock {
            val existing = tasks[taskId]
                ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
            if (existing.status == TaskStatus.Running) {
                throw GatewayApiException(409, "conflict", "Task is already running")
            }
            tasks[taskId] = existing.copy(
                status = TaskStatus.Running,
                unread = false,
                updatedAt = System.currentTimeMillis(),
                lastActivity = "Processing follow-up prompt…",
            )
        }
        emitTaskUpdated(getTask(taskId))
        launchSimulatedTurn(taskId, content, turnId = turnId, requestApproval = false)
        return SendPromptResponse(turnId = turnId)
    }

    override suspend fun cancelTask(taskId: String) {
        val job = mutex.withLock { runningJobs.remove(taskId) }
        job?.cancel()
        appendAndEmit(
            taskId = taskId,
            turnId = null,
            event = TaskEvent.TurnCompleted(
                turnId = "cancelled",
                stopReason = StopReason.Cancelled,
                durationMs = 420L,
            ),
            newStatus = TaskStatus.Cancelled,
            lastActivity = "Cancelled by user",
        )
    }

    override suspend fun retryTask(taskId: String) {
        val existing = getTask(taskId)
        mutex.withLock {
            tasks[taskId] = existing.copy(
                status = TaskStatus.Running,
                updatedAt = System.currentTimeMillis(),
                lastActivity = "Retrying previous turn…",
            )
        }
        emitTaskUpdated(getTask(taskId))
        launchSimulatedTurn(
            taskId = taskId,
            prompt = listOf(ContentBlock.Text("Retry previous step and verify connectivity")),
            requestApproval = false,
        )
    }

    override suspend fun setTaskModel(taskId: String, model: String) {
        val updated = mutex.withLock {
            val existing = tasks[taskId]
                ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
            existing.copy(model = model, updatedAt = System.currentTimeMillis()).also { tasks[taskId] = it }
        }
        appendAndEmit(taskId, null, TaskEvent.ModelChanged(model), lastActivity = "Switched model to $model")
        emitTaskUpdated(updated)
    }

    override suspend fun setTaskMode(taskId: String, mode: String) {
        val updated = mutex.withLock {
            val existing = tasks[taskId]
                ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
            existing.copy(mode = mode, updatedAt = System.currentTimeMillis()).also { tasks[taskId] = it }
        }
        appendAndEmit(taskId, null, TaskEvent.ModeChanged(mode), lastActivity = "Switched mode to $mode")
        emitTaskUpdated(updated)
    }

    override suspend fun setTaskEffort(taskId: String, effort: Effort?) {
        val updated = mutex.withLock {
            val existing = tasks[taskId]
                ?: throw GatewayApiException(404, "not_found", "Task $taskId not found")
            existing.copy(effort = effort, updatedAt = System.currentTimeMillis()).also { tasks[taskId] = it }
        }
        emitTaskUpdated(updated)
    }

    override suspend fun listPendingQuestions() = mutex.withLock { questions.toList() }

    override suspend fun respondQuestion(taskId: String, requestId: String, answers: List<QuestionAnswer>, dismissed: Boolean) {
        mutex.withLock { check(questions.removeAll { it.taskId == taskId && it.requestId == requestId }) }
        appendAndEmit(taskId, "turn-r1", TaskEvent.QuestionResolved(requestId, answers, dismissed))
    }

    override suspend fun listPendingApprovals(): List<PendingApproval> = mutex.withLock {
        pendingApprovals.values.sortedByDescending { it.requestedAt }
    }

    override suspend fun respondApproval(taskId: String, requestId: String, optionId: String) {
        val approval = mutex.withLock {
            pendingApprovals.remove(requestId)
                ?: throw GatewayApiException(404, "not_found", "Approval $requestId not found or already resolved")
        }
        val approved = approval.options
            .firstOrNull { it.id == optionId }
            ?.kind in setOf(PermissionKind.AllowOnce, PermissionKind.AllowAlways)

        appendAndEmit(
            taskId = taskId,
            turnId = null,
            event = TaskEvent.PermissionResolved(
                requestId = requestId,
                optionId = optionId,
                byPolicy = false,
            ),
            newStatus = if (approved) TaskStatus.Running else TaskStatus.Idle,
            lastActivity = if (approved) "Approval granted — executing command…" else "Approval rejected by user",
        )

        val job = scope.launch {
            delay(streamStepDelayMs)
            val msgId = "msg-approve-${UUID.randomUUID().toString().take(6)}"
            if (approved) {
                val toolId = "tool-approved-${UUID.randomUUID().toString().take(6)}"
                appendAndEmit(
                    taskId = taskId,
                    turnId = "turn-approve",
                    event = TaskEvent.ToolCallStarted(
                        itemId = toolId,
                        kind = ToolKind.Execute,
                        title = approval.title,
                        locations = listOf(FileLocation("crates/braid-server/src/ws.rs", 118)),
                    ),
                )
                delay(streamStepDelayMs)
                appendAndEmit(
                    taskId = taskId,
                    turnId = "turn-approve",
                    event = TaskEvent.ToolCallUpdated(
                        itemId = toolId,
                        status = ToolStatus.Completed,
                        output = ToolOutput.Terminal(
                            output = "running 14 tests\ntest ws::tests::after_seq_catchup_no_duplicates ... ok\ntest result: ok. 14 passed; 0 failed",
                            exitCode = 0,
                        ),
                    ),
                )
                delay(streamStepDelayMs)
                val reply = "已获得授权并完成验证：**14/14** 项远程网关单测全部通过，WS `afterSeq` 增量补齐与去重逻辑运行正常。"
                for (chunk in reply.chunked(24)) {
                    appendAndEmit(taskId, "turn-approve", TaskEvent.MessageDelta(msgId, chunk))
                    delay(streamStepDelayMs / 2)
                }
                appendAndEmit(taskId, "turn-approve", TaskEvent.MessageDone(msgId))
                appendAndEmit(
                    taskId = taskId,
                    turnId = "turn-approve",
                    event = TaskEvent.TurnCompleted(
                        turnId = "turn-approve",
                        stopReason = StopReason.EndTurn,
                        usage = TokenUsage(input = 14820, output = 412, cached = 9200, reasoning = 180),
                        durationMs = 2640L,
                    ),
                    newStatus = TaskStatus.Idle,
                    lastActivity = "14/14 tests passed",
                )
                _signals.tryEmit(
                    GatewayStreamSignal.Frame(
                        WsServerFrame.Notification(
                            GatewayNotification(
                                kind = "completed",
                                taskId = taskId,
                                message = "Task completed after approval",
                            ),
                        ),
                    ),
                )
            } else {
                appendAndEmit(
                    taskId = taskId,
                    turnId = "turn-approve",
                    event = TaskEvent.MessageDelta(
                        msgId,
                        "已按你的选择跳过该命令执行。如需采用替代方案，请直接回复说明。",
                    ),
                )
                appendAndEmit(taskId, "turn-approve", TaskEvent.MessageDone(msgId))
                appendAndEmit(
                    taskId = taskId,
                    turnId = "turn-approve",
                    event = TaskEvent.TurnCompleted(
                        turnId = "turn-approve",
                        stopReason = StopReason.EndTurn,
                        durationMs = 450L,
                    ),
                    newStatus = TaskStatus.Idle,
                    lastActivity = "Skipped command after rejection",
                )
            }
        }
        mutex.withLock { runningJobs[taskId] = job }
    }

    override suspend fun getTaskDiff(taskId: String): List<FileDiffSummary> = mutex.withLock {
        diffSummariesByTask[taskId]?.toList().orEmpty()
    }

    override suspend fun getFileDiff(taskId: String, path: String, scope: String): FileDiff =
        mutex.withLock {
            diffsByTask[taskId]?.get(path)
                ?: throw GatewayApiException(404, "not_found", "Diff for '$path' not found")
        }

    override suspend fun readTaskFile(taskId: String, path: String): FileReadResult = mutex.withLock {
        val diff = diffsByTask[taskId]?.get(path)
        val text = diff?.newText ?: "// Preview of $path\nfun main() = println(\"Braid Remote\")\n"
        FileReadResult(text = text, binary = false, size = text.toByteArray().size.toLong())
    }

    override suspend fun listComparisons(): List<Comparison> = emptyList()

    override suspend fun getComparison(comparisonId: String): Comparison =
        throw GatewayApiException(404, "not_found", "Comparison $comparisonId not found")

    override suspend fun createComparison(input: CreateComparisonInput): Comparison =
        throw GatewayApiException(501, "not_implemented", "Comparisons not seeded in mock mode")

    override suspend fun adoptComparison(
        comparisonId: String,
        input: AdoptComparisonInput,
    ): AdoptComparisonResult =
        throw GatewayApiException(501, "not_implemented", "Comparisons not seeded in mock mode")

    override suspend fun discardComparison(
        comparisonId: String,
        input: DiscardComparisonInput,
    ): AdoptComparisonResult =
        throw GatewayApiException(501, "not_implemented", "Comparisons not seeded in mock mode")

    override suspend fun search(
        query: String,
        workspaceId: String?,
        limit: Int,
    ): List<SearchHit> = mutex.withLock {
        val q = query.trim()
        if (q.isEmpty()) return@withLock emptyList()
        tasks.values
            .filter { workspaceId == null || it.workspaceId == workspaceId }
            .mapNotNull { task ->
                if (task.title.contains(q, ignoreCase = true)) {
                    SearchHit(
                        taskId = task.id,
                        taskTitle = task.title,
                        seq = null,
                        snippet = task.lastActivity ?: task.title,
                    )
                } else {
                    val matchEvent = eventsByTask[task.id].orEmpty().firstOrNull { env ->
                        when (val ev = env.event) {
                            is TaskEvent.MessageDelta -> ev.text.contains(q, ignoreCase = true)
                            else -> false
                        }
                    }
                    matchEvent?.let {
                        SearchHit(
                            taskId = task.id,
                            taskTitle = task.title,
                            seq = it.seq,
                            snippet = (it.event as TaskEvent.MessageDelta).text.take(120),
                        )
                    }
                }
            }
            .take(limit)
    }

    override fun eventStream(): Flow<GatewayStreamSignal> = _signals.asSharedFlow()

    override fun connectStream() {
        _signals.tryEmit(GatewayStreamSignal.Connected)
        _signals.tryEmit(
            GatewayStreamSignal.Frame(
                WsServerFrame.Hello(
                    serverVersion = "0.4.0-mock",
                    protocolVersion = "1",
                    hostName = "Mock-Workstation",
                    deviceId = "mock-device-01",
                    serverTimeMs = System.currentTimeMillis(),
                ),
            ),
        )
    }

    override fun disconnectStream() {
        _signals.tryEmit(GatewayStreamSignal.Disconnected)
    }

    override fun subscribeTasks(taskIds: List<String>?) {
        // Mock emits all task frames locally.
    }

    override fun triggerReconnect() {
        connectStream()
    }

    private fun launchSimulatedTurn(
        taskId: String,
        prompt: List<ContentBlock>,
        turnId: String = "turn-${UUID.randomUUID().toString().take(8)}",
        requestApproval: Boolean,
    ) {
        val job = scope.launch {
            val promptText = prompt.filterIsInstance<ContentBlock.Text>().joinToString(" ") { it.text }
            appendAndEmit(taskId, turnId, TaskEvent.TurnStarted(turnId = turnId, content = prompt))
            delay(streamStepDelayMs)

            val reasonId = "reason-$turnId"
            appendAndEmit(
                taskId,
                turnId,
                TaskEvent.ReasoningDelta(
                    reasonId,
                    "分析目标需求并定位受影响模块，确认接口契约与测试覆盖点…",
                ),
            )
            delay(streamStepDelayMs)
            appendAndEmit(taskId, turnId, TaskEvent.ReasoningDone(reasonId, durationMs = 640L))

            appendAndEmit(
                taskId,
                turnId,
                TaskEvent.PlanUpdated(
                    entries = listOf(
                        PlanEntry("检查受影响文件与协议定义", PlanStatus.Completed),
                        PlanEntry("实现核心变更与边界校验", PlanStatus.InProgress),
                        PlanEntry("运行自动化单测并输出摘要", PlanStatus.Pending),
                    ),
                ),
            )
            delay(streamStepDelayMs)

            val toolId = "tool-$turnId"
            appendAndEmit(
                taskId,
                turnId,
                TaskEvent.ToolCallStarted(
                    itemId = toolId,
                    kind = ToolKind.Read,
                    title = "Read workspace context",
                    input = buildJsonObject { put("query", promptText.take(60)) },
                    locations = listOf(FileLocation("src/lib.rs", 1)),
                ),
            )
            delay(streamStepDelayMs)
            appendAndEmit(
                taskId,
                turnId,
                TaskEvent.ToolCallUpdated(
                    itemId = toolId,
                    status = ToolStatus.Completed,
                    output = ToolOutput.Text("Loaded 3 matching files with zero warnings."),
                ),
            )

            if (requestApproval) {
                val reqId = "req-${UUID.randomUUID().toString().take(8)}"
                val options = listOf(
                    PermissionOption("allow_once", "允许一次", PermissionKind.AllowOnce),
                    PermissionOption("allow_always", "始终允许", PermissionKind.AllowAlways),
                    PermissionOption("reject_once", "拒绝", PermissionKind.RejectOnce),
                )
                val task = getTask(taskId)
                val pending = PendingApproval(
                    taskId = taskId,
                    taskTitle = task.title,
                    provider = task.provider,
                    requestId = reqId,
                    title = "执行测试套件：cargo test --workspace",
                    detail = "cwd: ${task.cwd}\ncommand: cargo test --workspace --no-fail-fast",
                    options = options,
                    requestedAt = System.currentTimeMillis(),
                )
                mutex.withLock { pendingApprovals[reqId] = pending }
                appendAndEmit(
                    taskId = taskId,
                    turnId = turnId,
                    event = TaskEvent.PermissionRequested(
                        requestId = reqId,
                        itemId = toolId,
                        title = pending.title,
                        detail = pending.detail,
                        options = options,
                    ),
                    newStatus = TaskStatus.AwaitingApproval,
                    lastActivity = "Waiting for approval: ${pending.title}",
                )
                _signals.tryEmit(
                    GatewayStreamSignal.Frame(
                        WsServerFrame.Notification(
                            GatewayNotification(
                                kind = "approval",
                                taskId = taskId,
                                message = pending.title,
                            ),
                        ),
                    ),
                )
                return@launch
            }

            delay(streamStepDelayMs)
            val msgId = "msg-$turnId"
            val responseText = buildString {
                appendLine("已完成针对 **「${promptText.take(48).ifBlank { "当前任务" }}」** 的处理：")
                appendLine()
                appendLine("- 核对冻结协议 `remote-gateway-v1` 的 JSON 线格式与字段命名")
                appendLine("- 验证增量事件按 `seq` 严格升序去重归约")
                appendLine()
                appendLine("```kotlin")
                appendLine("val merged = TranscriptReducer.merge(currentState, incomingEnvelopes)")
                appendLine("```")
            }
            for (chunk in responseText.chunked(28)) {
                appendAndEmit(taskId, turnId, TaskEvent.MessageDelta(msgId, chunk))
                delay(streamStepDelayMs / 2)
            }
            appendAndEmit(taskId, turnId, TaskEvent.MessageDone(msgId))
            appendAndEmit(
                taskId,
                turnId,
                TaskEvent.PlanUpdated(
                    entries = listOf(
                        PlanEntry("检查受影响文件与协议定义", PlanStatus.Completed),
                        PlanEntry("实现核心变更与边界校验", PlanStatus.Completed),
                        PlanEntry("运行自动化单测并输出摘要", PlanStatus.Completed),
                    ),
                ),
            )
            appendAndEmit(
                taskId,
                turnId,
                TaskEvent.ContextUpdated(
                    usedTokens = 18_420L,
                    contextWindow = 200_000L,
                    lastUsage = TokenUsage(input = 3_240, output = 286, cached = 1_900),
                ),
            )
            appendAndEmit(
                taskId = taskId,
                turnId = turnId,
                event = TaskEvent.TurnCompleted(
                    turnId = turnId,
                    stopReason = StopReason.EndTurn,
                    usage = TokenUsage(input = 3_240, output = 286, cached = 1_900),
                    durationMs = 1_850L,
                ),
                newStatus = TaskStatus.Idle,
                lastActivity = "Completed turn cleanly",
            )
        }
        scope.launch {
            mutex.withLock { runningJobs[taskId] = job }
        }
    }

    private suspend fun appendAndEmit(
        taskId: String,
        turnId: String?,
        event: TaskEvent,
        newStatus: TaskStatus? = null,
        lastActivity: String? = null,
    ) {
        val (envelope, updatedTask) = mutex.withLock {
            val list = eventsByTask.getOrPut(taskId) { mutableListOf() }
            val nextSeq = (list.lastOrNull()?.seq ?: 0L) + 1L
            val env = TaskEventEnvelope(
                taskId = taskId,
                seq = nextSeq,
                ts = System.currentTimeMillis(),
                turnId = turnId,
                event = event,
            )
            list.add(env)

            val task = tasks[taskId]?.let { existing ->
                existing.copy(
                    status = newStatus ?: existing.status,
                    lastEventSeq = nextSeq,
                    updatedAt = env.ts,
                    lastActivity = lastActivity ?: existing.lastActivity,
                ).also { tasks[taskId] = it }
            }
            env to task
        }

        _signals.tryEmit(GatewayStreamSignal.Frame(WsServerFrame.TaskEvent(envelope)))
        if (updatedTask != null) {
            emitTaskUpdated(updatedTask)
        }
    }

    private fun emitTaskUpdated(task: TaskRecord) {
        _signals.tryEmit(GatewayStreamSignal.Frame(WsServerFrame.TaskUpdated(task)))
    }

    private fun seedInitialData() {
        val now = System.currentTimeMillis()
        workspaces += listOf(
            Workspace(
                id = "ws-braid",
                name = "Braid",
                path = "D:/projects/Braid",
                isGit = true,
                defaultProvider = "agy",
                pinned = true,
                createdAt = now - 86_400_000L * 14,
                defaultModel = "gemini-4-neon",
                defaultEffort = Effort.High,
                defaultApprovalPolicy = ApprovalPolicy.Ask,
                defaultUseWorktree = true,
            ),
            Workspace(
                id = "ws-gateway",
                name = "api-gateway-rs",
                path = "/home/dev/api-gateway-rs",
                sshHostId = "ubuntu-dev",
                isGit = true,
                defaultProvider = "codex",
                createdAt = now - 86_400_000L * 7,
                defaultModel = "gpt-5.3-codex",
                defaultEffort = Effort.Medium,
            ),
        )

        val fullCaps = ProviderCapabilities(
            loadSession = true,
            setModel = true,
            setMode = true,
            images = true,
            slashCommands = true,
            plan = true,
            usage = true,
        )
        providers += listOf(
            ProviderInfo(
                id = "agy",
                displayName = "Antigravity (agy)",
                status = ProviderStatus.Ready,
                version = "2.4.1",
                capabilities = fullCaps,
            ),
            ProviderInfo(
                id = "codex",
                displayName = "Codex",
                status = ProviderStatus.Ready,
                version = "0.52.0",
                capabilities = fullCaps,
            ),
            ProviderInfo(
                id = "claude",
                displayName = "Claude Code",
                status = ProviderStatus.Ready,
                version = "2.1.18",
                capabilities = fullCaps,
            ),
            ProviderInfo(
                id = "ssh:ubuntu-dev:opencode",
                displayName = "OpenCode (SSH · ubuntu-dev)",
                status = ProviderStatus.Ready,
                version = "0.8.4",
                capabilities = fullCaps.copy(images = false),
            ),
        )

        modelsByProvider["agy"] = listOf(
            ModelInfo("gemini-4-neon", "Gemini 4 Neon", listOf(Effort.Low, Effort.Medium, Effort.High, Effort.XHigh), isDefault = true),
            ModelInfo("gemini-3.5-flash", "Gemini 3.5 Flash", listOf(Effort.Low, Effort.Medium)),
        )
        modelsByProvider["codex"] = listOf(
            ModelInfo("gpt-5.3-codex", "GPT-5.3 Codex", listOf(Effort.Low, Effort.Medium, Effort.High, Effort.XHigh), isDefault = true),
            ModelInfo("gpt-5.3-mini", "GPT-5.3 Mini", listOf(Effort.Low, Effort.Medium)),
        )
        modelsByProvider["claude"] = listOf(
            ModelInfo("claude-opus-4-6", "Claude Opus 4.6", listOf(Effort.Medium, Effort.High, Effort.Max)),
            ModelInfo("claude-sonnet-4-6", "Claude Sonnet 4.6", listOf(Effort.Low, Effort.Medium, Effort.High), isDefault = true),
        )
        modelsByProvider["ssh:ubuntu-dev:opencode"] = listOf(
            ModelInfo("deepseek-r2", "DeepSeek R2", listOf(Effort.Medium, Effort.High), isDefault = true),
        )

        // Task 1: Awaiting Approval (rich transcript + diffs + active approval)
        val t1Options = listOf(
            PermissionOption("allow_once", "允许一次", PermissionKind.AllowOnce),
            PermissionOption("allow_always", "始终允许", PermissionKind.AllowAlways),
            PermissionOption("reject_once", "拒绝", PermissionKind.RejectOnce),
        )
        val t1ApprovalReqId = "req-demo-01"
        val t1 = TaskRecord(
            id = "task-demo-approval",
            workspaceId = "ws-braid",
            title = "重构远程网关 WebSocket 断线补齐",
            provider = "agy",
            model = "gemini-4-neon",
            effort = Effort.High,
            approvalPolicy = ApprovalPolicy.Ask,
            status = TaskStatus.AwaitingApproval,
            unread = true,
            cwd = "D:/projects/Braid/.worktrees/wp87-ws",
            worktree = WorktreeInfo(
                path = "D:/projects/Braid/.worktrees/wp87-ws",
                branch = "wp/87-remote-gateway",
                baseBranch = "main",
                baseCommit = "3d0cc81",
            ),
            diffStats = DiffStats(files = 2, additions = 68, deletions = 14),
            pinned = true,
            createdAt = now - 1_800_000L,
            updatedAt = now - 90_000L,
            lastEventSeq = 10L,
            lastActivity = "等待授权：cargo test -p braid-server --all-targets",
        )
        tasks[t1.id] = t1
        pendingApprovals[t1ApprovalReqId] = PendingApproval(
            taskId = t1.id,
            taskTitle = t1.title,
            provider = t1.provider,
            requestId = t1ApprovalReqId,
            title = "执行测试命令：cargo test -p braid-server --all-targets",
            detail = "cwd: D:/projects/Braid/.worktrees/wp87-ws\ncargo test -p braid-server --all-targets",
            options = t1Options,
            requestedAt = now - 90_000L,
        )
        val t1WsDiff = """
            @@ -102,12 +102,26 @@ impl WsHub {
             pub async fn handle_lagged(&self, skipped: u64) -> WsServerFrame {
            -    tracing::warn!(skipped, "ws broadcast channel lagged");
            +    tracing::warn!(skipped, "ws broadcast channel lagged; notifying mobile client");
                 WsServerFrame::Lagged { skipped }
             }
            +
            +pub fn list_events_after(
            +    &self,
            +    task_id: &str,
            +    after_seq: u64,
            +    limit: usize,
            +) -> anyhow::Result<TaskEventsPage> {
            +    let clamped = limit.clamp(1, 1000);
            +    let mut rows = self.store.events().list_after(task_id, after_seq, clamped + 1)?;
            +    let has_more = rows.len() > clamped;
            +    rows.truncate(clamped);
            +    let last_seq = rows.last().map(|e| e.seq).unwrap_or(after_seq);
            +    Ok(TaskEventsPage { events: rows, last_seq, has_more })
            +}
        """.trimIndent()
        val t1AuthDiff = """
            @@ -41,8 +41,11 @@ pub fn verify_bearer(headers: &HeaderMap, store: &DeviceStore) -> Result<DeviceR
                 let raw = headers
                     .get(AUTHORIZATION)
                     .and_then(|v| v.to_str().ok())
            -        .and_then(|s| s.strip_prefix("Bearer "))
            +        .and_then(|s| s.strip_prefix("Bearer "))
            +        .map(str::trim)
            +        .filter(|s| !s.is_empty())
                     .ok_or(ApiError::unauthorized("Missing Bearer token"))?;
                 store.verify_constant_time(raw)
             }
        """.trimIndent()
        diffSummariesByTask[t1.id] = mutableListOf(
            FileDiffSummary("crates/braid-server/src/ws.rs", FileChangeKind.Modified, 54, 10, false),
            FileDiffSummary("crates/braid-server/src/auth.rs", FileChangeKind.Modified, 14, 4, false),
        )
        diffsByTask[t1.id] = mutableMapOf(
            "crates/braid-server/src/ws.rs" to FileDiff(
                path = "crates/braid-server/src/ws.rs",
                unified = t1WsDiff,
                newText = "pub fn list_events_after(task_id: &str, after_seq: u64, limit: usize) -> TaskEventsPage {\n    // Zero-loss catch-up pagination\n}\n",
            ),
            "crates/braid-server/src/auth.rs" to FileDiff(
                path = "crates/braid-server/src/auth.rs",
                unified = t1AuthDiff,
                newText = "pub fn verify_bearer(headers: &HeaderMap, store: &DeviceStore) -> Result<DeviceRecord> {\n    // Constant-time SHA-256 verification\n}\n",
            ),
        )
        eventsByTask[t1.id] = mutableListOf(
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 1,
                ts = now - 1_780_000L,
                turnId = "turn-1",
                event = TaskEvent.SessionStarted(
                    providerSessionId = "agy-sess-1",
                    models = modelsByProvider["agy"].orEmpty(),
                    modes = listOf(ModeInfo("code", "Code"), ModeInfo("plan", "Plan")),
                    currentModel = "gemini-4-neon",
                    currentMode = "code",
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 2,
                ts = now - 1_770_000L,
                turnId = "turn-1",
                event = TaskEvent.TurnStarted(
                    turnId = "turn-1",
                    content = listOf(
                        ContentBlock.Text("请实现 remote-gateway-v1 的 `/events?afterSeq=...` 分页补齐与 WS `lagged` 帧下发，并补充单测。"),
                    ),
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 3,
                ts = now - 1_740_000L,
                turnId = "turn-1",
                event = TaskEvent.ReasoningDelta("r-1", "核对契约 §4.3 与 §5.3：服务端按 limit + 1 查询，截断至 limit 后设置 hasMore，并确保 WS 仅在 Header 校验 Bearer Token。"),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 4,
                ts = now - 1_720_000L,
                turnId = "turn-1",
                event = TaskEvent.ReasoningDone("r-1", durationMs = 2_140L),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 5,
                ts = now - 1_680_000L,
                turnId = "turn-1",
                event = TaskEvent.PlanUpdated(
                    entries = listOf(
                        PlanEntry("实现 afterSeq + limit+1 分页接口", PlanStatus.Completed),
                        PlanEntry("补齐 WS lagged 通知与 Bearer Header 严格校验", PlanStatus.Completed),
                        PlanEntry("运行 cargo test -p braid-server 验证全套测试", PlanStatus.InProgress),
                    ),
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 6,
                ts = now - 1_500_000L,
                turnId = "turn-1",
                event = TaskEvent.ToolCallStarted(
                    itemId = "tool-edit-ws",
                    kind = ToolKind.Edit,
                    title = "Update crates/braid-server/src/ws.rs",
                    locations = listOf(FileLocation("crates/braid-server/src/ws.rs", 102)),
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 7,
                ts = now - 1_450_000L,
                turnId = "turn-1",
                event = TaskEvent.ToolCallUpdated(
                    itemId = "tool-edit-ws",
                    status = ToolStatus.Completed,
                    output = ToolOutput.Diff("crates/braid-server/src/ws.rs", t1WsDiff),
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 8,
                ts = now - 1_400_000L,
                turnId = "turn-1",
                event = TaskEvent.FileChanged(
                    itemId = "fc-1",
                    path = "crates/braid-server/src/ws.rs",
                    change = FileChangeKind.Modified,
                    unifiedDiff = t1WsDiff,
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 9,
                ts = now - 120_000L,
                turnId = "turn-1",
                event = TaskEvent.MessageDelta(
                    itemId = "msg-1",
                    text = "已完成 `ws.rs` 与 `auth.rs` 的分页补齐和严格鉴权修改。接下来需要执行 `cargo test -p braid-server --all-targets` 验证，请在下方卡片授权。",
                ),
            ),
            TaskEventEnvelope(
                taskId = t1.id,
                seq = 10,
                ts = now - 90_000L,
                turnId = "turn-1",
                event = TaskEvent.PermissionRequested(
                    requestId = t1ApprovalReqId,
                    itemId = "tool-test",
                    title = "执行测试命令：cargo test -p braid-server --all-targets",
                    detail = "cwd: D:/projects/Braid/.worktrees/wp87-ws\ncargo test -p braid-server --all-targets",
                    options = t1Options,
                ),
            ),
        )

        // Task 2: Running
        val t2 = TaskRecord(
            id = "task-demo-running",
            workspaceId = "ws-braid",
            title = "完善 Android Keystore 令牌存储与二维码扫码",
            provider = "codex",
            model = "gpt-5.3-codex",
            effort = Effort.Medium,
            approvalPolicy = ApprovalPolicy.AutoEdit,
            status = TaskStatus.Running,
            unread = false,
            cwd = "D:/projects/Braid",
            diffStats = DiffStats(files = 1, additions = 112, deletions = 8),
            createdAt = now - 3_600_000L,
            updatedAt = now - 25_000L,
            lastEventSeq = 4L,
            lastActivity = "正在编写 CameraX + ZXing 离线解码器…",
        )
        tasks[t2.id] = t2
        diffSummariesByTask[t2.id] = mutableListOf(
            FileDiffSummary("apps/android/app/src/main/java/com/braid/android/data/storage/CryptoBox.kt", FileChangeKind.Added, 112, 8, false),
        )
        diffsByTask[t2.id] = mutableMapOf(
            "apps/android/app/src/main/java/com/braid/android/data/storage/CryptoBox.kt" to FileDiff(
                path = "apps/android/app/src/main/java/com/braid/android/data/storage/CryptoBox.kt",
                unified = "@@ -0,0 +1,12 @@\n+class AndroidKeystoreCryptoBox : CryptoBox {\n+    // Hardware-backed AES-256-GCM encryption\n+}\n",
                newText = "class AndroidKeystoreCryptoBox : CryptoBox {\n    // Hardware-backed AES-256-GCM encryption\n}\n",
            ),
        )
        eventsByTask[t2.id] = mutableListOf(
            TaskEventEnvelope(
                taskId = t2.id,
                seq = 1,
                ts = now - 3_500_000L,
                turnId = "turn-r1",
                event = TaskEvent.TurnStarted(
                    turnId = "turn-r1",
                    content = listOf(ContentBlock.Text("实现零 GMS 依赖的二维码配对与 Keystore 令牌加密持久化")),
                ),
            ),
            TaskEventEnvelope(
                taskId = t2.id,
                seq = 2,
                ts = now - 3_400_000L,
                turnId = "turn-r1",
                event = TaskEvent.ToolCallStarted(
                    itemId = "tool-scan",
                    kind = ToolKind.Edit,
                    title = "Implement CryptoBox & QrScannerDialog",
                    locations = listOf(FileLocation("CryptoBox.kt", 1)),
                ),
            ),
            TaskEventEnvelope(
                taskId = t2.id,
                seq = 3,
                ts = now - 40_000L,
                turnId = "turn-r1",
                event = TaskEvent.MessageDelta(
                    itemId = "msg-r1",
                    text = "已使用 `AndroidKeyStore` 的 `AES/GCM/NoPadding` 完成密钥隔离封装，正在接入 CameraX `ImageAnalysis` + ZXing `MultiFormatReader`…",
                ),
            ),
            TaskEventEnvelope(
                taskId = t2.id,
                seq = 4,
                ts = now - 25_000L,
                turnId = "turn-r1",
                event = TaskEvent.ContextUpdated(usedTokens = 24_800L, contextWindow = 256_000L),
            ),
        )

        val sample = PendingQuestion(
            t2.id, t2.title, t2.provider, "question-demo", "demo-scan", "扫码配置",
            QuestionReplyMode.PromptReply,
            listOf(
                QuestionItem("camera", prompt = "选择摄像头", options = listOf(
                    QuestionOption("rear", "后置", recommended = true), QuestionOption("front", "前置"),
                )),
                QuestionItem("formats", prompt = "支持格式", options = listOf(
                    QuestionOption("qr", "QR"), QuestionOption("aztec", "Aztec"),
                ), multiSelect = true, allowOther = true),
            ), now,
        )
        questions.add(sample)
        eventsByTask.getValue(t2.id).add(TaskEventEnvelope(t2.id, 5, now, "turn-r1",
            TaskEvent.QuestionRequested(sample.requestId, sample.itemId, sample.title, sample.mode, sample.questions)))
        tasks[t2.id] = t2.copy(lastEventSeq = 5)

        // Task 3: Idle (Completed)
        val t3 = TaskRecord(
            id = "task-demo-idle",
            workspaceId = "ws-gateway",
            title = "优化 Diff 审阅视图与吸底滚动体验",
            provider = "claude",
            model = "claude-sonnet-4-6",
            effort = Effort.Medium,
            approvalPolicy = ApprovalPolicy.AutoEdit,
            status = TaskStatus.Idle,
            unread = false,
            cwd = "/home/dev/api-gateway-rs",
            diffStats = DiffStats(files = 1, additions = 42, deletions = 19),
            createdAt = now - 7_200_000L,
            updatedAt = now - 900_000L,
            lastEventSeq = 4L,
            lastActivity = "已完成全部优化并验证通过",
        )
        tasks[t3.id] = t3
        diffSummariesByTask[t3.id] = mutableListOf(
            FileDiffSummary("src/diff_renderer.rs", FileChangeKind.Renamed("src/diff.rs"), 42, 19, false),
        )
        diffsByTask[t3.id] = mutableMapOf(
            "src/diff_renderer.rs" to FileDiff(
                path = "src/diff_renderer.rs",
                unified = "@@ -10,4 +10,7 @@ fn render_hunk(lines: &[&str]) {\n-    println!(\"{}\", line);\n+    match line.chars().next() {\n+        Some('+') => highlight_add(line),\n+        Some('-') => highlight_del(line),\n+        _ => highlight_ctx(line),\n+    }\n }",
                newText = "fn render_hunk(lines: &[&str]) {\n    // Semantic diff coloring\n}\n",
            ),
        )
        eventsByTask[t3.id] = mutableListOf(
            TaskEventEnvelope(
                taskId = t3.id,
                seq = 1,
                ts = now - 7_100_000L,
                turnId = "turn-i1",
                event = TaskEvent.TurnStarted(
                    turnId = "turn-i1",
                    content = listOf(ContentBlock.Text("为移动端优化 Unified Diff 渲染和吸底滚动行为")),
                ),
            ),
            TaskEventEnvelope(
                taskId = t3.id,
                seq = 2,
                ts = now - 1_000_000L,
                turnId = "turn-i1",
                event = TaskEvent.MessageDelta(
                    itemId = "msg-i1",
                    text = "已完成以下改进：\n\n1. 支持横向滚动等宽代码与语义绿/红行背景。\n2. 列表接近底部时自动跟随新流式输出；用户上滑浏览历史时立即锁定位置并展示「回到底部」悬浮胶囊。",
                ),
            ),
            TaskEventEnvelope(
                taskId = t3.id,
                seq = 3,
                ts = now - 950_000L,
                turnId = "turn-i1",
                event = TaskEvent.MessageDone("msg-i1"),
            ),
            TaskEventEnvelope(
                taskId = t3.id,
                seq = 4,
                ts = now - 900_000L,
                turnId = "turn-i1",
                event = TaskEvent.TurnCompleted(
                    turnId = "turn-i1",
                    stopReason = StopReason.EndTurn,
                    usage = TokenUsage(input = 11_400, output = 390, cached = 7_800),
                    durationMs = 4_120L,
                ),
            ),
        )

        // Task 4: Failed (demonstrates error banner + Retry)
        val t4 = TaskRecord(
            id = "task-demo-failed",
            workspaceId = "ws-gateway",
            title = "排查 Tailscale 100.64 网段心跳超时",
            provider = "ssh:ubuntu-dev:opencode",
            model = "deepseek-r2",
            effort = Effort.High,
            approvalPolicy = ApprovalPolicy.Ask,
            status = TaskStatus.Failed,
            unread = true,
            cwd = "/home/dev/api-gateway-rs",
            diffStats = DiffStats(),
            createdAt = now - 14_400_000L,
            updatedAt = now - 3_200_000L,
            lastEventSeq = 3L,
            lastActivity = "SSH channel closed unexpectedly",
        )
        tasks[t4.id] = t4
        diffSummariesByTask[t4.id] = mutableListOf()
        diffsByTask[t4.id] = mutableMapOf()
        eventsByTask[t4.id] = mutableListOf(
            TaskEventEnvelope(
                taskId = t4.id,
                seq = 1,
                ts = now - 14_300_000L,
                turnId = "turn-f1",
                event = TaskEvent.TurnStarted(
                    turnId = "turn-f1",
                    content = listOf(ContentBlock.Text("检查 100.64.0.0/10 虚拟网卡心跳保活配置")),
                ),
            ),
            TaskEventEnvelope(
                taskId = t4.id,
                seq = 2,
                ts = now - 3_250_000L,
                turnId = "turn-f1",
                event = TaskEvent.Notice(NoticeLevel.Warning, "检测到远端节点网络切换，正在尝试恢复会话…"),
            ),
            TaskEventEnvelope(
                taskId = t4.id,
                seq = 3,
                ts = now - 3_200_000L,
                turnId = "turn-f1",
                event = TaskEvent.Error(
                    message = "SSH transport disconnected before turn completed. Tap Retry to resume.",
                    recoverable = true,
                    raw = "ECONNRESET: peer reset connection on 100.88.12.34:22",
                ),
            ),
        )
    }
}
