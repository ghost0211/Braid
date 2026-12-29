//! Domain types, frozen limits, structured reason codes, and IPC DTOs for Braid Bots (contract v1.66, extended in v1.67).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{DiffStats, Effort, ProviderId, StopReason, TaskId, TokenUsage, TurnId, WorkspaceId};

/// Unique Bot identifier (ULID string).
pub type BotId = String;
/// Unique Bot delegation Run identifier (ULID string).
pub type BotRunId = String;
/// Unique Bot managed execution Step identifier (ULID string).
pub type BotStepId = String;
/// Backend-assigned plan item identifier (ULID string).
pub type BotPlanItemId = String;

/// Current wire schema version accepted for coordinator plan JSON output.
pub const BOT_PLAN_SCHEMA_VERSION: u32 = 1;

/// Canonical SHA-256 hex digest representing an empty or missing `MEMORY.md` file.
pub const BOT_EMPTY_MEMORY_REVISION: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// ---------------------------------------------------------------------------
// Frozen execution scale & quota limits (shared by WP-155 / 156 / 158 / 159)
// ---------------------------------------------------------------------------

/// Default maximum worker items allowed in one confirmed plan.
pub const BOT_DEFAULT_MAX_WORKERS: u32 = 3;
/// Hard ceiling for `BotLimits.max_workers`.
pub const BOT_MAX_WORKERS_LIMIT: u32 = 4;
/// Default maximum concurrent worker steps.
pub const BOT_DEFAULT_MAX_PARALLEL: u32 = 2;
/// Hard ceiling for `BotLimits.max_parallel` (also constrained to `<= max_workers`).
pub const BOT_MAX_PARALLEL_LIMIT: u32 = 4;
/// Default timeout in minutes for one launched managed step (including approval wait).
pub const BOT_DEFAULT_TIMEOUT_MINUTES: u32 = 30;
/// Minimum allowed value for `BotLimits.timeout_minutes`.
pub const BOT_MIN_TIMEOUT_MINUTES: u32 = 1;
/// Hard ceiling for `BotLimits.timeout_minutes` (4 hours).
pub const BOT_MAX_TIMEOUT_MINUTES: u32 = 240;
/// Default maximum managed steps (coordinator + workers) per UTC day.
pub const BOT_DEFAULT_DAILY_STEPS: u32 = 20;
/// Minimum allowed value for `BotLimits.daily_steps`.
pub const BOT_MIN_DAILY_STEPS: u32 = 1;
/// Hard ceiling for `BotLimits.daily_steps`.
pub const BOT_MAX_DAILY_STEPS: u32 = 200;
/// Minimum positive value when optional `BotLimits.daily_tokens` is configured.
pub const BOT_MIN_DAILY_TOKENS: u64 = 1;
/// Maximum number of worker target entries configurable on one Bot profile.
pub const BOT_MAX_WORKER_TARGETS: usize = 16;

// ---------------------------------------------------------------------------
// Frozen UTF-8 byte limits (all limits are strictly measured in UTF-8 bytes)
// ---------------------------------------------------------------------------

/// Maximum UTF-8 byte length of `MEMORY.md` (16 KiB).
pub const BOT_MAX_MEMORY_BYTES: usize = 16 * 1024;
/// Maximum UTF-8 byte length of raw coordinator plan JSON input (32 KiB).
pub const BOT_MAX_PLAN_JSON_BYTES: usize = 32 * 1024;
/// Maximum UTF-8 byte length of a single plan item's prompt (4 KiB).
pub const BOT_MAX_PLAN_ITEM_PROMPT_BYTES: usize = 4 * 1024;
/// Maximum UTF-8 byte length of a Run delegation goal (8 KiB).
pub const BOT_MAX_GOAL_BYTES: usize = 8 * 1024;
/// Maximum UTF-8 byte length of a Step summary excerpt (2 KiB).
pub const BOT_MAX_SUMMARY_BYTES: usize = 2 * 1024;
/// Maximum UTF-8 byte length of `BotProfile.name` (128 bytes).
pub const BOT_MAX_NAME_BYTES: usize = 128;
/// Maximum UTF-8 byte length of `BotProfile.purpose` (2 KiB).
pub const BOT_MAX_PURPOSE_BYTES: usize = 2 * 1024;
/// Maximum UTF-8 byte length of `BotProfile.rules` (8 KiB).
pub const BOT_MAX_RULES_BYTES: usize = 8 * 1024;
/// Maximum UTF-8 byte length of `BotTarget.key` (64 bytes).
pub const BOT_MAX_TARGET_KEY_BYTES: usize = 64;
/// Maximum UTF-8 byte length of `BotPlanItem.title` (256 bytes).
pub const BOT_MAX_PLAN_ITEM_TITLE_BYTES: usize = 256;
/// Maximum UTF-8 byte length of client idempotency key `BotRunStartInput.request_id` (128 bytes).
pub const BOT_MAX_REQUEST_ID_BYTES: usize = 128;
/// Maximum UTF-8 byte length of safe human-readable error strings stored on Runs/Steps (2 KiB).
pub const BOT_MAX_ERROR_BYTES: usize = 2 * 1024;

