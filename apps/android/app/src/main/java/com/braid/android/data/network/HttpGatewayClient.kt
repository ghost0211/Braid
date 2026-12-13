package com.braid.android.data.network

import com.braid.android.data.protocol.AdoptComparisonInput
import com.braid.android.data.protocol.AdoptComparisonResult
import com.braid.android.data.protocol.ApiErrorBody
import com.braid.android.data.protocol.BraidJson
import com.braid.android.data.protocol.BraidJsonExplicitNulls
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
import com.braid.android.data.protocol.RespondApprovalRequest
import com.braid.android.data.protocol.RespondQuestionRequest
import com.braid.android.data.protocol.SearchHit
import com.braid.android.data.protocol.SendPromptRequest
import com.braid.android.data.protocol.SendPromptResponse
import com.braid.android.data.protocol.SetEffortRequest
import com.braid.android.data.protocol.SetModeRequest
import com.braid.android.data.protocol.SetModelRequest
import com.braid.android.data.protocol.TaskEventsPage
import com.braid.android.data.protocol.TaskFilterQuery
import com.braid.android.data.protocol.TaskPatch
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.TaskStatus
import com.braid.android.data.protocol.Workspace
import java.io.IOException
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * OkHttp 4 implementation of the `remote-gateway-v1` REST + WebSocket contract.
 *
 * - All authenticated endpoints inject `Authorization: Bearer <token>` via HTTP header.
 * - Path segments (such as `providerId = ssh:ubuntu-dev:agy`) and query params (`path`)
 *   are standard URL-encoded via OkHttp `HttpUrl.Builder`.
 * - Tokens are never logged.
 */
