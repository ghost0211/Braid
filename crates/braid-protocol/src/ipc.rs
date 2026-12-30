use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    ApprovalPolicy, ComparisonId, ContentBlock, Effort, FileChangeKind, ItemId, PermissionOption,
    ProviderId, ProviderInfo, ProviderUpdateStatus, QuestionItem, QuestionReplyMode, TaskId,
    TaskStatus, WorkspaceId,
};

/// Latest version check for a registered agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdateInfo {
    pub provider_id: ProviderId,
    pub status: ProviderUpdateStatus,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub can_auto_update: bool,
    pub error: Option<String>,
    pub checked_at: i64,
}

/// Result of an explicit CLI update and the subsequent provider probe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdateResult {
    pub provider: ProviderInfo,
    pub previous_version: Option<String>,
    pub new_version: Option<String>,
    pub updated: bool,
    pub output: Option<String>,
}

/// Destination for a local task file or directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileOpenTarget {
    Editor,
    Explorer,
}

/// Encoded image selected as a local prompt attachment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentImageData {
    pub name: String,
    pub mime_type: String,
    pub data_base64: String,
}

/// Provider quota usage at the time it was fetched.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub items: Vec<UsageItem>,
    pub fetched_at: i64,
}
/// Usage and reset information for one quota.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageItem {
    pub label: String,
    pub used_percent: Option<f32>,
    pub resets_at: Option<i64>,
    pub detail: Option<String>,
}

/// Parameters for creating and starting a task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub workspace_id: WorkspaceId,
    pub provider: ProviderId,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub use_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub initial_prompt: Vec<ContentBlock>,
}

/// Working directory strategy for the receiving task.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum HandoffWorktreeMode {
    #[default]
    Reuse,
    NewWorktree,
}

/// Structured handoff sections extracted from a task's history and working tree.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HandoffSections {
    /// Original task objective from the first turn prompt (or task title fallback).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub goal: Option<String>,
    /// Follow-up user requirements, corrections, and `TurnSteered` directives in chronological order.
    #[serde(default)]
    pub user_constraints: Vec<String>,
    /// Compact summaries of up to the latest 5 turns (user intent and assistant outcome).
    #[serde(default)]
    pub recent_turns: Vec<String>,
    /// Current plan checklist and completion progress.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub plan: Option<String>,
    /// Changed files and inline diff summary (subject to byte/line budget).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub diff: Option<String>,
    /// Result summary of the latest test, check, or lint tool execution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub latest_test_result: Option<String>,
    /// Unresolved issues such as unfinished plan entries, recent errors, or failed tools.
    #[serde(default)]
    pub open_issues: Vec<String>,
    /// Compact chronological inventory of tool executions (opt-in on the frontend).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tool_history: Option<String>,
}

/// Suggested title, editable context, and directory capabilities for a handoff.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPreview {
    pub title: String,
    pub summary: String,
    pub changed_files: Vec<String>,
    pub has_worktree: bool,
    pub can_create_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub sections: Option<HandoffSections>,
}

/// Parameters for starting a receiving task with the user's edited context.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTaskInput {
    pub source_task_id: TaskId,
    pub target_provider: ProviderId,
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[ts(optional = nullable)]
    pub mode: Option<String>,
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    #[serde(default)]
    #[ts(as = "Option<HandoffWorktreeMode>", optional)]
    pub worktree_mode: HandoffWorktreeMode,
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub handoff_prompt: String,
}

/// An approval waiting for a response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub task_id: TaskId,
    pub task_title: String,
    pub provider: ProviderId,
    pub request_id: String,
    pub title: String,
    pub detail: Option<String>,
    pub options: Vec<PermissionOption>,
    pub requested_at: i64,
}

/// An interactive questionnaire awaiting user response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PendingQuestion {
    pub task_id: TaskId,
    pub task_title: String,
    pub provider: ProviderId,
    pub request_id: String,
    pub item_id: Option<ItemId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub mode: QuestionReplyMode,
    pub questions: Vec<QuestionItem>,
    pub requested_at: i64,
}

/// Summary of Git state for the task's working directory.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changed: u32,
    pub untracked: u32,
    pub is_worktree: bool,
}

/// Local Git branches and current HEAD state for a workspace repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchList {
    pub current: Option<String>,
    pub detached_head: Option<String>,
    pub branches: Vec<String>,
    pub is_dirty: bool,
}

/// One file in a task or turn diff.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffSummary {
    pub path: String,
    pub change: FileChangeKind,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
}
/// Full diff and available text for one file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub unified: String,
    pub binary: bool,
}

/// Active BRAID_WORKTREE_DIR value or null. Never persisted as a preference.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SettingsEnvOverrides {
    pub worktree_root_override: Option<String>,
}

/// Application-wide user settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub theme: Theme,     // System | Dark | Light
    pub density: Density, // Compact | Comfortable
    pub font_size: u8,
    pub enter_to_send: bool,
    pub default_provider: Option<ProviderId>,
    pub default_approval_policy: ApprovalPolicy,
    pub max_concurrent_tasks: u32,
    pub idle_reclaim_minutes: u32,
    pub external_editor: Option<String>, // 如 "code" / "antigravity"
    pub raw_log_retention_days: u32,
    pub locale: String,
    #[serde(default)]
    pub onboarded: bool,
    #[serde(default = "default_close_to_tray")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub conversation_density: ConversationDensity,
    #[serde(default)]
    pub default_board_view: BoardViewMode,
    #[serde(default)]
    pub default_diff_mode: DiffViewMode,
    #[serde(default)]
    pub default_use_worktree: bool,
    #[serde(default)]
    pub default_merge_strategy: MergeStrategy,
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub default_effort: Option<Effort>,
    #[serde(default)]
    pub worktree_root: Option<String>,
    #[serde(default)]
    pub custom_shortcuts: std::collections::BTreeMap<String, String>,
}

const fn default_close_to_tray() -> bool {
    true
}

const fn default_auto_check_updates() -> bool {
    true
}

/// Appearance theme.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Theme {
    System,
    Dark,
    Light,
}
/// Interface spacing preference.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Density {
    Compact,
    Comfortable,
}

/// Controls default collapsing and verbosity of intermediate agent steps in conversation view.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ConversationDensity {
    /// Collapse consecutive thinking, tool, file-edit, and command steps into one summary row (default).
    #[default]
    Compact,
    /// Show each step as a single-line summary row with details collapsed until clicked.
    Balanced,
    /// Show every step individually and expand thinking, tool inputs, and command outputs by default.
    Detailed,
}

