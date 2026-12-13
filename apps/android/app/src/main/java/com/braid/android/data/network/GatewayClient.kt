package com.braid.android.data.network

import com.braid.android.data.protocol.AdoptComparisonInput
import com.braid.android.data.protocol.AdoptComparisonResult
import com.braid.android.data.protocol.Comparison
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.CreateComparisonInput
import com.braid.android.data.protocol.CreateTaskInput
import com.braid.android.data.protocol.DiscardComparisonInput
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.FileDiff
import com.braid.android.data.protocol.FileDiffSummary
import com.braid.android.data.protocol.FileReadResult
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
import com.braid.android.data.protocol.SearchHit
import com.braid.android.data.protocol.SendPromptResponse
import com.braid.android.data.protocol.TaskEventsPage
import com.braid.android.data.protocol.TaskFilterQuery
import com.braid.android.data.protocol.TaskPatch
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.Workspace
import com.braid.android.data.protocol.WsServerFrame
import kotlinx.coroutines.flow.Flow

/**
 * Signals emitted by a live gateway event stream (WebSocket or Mock).
 */
sealed interface GatewayStreamSignal {
    data object Connecting : GatewayStreamSignal
    data object Connected : GatewayStreamSignal
    data class Reconnecting(val attempt: Int, val nextDelayMs: Long, val reason: String? = null) : GatewayStreamSignal
    data object Disconnected : GatewayStreamSignal
    data class AuthRevoked(val reason: String) : GatewayStreamSignal
    data class Frame(val frame: WsServerFrame) : GatewayStreamSignal
}

/**
 * Complete remote-gateway-v1 client abstraction shared by [HttpGatewayClient] and Mock mode.
 */
interface GatewayClient {
    val isMock: Boolean

    // Health & Pairing
    suspend fun health(baseUrl: String): HealthResponse
    suspend fun pairExchange(baseUrl: String, request: PairExchangeRequest): PairExchangeResponse
    suspend fun me(): MeResponse
    suspend fun revokeSelf()

    // Providers & Workspaces
    suspend fun listProviders(): List<ProviderInfo>
    suspend fun probeProvider(providerId: String): ProviderInfo
    suspend fun listProviderModels(providerId: String, fresh: Boolean = false): List<ModelInfo>
    suspend fun listWorkspaces(): List<Workspace>
    suspend fun listWorkspaceBranches(workspaceId: String): GitBranchList

    // Tasks & Sessions
    suspend fun listTasks(filter: TaskFilterQuery = TaskFilterQuery()): List<TaskRecord>
    suspend fun createTask(input: CreateTaskInput): TaskRecord
    suspend fun getTask(taskId: String): TaskRecord
    suspend fun patchTask(taskId: String, patch: TaskPatch): TaskRecord
    suspend fun deleteTask(taskId: String)
    suspend fun getTaskEvents(taskId: String, afterSeq: Long = 0L, limit: Int = 500): TaskEventsPage
    suspend fun sendPrompt(taskId: String, content: List<ContentBlock>): SendPromptResponse
    suspend fun cancelTask(taskId: String)
    suspend fun retryTask(taskId: String)
    suspend fun setTaskModel(taskId: String, model: String)
    suspend fun setTaskMode(taskId: String, mode: String)
    suspend fun setTaskEffort(taskId: String, effort: Effort?)

    // Approvals
    suspend fun listPendingQuestions(): List<PendingQuestion>
    suspend fun respondQuestion(taskId: String, requestId: String, answers: List<QuestionAnswer>, dismissed: Boolean = false)

    suspend fun listPendingApprovals(): List<PendingApproval>
    suspend fun respondApproval(taskId: String, requestId: String, optionId: String)

    // Diff, File Preview, Comparisons & Search
    suspend fun getTaskDiff(taskId: String): List<FileDiffSummary>
    suspend fun getFileDiff(taskId: String, path: String, scope: String = "task"): FileDiff
    suspend fun readTaskFile(taskId: String, path: String): FileReadResult
    suspend fun listComparisons(): List<Comparison>
    suspend fun getComparison(comparisonId: String): Comparison
    suspend fun createComparison(input: CreateComparisonInput): Comparison
    suspend fun adoptComparison(comparisonId: String, input: AdoptComparisonInput): AdoptComparisonResult
    suspend fun discardComparison(comparisonId: String, input: DiscardComparisonInput): AdoptComparisonResult
    suspend fun search(query: String, workspaceId: String? = null, limit: Int = 30): List<SearchHit>

    // Live Event Stream
    fun eventStream(): Flow<GatewayStreamSignal>
    fun connectStream()
    fun disconnectStream()
    fun subscribeTasks(taskIds: List<String>?)
    fun triggerReconnect()
}