// ---------------------------------------------------------------------------
// Frozen pagination limits
// ---------------------------------------------------------------------------

/// Default page size returned by `bot_run_list`.
pub const BOT_RUN_LIST_DEFAULT_LIMIT: u32 = 20;
/// Maximum page size allowed by `bot_run_list`.
pub const BOT_RUN_LIST_MAX_LIMIT: u32 = 100;

const fn default_bot_max_workers() -> u32 {
    BOT_DEFAULT_MAX_WORKERS
}

const fn default_bot_max_parallel() -> u32 {
    BOT_DEFAULT_MAX_PARALLEL
}

const fn default_bot_timeout_minutes() -> u32 {
    BOT_DEFAULT_TIMEOUT_MINUTES
}

const fn default_bot_daily_steps() -> u32 {
    BOT_DEFAULT_DAILY_STEPS
}

const fn default_bot_enabled() -> bool {
    true
}

const fn default_diff_stats() -> DiffStats {
    DiffStats {
        files: 0,
        additions: 0,
        deletions: 0,
    }
}

/// Built-in safe icon key for a Bot avatar (never accepts arbitrary URLs, paths, or SVGs).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotAvatar {
    #[default]
    Bot,
    Shield,
    Search,
    Code,
    Wrench,
    ClipboardCheck,
    Compass,
    Sparkles,
}

/// Execution mode selected by the user when initiating a Bot delegation Run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotRunMode {
    /// Single-task direct response from the coordinator; never parses plan JSON.
    #[default]
    Answer,
    /// Coordinator proposes a structured single-layer plan requiring explicit user confirmation.
    Plan,
}

/// Lifecycle state of a [`BotRun`].
///
/// Slot-occupying states (`Planning`, `AwaitingPlan`, `Executing`, `Cancelling`, `Reconciling`)
/// prevent concurrent runs on the same Bot. All other states release the execution slot.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotRunStatus {
    /// Coordinator turn is preparing or running.
    #[default]
    Planning,
    /// Valid plan received; waiting for user edits/confirmation or cancellation (zero workers exist).
    AwaitingPlan,
    /// Plan confirmed; worker steps are executing within configured concurrency limits.
    Executing,
    /// Cancellation intent persisted; waiting for active managed turns to confirm stop.
    Cancelling,
    /// Process/connection state unverified after stop timeout or restart; slot remains held.
    Reconciling,
    /// Execution completed normally; slot released and awaiting optional explicit user acceptance.
    Review,
    /// User explicitly accepted this run's execution result.
    Accepted,
    /// Execution finished with mixed outcomes (at least one succeeded and at least one did not).
    Partial,
    /// Execution failed or produced no usable result (including invalid plan JSON).
    Failed,
    /// Run was cancelled by the user or by disabling the Bot.
    Cancelled,
    /// Run was proven stopped after crash/restart without a complete result.
    Interrupted,
}

impl BotRunStatus {
    /// Returns `true` while this Run occupies the Bot's exclusive active execution slot.
    pub const fn occupies_slot(self) -> bool {
        matches!(
            self,
            Self::Planning
                | Self::AwaitingPlan
                | Self::Executing
                | Self::Cancelling
                | Self::Reconciling
        )
    }

    /// Returns `true` when this Run has finished active execution (even if still awaiting review).
    pub const fn has_released_slot(self) -> bool {
        !self.occupies_slot()
    }