/// Default layout for the task board view.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BoardViewMode {
    #[default]
    Columns,
    Table,
}

/// Default rendering mode for file diffs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DiffViewMode {
    #[default]
    Unified,
    Split,
}

/// A matching task title or a text message in its transcript.
/// The sequence is null for titles and identifies the first event for messages.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub task_id: TaskId,
    pub task_title: String,
    pub seq: Option<u64>,
    pub snippet: String,
}

/// Filters applied when listing tasks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskFilter {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub provider: Option<ProviderId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub status: Option<TaskStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub archived: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub query: Option<String>,
}

/// Mutable task metadata. Omitted fields are left unchanged.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub pinned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub archived: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub unread: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub approval_policy: Option<ApprovalPolicy>,
}

/// Mutable workspace metadata. Omitted fields are left unchanged.
/// Setting double-optional fields to `Some(None)` (`null` in JSON) clears the workspace override.
#[derive(Debug, Clone, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_provider: Option<Option<ProviderId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_effort: Option<Option<Effort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_approval_policy: Option<Option<ApprovalPolicy>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default_use_worktree: Option<Option<bool>>,
    /// Replaces attached additional directories when present (`[]` clears all; omitted/null leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub additional_paths: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePatchWire {
    #[serde(default)]
    name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    default_provider: Option<Option<ProviderId>>,
    #[serde(default)]
    pinned: Option<bool>,
    #[serde(default)]
    archived: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    default_model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    default_effort: Option<Option<Effort>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    default_approval_policy: Option<Option<ApprovalPolicy>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    default_use_worktree: Option<Option<bool>>,
    #[serde(default)]
    additional_paths: Option<Vec<String>>,
}

impl<'de> Deserialize<'de> for WorkspacePatch {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = WorkspacePatchWire::deserialize(deserializer)?;
        Ok(Self {
            name: wire.name,
            default_provider: wire.default_provider,
            pinned: wire.pinned,
            archived: wire.archived,
            default_model: wire.default_model,
            default_effort: wire.default_effort,
            default_approval_policy: wire.default_approval_policy,
            default_use_worktree: wire.default_use_worktree,
            additional_paths: wire.additional_paths,
        })
    }
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// External application that can open a workspace.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WorkspaceOpenTarget {
    Editor,
    Explorer,
    Terminal,
}

/// Trust scope under which a file was resolved for read-only preview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileReadScope {
    /// File inside the current task's working directory.
    Workspace,
    /// Approved agent artifact or uploaded attachment directory.
    Artifact,
    /// File inside another registered Braid workspace (same host for SSH).
    OtherWorkspace,
    /// Out-of-workspace non-sensitive file explicitly referenced in the task transcript.
    TranscriptExternal,
    /// Out-of-workspace non-sensitive file explicitly authorized by desktop user click.
    ExplicitExternal,
}

/// Read-only preview of a task file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileReadResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
    pub binary: bool,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub data_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub scope: Option<FileReadScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_name: Option<String>,
}

/// Strategy for merging a task worktree.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum MergeStrategy {
    #[default]
    NoFf,
    Squash,
}

/// Summary returned after pruning orphaned worktrees and stale Git worktree metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePruneResult {
    pub removed_worktrees: u32,
    pub pruned_repos: u32,
    pub errors: Vec<String>,
}

/// Notification shown by the frontend.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub kind: String,
    pub task_id: TaskId,
    pub message: String,
}

/// Process execution mode persisted under `provider_configs.config_json.processMode`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProviderProcessMode {
    #[default]
    Shared,
    PerTask,
}

/// Key-value environment override persisted in `provider_configs.config_json.env`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEnvEntry {
    pub key: String,
    pub value: String,
}

/// Per-provider availability, launch, and process pooling settings stored in `provider_configs.config_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    #[serde(default)]
    pub process_mode: ProviderProcessMode,
    #[serde(default)]
    pub executable: Option<String>,
    #[serde(default)]
    pub extra_args: Vec<String>,
    #[serde(default)]
    pub env: Vec<ProviderEnvEntry>,
    #[serde(default = "default_provider_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub disabled_models: Vec<String>,
    /// Active third-party endpoint profile ID (`None` uses official account / CLI defaults).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub active_endpoint_id: Option<String>,
    /// Saved third-party model / compatible gateway profiles (non-secret metadata only).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<crate::ProviderEndpointProfile>>", optional)]
    pub endpoints: Vec<crate::ProviderEndpointProfile>,
}

const fn default_provider_enabled() -> bool {
    true
}

impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            process_mode: ProviderProcessMode::default(),
            executable: None,
            extra_args: Vec::new(),
            env: Vec::new(),
            enabled: default_provider_enabled(),
            disabled_models: Vec::new(),
            active_endpoint_id: None,
            endpoints: Vec::new(),
        }
    }
}

/// Local filesystem directories used by Braid for storage and logs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsPaths {
    pub data_dir: String,
    pub logs_dir: String,
    pub raw_logs_dir: String,
}

/// Directory target that can be opened in the system file manager.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DiagnosticsDirTarget {
    Data,
    Logs,
}

/// Connection settings for a host reachable through the local OpenSSH client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SshHostConfig {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub user: Option<String>,
    pub identity_file: Option<String>,
    #[serde(default)]
    pub extra_ssh_args: Vec<String>,
    pub default_remote_root: Option<String>,
    pub agy_command: Option<String>,
    pub codex_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub opencode_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub pi_command: Option<String>,
    #[serde(default = "ssh_host_enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub claude_command: Option<String>,
}

fn ssh_host_enabled() -> bool {
    true
}

/// Results from a non-interactive remote environment check.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SshTestResult {
    pub reachable: bool,
    pub os: Option<String>,
    pub remote_home: Option<String>,
    pub git_version: Option<String>,
    pub agy_version: Option<String>,
    pub codex_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub opencode_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub pi_version: Option<String>,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub claude_version: Option<String>,
}

