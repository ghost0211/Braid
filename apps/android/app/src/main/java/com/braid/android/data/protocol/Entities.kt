package com.braid.android.data.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class ProviderStatus {
    @SerialName("notInstalled")
    NotInstalled,

    @SerialName("notLoggedIn")
    NotLoggedIn,

    @SerialName("ready")
    Ready,

    @SerialName("error")
    Error,

    @SerialName("checking")
    Checking,
}

@Serializable
data class ProviderCapabilities(
    val loadSession: Boolean = false,
    val setModel: Boolean = false,
    val setMode: Boolean = false,
    val images: Boolean = false,
    val slashCommands: Boolean = false,
    val plan: Boolean = false,
    val usage: Boolean = false,
)

@Serializable
data class ProviderInfo(
    val id: String,
    val displayName: String,
    val status: ProviderStatus,
    val version: String? = null,
    val executable: String? = null,
    val capabilities: ProviderCapabilities = ProviderCapabilities(),
    val statusDetail: String? = null,
)

@Serializable
enum class Effort {
    @SerialName("low")
    Low,

    @SerialName("medium")
    Medium,

    @SerialName("high")
    High,

    @SerialName("xHigh")
    XHigh,

    @SerialName("max")
    Max,
}

@Serializable
data class ModelInfo(
    val id: String,
    val displayName: String,
    val efforts: List<Effort> = emptyList(),
    val isDefault: Boolean = false,
)

@Serializable
data class ModeInfo(
    val id: String,
    val displayName: String,
    val description: String? = null,
)

@Serializable
enum class ApprovalPolicy {
    @SerialName("ask")
    Ask,

    @SerialName("autoEdit")
    AutoEdit,

    @SerialName("fullAuto")
    FullAuto,
}

@Serializable
data class Workspace(
    val id: String,
    val name: String,
    val path: String,
    val sshHostId: String? = null,
    val isGit: Boolean = false,
    val defaultProvider: String? = null,
    val pinned: Boolean = false,
    val archived: Boolean = false,
    val createdAt: Long = 0L,
    val defaultModel: String? = null,
    val defaultEffort: Effort? = null,
    val defaultApprovalPolicy: ApprovalPolicy? = null,
    val defaultUseWorktree: Boolean? = null,
)

@Serializable
enum class TaskStatus {
    @SerialName("idle")
    Idle,

    @SerialName("starting")
    Starting,

    @SerialName("running")
    Running,

    @SerialName("awaitingApproval")
    AwaitingApproval,

    @SerialName("failed")
    Failed,

    @SerialName("cancelled")
    Cancelled,

    @SerialName("disconnected")
    Disconnected,
}

@Serializable
enum class TaskParentKind {
    @SerialName("handoff")
    Handoff,

    @SerialName("fork")
    Fork,
}

@Serializable
data class TaskParent(
    val taskId: String,
    val kind: TaskParentKind,
    val turnId: String? = null,
)

@Serializable
data class WorktreeInfo(
    val path: String,
    val branch: String,
    val baseBranch: String,
    val baseCommit: String,
)

@Serializable
data class DiffStats(
    val files: Int = 0,
    val additions: Int = 0,
    val deletions: Int = 0,
)

/**
 * Gateway representation of `braid_protocol::TaskSnapshot` (flattened `Task` + optional `lastActivity`).
 */
@Serializable
data class TaskRecord(
    val id: String,
    val workspaceId: String,
    val title: String,
    val provider: String,
    val model: String? = null,
    val mode: String? = null,
    val effort: Effort? = null,
    val approvalPolicy: ApprovalPolicy = ApprovalPolicy.Ask,
    val status: TaskStatus = TaskStatus.Idle,
    val unread: Boolean = false,
    val cwd: String = "",
    val worktree: WorktreeInfo? = null,
    val providerSessionId: String? = null,
    val diffStats: DiffStats = DiffStats(),
    val pinned: Boolean = false,
    val archived: Boolean = false,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val lastEventSeq: Long = 0L,
    val parent: TaskParent? = null,
    val lastActivity: String? = null,
)

@Serializable
data class UsageItem(
    val label: String,
    val usedPercent: Float? = null,
    val resetsAt: Long? = null,
    val detail: String? = null,
)

@Serializable
data class ProviderUsage(
    val items: List<UsageItem> = emptyList(),
    val fetchedAt: Long = 0L,
)

@Serializable
data class GitBranchList(
    val current: String? = null,
    val detachedHead: String? = null,
    val branches: List<String> = emptyList(),
    val isDirty: Boolean = false,
)

@Serializable
data class PendingApproval(
    val taskId: String,
    val taskTitle: String,
    val provider: String,
    val requestId: String,
    val title: String,
    val detail: String? = null,
    val options: List<PermissionOption> = emptyList(),
    val requestedAt: Long = 0L,
)

@Serializable
data class FileDiffSummary(
    val path: String,
    val change: FileChangeKind,
    val additions: Int = 0,
    val deletions: Int = 0,
    val binary: Boolean = false,
)

@Serializable
data class FileDiff(
    val path: String,
    val oldText: String? = null,
    val newText: String? = null,
    val unified: String = "",
    val binary: Boolean = false,
)

@Serializable
data class FileReadResult(
    val text: String? = null,
    val binary: Boolean = false,
    val size: Long = 0L,
    val dataBase64: String? = null,
    val mimeType: String? = null,
)

@Serializable
data class SearchHit(
    val taskId: String,
    val taskTitle: String,
    val seq: Long? = null,
    val snippet: String = "",
)

@Serializable
enum class ComparisonStatus {
    @SerialName("active")
    Active,

    @SerialName("adopted")
    Adopted,

    @SerialName("discarded")
    Discarded,
}

@Serializable
enum class MergeStrategy {
    @SerialName("noFf")
    NoFf,

    @SerialName("squash")
    Squash,
}

@Serializable
data class ComparisonEntry(
    val taskId: String,
    val position: Int,
    val label: String,
)

@Serializable
data class Comparison(
    val id: String,
    val workspaceId: String,
    val title: String,
    val promptPreview: String,
    val baseBranch: String? = null,
    val useWorktree: Boolean = true,
    val status: ComparisonStatus = ComparisonStatus.Active,
    val winnerTaskId: String? = null,
    val entries: List<ComparisonEntry> = emptyList(),
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class CompareCandidateInput(
    val provider: String,
    val model: String? = null,
    val mode: String? = null,
    val effort: Effort? = null,
    val label: String? = null,
)

@Serializable
data class CreateComparisonInput(
    val workspaceId: String,
    val title: String? = null,
    val approvalPolicy: ApprovalPolicy = ApprovalPolicy.Ask,
    val useWorktree: Boolean = true,
    val baseBranch: String? = null,
    val initialPrompt: List<ContentBlock>,
    val candidates: List<CompareCandidateInput>,
)

@Serializable
data class AdoptComparisonInput(
    val comparisonId: String,
    val winnerTaskId: String,
    val mergeStrategy: MergeStrategy? = null,
    val cleanupWinnerWorktree: Boolean = true,
    val discardLosers: Boolean = true,
    val archiveLosers: Boolean = true,
)

@Serializable
data class DiscardComparisonInput(
    val comparisonId: String,
    val archiveTasks: Boolean = true,
)

@Serializable
data class AdoptComparisonResult(
    val comparison: Comparison,
    val warnings: List<String> = emptyList(),
)

@Serializable
data class GatewayNotification(
    val kind: String,
    val taskId: String,
    val message: String,
)