    /// Returns `true` when the Run is in a final terminal state with no further transitions.
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Accepted | Self::Partial | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }

    /// Returns `true` only when explicit user acceptance (`bot_run_accept`) is permitted.
    pub const fn can_accept(self) -> bool {
        matches!(self, Self::Review)
    }

    /// Returns `true` only when explicit reconciliation (`bot_run_reconcile`, v1.67) is permitted.
    pub const fn can_reconcile(self) -> bool {
        matches!(self, Self::Reconciling)
    }
}

/// Role of a managed [`BotStep`] within a Run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotStepKind {
    Coordinator,
    Worker,
}

/// Lifecycle state of a single [`BotStep`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotStepStatus {
    /// Reserved atomically in storage with pre-allocated IDs; not yet dispatched.
    #[default]
    Reserved,
    /// Preparing isolated Git worktree and validating target/budget preconditions.
    Preparing,
    /// Managed turn is actively running on its provider.
    Running,
    /// Paused on an interactive tool permission request in `ApprovalBroker`.
    WaitingApproval,
    /// Paused on an interactive questionnaire request.
    WaitingQuestion,
    /// Cancellation requested; awaiting confirmation from the provider/session.
    Cancelling,
    /// Stop or restart outcome cannot yet be proven; requires reconciliation.
    Reconciling,
    /// Managed turn finished cleanly (`StopReason::EndTurn` with valid output or artifact).
    Completed,
    /// Managed turn ended without a complete deliverable (`MaxTokens`, `Refusal`, or empty reply).
    Incomplete,
    /// Execution failed due to provider error, worktree/isolation failure, or plan parse failure.
    Failed,
    /// Confirmed cancelled before or during execution.
    Cancelled,
    /// Not dispatched because budget, disable, or policy checks blocked launch.
    Blocked,
    /// Proven stopped without a complete result during restart recovery.
    Interrupted,
}

impl BotStepStatus {
    /// Returns `true` while this step has not yet reached a settled execution outcome.
    pub const fn is_active(self) -> bool {
        matches!(
            self,
            Self::Reserved
                | Self::Preparing
                | Self::Running
                | Self::WaitingApproval
                | Self::WaitingQuestion
                | Self::Cancelling
                | Self::Reconciling
        )
    }

    /// Returns `true` once this step has reached a final settled state.
    pub const fn is_terminal(self) -> bool {
        !self.is_active()
    }
}

/// Execution outcome recorded inside [`BotResult`], strictly separate from user acceptance (`acceptedAt`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotExecutionOutcome {
    Succeeded,
    Partial,
    Failed,
    Cancelled,
    Interrupted,
}

/// Completeness of token accounting across a Run or UTC billing day.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotUsageCompleteness {
    /// Every executed step reported authoritative token usage.
    Complete,
    /// Some executed steps reported usage while others did not.
    Partial,
    /// No executed step reported token usage (or usage is unknown).
    #[default]
    Unknown,
}

/// Explicit verification evidence state for a Run or Step.
///
/// Defaults to [`BotVerificationStatus::Unverified`]; model self-reports must never mark this passed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotVerificationStatus {
    /// No verification script or explicit check ran under Braid control.
    #[default]
    Unverified,
    /// An explicit verification command ran and passed with recorded evidence.
    Passed,
    /// An explicit verification command ran and failed.
    Failed,
}

/// Category of pending user action surfaced in `BotSummary` and unified inbox aggregation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotPendingKind {
    /// Awaiting user review/edit/confirmation of a proposed single-layer plan.
    PlanConfirm,
    /// Awaiting user response to a managed step's permission request.
    Approval,
    /// Awaiting user response to a managed step's interactive questionnaire.
    Question,
    /// Execution finished in `review`; awaiting optional explicit user acceptance.
    ReviewAccept,
    /// Stop/restart state is unverified and needs user inspection.
    Reconcile,
}

/// Per-run outcome reported by `bot_stop_all`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotStopOutcome {
    /// Cancel intent persisted and stop signal dispatched; background tracking continues.
    CancelRequested,
    /// Confirmed stopped/cancelled immediately (e.g., `awaitingPlan` or unstarted steps).
    Stopped,
    /// Stop could not be verified (e.g., SSH disconnect or cancel timeout); marked `reconciling`.
    Unverified,
}