/// Lightweight summary of a single user turn for rendering the full conversation timeline rail
/// even when only the latest tail events are hydrated (contract v1.56).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskTurnSummary {
    /// Sequence number of the `TurnStarted` event that opened this turn.
    pub seq: u64,
    /// Stable turn identifier matching `TranscriptUserItem.id` (`user:<turnId>`).
    pub turn_id: crate::TurnId,
    /// Millisecond timestamp of the `TurnStarted` event.
    pub ts: i64,
    /// Trimmed single-line user prompt / file-ref preview (base64 image payloads omitted).
    pub preview: String,
    /// True when the prompt includes at least one inline image attachment.
    #[serde(default)]
    pub has_image: bool,
}

/// One tail page of persisted task events in ascending sequence order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskEventsTailPage {
    /// Loaded events ordered by ascending `seq`.
    pub events: Vec<crate::TaskEventEnvelope>,
    /// Whether older events exist before the first event in this page.
    pub has_more: bool,
    /// Earliest sequence in this page, or `null` when `events` is empty.
    pub earliest_seq: Option<u64>,
    /// Complete chronological user-turn summaries for the task, populated on the initial
    /// tail fetch (`before_seq == None`) so the timeline rail displays every historical turn
    /// immediately without hydrating older events (contract v1.56).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub turn_summaries: Option<Vec<TaskTurnSummary>>,
}

/// An entry in a remote directory.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

/// Metadata for a session saved by a local provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSessionInfo {
    pub provider: ProviderId,
    pub provider_session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub updated_at: Option<i64>,
    pub model: Option<String>,
    pub already_imported_task_id: Option<TaskId>,
    pub matched_workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub source: Option<String>,
}

/// Selects a provider session and its target workspace in Braid.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImportExternalSessionInput {
    pub provider: ProviderId,
    pub provider_session_id: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub auto_add_workspace: bool,
}

/// Recurrence cadence for a scheduled task.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ScheduleRepeatKind {
    #[default]
    Daily,
    Weekdays,
    Weekly,
    Hourly,
    IntervalMinutes,
    Once,
}

/// Desktop notification policy for scheduled task runs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ScheduleNotifyMode {
    All,
    #[default]
    Important,
    Silent,
}

/// Persisted scheduled task definition and scheduling metadata.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub workspace_id: Option<WorkspaceId>,
    pub provider: Option<ProviderId>,
    pub model: Option<String>,
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub repeat_kind: ScheduleRepeatKind,
    pub time_of_day: String,
    pub days_of_week: Vec<u8>,
    pub interval_minutes: Option<u32>,
    pub run_at: Option<i64>,
    pub timezone_offset_minutes: i32,
    pub enabled: bool,
    pub notify_mode: ScheduleNotifyMode,
    pub new_chat_each_run: bool,
    pub last_task_id: Option<TaskId>,
    pub last_run_at: Option<i64>,
    pub last_run_status: Option<String>,
    pub next_run_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One execution history record for a scheduled task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskRun {
    pub id: String,
    pub schedule_id: String,
    pub task_id: Option<TaskId>,
    pub triggered_by: String,
    pub status: String,
    pub error: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

/// Parameters for creating a new scheduled task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateScheduleInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub provider: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub approval_policy: Option<ApprovalPolicy>,
    pub repeat_kind: ScheduleRepeatKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub time_of_day: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub days_of_week: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub interval_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub run_at: Option<i64>,
    #[serde(default)]
    pub timezone_offset_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub notify_mode: Option<ScheduleNotifyMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub new_chat_each_run: Option<bool>,
}

/// Partial update for a scheduled task. Omitted fields remain unchanged;
/// nullable optional fields set to `null` (`Some(None)`) clear the stored value.
#[derive(Debug, Clone, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSchedulePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace_id: Option<Option<WorkspaceId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider: Option<Option<ProviderId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Option<Effort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub approval_policy: Option<ApprovalPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub repeat_kind: Option<ScheduleRepeatKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub time_of_day: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub days_of_week: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub interval_minutes: Option<Option<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub run_at: Option<Option<i64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub timezone_offset_minutes: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub notify_mode: Option<ScheduleNotifyMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub new_chat_each_run: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateSchedulePatchWire {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    workspace_id: Option<Option<WorkspaceId>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    provider: Option<Option<ProviderId>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    effort: Option<Option<Effort>>,
    #[serde(default)]
    approval_policy: Option<ApprovalPolicy>,
    #[serde(default)]
    repeat_kind: Option<ScheduleRepeatKind>,
    #[serde(default)]
    time_of_day: Option<String>,
    #[serde(default)]
    days_of_week: Option<Vec<u8>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    interval_minutes: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    run_at: Option<Option<i64>>,
    #[serde(default)]
    timezone_offset_minutes: Option<i32>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    notify_mode: Option<ScheduleNotifyMode>,
    #[serde(default)]
    new_chat_each_run: Option<bool>,
}

impl<'de> Deserialize<'de> for UpdateSchedulePatch {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = UpdateSchedulePatchWire::deserialize(deserializer)?;
        Ok(Self {
            title: wire.title,
            prompt: wire.prompt,
            workspace_id: wire.workspace_id,
            provider: wire.provider,
            model: wire.model,
            effort: wire.effort,
            approval_policy: wire.approval_policy,
            repeat_kind: wire.repeat_kind,
            time_of_day: wire.time_of_day,
            days_of_week: wire.days_of_week,
            interval_minutes: wire.interval_minutes,
            run_at: wire.run_at,
            timezone_offset_minutes: wire.timezone_offset_minutes,
            enabled: wire.enabled,
            notify_mode: wire.notify_mode,
            new_chat_each_run: wire.new_chat_each_run,
        })
    }
}

/// Replaces the `TurnStarted` at `target_seq` with a new prompt. `revert_files`
/// also restores the target turn's Git baseline when available.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EditAndResendInput {
    pub task_id: TaskId,
    pub target_seq: u64,
    pub content: Vec<ContentBlock>,
    #[serde(default)]
    pub revert_files: bool,
}

const fn default_true() -> bool {
    true
}

/// Lifecycle state of a multi-agent comparison.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ComparisonStatus {
    #[default]
    Active,
    Adopted,
    Discarded,
}

/// One candidate slot linked to a task inside a multi-agent comparison.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ComparisonEntry {
    pub task_id: TaskId,
    pub position: u32,
    pub label: String,
}

