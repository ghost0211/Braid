//! Lenient serde types for the Codex `app-server` v2 JSON-RPC protocol.
//!
//! Derived from `crates/braid-provider-codex/schema/` (`codex-cli 0.173.0`).
//! Unknown enum variants and extra fields are tolerated so forward-compatible
//! protocol additions in newer Codex releases never break deserialization.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Wire-accurate JSON-RPC request ID supporting both integer (including `0`) and string values.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RequestId {
    Int(i64),
    Str(String),
}

impl std::fmt::Display for RequestId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Int(n) => write!(f, "{n}"),
            Self::Str(s) => f.write_str(s),
        }
    }
}

/// JSON-RPC error payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Result of `initialize`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResponse {
    #[serde(default)]
    pub user_agent: String,
    #[serde(default)]
    pub codex_home: String,
    #[serde(default)]
    pub platform_family: String,
    #[serde(default)]
    pub platform_os: String,
}

/// Result of `account/read`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAccountResponse {
    #[serde(default)]
    pub account: Option<AccountInfo>,
    #[serde(default)]
    pub requires_openai_auth: bool,
    #[serde(default)]
    pub user_id: Option<String>,
}

/// Authenticated account info returned by `account/read`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AccountInfo {
    ApiKey,
    Chatgpt {
        #[serde(default)]
        email: Option<String>,
        #[serde(default, rename = "planType")]
        plan_type: Option<String>,
        #[serde(default, rename = "workspaceName")]
        workspace_name: Option<String>,
    },
    AmazonBedrock {
        #[serde(default, rename = "usesCodexManagedCredentials")]
        uses_codex_managed_credentials: bool,
    },
    Gcp,
    #[serde(other)]
    Other,
}

/// Result of `model/list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelListResponse {
    #[serde(default)]
    pub data: Vec<CodexModel>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// Single model entry returned by `model/list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexModel {
    pub id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub supported_reasoning_efforts: Vec<ReasoningEffortOption>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

/// Single reasoning effort descriptor inside [`CodexModel`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningEffortOption {
    pub reasoning_effort: String,
    #[serde(default)]
    pub description: String,
}

/// Result of `account/rateLimits/read`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAccountRateLimitsResponse {
    #[serde(default)]
    pub rate_limits: RateLimitSnapshot,
    #[serde(default)]
    pub rate_limits_by_limit_id: Option<HashMap<String, RateLimitSnapshot>>,
}

/// Payload of `account/rateLimits/updated`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRateLimitsUpdatedNotification {
    #[serde(default)]
    pub rate_limits: RateLimitSnapshot,
}

/// Quota / rate-limit snapshot for a single metered bucket.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitSnapshot {
    #[serde(default)]
    pub limit_id: Option<String>,
    #[serde(default)]
    pub limit_name: Option<String>,
    #[serde(default)]
    pub normal_model_slug: Option<String>,
    #[serde(default)]
    pub primary: Option<RateLimitWindow>,
    #[serde(default)]
    pub secondary: Option<RateLimitWindow>,
    #[serde(default)]
    pub credits: Option<CreditsSnapshot>,
    #[serde(default)]
    pub individual_limit: Option<SpendControlLimitSnapshot>,
    #[serde(default)]
    pub plan_type: Option<String>,
    #[serde(default)]
    pub rate_limit_reached_type: Option<String>,
}

/// Rolling rate-limit usage window.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindow {
    #[serde(default)]
    pub used_percent: i32,
    #[serde(default)]
    pub window_duration_mins: Option<i64>,
    #[serde(default)]
    pub resets_at: Option<i64>,
}

/// Account credit balance snapshot.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreditsSnapshot {
    #[serde(default)]
    pub has_credits: bool,
    #[serde(default)]
    pub unlimited: bool,
    #[serde(default)]
    pub balance: Option<String>,
}

/// Spend-control individual limit snapshot.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendControlLimitSnapshot {
    #[serde(default)]
    pub used: String,
    #[serde(default)]
    pub limit: String,
    #[serde(default)]
    pub remaining_percent: i32,
    #[serde(default)]
    pub resets_at: i64,
}

/// Result of `skills/list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsListResponse {
    #[serde(default)]
    pub data: Vec<SkillsListEntry>,
}

/// Per-cwd entry inside [`SkillsListResponse`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsListEntry {
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub skills: Vec<SkillMetadata>,
}

/// Metadata for a single discovered Codex skill.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMetadata {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub short_description: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub interface: Option<SkillInterface>,
}

/// Optional UI interface metadata for a skill.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInterface {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub short_description: Option<String>,
    #[serde(default)]
    pub default_prompt: Option<String>,
}

/// Result of `mcpServerStatus/list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMcpServerStatusResponse {
    #[serde(default)]
    pub data: Vec<CodexMcpServerStatus>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