/// Stable machine-readable reason code used in runs, steps, stop reports, and redacted audits.
///
/// Never carries raw prompt, memory, or secret contents.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotReasonCode {
    RevisionMismatch,
    IdempotencyConflict,
    BotDisabled,
    BotArchived,
    ActiveRunExists,
    InvalidStateTransition,
    WorkspaceMissing,
    WorkspaceNotGit,
    WorkspaceHostMismatch,
    WorkspaceImmutable,
    WorkspaceNoCommit,
    TargetNotFound,
    TargetUnavailable,
    TargetHostMismatch,
    DuplicateTargetKey,
    IsolationViolation,
    WorktreePrepareFailed,
    ValidationFailed,
    ByteLimitExceeded,
    SecretDetected,
    InvalidMemoryPath,
    MemoryDecodeFailed,
    MemoryConflict,
    PlanParseFailed,
    PlanEmpty,
    PlanDuplicateItemId,
    PlanUnknownItemId,
    PlanUnauthorizedTarget,
    PlanLimitExceeded,
    DailyStepLimitReached,
    DailyTokenLimitReached,
    TokenUsageIncomplete,
    UserCancelled,
    BotDisabledCancelled,
    StepTimedOut,
    TurnMaxTokens,
    TurnRefusal,
    TurnError,
    EmptyResponse,
    TaskDeleted,
    TaskTakenOver,
    ReconciliationPending,
    InterruptedOnRestart,
    StopUnverified,
}

/// Redacted action tag persisted in `bot_audit` without raw user/model text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotAuditAction {
    BotCreated,
    BotUpdated,
    BotDisabled,
    BotEnabled,
    BotArchived,
    BotRestored,
    MemorySaved,
    MemoryCleared,
    MemoryConflict,
    RunStarted,
    RunIdempotentReplay,
    PlanParsed,
    PlanRejected,
    PlanConfirmed,
    PlanConfirmReplay,
    BudgetBlocked,
    StepDispatched,
    StepCompleted,
    StepFailed,
    RunCancelRequested,
    RunCancelled,
    StopAllRequested,
    RunAccepted,
    RunReconciled,
    RunInterrupted,
}

/// One redacted audit entry recorded in SQLite `bot_audit` (prohibits raw prompt/memory text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotAuditEntry {
    pub id: String,
    pub bot_id: BotId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub run_id: Option<BotRunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub step_id: Option<BotStepId>,
    pub action: BotAuditAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason_code: Option<BotReasonCode>,
    pub created_at: i64,
}

/// Configured execution target inside a Bot profile (coordinator or worker whitelist entry).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotTarget {
    /// Stable key unique within a Bot (e.g. `"coordinator"`, `"reviewer"`, `"tester"`).
    pub key: String,
    /// Optional human-readable label for display.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub label: Option<String>,
    /// Registered Braid provider ID; must live on the same host as the Bot's workspace.
    pub provider: ProviderId,
    /// Optional model ID override (`None` uses provider default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    /// Optional reasoning effort override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
}

/// Execution scale and daily quota limits configured per Bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotLimits {
    /// Maximum worker items allowed in a single confirmed plan (`1..=4`, default `3`).
    #[serde(default = "default_bot_max_workers")]
    pub max_workers: u32,
    /// Maximum worker steps running in parallel (`1..=maxWorkers`, max `4`, default `2`).
    #[serde(default = "default_bot_max_parallel")]
    pub max_parallel: u32,
    /// Single-step timeout in minutes after launch (`1..=240`, default `30`).
    #[serde(default = "default_bot_timeout_minutes")]
    pub timeout_minutes: u32,
    /// Maximum managed steps (coordinator + workers) per UTC day (`1..=200`, default `20`).
    #[serde(default = "default_bot_daily_steps")]
    pub daily_steps: u32,
    /// Optional post-hoc daily token threshold (`input + output`; `None` disables token gating).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub daily_tokens: Option<u64>,
}

impl Default for BotLimits {
    fn default() -> Self {
        Self {
            max_workers: BOT_DEFAULT_MAX_WORKERS,
            max_parallel: BOT_DEFAULT_MAX_PARALLEL,
            timeout_minutes: BOT_DEFAULT_TIMEOUT_MINUTES,
            daily_steps: BOT_DEFAULT_DAILY_STEPS,
            daily_tokens: None,
        }
    }
}