/// Persisted multi-agent comparison grouping 2..=4 candidate tasks launched from the same prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    pub id: ComparisonId,
    pub workspace_id: WorkspaceId,
    pub title: String,
    pub prompt_preview: String,
    pub base_branch: Option<String>,
    pub use_worktree: bool,
    pub status: ComparisonStatus,
    pub winner_task_id: Option<TaskId>,
    pub entries: Vec<ComparisonEntry>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Candidate agent specification inside [`CreateComparisonInput`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompareCandidateInput {
    pub provider: ProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub label: Option<String>,
}

/// Parameters for creating and launching a multi-agent comparison.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateComparisonInput {
    pub workspace_id: WorkspaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub approval_policy: ApprovalPolicy,
    pub use_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    pub initial_prompt: Vec<ContentBlock>,
    pub candidates: Vec<CompareCandidateInput>,
}

/// Parameters for adopting one candidate task as the comparison winner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AdoptComparisonInput {
    pub comparison_id: ComparisonId,
    pub winner_task_id: TaskId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub merge_strategy: Option<MergeStrategy>,
    #[serde(default = "default_true")]
    pub cleanup_winner_worktree: bool,
    #[serde(default = "default_true")]
    pub discard_losers: bool,
    #[serde(default = "default_true")]
    pub archive_losers: bool,
}

/// Outcome of adopting a winner or discarding all candidates in a comparison.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AdoptComparisonResult {
    pub comparison: Comparison,
    pub warnings: Vec<String>,
}

/// Parameters for discarding all candidates of an active comparison.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiscardComparisonInput {
    pub comparison_id: ComparisonId,
    #[serde(default = "default_true")]
    pub archive_tasks: bool,
}

#[cfg(test)]
mod compare_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn comparison_roundtrips_camel_case_wire_format() {
        let comparison = Comparison {
            id: "cmp-1".into(),
            workspace_id: "ws-1".into(),
            title: "优化缓存策略".into(),
            prompt_preview: "请分别给出两种并发安全的缓存失效实现".into(),
            base_branch: Some("main".into()),
            use_worktree: true,
            status: ComparisonStatus::Active,
            winner_task_id: None,
            entries: vec![
                ComparisonEntry {
                    task_id: "task-1".into(),
                    position: 0,
                    label: "Antigravity (agy)".into(),
                },
                ComparisonEntry {
                    task_id: "task-2".into(),
                    position: 1,
                    label: "Codex".into(),
                },
            ],
            created_at: 1_730_000_000_000,
            updated_at: 1_730_000_001_000,
        };

        let value = serde_json::to_value(&comparison).unwrap();
        assert_eq!(value["workspaceId"], "ws-1");
        assert_eq!(
            value["promptPreview"],
            "请分别给出两种并发安全的缓存失效实现"
        );
        assert_eq!(value["baseBranch"], "main");
        assert_eq!(value["useWorktree"], true);
        assert_eq!(value["status"], "active");
        assert_eq!(value["winnerTaskId"], serde_json::Value::Null);
        assert_eq!(value["entries"][0]["taskId"], "task-1");