/// Read-only status summary for a single MCP server returned by `mcpServerStatus/list`.
///
/// Deliberately omits endpoint origins, headers, and opaque auth metadata.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexMcpServerStatus {
    pub name: String,
    #[serde(default)]
    pub auth_status: Option<String>,
    #[serde(default)]
    pub runtime_status: Option<String>,
    #[serde(default)]
    pub tools: HashMap<String, Value>,
    #[serde(default)]
    pub tools_error: Option<String>,
}

/// Result of `thread/start` and `thread/resume`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSetupResponse {
    pub thread: ThreadInfo,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub model_provider: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub cwd: String,
}

/// Request parameters for `thread/fork`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForkParams {
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub exclude_turns: bool,
}

/// Result of `thread/fork`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForkResponse {
    pub thread: ThreadInfo,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub model_provider: String,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub cwd: String,
}

/// Minimal thread metadata returned inside `thread/start`, `thread/resume`, and `thread/fork`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInfo {
    pub id: String,
    #[serde(default)]
    pub forked_from_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub cwd: String,
}

/// Metadata shared by `thread/list` and `thread/read`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryThread {
    #[serde(flatten)]
    pub info: ThreadInfo,
    #[serde(default)]
    pub preview: String,
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub turns: Vec<HistoryTurn>,
}

impl HistoryThread {
    pub fn title(&self) -> Option<String> {
        self.info
            .name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .or_else(|| (!self.preview.trim().is_empty()).then_some(self.preview.as_str()))
            .map(str::to_owned)
    }
}

/// One page of an app-server thread scan.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadListResponse {
    pub data: Vec<HistoryThread>,
    pub next_cursor: Option<String>,
}

/// Snapshot of all turns returned by `thread/read`.
#[derive(Debug, Deserialize)]
pub(crate) struct ThreadReadResponse {
    pub thread: HistoryThread,
}

#[derive(Debug, Deserialize)]
pub(crate) struct HistoryTurn {
    #[serde(flatten)]
    pub info: TurnInfo,
    #[serde(default)]
    pub items: Vec<Value>,
}

/// Result of `turn/start`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResponse {
    pub turn: TurnInfo,
}

/// Result of `review/start`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewStartResponse {
    #[serde(default)]
    pub review_thread_id: String,
    pub turn: TurnInfo,
}

/// Payload of `thread/sample/textDelta` (Codex `0.180.0+`).
///
/// Provisional streaming delta emitted for an in-flight connection-scoped
/// `thread/sample` request (carries `requestId`, no `threadId`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSampleTextDeltaNotification {
    pub request_id: RequestId,
    #[serde(default)]
    pub delta: String,
}

/// Payload of `thread/compacted`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextCompactedNotification {
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub turn_id: String,
}

/// Payload of `turn/started` and `turn/completed`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnLifecycleNotification {
    pub thread_id: String,
    pub turn: TurnInfo,
}

/// Turn metadata embedded in `turn/start`, `turn/started`, and `turn/completed`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInfo {
    pub id: String,
    #[serde(default)]
    pub status: TurnStatus,
    #[serde(default)]
    pub error: Option<TurnError>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
}

/// Status of a Codex turn.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    #[default]
    InProgress,
    Completed,
    Interrupted,
    Failed,
    #[serde(other)]
    Unknown,
}

/// Error attached to a failed or interrupted turn.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnError {
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub codex_error_info: Option<Value>,
    #[serde(default)]
    pub additional_details: Option<String>,
}

/// Payload of `item/started`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemStartedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item: Value,
    #[serde(default)]
    pub started_at_ms: Option<i64>,
}

/// Payload of `item/completed`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemCompletedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item: Value,
    #[serde(default)]
    pub completed_at_ms: Option<i64>,
}

/// Text delta notification (`item/agentMessage/delta`, `item/plan/delta`,
/// `item/commandExecution/outputDelta`, `item/fileChange/outputDelta`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDeltaNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub delta: String,
}

/// Payload of `item/reasoning/summaryTextDelta`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningSummaryTextDeltaNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub delta: String,
    #[serde(default)]
    pub summary_index: i64,
}

/// Payload of `item/reasoning/summaryPartAdded`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningSummaryPartAddedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub summary_index: i64,
}

/// Payload of `item/reasoning/textDelta`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningTextDeltaNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub delta: String,
    #[serde(default)]
    pub content_index: i64,
}

/// Payload of `item/fileChange/patchUpdated`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangePatchUpdatedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub changes: Vec<FileUpdateChange>,
}

/// Payload of `item/mcpToolCall/progress`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolCallProgressNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub message: String,
}

/// Single file patch entry inside a `fileChange` item or `patchUpdated` notification.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileUpdateChange {
    pub path: String,
    pub kind: PatchChangeKind,
    #[serde(default)]
    pub diff: String,
}