impl BotLimits {
    /// Validates every limit against the frozen v1.66 bounds.
    pub fn validate(&self) -> Result<(), BotReasonCode> {
        if self.max_workers == 0 || self.max_workers > BOT_MAX_WORKERS_LIMIT {
            return Err(BotReasonCode::ValidationFailed);
        }
        if self.max_parallel == 0
            || self.max_parallel > BOT_MAX_PARALLEL_LIMIT
            || self.max_parallel > self.max_workers
        {
            return Err(BotReasonCode::ValidationFailed);
        }
        if self.timeout_minutes < BOT_MIN_TIMEOUT_MINUTES
            || self.timeout_minutes > BOT_MAX_TIMEOUT_MINUTES
        {
            return Err(BotReasonCode::ValidationFailed);
        }
        if self.daily_steps < BOT_MIN_DAILY_STEPS || self.daily_steps > BOT_MAX_DAILY_STEPS {
            return Err(BotReasonCode::ValidationFailed);
        }
        if let Some(tokens) = self.daily_tokens
            && tokens < BOT_MIN_DAILY_TOKENS
        {
            return Err(BotReasonCode::ValidationFailed);
        }
        Ok(())
    }
}

/// Persisted configuration of one Bot (`bot_get`, `bot_save`). Never embeds `MEMORY.md` body.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotProfile {
    pub id: BotId,
    /// Monotonically increasing optimistic-concurrency revision (starts at `1`).
    pub revision: u64,
    pub name: String,
    #[serde(default)]
    pub avatar: BotAvatar,
    pub purpose: String,
    #[serde(default)]
    pub rules: String,
    /// Immutable Git workspace binding established at Bot creation.
    pub workspace_id: WorkspaceId,
    /// Last known workspace name snapshot preserved even if the workspace is removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_name: Option<String>,
    /// Bound SSH host ID (`None` for local Git workspaces).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub ssh_host_id: Option<String>,
    /// `true` when the bound workspace has been deleted; Bot is read-history/archive only.
    #[serde(default)]
    pub workspace_missing: bool,
    pub coordinator: BotTarget,
    /// Whitelist of targets eligible for plan delegation (may be empty).
    #[serde(default)]
    pub workers: Vec<BotTarget>,
    #[serde(default)]
    pub limits: BotLimits,
    #[serde(default = "default_bot_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub archived: bool,
    /// Content revision (SHA-256 hex) of `MEMORY.md` without exposing its Markdown text.
    pub memory_revision: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Input payload for creating, editing, disabling, archiving, or restoring a Bot (`bot_save`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotSaveInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub id: Option<BotId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub expected_revision: Option<u64>,
    pub name: String,
    #[serde(default)]
    pub avatar: BotAvatar,
    pub purpose: String,
    #[serde(default)]
    pub rules: String,
    pub workspace_id: WorkspaceId,
    pub coordinator: BotTarget,
    #[serde(default)]
    pub workers: Vec<BotTarget>,
    #[serde(default)]
    pub limits: BotLimits,
    #[serde(default = "default_bot_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub archived: bool,
}

/// Long-term Markdown memory (`MEMORY.md`) returned exclusively by `bot_memory_get` / `bot_memory_save`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotMemory {
    pub bot_id: BotId,
    pub markdown: String,
    /// SHA-256 hex digest of UTF-8 `markdown` (`BOT_EMPTY_MEMORY_REVISION` when empty/missing).
    pub revision: String,
    /// UTF-8 byte length of `markdown` (`<= BOT_MAX_MEMORY_BYTES`).
    pub byte_len: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub updated_at: Option<i64>,
}

/// Input payload for saving or explicitly clearing `MEMORY.md` (`bot_memory_save`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotMemorySaveInput {
    pub bot_id: BotId,
    /// New UTF-8 Markdown content (`""` clears memory explicitly; `<= 16 KiB`).
    pub markdown: String,
    /// Expected current SHA-256 hex revision for conflict detection.
    pub expected_revision: String,
}

/// Current UTC calendar day quota usage and completeness summary for one Bot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotDailyQuotaUsage {
    /// UTC calendar day (`YYYY-MM-DD`).
    pub utc_day: String,
    /// Next UTC midnight reset timestamp in milliseconds.
    pub resets_at: i64,
    /// Steps reserved or executed today (coordinator + workers).
    pub steps_used: u32,
    /// Configured daily step limit.
    pub steps_limit: u32,
    /// Total tokens accounted today (`input + output`, where `input` already includes cached).
    pub tokens_used: u64,
    /// Configured optional daily token threshold (`None` when unset).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tokens_limit: Option<u64>,
    /// Completeness of token accounting across today's executed steps.
    #[serde(default)]
    pub token_completeness: BotUsageCompleteness,
}