        let decoded: Comparison = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, comparison);

        let adopted = AdoptComparisonResult {
            comparison: Comparison {
                status: ComparisonStatus::Adopted,
                winner_task_id: Some("task-2".into()),
                ..comparison
            },
            warnings: vec!["清理落选 worktree 时跳过已删除目录".into()],
        };
        let encoded = serde_json::to_string(&adopted).unwrap();
        let roundtripped: AdoptComparisonResult = serde_json::from_str(&encoded).unwrap();
        assert_eq!(roundtripped, adopted);
    }

    #[test]
    fn create_adopt_and_discard_inputs_respect_defaults_and_optional_fields() {
        let create_wire = json!({
            "workspaceId": "ws-1",
            "approvalPolicy": "ask",
            "useWorktree": true,
            "initialPrompt": [{"text": {"text": "重构调度器"}}],
            "candidates": [
                {"provider": "agy", "model": "gemini-4-neon", "effort": "high"},
                {"provider": "codex"}
            ]
        });
        let create_input: CreateComparisonInput = serde_json::from_value(create_wire).unwrap();
        assert_eq!(create_input.title, None);
        assert_eq!(create_input.base_branch, None);
        assert_eq!(create_input.candidates.len(), 2);
        assert_eq!(create_input.candidates[0].effort, Some(Effort::High));
        assert_eq!(create_input.candidates[1].model, None);
        assert_eq!(
            serde_json::from_value::<CreateComparisonInput>(
                serde_json::to_value(&create_input).unwrap()
            )
            .unwrap(),
            create_input
        );

        let adopt_minimal = json!({
            "comparisonId": "cmp-1",
            "winnerTaskId": "task-1"
        });
        let adopt: AdoptComparisonInput = serde_json::from_value(adopt_minimal).unwrap();
        assert_eq!(adopt.merge_strategy, None);
        assert!(adopt.cleanup_winner_worktree);
        assert!(adopt.discard_losers);
        assert!(adopt.archive_losers);

        let adopt_custom = AdoptComparisonInput {
            comparison_id: "cmp-1".into(),
            winner_task_id: "task-2".into(),
            merge_strategy: Some(MergeStrategy::Squash),
            cleanup_winner_worktree: false,
            discard_losers: false,
            archive_losers: true,
        };
        assert_eq!(
            serde_json::from_value::<AdoptComparisonInput>(
                serde_json::to_value(&adopt_custom).unwrap()
            )
            .unwrap(),
            adopt_custom
        );

        let discard_minimal = json!({
            "comparisonId": "cmp-1"
        });
        let discard: DiscardComparisonInput = serde_json::from_value(discard_minimal).unwrap();
        assert!(discard.archive_tasks);
    }

    #[test]
    fn settings_env_overrides_use_nullable_camel_case_without_changing_settings() {
        for worktree_root_override in [None, Some("D:/工作 树".to_owned())] {
            let wire = json!({"worktreeRootOverride":worktree_root_override});
            let overrides = SettingsEnvOverrides {
                worktree_root_override,
            };
            assert_eq!(serde_json::to_value(&overrides).unwrap(), wire);
            assert_eq!(
                serde_json::from_value::<SettingsEnvOverrides>(wire).unwrap(),
                overrides
            );
        }
    }

    #[test]
    fn v118_workspace_patch_and_settings_backward_compatible_roundtrip() {
        // Legacy Workspace JSON missing the 4 new default fields deserializes cleanly.
        let legacy_ws_json = json!({
            "id": "ws-1",
            "name": "Braid",
            "path": "D:/proj/Braid",
            "isGit": true,
            "defaultProvider": "agy",
            "pinned": false,
            "archived": false,
            "createdAt": 100
        });
        let legacy_ws: crate::Workspace = serde_json::from_value(legacy_ws_json.clone()).unwrap();
        assert_eq!(legacy_ws.default_model, None);
        assert_eq!(legacy_ws.default_effort, None);
        assert_eq!(legacy_ws.default_approval_policy, None);
        assert_eq!(legacy_ws.default_use_worktree, None);
        assert!(legacy_ws.additional_paths.is_empty());
        // None / empty optional fields are omitted when serialized.
        assert_eq!(serde_json::to_value(&legacy_ws).unwrap(), legacy_ws_json);

        // Populated Workspace fields round-trip in camelCase.
        let configured_ws = crate::Workspace {
            default_model: Some("gemini-4-neon".into()),
            default_effort: Some(Effort::High),
            default_approval_policy: Some(ApprovalPolicy::AutoEdit),
            default_use_worktree: Some(true),
            additional_paths: vec!["/work/shared-lib".into(), "/work/docs".into()],
            ..legacy_ws
        };
        let ws_wire = serde_json::to_value(&configured_ws).unwrap();
        assert_eq!(ws_wire["defaultModel"], "gemini-4-neon");
        assert_eq!(ws_wire["defaultEffort"], "high");
        assert_eq!(ws_wire["defaultApprovalPolicy"], "autoEdit");
        assert_eq!(ws_wire["defaultUseWorktree"], true);
        assert_eq!(
            ws_wire["additionalPaths"],
            json!(["/work/shared-lib", "/work/docs"])
        );
        assert_eq!(
            serde_json::from_value::<crate::Workspace>(ws_wire).unwrap(),
            configured_ws
        );

        // WorkspacePatch distinguishes absent, empty (clear), and set values for additionalPaths too.
        let absent: WorkspacePatch = serde_json::from_value(json!({})).unwrap();
        assert_eq!(absent.default_model, None);
        assert_eq!(absent.default_effort, None);
        assert_eq!(absent.default_approval_policy, None);
        assert_eq!(absent.default_use_worktree, None);
        assert_eq!(absent.additional_paths, None);

        let cleared_additional: WorkspacePatch =
            serde_json::from_value(json!({ "additionalPaths": [] })).unwrap();
        assert_eq!(cleared_additional.additional_paths, Some(vec![]));
        assert_eq!(
            serde_json::to_value(&cleared_additional).unwrap(),
            json!({ "additionalPaths": [] })
        );

        let set_additional: WorkspacePatch =
            serde_json::from_value(json!({ "additionalPaths": ["/a", "/b"] })).unwrap();
        assert_eq!(
            set_additional.additional_paths,
            Some(vec!["/a".to_owned(), "/b".to_owned()])
        );

        let cleared: WorkspacePatch = serde_json::from_value(json!({
            "defaultModel": null,
            "defaultEffort": null,
            "defaultApprovalPolicy": null,
            "defaultUseWorktree": null
        }))
        .unwrap();
        assert_eq!(cleared.default_model, Some(None));
        assert_eq!(cleared.default_effort, Some(None));
        assert_eq!(cleared.default_approval_policy, Some(None));
        assert_eq!(cleared.default_use_worktree, Some(None));
        assert_eq!(
            serde_json::to_value(&cleared).unwrap(),
            json!({
                "defaultModel": null,
                "defaultEffort": null,
                "defaultApprovalPolicy": null,
                "defaultUseWorktree": null
            })
        );

        let set_patch: WorkspacePatch = serde_json::from_value(json!({
            "defaultModel": "gpt-5.3-codex",
            "defaultEffort": "xHigh",
            "defaultApprovalPolicy": "fullAuto",
            "defaultUseWorktree": false
        }))
        .unwrap();
        assert_eq!(set_patch.default_model, Some(Some("gpt-5.3-codex".into())));
        assert_eq!(set_patch.default_effort, Some(Some(Effort::XHigh)));
        assert_eq!(
            set_patch.default_approval_policy,
            Some(Some(ApprovalPolicy::FullAuto))
        );
        assert_eq!(set_patch.default_use_worktree, Some(Some(false)));

        // Legacy Settings JSON missing worktreeRoot & customShortcuts deserializes with defaults.
        let legacy_settings_json = json!({
            "theme": "dark",
            "density": "compact",
            "fontSize": 13,
            "enterToSend": true,
            "defaultProvider": "agy",
            "defaultApprovalPolicy": "ask",
            "maxConcurrentTasks": 4,
            "idleReclaimMinutes": 30,
            "externalEditor": null,
            "rawLogRetentionDays": 0,
            "locale": "zh-CN",
            "onboarded": true
        });
        let mut settings: Settings = serde_json::from_value(legacy_settings_json).unwrap();
        assert_eq!(settings.worktree_root, None);
        assert!(settings.custom_shortcuts.is_empty());

        settings.worktree_root = Some("D:\\worktrees\\braid".into());
        settings
            .custom_shortcuts
            .insert("shell.palette".into(), "Ctrl+Shift+P".into());
        let settings_wire = serde_json::to_value(&settings).unwrap();
        assert_eq!(settings_wire["worktreeRoot"], "D:\\worktrees\\braid");
        assert_eq!(
            settings_wire["customShortcuts"]["shell.palette"],
            "Ctrl+Shift+P"
        );
        assert_eq!(
            serde_json::from_value::<Settings>(settings_wire).unwrap(),
            settings
        );
    }
}

/// User-configured ACP-compatible CLI registered as `acp:<id>` (local) or
/// `ssh:<sshHostId>:acp:<id>` (remote).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpProviderConfig {
    pub id: String,
    pub display_name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Vec<ProviderEnvEntry>,
    #[serde(default)]
    pub process_mode: ProviderProcessMode,
    #[serde(default = "default_provider_enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub ssh_host_id: Option<String>,
}

#[cfg(test)]
mod custom_acp_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn custom_acp_defaults_and_round_trip() {
        let mut config: CustomAcpProviderConfig = serde_json::from_value(json!({
            "id": "local", "displayName": "Local Agent", "command": "agent"
        }))
        .unwrap();
        assert!(config.enabled);
        assert_eq!(config.process_mode, ProviderProcessMode::Shared);
        assert!(config.args.is_empty());
        assert!(config.env.is_empty());
        config.enabled = false;
        config.process_mode = ProviderProcessMode::PerTask;
        config.args.push("acp".into());
        let wire = serde_json::to_value(&config).unwrap();
        assert_eq!(wire["displayName"], "Local Agent");
        assert_eq!(
            serde_json::from_value::<CustomAcpProviderConfig>(wire).unwrap(),
            config
        );
    }
}