/// Kind of patch applied to a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PatchChangeKind {
    Add,
    Delete,
    Update {
        #[serde(default, alias = "movePath")]
        move_path: Option<String>,
    },
    #[serde(other)]
    Other,
}

impl Default for PatchChangeKind {
    fn default() -> Self {
        Self::Update { move_path: None }
    }
}

/// Parsed command action attached to a `commandExecution` item or approval request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CommandAction {
    Read {
        #[serde(default)]
        command: String,
        #[serde(default)]
        name: String,
        #[serde(default)]
        path: String,
    },
    ListFiles {
        #[serde(default)]
        command: String,
        #[serde(default)]
        path: Option<String>,
    },
    Search {
        #[serde(default)]
        command: String,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        path: Option<String>,
    },
    Unknown {
        #[serde(default)]
        command: String,
    },
    #[serde(other)]
    Other,
}

/// Payload of `turn/plan/updated`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPlanUpdatedNotification {
    pub thread_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub explanation: Option<String>,
    #[serde(default)]
    pub plan: Vec<TurnPlanStep>,
}

/// Single step inside [`TurnPlanUpdatedNotification`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPlanStep {
    pub step: String,
    pub status: String,
}

/// Payload of `thread/tokenUsage/updated`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTokenUsageUpdatedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub token_usage: ThreadTokenUsage,
}

/// Thread token usage totals and last-call breakdown.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTokenUsage {
    #[serde(default)]
    pub total: TokenUsageBreakdown,
    #[serde(default)]
    pub last: TokenUsageBreakdown,
    #[serde(default)]
    pub model_context_window: Option<i64>,
}

/// Token counts reported by Codex.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageBreakdown {
    #[serde(default)]
    pub total_tokens: i64,
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub cached_input_tokens: i64,
    #[serde(default)]
    pub cache_write_input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub reasoning_output_tokens: i64,
}

/// Payload of `thread/name/updated`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadNameUpdatedNotification {
    pub thread_id: String,
    #[serde(default)]
    pub thread_name: Option<String>,
}

/// Payload of `thread/settings/updated`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettingsUpdatedNotification {
    pub thread_id: String,
    pub thread_settings: ThreadSettingsSummary,
}

/// Subset of `ThreadSettings` relevant to Braid's `ModelChanged` / `ModeChanged` events.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettingsSummary {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub collaboration_mode: Option<CollaborationModeSummary>,
}

/// Collaboration mode summary inside [`ThreadSettingsSummary`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaborationModeSummary {
    #[serde(default)]
    pub mode: Option<String>,
}

/// Payload of `model/rerouted`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelReroutedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub from_model: String,
    pub to_model: String,
    #[serde(default)]
    pub reason: String,
}

/// Payload of `error` notification.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub error: TurnError,
    #[serde(default)]
    pub will_retry: bool,
}

/// Payload of `warning` notification.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WarningNotification {
    #[serde(default)]
    pub thread_id: Option<String>,
    pub message: String,
}

/// Payload of `serverRequest/resolved`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerRequestResolvedNotification {
    pub thread_id: String,
    pub request_id: RequestId,
}

/// Params for server request `item/commandExecution/requestApproval`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecutionRequestApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub command_actions: Option<Vec<CommandAction>>,
    #[serde(default)]
    pub network_approval_context: Option<NetworkApprovalContext>,
}

/// Network context attached to managed-network approval prompts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkApprovalContext {
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub protocol: String,
}

/// Params for server request `item/fileChange/requestApproval`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeRequestApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub grant_root: Option<String>,
}

/// Params for server request `item/permissions/requestApproval`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsRequestApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub permissions: Value,
}

/// Params for legacy v1 `execCommandApproval`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyExecCommandApprovalParams {
    pub conversation_id: String,
    pub call_id: String,
    #[serde(default)]
    pub command: Vec<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Params for legacy v1 `applyPatchApproval`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyApplyPatchApprovalParams {
    pub conversation_id: String,
    pub call_id: String,
    #[serde(default)]
    pub file_changes: HashMap<String, Value>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub grant_root: Option<String>,
}

/// One option in Codex `item/tool/requestUserInput`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

/// One question in Codex `item/tool/requestUserInput`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputQuestion {
    pub id: String,
    #[serde(default)]
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub is_other: bool,
    #[serde(default)]
    pub is_secret: bool,
    #[serde(default)]
    pub options: Option<Vec<ToolRequestUserInputOption>>,
}

/// Params for server request `item/tool/requestUserInput`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    #[serde(default = "default_blocking_true")]
    pub is_blocking: bool,
    #[serde(default)]
    pub questions: Vec<ToolRequestUserInputQuestion>,
}

const fn default_blocking_true() -> bool {
    true
}