/// Lightweight pointer to a pending user action for sidebar badges and inbox deduplication.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotPendingAction {
    pub kind: BotPendingKind,
    pub bot_id: BotId,
    pub run_id: BotRunId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub step_id: Option<BotStepId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub task_id: Option<TaskId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub turn_id: Option<TurnId>,
    /// Matches `PendingApproval.requestId` / `PendingQuestion.requestId` for inbox deduplication.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub request_id: Option<String>,
    pub created_at: i64,
}

/// Lightweight summary of a [`BotRun`] for `bot_run_list` and `BotSummary.currentRun`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRunSummary {
    pub id: BotRunId,
    pub bot_id: BotId,
    pub request_id: String,
    pub revision: u64,
    pub mode: BotRunMode,
    /// Compact single-line goal preview for list rows.
    pub goal_preview: String,
    pub status: BotRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub outcome: Option<BotExecutionOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason_code: Option<BotReasonCode>,
    pub step_count: u32,
    pub completed_step_count: u32,
    pub pending_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub pending_kind: Option<BotPendingKind>,
    /// Linked Braid task IDs ordered by step ordinal.
    #[serde(default)]
    pub task_ids: Vec<TaskId>,
    /// Currently active managed Braid task IDs belonging to this run.
    #[serde(default)]
    pub active_task_ids: Vec<TaskId>,
    #[serde(default)]
    pub verification_status: BotVerificationStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub accepted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Lightweight list item returned by `bot_list`.
///
/// Explicitly excludes memory Markdown body, full rules, and full transcripts so sidebar/badge
/// refreshes never load private memory text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotSummary {
    pub id: BotId,
    pub revision: u64,
    pub name: String,
    #[serde(default)]
    pub avatar: BotAvatar,
    pub purpose: String,
    pub workspace_id: WorkspaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub ssh_host_id: Option<String>,
    #[serde(default)]
    pub workspace_missing: bool,
    pub coordinator_provider: ProviderId,
    pub worker_count: u32,
    pub enabled: bool,
    pub archived: bool,
    /// SHA-256 hex content revision of `MEMORY.md` without returning its Markdown body.
    pub memory_revision: String,
    /// Active run, or latest run awaiting review/attention, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub current_run: Option<BotRunSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub pending_kind: Option<BotPendingKind>,
    pub pending_count: u32,
    #[serde(default)]
    pub pending_actions: Vec<BotPendingAction>,
    /// Active managed Braid task IDs associated with this Bot's current run.
    #[serde(default)]
    pub active_task_ids: Vec<TaskId>,
    pub daily_usage: BotDailyQuotaUsage,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Strict wire format for one item emitted by the coordinator in `plan` mode.
///
/// Rejects unknown fields (`deny_unknown_fields`) so the model cannot inject IDs, CLI args,
/// environment variables, paths, or nested plans.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotPlanDraftItem {
    pub title: String,
    pub target_key: String,
    pub prompt: String,
}

/// Strict wire format for the top-level JSON object emitted by the coordinator in `plan` mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotPlanDraft {
    pub version: u32,
    pub items: Vec<BotPlanDraftItem>,
}

/// Persisted plan item with backend-assigned ID and resolved target snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotPlanItem {
    /// Backend-assigned ULID; cannot be invented or duplicated during confirmation.
    pub id: BotPlanItemId,
    pub title: String,
    pub target_key: String,
    pub prompt: String,
    /// Target resolved from the Bot's worker whitelist and shown to the user before launch.
    pub resolved_target: BotTarget,
}

/// Structured single-layer execution plan attached to a `plan`-mode [`BotRun`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotPlan {
    pub version: u32,
    pub items: Vec<BotPlanItem>,
    /// SHA-256 hex digest of confirmed items for idempotent replay vs conflict detection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub confirmed_digest: Option<String>,
    /// Timestamp when the user explicitly confirmed this plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub confirmed_at: Option<i64>,
}