/// Billing cycle granularity for a user-configured AI coding subscription.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SubscriptionBillingCycle {
    #[default]
    Monthly,
    Quarterly,
    Yearly,
    Weekly,
    CustomDays,
    /// Short fixed-hour quota window such as 5h or 24h (v1.26).
    CustomHours,
}

const fn default_cycle_anchor_day() -> u32 {
    1
}

fn default_subscription_currency() -> String {
    "USD".into()
}

/// User-defined subscription plan tracked for billing-cycle usage and quota cycles.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageSubscription {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub providers: Vec<String>,
    #[serde(default = "default_true")]
    pub include_remote: bool,
    #[serde(default)]
    pub model_patterns: Vec<String>,
    #[serde(default)]
    pub billing_cycle: SubscriptionBillingCycle,
    #[serde(default = "default_cycle_anchor_day")]
    pub cycle_anchor_day: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_cycle_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub cycle_anchor_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub fee_amount: Option<f64>,
    #[serde(default = "default_subscription_currency")]
    pub currency: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub token_quota: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub turn_quota: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub manual_used_percent: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub manual_used_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub manual_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub manual_updated_at: Option<i64>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Optional account identifier such as `chatgpt1` (v1.26).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub account_label: Option<String>,
    /// Optional short cycle badge such as `5h`, `周`, `月` (v1.26).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub cycle_short_label: Option<String>,
    /// Hours per cycle when `billing_cycle == CustomHours` (v1.26).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_cycle_hours: Option<u32>,
}

/// Filter parameters for generating a [`UsageAnalyticsReport`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub from_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub to_ms: Option<i64>,
    #[serde(default)]
    pub tz_offset_minutes: i32,
    #[serde(default = "default_true")]
    pub include_external_logs: bool,
    #[serde(default = "default_true")]
    pub merge_remote_providers: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub provider_filter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_id: Option<WorkspaceId>,
}

/// Aggregated token, turn, task, active-day, and duration counters.
///
/// Follows Braid's canonical convention where `input_tokens` includes `cached_tokens`
/// and `total_tokens = input_tokens + output_tokens`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
    pub turn_count: u64,
    pub task_count: u64,
    pub active_days: u32,
    pub total_duration_ms: u64,
}

/// Provenance breakdown showing turns, sessions, and deduplication counts per data source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageSourceSummary {
    pub source: String,
    pub turn_count: u64,
    pub session_count: u64,
    pub total_tokens: u64,
    pub deduplicated_sessions: u64,
}

/// Aggregated usage totals for a single provider (merged or raw).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageProviderBreakdown {
    pub provider: String,
    pub totals: UsageTotals,
    pub models: Vec<String>,
}

/// Aggregated usage totals for a single `(provider, model)` pair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageModelBreakdown {
    pub model: String,
    pub provider: String,
    pub totals: UsageTotals,
}

/// Aggregated usage totals for a single workspace/project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageWorkspaceBreakdown {
    pub workspace_id: WorkspaceId,
    pub workspace_name: String,
    pub totals: UsageTotals,
}

/// Daily token and turn totals in the caller's local calendar timezone (`YYYY-MM-DD`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageDailyPoint {
    pub date: String,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
    pub turn_count: u64,
    pub by_provider: std::collections::BTreeMap<String, u64>,
}

/// Usage summary computed against one subscription's own billing-cycle window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionUsageSummary {
    pub subscription: UsageSubscription,
    pub cycle_start_ms: i64,
    pub cycle_end_ms: i64,
    pub cycle_start_date: String,
    pub cycle_end_date: String,
    pub auto_totals: UsageTotals,
    pub effective_total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub quota_used_percent: Option<f32>,
    pub matched_models: Vec<String>,
}

/// Complete usage analytics and subscription billing-cycle report returned by `usage_analytics`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsReport {
    pub generated_at: i64,
    pub from_ms: i64,
    pub to_ms: i64,
    pub tz_offset_minutes: i32,
    pub include_external_logs: bool,
    pub merge_remote_providers: bool,
    pub totals: UsageTotals,
    pub by_provider: Vec<UsageProviderBreakdown>,
    pub by_model: Vec<UsageModelBreakdown>,
    pub by_workspace: Vec<UsageWorkspaceBreakdown>,
    pub daily: Vec<UsageDailyPoint>,
    pub subscriptions: Vec<SubscriptionUsageSummary>,
    pub sources: Vec<UsageSourceSummary>,
}

const fn default_gateway_port() -> u16 {
    7433
}

/// Network interface binding strategy for the embedded remote control gateway (v1.25).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GatewayBindMode {
    #[default]
    Tailscale,
    Loopback,
    Custom,
}

/// Client platform reported by a paired remote device (v1.25).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GatewayDevicePlatform {
    Android,
    Ios,
    Desktop,
    Other,
}

/// Persisted user configuration for the embedded remote control gateway (v1.25).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGatewayConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub bind_mode: GatewayBindMode,
    #[serde(default)]
    pub custom_bind_ip: Option<String>,
    #[serde(default = "default_gateway_port")]
    pub port: u16,
    #[serde(default)]
    pub host_name: Option<String>,
    #[serde(default)]
    pub allow_lan: bool,
}

impl Default for RemoteGatewayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_mode: GatewayBindMode::Tailscale,
            custom_bind_ip: None,
            port: default_gateway_port(),
            host_name: None,
            allow_lan: false,
        }
    }
}

/// Local orchestration state (v1.29). Credentials never cross IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LocalMcpStatus {
    pub enabled: bool,
    pub running: bool,
    pub base_url: Option<String>,
    pub cli_path: String,
}

/// Live runtime status snapshot for the embedded remote control gateway (v1.25).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGatewayStatus {
    pub running: bool,
    pub enabled: bool,
    pub bind_mode: GatewayBindMode,
    pub listen_addr: Option<String>,
    pub base_url: Option<String>,
    pub tailscale_ip: Option<String>,
    pub fallback_to_loopback: bool,
    pub fallback_reason: Option<String>,
    pub host_name: String,
    pub paired_device_count: u32,
    pub active_ws_connections: u32,
}

/// Short-lived one-time pairing ticket with a self-contained ISO/IEC 18004 QR SVG (v1.25).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGatewayPairingTicket {
    pub pairing_id: String,
    pub code: String,
    pub uri: String,
    pub qr_svg: String,
    pub expires_at: i64,
}

