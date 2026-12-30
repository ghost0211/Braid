//! Input, output, and internal snapshot types for [`crate::Bots`].

use braid_protocol::{
    BotAuditAction, BotAvatar, BotDailyQuotaUsage, BotId, BotLimits, BotPlan, BotPlanConfirmItem,
    BotReasonCode, BotResult, BotRun, BotRunId, BotRunMode, BotRunStatus, BotStep, BotStepId,
    BotStepKind, BotStepStatus, BotStopOutcome, BotTarget, DiffStats, StopReason, TaskId,
    TokenUsage, TurnId,
};
use serde::{Deserialize, Serialize};

pub(super) const STORED_BOT_CONFIG_VERSION: u32 = 1;

/// Versioned Bot configuration JSON stored inside `bots.config_json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StoredBotConfig {
    pub schema_version: u32,
    pub avatar: BotAvatar,
    pub purpose: String,
    pub rules: String,
    pub coordinator: BotTarget,
    pub workers: Vec<BotTarget>,
    pub limits: BotLimits,
}

/// Frozen Bot configuration snapshot persisted on `bot_runs.frozen_config_json` at intake and confirmation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FrozenRunConfig {
    pub schema_version: u32,
    pub bot_revision: u64,
    pub memory_revision: String,
    pub workspace_id: String,
    pub ssh_host_id: Option<String>,
    pub coordinator: BotTarget,
    pub workers: Vec<BotTarget>,
    pub limits: BotLimits,
}

/// Input for synchronizing a Bot's persisted `memory_revision` after WP-156/159 writes or reloads `MEMORY.md`.
#[derive(Debug, Clone)]
pub struct UpdateMemoryRevisionInput {
    pub bot_id: BotId,
    /// When `Some`, enforces optimistic concurrency (`MemoryConflict`), forbids mutation while
    /// archived/workspace-missing/active-run, and records `MemorySaved` / `MemoryCleared` (or
    /// `MemoryConflict` on mismatch). When `None`, resynchronizes stored `memory_revision` after
    /// an external disk read without mutating `bots.revision`.
    pub expected_memory_revision: Option<String>,
    /// New SHA-256 hex content digest of `MEMORY.md` (`BOT_EMPTY_MEMORY_REVISION` when empty).
    pub new_memory_revision: String,
    /// Marks whether the memory file was explicitly cleared (`MemoryCleared` vs `MemorySaved`).
    pub is_cleared: bool,
}

/// Input for atomically creating a new Bot Run (with pre-allocated coordinator step) or
/// idempotently replaying an existing Run for the same `(bot_id, request_id)`.
#[derive(Debug, Clone)]
pub struct CreateBotRunInput {
    pub bot_id: BotId,
    /// Client-generated idempotency key unique per `(bot_id, request_id)`.
    pub request_id: String,
    pub mode: BotRunMode,
    pub goal: String,
    pub expected_profile_revision: u64,
    pub expected_memory_revision: String,
    /// Git HEAD commit pinned before entering the SQL transaction.
    pub base_commit: String,
    /// Optional Git branch name pinned before entering the SQL transaction.
    pub base_branch: Option<String>,
    /// Explicit non-prompt display title for the coordinator step.
    pub coordinator_step_title: String,
    /// Optional caller-supplied Run ID; ULID generated automatically when `None`.
    pub run_id: Option<BotRunId>,
    /// Optional caller-supplied coordinator Step ID; ULID generated automatically when `None`.
    pub coordinator_step_id: Option<BotStepId>,
    /// Optional caller-supplied pre-allocated coordinator Task ID; ULID generated when `None`.
    pub coordinator_task_id: Option<TaskId>,
    /// Optional caller-supplied pre-allocated coordinator Turn ID; ULID generated when `None`.
    pub coordinator_turn_id: Option<TurnId>,
}

/// Outcome of [`crate::Bots::create_or_reuse_run`].
#[derive(Debug, Clone, PartialEq)]
pub struct CreateBotRunOutcome {
    pub run: BotRun,
    /// `true` when an existing Run matched `(bot_id, request_id)` and request fingerprint.
    pub replayed: bool,
}

/// Input for persisting a validated coordinator plan draft and transitioning `planning -> awaitingPlan`.
#[derive(Debug, Clone)]
pub struct RecordPlanDraftInput {
    pub run_id: BotRunId,
    pub expected_revision: u64,
    pub plan: BotPlan,
}

/// Optional caller-supplied pre-allocated IDs for one confirmed worker step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreallocatedStepIds {
    pub step_id: BotStepId,
    pub task_id: TaskId,
    pub turn_id: TurnId,
}