/// Answer entry in [`ToolRequestUserInputResponse`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputAnswer {
    pub answers: Vec<String>,
}

/// Response payload for `item/tool/requestUserInput`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputResponse {
    pub answers: HashMap<String, ToolRequestUserInputAnswer>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn request_id_distinguishes_zero_int_and_string() {
        let zero: RequestId = serde_json::from_str("0").unwrap();
        let zero_str: RequestId = serde_json::from_str("\"0\"").unwrap();
        assert_eq!(zero, RequestId::Int(0));
        assert_eq!(zero_str, RequestId::Str("0".into()));
        assert_ne!(zero, zero_str);
    }

    #[test]
    fn parses_real_account_and_patch_change_kind_variants() {
        let custom: GetAccountResponse = serde_json::from_value(json!({
            "account": null,
            "userId": null,
            "requiresOpenaiAuth": false,
            "workspaceRouting": null
        }))
        .unwrap();
        assert!(custom.account.is_none());
        assert!(!custom.requires_openai_auth);

        let chatgpt: GetAccountResponse = serde_json::from_value(json!({
            "account": { "type": "chatgpt", "email": "dev@example.com", "planType": "plus" },
            "requiresOpenaiAuth": true
        }))
        .unwrap();
        assert!(matches!(chatgpt.account, Some(AccountInfo::Chatgpt { .. })));

        let update: PatchChangeKind =
            serde_json::from_value(json!({"type": "update", "move_path": "src/new.js"})).unwrap();
        assert_eq!(
            update,
            PatchChangeKind::Update {
                move_path: Some("src/new.js".into())
            }
        );
    }

    #[test]
    fn thread_fork_params_and_response_roundtrip() {
        let params = ThreadForkParams {
            thread_id: "thr-origin".into(),
            cwd: Some("/tmp/repo".into()),
            model: Some("codex/gpt-6-luna".into()),
            approval_policy: Some("untrusted".into()),
            approvals_reviewer: Some("user".into()),
            sandbox: Some("workspace-write".into()),
            ephemeral: false,
            exclude_turns: true,
        };
        let wire = serde_json::to_value(&params).unwrap();
        assert_eq!(wire["threadId"], "thr-origin");
        assert_eq!(wire["cwd"], "/tmp/repo");
        assert_eq!(wire["approvalPolicy"], "untrusted");
        assert_eq!(wire["approvalsReviewer"], "user");
        assert_eq!(wire["excludeTurns"], true);
        assert_eq!(wire["ephemeral"], false);

        let resp: ThreadForkResponse = serde_json::from_value(json!({
            "thread": {
                "id": "thr-forked",
                "forkedFromId": "thr-origin",
                "cwd": "/tmp/repo",
                "model": "codex/gpt-6-luna"
            },
            "model": "codex/gpt-6-luna",
            "modelProvider": "openai",
            "reasoningEffort": "medium",
            "cwd": "/tmp/repo"
        }))
        .unwrap();
        assert_eq!(resp.thread.id, "thr-forked");
        assert_eq!(resp.thread.forked_from_id.as_deref(), Some("thr-origin"));
        assert_eq!(resp.reasoning_effort.as_deref(), Some("medium"));
    }

    #[test]
    fn validates_codex_0_180_schema_snapshot_and_sample_text_delta() {
        let notif: ThreadSampleTextDeltaNotification = serde_json::from_value(json!({
            "requestId": "req-42",
            "delta": "partial text"
        }))
        .unwrap();
        assert_eq!(notif.request_id, RequestId::Str("req-42".into()));
        assert_eq!(notif.delta, "partial text");

        let schema_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("schema");
        let client_req: Value = serde_json::from_str(
            &std::fs::read_to_string(schema_root.join("ClientRequest.json")).unwrap(),
        )
        .unwrap();
        assert!(
            client_req
                .to_string()
                .contains("account/organizationMessages/dismiss"),
            "ClientRequest.json should include Codex 0.180.0 dismiss method"
        );

        let server_notif: Value = serde_json::from_str(
            &std::fs::read_to_string(schema_root.join("ServerNotification.json")).unwrap(),
        )
        .unwrap();
        assert!(
            server_notif.to_string().contains("thread/sample/textDelta"),
            "ServerNotification.json should include Codex 0.180.0 thread/sample/textDelta"
        );

        for rel in [
            "v2/DismissOrganizationMessageParams.json",
            "v2/DismissOrganizationMessageResponse.json",
            "v2/ThreadSampleTextDeltaNotification.json",
        ] {
            let parsed: Value =
                serde_json::from_str(&std::fs::read_to_string(schema_root.join(rel)).unwrap())
                    .unwrap_or_else(|e| panic!("invalid JSON schema {rel}: {e}"));
            assert!(parsed.is_object(), "{rel} should be a JSON object");
        }
    }
}