impl std::fmt::Debug for RemoteGatewayPairingTicket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteGatewayPairingTicket")
            .field("pairing_id", &self.pairing_id)
            .field("code", &"<redacted>")
            .field("uri", &"<redacted>")
            .field("qr_svg", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Safe public metadata of a paired remote device (never exposes `tokenHash`) (v1.25; `online` added in v1.27).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteGatewayDevice {
    pub id: String,
    pub name: String,
    pub platform: GatewayDevicePlatform,
    #[serde(default)]
    pub app_version: Option<String>,
    pub created_at: i64,
    pub last_seen_at: i64,
    #[serde(default)]
    pub revoked_at: Option<i64>,
    #[serde(default)]
    pub online: bool,
}

#[cfg(test)]
mod usage_analytics_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn usage_subscription_and_query_respect_defaults_and_camel_case_wire() {
        let sub: UsageSubscription = serde_json::from_value(json!({
            "id": "sub-1",
            "name": "ChatGPT Plus"
        }))
        .unwrap();
        assert!(sub.include_remote);
        assert!(sub.enabled);
        assert_eq!(sub.billing_cycle, SubscriptionBillingCycle::Monthly);
        assert_eq!(sub.cycle_anchor_day, 1);
        assert_eq!(sub.currency, "USD");
        assert!(sub.providers.is_empty());
        assert!(sub.model_patterns.is_empty());

        let wire = serde_json::to_value(&sub).unwrap();
        assert_eq!(wire["includeRemote"], true);
        assert_eq!(wire["billingCycle"], "monthly");
        assert_eq!(wire["cycleAnchorDay"], 1);
        assert_eq!(wire["currency"], "USD");
        assert!(wire.get("feeAmount").is_none());
        assert_eq!(
            serde_json::from_value::<UsageSubscription>(wire).unwrap(),
            sub
        );

        let query: UsageAnalyticsQuery = serde_json::from_value(json!({})).unwrap();
        assert_eq!(query.tz_offset_minutes, 0);
        assert!(query.include_external_logs);
        assert!(query.merge_remote_providers);
        assert_eq!(query.from_ms, None);
        assert_eq!(query.to_ms, None);
    }
}

/// Lifecycle / close reason of a tracked subscription quota cycle record (v1.26).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum UsageCycleStatus {
    /// The cycle is still running and shown in the "current" table.
    #[default]
    Active,
    /// Closed because the quota window rolled over naturally.
    NaturalRefresh,
    /// Closed because the quota was reset before the window ended.
    EarlyReset,
    /// Closed because the subscription ended.
    SubscriptionEnded,
    /// Manually archived or back-filled by the user.
    Manual,
}

/// One quota-cycle usage snapshot (current or archived) for a subscription/account (v1.26).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageCycleRecord {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub subscription_id: Option<String>,
    pub provider_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub account_label: Option<String>,
    pub cycle_label: String,
    pub period_start_ms: i64,
    pub period_end_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub used_percent: Option<f32>,
    #[serde(default)]
    pub tokens_total: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tokens_effective: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tokens_input: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tokens_cached: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tokens_output: Option<u64>,
    #[serde(default)]
    pub status: UsageCycleStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub ended_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub note: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

/// Query for estimating local deduplicated tokens inside a custom cycle window (v1.26).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageCycleTokenEstimateQuery {
    pub subscription_id: String,
    pub from_ms: i64,
    pub to_ms: i64,
    #[serde(default = "default_true")]
    pub include_external_logs: bool,
    /// Optional target quota window length in hours (e.g. `5`, `168`) used when matching
    /// multi-window historical quota snapshots (v1.33).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub window_hours: Option<u32>,
}

/// Last locally persisted official quota percentage observed inside a cycle window (v1.33).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageCycleObservedQuota {
    pub used_percent: f32,
    pub observed_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub resets_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub label: Option<String>,
    pub source: String,
}

#[cfg(test)]
mod usage_cycle_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_subscription_json_without_v126_fields_still_deserializes() {
        let sub: UsageSubscription = serde_json::from_value(json!({
            "id": "sub-1",
            "name": "ChatGPT Plus",
            "billingCycle": "customDays",
            "customCycleDays": 7,
            "feeAmount": 20.0,
            "currency": "USD",
            "manualUsedPercent": 12.5
        }))
        .unwrap();
        assert_eq!(sub.account_label, None);
        assert_eq!(sub.cycle_short_label, None);
        assert_eq!(sub.custom_cycle_hours, None);
        assert_eq!(sub.fee_amount, Some(20.0));
        let wire = serde_json::to_value(&sub).unwrap();
        assert!(wire.get("accountLabel").is_none());
        assert!(wire.get("customCycleHours").is_none());

