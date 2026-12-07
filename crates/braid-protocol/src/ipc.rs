use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    ApprovalPolicy, ContentBlock, Effort, FileChangeKind, PermissionOption, ProviderId, TaskId,
    TaskStatus, WorkspaceId,
};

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
}

/// Mutable workspace metadata. Omitted fields are left unchanged.
/// Setting `default_provider` to `Some(None)` (`null` in JSON) clears the workspace default provider.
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

/// Read-only preview of a task file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileReadResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
    pub binary: bool,
    pub size: u64,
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
    #[serde(default = "ssh_host_enabled")]
    pub enabled: bool,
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
    pub error: Option<String>,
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
