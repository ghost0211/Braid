use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Stable adapter key, such as `agy` or `acp:<name>`.
pub type ProviderId = String;
/// Unique workspace identifier.
pub type WorkspaceId = String;
/// Unique task identifier.
pub type TaskId = String;
/// Unique turn identifier.
pub type TurnId = String;
/// Item identifier unique within a task.
pub type ItemId = String;
/// Identifier of an open terminal within Braid.
pub type TerminalId = String;
/// Unique multi-agent comparison identifier.
pub type ComparisonId = String;

/// Detected provider and its capabilities.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: ProviderId,
    pub display_name: String,
    pub status: ProviderStatus,
    pub version: Option<String>,
    pub executable: Option<String>,
    pub capabilities: ProviderCapabilities,
    pub status_detail: Option<String>, // 给用户看的修复指引
}

/// Current readiness of an agent adapter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProviderStatus {
    NotInstalled,
    NotLoggedIn,
    Ready,
    Error,
    Checking,
}

/// Outcome of checking the official release source for a provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderUpdateStatus {
    UpToDate,
    UpdateAvailable,
    Unsupported,
    Error,
}

/// Features advertised by a provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub load_session: bool, // 能否恢复历史会话
    pub set_model: bool,
    pub set_mode: bool,
    pub images: bool,
    pub slash_commands: bool,
    pub plan: bool,
    pub usage: bool,
}

/// A model offered by a provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    pub efforts: Vec<Effort>,
    pub is_default: bool,
}
/// An agent mode offered by a provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModeInfo {
    pub id: String,
    pub display_name: String,
    pub description: Option<String>,
}
/// Requested model reasoning effort.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Effort {
    Low,
    Medium,
    High,
    XHigh,
    Max,
}

/// A local or SSH project directory.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: WorkspaceId,
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub ssh_host_id: Option<String>,
    pub is_git: bool,
    pub default_provider: Option<ProviderId>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_approval_policy: Option<ApprovalPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_use_worktree: Option<bool>,
    /// Additional directories attached to this workspace on the same host (local or same SSH host).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub additional_paths: Vec<String>,
}

/// Persisted metadata for a task and its session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "TaskRecord")]
pub struct Task {
    pub id: TaskId,
    pub workspace_id: WorkspaceId,
    pub title: String,
    pub provider: ProviderId,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub status: TaskStatus,
    pub unread: bool, // 结束后用户未查看
    pub cwd: String,  // 实际运行目录（worktree 时不同于 workspace.path）
    pub worktree: Option<WorktreeInfo>,
    pub provider_session_id: Option<String>,
    pub diff_stats: DiffStats,
    pub pinned: bool,
    pub archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_event_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub parent: Option<TaskParent>,
}

/// How a task derives from an earlier task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum TaskParentKind {
    Handoff,
    Fork,
}

/// Source task and optional source turn for a handoff or fork.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskParent {
    pub task_id: TaskId,
    pub kind: TaskParentKind,
    pub turn_id: Option<TurnId>,
}

/// Task metadata and its latest persisted activity on the desktop IPC boundary.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "Task")]
pub struct TaskSnapshot {
    #[serde(flatten)]
    pub task: Task,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub last_activity: Option<String>,
}

/// Current state of a task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TaskStatus {
    Idle,
    Starting,
    Running,
    AwaitingApproval,
    Failed,
    Cancelled,
    Disconnected,
}
/// Policy used when an agent requests approval.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ApprovalPolicy {
    Ask,
    AutoEdit,
    FullAuto,
}
/// An isolated task worktree and its base revision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: String,
    pub base_branch: String,
    pub base_commit: String,
}
/// Aggregate file and line counts for a task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiffStats {
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
}