        let hours: UsageSubscription = serde_json::from_value(json!({
            "id": "s2",
            "name": "Codex",
            "billingCycle": "customHours",
            "customCycleHours": 5,
            "accountLabel": "chatgpt1",
            "cycleShortLabel": "5h"
        }))
        .unwrap();
        assert_eq!(hours.billing_cycle, SubscriptionBillingCycle::CustomHours);
        assert_eq!(hours.custom_cycle_hours, Some(5));
        let wire = serde_json::to_value(&hours).unwrap();
        assert_eq!(wire["billingCycle"], "customHours");
        assert_eq!(wire["accountLabel"], "chatgpt1");
        assert_eq!(
            serde_json::from_value::<UsageSubscription>(wire).unwrap(),
            hours
        );
    }

    #[test]
    fn usage_cycle_record_defaults_and_roundtrip() {
        let rec: UsageCycleRecord = serde_json::from_value(json!({
            "id": "c1",
            "providerLabel": "Codex",
            "cycleLabel": "5h",
            "periodStartMs": 1_000,
            "periodEndMs": 2_000
        }))
        .unwrap();
        assert_eq!(rec.status, UsageCycleStatus::Active);
        assert_eq!(rec.tokens_total, 0);
        assert_eq!(rec.used_percent, None);
        assert_eq!(rec.created_at, 0);

        let full = UsageCycleRecord {
            used_percent: Some(95.0),
            tokens_total: 27_879_525,
            tokens_effective: Some(7_718_117),
            status: UsageCycleStatus::EarlyReset,
            ended_at_ms: Some(1_500),
            ..rec
        };
        let wire = serde_json::to_value(&full).unwrap();
        assert_eq!(wire["status"], "earlyReset");
        assert_eq!(wire["tokensTotal"], 27_879_525);
        assert_eq!(wire["usedPercent"], 95.0);
        assert_eq!(
            serde_json::from_value::<UsageCycleRecord>(wire).unwrap(),
            full
        );
        for (status, name) in [
            (UsageCycleStatus::Active, "active"),
            (UsageCycleStatus::NaturalRefresh, "naturalRefresh"),
            (UsageCycleStatus::SubscriptionEnded, "subscriptionEnded"),
            (UsageCycleStatus::Manual, "manual"),
        ] {
            assert_eq!(serde_json::to_value(status).unwrap(), json!(name));
        }
    }

    #[test]
    fn usage_cycle_estimate_query_defaults_include_external_logs() {
        let q: UsageCycleTokenEstimateQuery = serde_json::from_value(json!({
            "subscriptionId": "s1",
            "fromMs": 10,
            "toMs": 20
        }))
        .unwrap();
        assert!(q.include_external_logs);
        let wire = serde_json::to_value(&q).unwrap();
        assert_eq!(wire["subscriptionId"], "s1");
        assert!(wire.get("windowHours").is_none());
        assert_eq!(
            serde_json::from_value::<UsageCycleTokenEstimateQuery>(wire).unwrap(),
            q
        );

        let snap = UsageCycleObservedQuota {
            used_percent: 84.5,
            observed_at_ms: 1_796_000_000_000,
            resets_at_ms: Some(1_796_500_000_000),
            label: Some("7 天窗口".into()),
            source: "braid:events".into(),
        };
        let snap_wire = serde_json::to_value(&snap).unwrap();
        assert_eq!(snap_wire["usedPercent"], 84.5);
        assert_eq!(snap_wire["observedAtMs"], 1_796_000_000_000_i64);
        assert_eq!(snap_wire["resetsAtMs"], 1_796_500_000_000_i64);
        assert_eq!(
            serde_json::from_value::<UsageCycleObservedQuota>(snap_wire).unwrap(),
            snap
        );
    }

    #[test]
    fn v136_ssh_claude_fields_default_cleanly_and_roundtrip() {
        let legacy_host_json = json!({
            "id": "ubuntu-dev",
            "name": "Ubuntu Dev",
            "host": "ubuntu.example",
            "port": 22,
            "user": "dev",
            "identityFile": null,
            "extraSshArgs": [],
            "defaultRemoteRoot": "/home/dev/projects",
            "agyCommand": null,
            "codexCommand": null,
            "enabled": true
        });
        let legacy_host: SshHostConfig = serde_json::from_value(legacy_host_json.clone()).unwrap();
        assert_eq!(legacy_host.claude_command, None);
        let serialized_legacy = serde_json::to_value(&legacy_host).unwrap();
        assert!(serialized_legacy.get("claudeCommand").is_none());

        let with_claude = SshHostConfig {
            claude_command: Some("/home/dev/.local/bin/claude".into()),
            ..legacy_host
        };
        let wire_host = serde_json::to_value(&with_claude).unwrap();
        assert_eq!(wire_host["claudeCommand"], "/home/dev/.local/bin/claude");
        assert_eq!(
            serde_json::from_value::<SshHostConfig>(wire_host).unwrap(),
            with_claude
        );

        let legacy_result_json = json!({
            "reachable": true,
            "os": "Linux",
            "remoteHome": "/home/dev",
            "gitVersion": "git version 2.43.0",
            "agyVersion": null,
            "codexVersion": null,
            "error": null
        });
        let legacy_result: SshTestResult = serde_json::from_value(legacy_result_json).unwrap();
        assert_eq!(legacy_result.claude_version, None);
        assert!(
            serde_json::to_value(&legacy_result)
                .unwrap()
                .get("claudeVersion")
                .is_none()
        );

        let with_claude_ver = SshTestResult {
            claude_version: Some("2.1.341 (Claude Code)".into()),
            ..legacy_result
        };
        let wire_result = serde_json::to_value(&with_claude_ver).unwrap();
        assert_eq!(wire_result["claudeVersion"], "2.1.341 (Claude Code)");
        assert_eq!(
            serde_json::from_value::<SshTestResult>(wire_result).unwrap(),
            with_claude_ver
        );
    }
}

#[cfg(test)]
mod handoff_tests {
    use super::{HandoffPreview, HandoffSections};
    use serde_json::json;

    #[test]
    fn v138_handoff_sections_default_cleanly_and_roundtrip_camel_case() {
        let legacy_json = json!({
            "title": "登录方案 · 转交",
            "summary": "## 原任务目标\n\n完成登录",
            "changedFiles": ["src/login.ts"],
            "hasWorktree": true,
            "canCreateWorktree": true
        });
        let legacy: HandoffPreview = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(legacy.sections, None);
        assert!(
            serde_json::to_value(&legacy)
                .unwrap()
                .get("sections")
                .is_none()
        );

        let full = HandoffPreview {
            sections: Some(HandoffSections {
                goal: Some("完成登录方案".into()),
                user_constraints: vec!["保留向后兼容".into()],
                recent_turns: vec!["第 1 轮 · 用户：完成登录方案".into()],
                plan: Some("进度：1 / 2 已完成".into()),
                diff: Some("- src/login.ts（+5 / −1）".into()),
                latest_test_result: Some("命令：pnpm test\n状态：通过（exit 0）".into()),
                open_issues: vec!["[待完成计划] 补齐回归测试".into()],
                tool_history: Some("- [✓] execute: pnpm test (exit 0)".into()),
            }),
            ..legacy
        };
        let wire = serde_json::to_value(&full).unwrap();
        assert_eq!(wire["sections"]["goal"], "完成登录方案");
        assert_eq!(wire["sections"]["userConstraints"], json!(["保留向后兼容"]));
        assert_eq!(
            wire["sections"]["recentTurns"],
            json!(["第 1 轮 · 用户：完成登录方案"])
        );
        assert_eq!(
            wire["sections"]["latestTestResult"],
            "命令：pnpm test\n状态：通过（exit 0）"
        );
        assert_eq!(
            wire["sections"]["openIssues"],
            json!(["[待完成计划] 补齐回归测试"])
        );
        assert_eq!(
            wire["sections"]["toolHistory"],
            "- [✓] execute: pnpm test (exit 0)"
        );
        assert_eq!(
            serde_json::from_value::<HandoffPreview>(wire).unwrap(),
            full
        );
    }
}