class HttpGatewayClient(
    private val baseUrlProvider: () -> String?,
    private val tokenProvider: () -> String?,
    private val onUnauthorized: (String) -> Unit = {},
    private val okHttpClient: OkHttpClient = defaultOkHttpClient(),
) : GatewayClient {

    override val isMock: Boolean = false

    private val wsStream = WsEventStream(
        okHttpClient = okHttpClient,
        credentialsProvider = {
            val base = baseUrlProvider()?.takeIf { it.isNotBlank() } ?: return@WsEventStream null
            val token = tokenProvider()?.takeIf { it.isNotBlank() } ?: return@WsEventStream null
            base to token
        },
    )

    override suspend fun health(baseUrl: String): HealthResponse {
        val url = buildUrl(baseUrl, listOf("api", "v1", "health"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = false,
            deserializer = HealthResponse.serializer(),
        )
    }

    override suspend fun pairExchange(
        baseUrl: String,
        request: PairExchangeRequest,
    ): PairExchangeResponse {
        val url = buildUrl(baseUrl, listOf("api", "v1", "pair", "exchange"))
        val body = BraidJson.encodeToString(PairExchangeRequest.serializer(), request).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = false,
            deserializer = PairExchangeResponse.serializer(),
        )
    }

    override suspend fun me(): MeResponse {
        val url = buildAuthUrl(listOf("api", "v1", "me"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = MeResponse.serializer(),
        )
    }

    override suspend fun revokeSelf() {
        val url = buildAuthUrl(listOf("api", "v1", "devices", "self", "revoke"))
        executeNoContent(
            request = Request.Builder().url(url).post(EMPTY_JSON_BODY).build(),
            authenticated = true,
        )
    }

    override suspend fun listProviders(): List<ProviderInfo> {
        val url = buildAuthUrl(listOf("api", "v1", "providers"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(ProviderInfo.serializer()),
        )
    }

    override suspend fun probeProvider(providerId: String): ProviderInfo {
        val url = buildAuthUrl(listOf("api", "v1", "providers", providerId, "probe"))
        return executeJson(
            request = Request.Builder().url(url).post(EMPTY_JSON_BODY).build(),
            authenticated = true,
            deserializer = ProviderInfo.serializer(),
        )
    }

    override suspend fun listProviderModels(providerId: String, fresh: Boolean): List<ModelInfo> {
        val url = buildAuthUrl(
            segments = listOf("api", "v1", "providers", providerId, "models"),
            query = mapOf("fresh" to fresh.toString()),
        )
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(ModelInfo.serializer()),
        )
    }

    override suspend fun listWorkspaces(): List<Workspace> {
        val url = buildAuthUrl(listOf("api", "v1", "workspaces"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(Workspace.serializer()),
        )
    }

    override suspend fun listWorkspaceBranches(workspaceId: String): GitBranchList {
        val url = buildAuthUrl(listOf("api", "v1", "workspaces", workspaceId, "branches"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = GitBranchList.serializer(),
        )
    }

    override suspend fun listTasks(filter: TaskFilterQuery): List<TaskRecord> {
        val query = buildMap<String, String> {
            filter.workspaceId?.takeIf { it.isNotBlank() }?.let { put("workspaceId", it) }
            filter.provider?.takeIf { it.isNotBlank() }?.let { put("provider", it) }
            filter.status?.let { put("status", taskStatusWireValue(it)) }
            filter.archived?.let { put("archived", it.toString()) }
            filter.query?.takeIf { it.isNotBlank() }?.let { put("query", it) }
        }
        val url = buildAuthUrl(listOf("api", "v1", "tasks"), query)
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(TaskRecord.serializer()),
        )
    }

    override suspend fun createTask(input: CreateTaskInput): TaskRecord {
        val url = buildAuthUrl(listOf("api", "v1", "tasks"))
        val body = BraidJson.encodeToString(CreateTaskInput.serializer(), input).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
            deserializer = TaskRecord.serializer(),
        )
    }

    override suspend fun getTask(taskId: String): TaskRecord {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = TaskRecord.serializer(),
        )
    }

    override suspend fun patchTask(taskId: String, patch: TaskPatch): TaskRecord {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId))
        val body = BraidJson.encodeToString(TaskPatch.serializer(), patch).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).patch(body).build(),
            authenticated = true,
            deserializer = TaskRecord.serializer(),
        )
    }

    override suspend fun deleteTask(taskId: String) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId))
        executeNoContent(
            request = Request.Builder().url(url).delete().build(),
            authenticated = true,
        )
    }

    override suspend fun getTaskEvents(
        taskId: String,
        afterSeq: Long,
        limit: Int,
    ): TaskEventsPage {
        val clampedLimit = limit.coerceIn(1, 1000)
        val url = buildAuthUrl(
            segments = listOf("api", "v1", "tasks", taskId, "events"),
            query = mapOf(
                "afterSeq" to afterSeq.toString(),
                "limit" to clampedLimit.toString(),
            ),
        )
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = TaskEventsPage.serializer(),
        )
    }

    override suspend fun sendPrompt(
        taskId: String,
        content: List<ContentBlock>,
    ): SendPromptResponse {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "prompt"))
        val body = BraidJson.encodeToString(
            SendPromptRequest.serializer(),
            SendPromptRequest(content),
        ).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
            deserializer = SendPromptResponse.serializer(),
        )
    }

    override suspend fun cancelTask(taskId: String) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "cancel"))
        executeNoContent(
            request = Request.Builder().url(url).post(EMPTY_JSON_BODY).build(),
            authenticated = true,
        )
    }

    override suspend fun retryTask(taskId: String) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "retry"))
        executeNoContent(
            request = Request.Builder().url(url).post(EMPTY_JSON_BODY).build(),
            authenticated = true,
        )
    }

    override suspend fun setTaskModel(taskId: String, model: String) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "model"))
        val body = BraidJson.encodeToString(
            SetModelRequest.serializer(),
            SetModelRequest(model),
        ).toJsonBody()
        executeNoContent(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
        )
    }

    override suspend fun setTaskMode(taskId: String, mode: String) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "mode"))
        val body = BraidJson.encodeToString(
            SetModeRequest.serializer(),
            SetModeRequest(mode),
        ).toJsonBody()
        executeNoContent(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
        )
    }

    override suspend fun setTaskEffort(taskId: String, effort: Effort?) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "effort"))
        // Explicitly preserve `{"effort":null}` when clearing effort.
        val body = BraidJsonExplicitNulls.encodeToString(
            SetEffortRequest.serializer(),
            SetEffortRequest(effort),
        ).toJsonBody()
        executeNoContent(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
        )
    }

    override suspend fun listPendingQuestions(): List<PendingQuestion> = try {
        val url = buildAuthUrl(listOf("api", "v1", "questions", "pending"))
        executeJson(Request.Builder().url(url).get().build(), true, ListSerializer(PendingQuestion.serializer()))
    } catch (e: GatewayApiException) {
        if (e.httpStatus == 404 || e.httpStatus == 501) emptyList() else throw e
    }

    override suspend fun respondQuestion(taskId: String, requestId: String, answers: List<QuestionAnswer>, dismissed: Boolean) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "questions", requestId, "respond"))
        val body = BraidJson.encodeToString(
            RespondQuestionRequest.serializer(), RespondQuestionRequest(answers, dismissed),
        ).toJsonBody()
        executeNoContent(Request.Builder().url(url).post(body).build(), authenticated = true)
    }

    override suspend fun listPendingApprovals(): List<PendingApproval> {
        val url = buildAuthUrl(listOf("api", "v1", "approvals", "pending"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(PendingApproval.serializer()),
        )
    }

    override suspend fun respondApproval(taskId: String, requestId: String, optionId: String) {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "approvals", requestId, "respond"))
        val body = BraidJson.encodeToString(
            RespondApprovalRequest.serializer(),
            RespondApprovalRequest(optionId),
        ).toJsonBody()
        executeNoContent(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
        )
    }

    override suspend fun getTaskDiff(taskId: String): List<FileDiffSummary> {
        val url = buildAuthUrl(listOf("api", "v1", "tasks", taskId, "diff"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(FileDiffSummary.serializer()),
        )
    }

    override suspend fun getFileDiff(taskId: String, path: String, scope: String): FileDiff {
        val url = buildAuthUrl(
            segments = listOf("api", "v1", "tasks", taskId, "diff", "file"),
            query = mapOf("path" to path, "scope" to scope),
        )
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = FileDiff.serializer(),
        )
    }

    override suspend fun readTaskFile(taskId: String, path: String): FileReadResult {
        val url = buildAuthUrl(
            segments = listOf("api", "v1", "tasks", taskId, "files", "read"),
            query = mapOf("path" to path),
        )
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = FileReadResult.serializer(),
        )
    }

    override suspend fun listComparisons(): List<Comparison> {
        val url = buildAuthUrl(listOf("api", "v1", "comparisons"))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(Comparison.serializer()),
        )
    }

    override suspend fun getComparison(comparisonId: String): Comparison {
        val url = buildAuthUrl(listOf("api", "v1", "comparisons", comparisonId))
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = Comparison.serializer(),
        )
    }

    override suspend fun createComparison(input: CreateComparisonInput): Comparison {
        val url = buildAuthUrl(listOf("api", "v1", "comparisons"))
        val body = BraidJson.encodeToString(CreateComparisonInput.serializer(), input).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
            deserializer = Comparison.serializer(),
        )
    }

    override suspend fun adoptComparison(
        comparisonId: String,
        input: AdoptComparisonInput,
    ): AdoptComparisonResult {
        val url = buildAuthUrl(listOf("api", "v1", "comparisons", comparisonId, "adopt"))
        val body = BraidJson.encodeToString(AdoptComparisonInput.serializer(), input).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
            deserializer = AdoptComparisonResult.serializer(),
        )
    }

    override suspend fun discardComparison(
        comparisonId: String,
        input: DiscardComparisonInput,
    ): AdoptComparisonResult {
        val url = buildAuthUrl(listOf("api", "v1", "comparisons", comparisonId, "discard"))
        val body = BraidJson.encodeToString(DiscardComparisonInput.serializer(), input).toJsonBody()
        return executeJson(
            request = Request.Builder().url(url).post(body).build(),
            authenticated = true,
            deserializer = AdoptComparisonResult.serializer(),
        )
    }

    override suspend fun search(
        query: String,
        workspaceId: String?,
        limit: Int,
    ): List<SearchHit> {
        val params = buildMap {
            put("q", query)
            workspaceId?.takeIf { it.isNotBlank() }?.let { put("workspaceId", it) }
            put("limit", limit.toString())
        }
        val url = buildAuthUrl(listOf("api", "v1", "search"), params)
        return executeJson(
            request = Request.Builder().url(url).get().build(),
            authenticated = true,
            deserializer = ListSerializer(SearchHit.serializer()),
        )
    }

    override fun eventStream(): Flow<GatewayStreamSignal> = wsStream.signals
    override fun connectStream() = wsStream.connect()
    override fun disconnectStream() = wsStream.disconnect()
    override fun subscribeTasks(taskIds: List<String>?) = wsStream.subscribeTasks(taskIds)
    override fun triggerReconnect() = wsStream.triggerReconnect()

    private fun buildAuthUrl(
        segments: List<String>,
        query: Map<String, String> = emptyMap(),
    ): HttpUrl {
        val baseUrl = baseUrlProvider()?.takeIf { it.isNotBlank() }
            ?: throw GatewayNetworkException("Gateway base URL is not configured")
        return buildUrl(baseUrl, segments, query)
    }

    private fun buildUrl(
        baseUrl: String,
        segments: List<String>,
        query: Map<String, String> = emptyMap(),
    ): HttpUrl {
        val builder = baseUrl.trimEnd('/').toHttpUrl().newBuilder()
        for (segment in segments) {
            val encoded = URLEncoder.encode(segment, StandardCharsets.UTF_8.name())
                .replace("+", "%20")
            builder.addEncodedPathSegment(encoded)
        }
        for ((k, v) in query) {
            builder.addQueryParameter(k, v)
        }
        return builder.build()
    }

    private suspend fun <T> executeJson(
        request: Request,
        authenticated: Boolean,
        deserializer: KSerializer<T>,
    ): T = withContext(Dispatchers.IO) {
        val finalRequest = attachHeaders(request, authenticated)
        try {
            okHttpClient.newCall(finalRequest).execute().use { response ->
                val rawBody = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw parseApiException(response.code, rawBody, authenticated)
                }
                BraidJson.decodeFromString(deserializer, rawBody)
            }
        } catch (e: GatewayException) {
            throw e
        } catch (e: IOException) {
            throw GatewayNetworkException("Network error: ${e.message ?: "connection failed"}", e)
        } catch (e: Exception) {
            throw GatewayNetworkException("Response decode error: ${e.message}", e)
        }
    }

    private suspend fun executeNoContent(
        request: Request,
        authenticated: Boolean,
    ) = withContext(Dispatchers.IO) {
        val finalRequest = attachHeaders(request, authenticated)
        try {
            okHttpClient.newCall(finalRequest).execute().use { response ->
                val rawBody = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw parseApiException(response.code, rawBody, authenticated)
                }
            }
        } catch (e: GatewayException) {
            throw e
        } catch (e: IOException) {
            throw GatewayNetworkException("Network error: ${e.message ?: "connection failed"}", e)
        }
    }

    private fun attachHeaders(request: Request, authenticated: Boolean): Request {
        val builder = request.newBuilder()
            .header("Accept", "application/json")
        if (authenticated) {
            val token = tokenProvider()?.takeIf { it.isNotBlank() }
                ?: throw UnauthorizedException("Missing access token")
            builder.header("Authorization", "Bearer $token")
        }
        return builder.build()
    }

    private fun parseApiException(
        statusCode: Int,
        rawBody: String,
        authenticated: Boolean,
    ): GatewayApiException {
        val parsed = runCatching {
            if (rawBody.isNotBlank()) BraidJson.decodeFromString(ApiErrorBody.serializer(), rawBody) else null
        }.getOrNull()
        val code = parsed?.code?.takeIf { it.isNotBlank() } ?: defaultErrorCode(statusCode)
        val message = parsed?.message?.takeIf { it.isNotBlank() } ?: rawBody.take(200)
        if (statusCode == 401) {
            val ex = UnauthorizedException(
                apiMessage = message.ifBlank { "Invalid or revoked access token" },
                errorCode = code,
            )
            if (authenticated) {
                onUnauthorized(ex.apiMessage)
            }
            return ex
        }
        return GatewayApiException(httpStatus = statusCode, errorCode = code, apiMessage = message)
    }

    private fun defaultErrorCode(statusCode: Int): String = when (statusCode) {
        400 -> "invalid_input"
        401 -> "unauthorized"
        403 -> "forbidden"
        404 -> "not_found"
        409 -> "conflict"
        429 -> "rate_limited"
        501 -> "not_implemented"
        503 -> "provider_unavailable"
        else -> "internal"
    }

    private fun taskStatusWireValue(status: TaskStatus): String = when (status) {
        TaskStatus.Idle -> "idle"
        TaskStatus.Starting -> "starting"
        TaskStatus.Running -> "running"
        TaskStatus.AwaitingApproval -> "awaitingApproval"
        TaskStatus.Failed -> "failed"
        TaskStatus.Cancelled -> "cancelled"
        TaskStatus.Disconnected -> "disconnected"
    }

    private fun String.toJsonBody(): RequestBody = toRequestBody(JSON_MEDIA_TYPE)

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val EMPTY_JSON_BODY = ByteArray(0).toRequestBody(null)

        fun defaultOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .pingInterval(0, TimeUnit.MILLISECONDS) // App-level JSON ping per contract §5.2
            .build()
    }
}
