package com.braid.android.data.protocol

import kotlinx.serialization.Serializable

@Serializable
data class HealthResponse(
    val ok: Boolean,
    val protocolVersion: String,
    val serverVersion: String,
    val hostName: String,
    val requiresAuth: Boolean = true,
)

@Serializable
data class PairExchangeRequest(
    val code: String,
    val deviceName: String,
    val platform: String = "android",
    val appVersion: String? = null,
)

@Serializable
data class PairExchangeResponse(
    val deviceId: String,
    val accessToken: String,
    val hostName: String,
    val serverVersion: String,
    val protocolVersion: String,
)

@Serializable
data class MeResponse(
    val deviceId: String,
    val deviceName: String,
    val platform: String,
    val hostName: String,
    val serverVersion: String,
    val protocolVersion: String,
    val capabilities: List<String> = emptyList(),
)

@Serializable
data class ApiErrorBody(
    val code: String = "unknown",
    val message: String = "",
)

@Serializable
data class CreateTaskInput(
    val workspaceId: String,
    val provider: String,
    val model: String? = null,
    val mode: String? = null,
    val effort: Effort? = null,
    val approvalPolicy: ApprovalPolicy = ApprovalPolicy.Ask,
    val useWorktree: Boolean = false,
    val baseBranch: String? = null,
    val title: String? = null,
    val initialPrompt: List<ContentBlock>,
)

@Serializable
data class TaskPatch(
    val title: String? = null,
    val pinned: Boolean? = null,
    val archived: Boolean? = null,
    val unread: Boolean? = null,
    val approvalPolicy: ApprovalPolicy? = null,
)

@Serializable
data class TaskEventsPage(
    val events: List<TaskEventEnvelope> = emptyList(),
    val lastSeq: Long = 0L,
    val hasMore: Boolean = false,
)

@Serializable
data class SendPromptRequest(
    val content: List<ContentBlock>,
)

@Serializable
data class SendPromptResponse(
    val turnId: String,
)

@Serializable
data class SetModelRequest(
    val model: String,
)

@Serializable
data class SetModeRequest(
    val mode: String,
)

@Serializable
data class SetEffortRequest(
    val effort: Effort?,
)

@Serializable
data class RespondApprovalRequest(
    val optionId: String,
)

data class TaskFilterQuery(
    val workspaceId: String? = null,
    val provider: String? = null,
    val status: TaskStatus? = null,
    val archived: Boolean? = null,
    val query: String? = null,
)