/// Input for atomically confirming an `awaitingPlan` Run and reserving all worker steps.
#[derive(Debug, Clone)]
pub struct ConfirmPlanInput {
    pub run_id: BotRunId,
    pub expected_revision: u64,
    /// User-edited plan items validated against original plan IDs and the Bot's worker whitelist.
    pub items: Vec<BotPlanConfirmItem>,
    /// Optional pre-allocated IDs (must match `items.len()` when `Some`); ULIDs generated when `None`.
    pub preallocated_ids: Option<Vec<PreallocatedStepIds>>,
}

/// Outcome of [`crate::Bots::confirm_plan_and_reserve_workers`].
#[derive(Debug, Clone, PartialEq)]
pub struct ConfirmPlanOutcome {
    pub run: BotRun,
    /// `true` when the exact same confirmed item set was replayed idempotently.
    pub replayed: bool,
}

/// Outcome of an atomic one-shot [`crate::Bots::claim_step_launch`] attempt.
#[derive(Debug, Clone, PartialEq)]
pub enum StepLaunchClaim {
    /// This caller won the one-shot CAS (`launch_claimed: 0 -> 1`, `status: reserved -> preparing`,
    /// `billing_day` assigned/recomputed for the current UTC day). Only this caller may launch.
    Claimed(BotStep),
    /// Another caller already claimed this step, or the step is no longer in `reserved` state.
    AlreadyClaimed { step: BotStep },
    /// Launch was blocked/cancelled by cancel intent, Bot disable/archive, missing workspace,
    /// or same-day / cross-day Step or Token quota checks. Step reservation was released.
    Blocked {
        step: BotStep,
        reason: BotReasonCode,
    },
}

/// Input for transitioning a claimed `preparing` step into `running` after worktree/task setup.
#[derive(Debug, Clone)]
pub struct MarkStepRunningInput {
    pub step_id: BotStepId,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
}

/// One launched managed step requiring active cancellation by the execution layer (WP-158/159).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotCancelTarget {
    pub bot_id: BotId,
    pub run_id: BotRunId,
    pub step_id: BotStepId,
    pub kind: BotStepKind,
    pub ordinal: u32,
    pub task_id: Option<TaskId>,
    pub turn_id: Option<TurnId>,
    pub previous_status: BotStepStatus,
}

/// Outcome of [`crate::Bots::request_run_cancel`].
#[derive(Debug, Clone, PartialEq)]
pub struct CancelRunOutcome {
    pub run: BotRun,
    /// Number of unstarted (`launch_claimed = 0`) steps immediately cancelled with quota released.
    pub cancelled_unstarted_steps: u32,
    /// Launched steps (`launch_claimed = 1`) still requiring live stop confirmation; quota NOT released.
    pub stop_targets: Vec<BotCancelTarget>,
    /// `true` when the Run had already released its active slot (late cancel did not overwrite result).
    pub already_finished: bool,
}

/// Per-run cancellation plan produced by [`crate::Bots::request_stop_all`].
#[derive(Debug, Clone, PartialEq)]
pub struct StopAllRunPlan {
    pub bot_id: BotId,
    pub bot_name: String,
    pub run: BotRun,
    pub immediate_outcome: BotStopOutcome,
    pub cancelled_unstarted_steps: u32,
    pub stop_targets: Vec<BotCancelTarget>,
}

/// Atomic snapshot of all slot-occupying Bot Runs targeted by [`crate::Bots::request_stop_all`].
#[derive(Debug, Clone, PartialEq)]
pub struct StopAllPlan {
    pub requested_at: i64,
    pub runs: Vec<StopAllRunPlan>,
}

/// Waiting or resumed execution state for [`crate::Bots::set_step_waiting`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepWaitingState {
    /// Resumed running (clears `waiting_request_id`).
    Running,
    /// Waiting on a tool permission request (`ApprovalBroker`).
    Approval,
    /// Waiting on an interactive questionnaire request.
    Question,
}

/// Input for updating a step's approval/question waiting state and optional monotonic `after_seq`.
#[derive(Debug, Clone)]
pub struct SetStepWaitingInput {
    pub step_id: BotStepId,
    pub state: StepWaitingState,
    /// Active approval or questionnaire `request_id` (ignored/cleared when `state == Running`).
    pub request_id: Option<String>,
    /// Optional monotonic `after_seq` cursor update applied in the same transaction.
    pub after_seq: Option<u64>,
}