/// One user-edited plan item passed to `bot_plan_confirm`.
///
/// Rejects unknown fields (`deny_unknown_fields`) to prevent arbitrary option/env/path injection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotPlanConfirmItem {
    pub id: BotPlanItemId,
    pub title: String,
    pub target_key: String,
    pub prompt: String,
}

/// Input payload for confirming an `awaitingPlan` Run and reserving all worker steps (`bot_plan_confirm`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotPlanConfirmInput {
    pub run_id: BotRunId,
    pub expected_revision: u64,
    pub items: Vec<BotPlanConfirmItem>,
}

/// One managed execution step (coordinator or worker) associated with a Braid Task/Turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotStep {
    pub id: BotStepId,
    pub run_id: BotRunId,
    pub kind: BotStepKind,
    /// Stable 0-based order (`0` for coordinator, `1..=N` for confirmed workers).
    pub ordinal: u32,
    /// Linked confirmed plan item ID (`None` for coordinator).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub plan_item_id: Option<BotPlanItemId>,
    /// Explicit non-prompt display title for this step.
    pub title: String,
    /// Frozen target snapshot used for execution.
    pub target: BotTarget,
    /// Associated Braid task ID (`None` allowed prior to reservation/creation).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub task_id: Option<TaskId>,
    /// Associated managed first turn ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub turn_id: Option<TurnId>,
    /// Last persisted `TaskEventEnvelope.seq` consumed by the Bot runner.
    #[serde(default)]
    pub after_seq: u64,
    #[serde(default)]
    pub status: BotStepStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub stop_reason: Option<StopReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason_code: Option<BotReasonCode>,
    /// Active approval or questionnaire request ID while waiting on user input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub waiting_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub usage: Option<TokenUsage>,
    /// `true` when authoritative token usage was reported for this step.
    #[serde(default)]
    pub usage_known: bool,
    /// Bounded UTF-8 summary excerpt (`<= BOT_MAX_SUMMARY_BYTES`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub summary: Option<String>,
    /// Safe human-readable error/block description (`<= BOT_MAX_ERROR_BYTES`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
    /// `true` if the linked Braid task was deleted while preserving this step's record.
    #[serde(default)]
    pub task_missing: bool,
    /// Isolated Git worktree path retained for manual inspection/cleanup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    /// Isolated Git worktree branch name if created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub diff_stats: Option<DiffStats>,
    /// UTC calendar day (`YYYY-MM-DD`) in which this step's quota was accounted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub billing_day: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub finished_at: Option<i64>,
}

/// Aggregated token usage and completeness metadata for a [`BotResult`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotUsageSummary {
    /// Total input tokens (inclusive of cached tokens, matching `TokenUsage.input`).
    #[serde(default)]
    pub input_tokens: u64,
    /// Total output tokens.
    #[serde(default)]
    pub output_tokens: u64,
    /// Total accounted tokens (`inputTokens + outputTokens`).
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub completeness: BotUsageCompleteness,
    #[serde(default)]
    pub measured_steps: u32,
    #[serde(default)]
    pub unmeasured_steps: u32,
}

/// Per-step structured entry inside [`BotResult`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotResultItem {
    pub step_id: BotStepId,
    pub kind: BotStepKind,
    pub ordinal: u32,
    pub title: String,
    pub target: BotTarget,
    pub status: BotStepStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub stop_reason: Option<StopReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason_code: Option<BotReasonCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub task_id: Option<TaskId>,
    #[serde(default)]
    pub task_missing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub diff_stats: Option<DiffStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub usage: Option<TokenUsage>,
    #[serde(default)]
    pub usage_known: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
    /// Verification evidence status for this item (`Unverified` unless an actual check ran).
    #[serde(default)]
    pub verification_status: BotVerificationStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub verification_note: Option<String>,
}

/// Structured execution outcome for a [`BotRun`].
///
/// Explicitly separates execution outcome, usage completeness, linked Task/Diff stats, and
/// verification evidence status from explicit user acceptance (`BotRun.acceptedAt`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotResult {
    pub outcome: BotExecutionOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub headline: Option<String>,
    #[serde(default)]
    pub items: Vec<BotResultItem>,
    pub usage: BotUsageSummary,
    /// Aggregate verification status; defaults to `Unverified` when no check script was executed.
    #[serde(default)]
    pub verification_status: BotVerificationStatus,
    /// `true` only when real verification evidence exists (never inferred from model claims).
    #[serde(default)]
    pub has_verification_evidence: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub verification_note: Option<String>,
    #[serde(default = "default_diff_stats")]
    pub diff_stats: DiffStats,
    pub generated_at: i64,
}

/// Full persisted state of one Bot delegation Run (`bot_run_get`, `bot_run_start`, etc.).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRun {
    pub id: BotRunId,
    pub bot_id: BotId,
    /// Client idempotency key unique per `(botId, requestId)`.
    pub request_id: String,
    /// Monotonically increasing optimistic-concurrency revision (starts at `1`).
    pub revision: u64,
    pub mode: BotRunMode,
    pub goal: String,
    pub profile_revision: u64,
    pub memory_revision: String,
    pub workspace_id: WorkspaceId,
    /// Git HEAD commit pinned at run intake (committed baseline only; excludes uncommitted edits).
    pub base_commit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    pub status: BotRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason_code: Option<BotReasonCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub plan: Option<BotPlan>,
    /// Bounded raw coordinator text preserved on plan parse failure so users can inspect and reopen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub raw_plan_output: Option<String>,
    #[serde(default)]
    pub steps: Vec<BotStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub result: Option<BotResult>,
    /// Explicit user acceptance timestamp set only by `bot_run_accept` (separate from `result`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub accepted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Input payload for starting a new Bot delegation Run (`bot_run_start`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRunStartInput {
    pub bot_id: BotId,
    /// Client-generated ULID/UUID reused across timeout retries for idempotent deduplication.
    pub request_id: String,
    pub mode: BotRunMode,
    pub goal: String,
    pub expected_profile_revision: u64,
    pub expected_memory_revision: String,
}

/// Keyset pagination cursor for `bot_run_list`, encoding `(createdAt, id)` in descending order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRunCursor {
    pub created_at: i64,
    pub id: BotRunId,
}

/// One page of lightweight [`BotRunSummary`] entries ordered by `(createdAt DESC, id DESC)`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRunPage {
    #[serde(default)]
    pub items: Vec<BotRunSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub next_cursor: Option<BotRunCursor>,
    pub has_more: bool,
}

impl BotRunPage {
    /// Clamps an optional caller-supplied page size into the frozen `1..=100` range (default `20`).
    pub const fn clamp_limit(limit: Option<u32>) -> u32 {
        match limit {
            Some(0) => 1,
            Some(v) if v > BOT_RUN_LIST_MAX_LIMIT => BOT_RUN_LIST_MAX_LIMIT,
            Some(v) => v,
            None => BOT_RUN_LIST_DEFAULT_LIMIT,
        }
    }
}

/// Input payload for explicitly accepting a completed Run in `review` status (`bot_run_accept`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRunAcceptInput {
    pub run_id: BotRunId,
    pub expected_revision: u64,
}

/// Explicit reconciliation action requested by the user for a [`BotRun`] stuck in `reconciling` (v1.67).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BotReconcileAction {
    /// Re-probe live session/process state and persisted events; settles and releases the slot if proven stopped.
    Reprobe,
    /// User manually confirms the remote/child process has stopped; forces settlement out of `reconciling` and releases the execution slot with a redacted audit entry.
    ConfirmStopped,
}

/// Input payload for reconciling a Run stuck in `reconciling` status (`bot_run_reconcile`, v1.67).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotRunReconcileInput {
    pub run_id: BotRunId,
    pub expected_revision: u64,
    pub action: BotReconcileAction,
}

/// One active Run targeted by `bot_stop_all`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotStopItem {
    pub bot_id: BotId,
    pub bot_name: String,
    pub run_id: BotRunId,
    pub outcome: BotStopOutcome,
    pub status: BotRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reason_code: Option<BotReasonCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub message: Option<String>,
    /// Managed Braid task IDs targeted for stop (never includes ordinary non-bot tasks).
    #[serde(default)]
    pub affected_task_ids: Vec<TaskId>,
}

/// Idempotent report returned by `bot_stop_all`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BotStopReport {
    pub requested_at: i64,
    #[serde(default)]
    pub items: Vec<BotStopItem>,
    pub requested_count: u32,
    pub unverified_count: u32,
}