/// Input for atomically advancing `after_seq`, settling UTC daily token usage once, and finishing a step.
#[derive(Debug, Clone)]
pub struct SettleStepInput {
    pub step_id: BotStepId,
    /// Target terminal status (`Completed`, `Incomplete`, `Failed`, `Cancelled`, `Blocked`, `Interrupted`).
    pub status: BotStepStatus,
    pub stop_reason: Option<StopReason>,
    pub reason_code: Option<BotReasonCode>,
    /// Monotonic event cursor to advance (`after_seq = MAX(after_seq, input.after_seq)`).
    pub after_seq: Option<u64>,
    /// Authoritative token usage (`input + output`; `None` marks usage unknown for launched steps).
    pub usage: Option<TokenUsage>,
    /// Bounded UTF-8 summary excerpt (`<= BOT_MAX_SUMMARY_BYTES`).
    pub summary: Option<String>,
    /// Safe human-readable error/block description (`<= BOT_MAX_ERROR_BYTES`).
    pub error: Option<String>,
    pub diff_stats: Option<DiffStats>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
}

/// Outcome of [`crate::Bots::settle_and_finish_step`].
#[derive(Debug, Clone, PartialEq)]
pub struct SettleStepOutcome {
    pub step: BotStep,
    /// `true` when this call performed the single authoritative settlement; `false` on duplicate replay.
    pub newly_settled: bool,
    /// Recomputed UTC daily quota usage for this Bot on the step's billing day.
    pub daily_usage: BotDailyQuotaUsage,
}

/// Input for finalizing a slot-occupying Run into `review`, `partial`, `failed`, `cancelled`, or `interrupted`.
#[derive(Debug, Clone)]
pub struct FinalizeRunInput {
    pub run_id: BotRunId,
    /// Optional optimistic revision guard (`None` skips revision equality check).
    pub expected_revision: Option<u64>,
    /// Target slot-releasing non-`Accepted` status (`Review`, `Partial`, `Failed`, `Cancelled`, `Interrupted`).
    pub status: BotRunStatus,
    pub reason_code: Option<BotReasonCode>,
    pub error: Option<String>,
    /// Optional bounded raw coordinator output preserved on plan parse failure (`<= BOT_MAX_PLAN_JSON_BYTES`).
    pub raw_plan_output: Option<String>,
    pub result: Option<BotResult>,
}

/// Input for marking a Run (and specified or all active launched steps) `reconciling` (keeps slot held).
#[derive(Debug, Clone)]
pub struct MarkRunReconcilingInput {
    pub run_id: BotRunId,
    pub expected_revision: Option<u64>,
    /// Specific active step IDs to mark `reconciling`; empty marks all active launched steps.
    pub step_ids: Vec<BotStepId>,
    pub reason_code: BotReasonCode,
    pub error: Option<String>,
}

/// Input for resolving a recoverable/reconciling Run into `interrupted` (releases active slot).
#[derive(Debug, Clone)]
pub struct MarkRunInterruptedInput {
    pub run_id: BotRunId,
    pub expected_revision: Option<u64>,
    pub reason_code: BotReasonCode,
    pub error: Option<String>,
    /// Optional structured result; when `None`, synthesized safely from persisted steps.
    pub result: Option<BotResult>,
}

/// Input for appending one redacted entry to `bot_audit`.
///
/// Structurally prohibits storing prompts, rules, memory markdown, or model text.
#[derive(Debug, Clone)]
pub struct AppendBotAuditInput {
    pub bot_id: BotId,
    pub run_id: Option<BotRunId>,
    pub step_id: Option<BotStepId>,
    pub action: BotAuditAction,
    pub revision: Option<u64>,
    pub reason_code: Option<BotReasonCode>,
}

/// Filter parameters for [`crate::Bots::list_audit`].
#[derive(Debug, Clone, Default)]
pub struct BotAuditQuery {
    pub bot_id: Option<BotId>,
    pub run_id: Option<BotRunId>,
    /// Maximum entries to return (default `100`, clamped to `1..=500`).
    pub limit: Option<u32>,
}

/// Internal runtime persistence metadata of a [`BotStep`] exposed for WP-158 execution & WP-159 recovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotStepRuntimeMeta {
    pub step_id: BotStepId,
    pub run_id: BotRunId,
    pub bot_id: BotId,
    pub launch_claimed: bool,
    pub launch_claimed_at: Option<i64>,
    pub cancel_requested_at: Option<i64>,
    pub usage_settled: bool,
    pub settled_tokens: u64,
}
