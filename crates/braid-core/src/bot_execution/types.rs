//! Public request, outcome, cancellation, activity, and reconciliation DTOs for `bot_execution`.

use std::time::Duration;

use braid_protocol::{
    BotDailyQuotaUsage, BotReasonCode, BotRunId, BotStep, BotStepId, BotStepStatus,
    BotVerificationStatus, DiffStats, StopReason, TaskId, TokenUsage, TurnId, WorkspaceId,
};
use tokio::sync::watch;

/// Default timeout waiting for a live provider session to emit `TurnCompleted` after `cancel()`.
pub const DEFAULT_CANCEL_CONFIRM_TIMEOUT: Duration = Duration::from_secs(10);

/// Default background liveness fallback interval while watching a managed turn.
pub const DEFAULT_LIVENESS_POLL_INTERVAL: Duration = Duration::from_millis(500);

/// Git baseline resolved from a workspace's committed `HEAD` at Run intake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedGitHead {
    /// Full 40- or 64-character hexadecimal commit OID.
    pub base_commit: String,
    /// Optional short branch name checked out on the workspace (`None` if detached `HEAD`).
    pub base_branch: Option<String>,
}

/// Request handed by WP-159 (`BotRunner`) to [`crate::bot_execution::BotStepExecutor::execute_step`]
/// to run one atomically pre-reserved [`BotStep`].
#[derive(Debug, Clone)]
pub struct ExecuteBotStepRequest {
    /// Reserved step ID created by WP-155 (`create_or_reuse_run` or `confirm_plan_and_reserve_workers`).
    pub step_id: BotStepId,
    /// Owning Run ID (verified against the persisted `BotStep` row before launch).
    pub run_id: BotRunId,
    /// Bound Git workspace ID from the frozen Run configuration.
    pub workspace_id: WorkspaceId,
    /// Expected SSH host ID bound to the Bot (`None` for local Git workspaces).
    pub expected_ssh_host_id: Option<String>,
    /// Exact committed Git OID pinned at Run intake (never `"HEAD"` or a moving branch name).
    pub base_commit: String,
    /// Explicit non-prompt task title displayed in Braid's task list.
    pub explicit_title: String,
    /// Bounded prompt text assembled by WP-156 (`assemble_coordinator_prompt` / `assemble_worker_prompt`).
    pub prompt_text: String,
    /// Optional single-step execution timeout after launch (including approval/question wait).
    /// When elapsed, the executor requests turn-scoped cancellation and awaits confirmation.
    pub step_timeout: Option<Duration>,
    /// Maximum time to wait for a provider to confirm `TurnCompleted` after sending `cancel()`.
    /// If confirmation times out, returns [`BotStepExecutionResult::NeedsReconciliation`] rather
    /// than falsely reporting stopped.
    pub cancel_confirm_timeout: Duration,
    /// Optional shutdown signal (e.g. desktop app exit). When signaled `true`, watching stops
    /// cleanly without forging a terminal step status so startup recovery reconciles persisted data.
    pub shutdown_rx: Option<watch::Receiver<bool>>,
}

impl ExecuteBotStepRequest {
    /// Creates a request with standard cancellation confirmation timeout and no shutdown receiver.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        step_id: BotStepId,
        run_id: BotRunId,
        workspace_id: WorkspaceId,
        expected_ssh_host_id: Option<String>,
        base_commit: String,
        explicit_title: String,
        prompt_text: String,
    ) -> Self {
        Self {
            step_id,
            run_id,
            workspace_id,
            expected_ssh_host_id,
            base_commit,
            explicit_title,
            prompt_text,
            step_timeout: None,
            cancel_confirm_timeout: DEFAULT_CANCEL_CONFIRM_TIMEOUT,
            shutdown_rx: None,
        }
    }
}

/// Terminal settled result produced by executing one managed [`BotStep`].
#[derive(Debug, Clone)]
pub struct SettledBotStep {
    /// Persisted [`BotStep`] row returned by `Store::bots().settle_and_finish_step`.
    pub step: BotStep,
    /// `true` when this call performed the one-time settlement; `false` on idempotent replay.
    pub newly_settled: bool,
    /// Updated UTC daily quota usage after settlement.
    pub daily_usage: BotDailyQuotaUsage,
    /// Untruncated final assistant response text from the managed turn (for WP-159 `plan` mode
    /// JSON parsing). `None` when the turn emitted no non-empty assistant text.
    pub raw_assistant_text: Option<String>,
    /// `true` when a user subsequently started a follow-up turn on the linked Task.
    /// The managed turn's outcome is never overwritten by subsequent user turns.
    pub taken_over: bool,
    /// Explicit verification status — always [`BotVerificationStatus::Unverified`] unless an
    /// explicit verification script ran under Braid control.
    pub verification_status: BotVerificationStatus,
}

/// Unverified execution state handed back to WP-159 so the Run/Step can be marked `reconciling`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileBotStep {
    pub step_id: BotStepId,
    pub task_id: Option<TaskId>,
    pub turn_id: Option<TurnId>,
    pub reason_code: BotReasonCode,
    pub after_seq: u64,
    pub message: String,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
}

/// End-to-end result returned by [`crate::bot_execution::BotStepExecutor::execute_step`].
#[derive(Debug, Clone)]
pub enum BotStepExecutionResult {
    /// Another launcher already won `claim_step_launch`; caller must do nothing.
    AlreadyClaimed { step: BotStep },
    /// `claim_step_launch` atomically blocked/cancelled the reserved step (e.g. cancelled, disabled,
    /// or over UTC budget).
    Blocked {
        step: BotStep,
        reason: BotReasonCode,
    },
    /// Step reached a verifiable terminal outcome and has been settled once in SQLite.
    Settled(SettledBotStep),
    /// Step stopped watching with an unverified remote/process state (e.g. SSH disconnect, cancel
    /// confirmation timeout, or app shutdown before terminal persistence). Caller (WP-159) should
    /// mark the Run/Step `reconciling` and never fabricate a stopped/completed result.
    NeedsReconciliation(ReconcileBotStep),
}

/// Result of a turn-scoped managed cancellation request (`cancel_managed_turn` / `cancel_step`).
#[derive(Debug, Clone, PartialEq)]
pub enum ManagedCancelOutcome {
    /// Confirmed stopped/cancelled for this exact `(task_id, turn_id)` (pre-launch, queued,
    /// prepared, waiting on approval/question, or provider confirmed `StopReason::Cancelled`).
    Stopped { task_id: TaskId, turn_id: TurnId },
    /// Cancellation signal was dispatched to the active managed turn without waiting for async
    /// confirmation (used when `wait_timeout == Duration::ZERO`).
    CancelRequested { task_id: TaskId, turn_id: TurnId },
    /// The managed turn had already reached a terminal outcome before cancellation took effect;
    /// its persisted result is preserved untouched.
    AlreadyFinished {
        task_id: TaskId,
        turn_id: TurnId,
        stop_reason: Option<StopReason>,
    },
    /// The linked Task is no longer running this managed turn (e.g. user took over and started a
    /// subsequent turn). Cancellation was strictly skipped so the user's turn is untouched.
    TurnNotOwned {
        task_id: TaskId,
        turn_id: TurnId,
        taken_over: bool,
        managed_turn_stop_reason: Option<StopReason>,
    },
    /// The linked Task row was deleted.
    TaskDeleted { task_id: TaskId, turn_id: TurnId },
    /// Stop could not be verified (cancel RPC failed/timed out, SSH disconnected, or process state
    /// is unknown). Caller (WP-159) must mark `reconciling` and never falsely report stopped.
    Unverified {
        task_id: TaskId,
        turn_id: TurnId,
        reason_code: BotReasonCode,
        message: String,
    },
}

impl ManagedCancelOutcome {
    /// Returns `true` when the managed turn is provably no longer running.
    pub const fn is_confirmed_inactive(&self) -> bool {
        matches!(
            self,
            Self::Stopped { .. }
                | Self::AlreadyFinished { .. }
                | Self::TurnNotOwned { .. }
                | Self::TaskDeleted { .. }
        )
    }

    /// Returns `true` when stop verification failed and requires `reconciling`.
    pub const fn is_unverified(&self) -> bool {
        matches!(self, Self::Unverified { .. })
    }
}

/// Live activity status of one specific managed `(task_id, turn_id)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedTurnActivity {
    /// Preparing worktree or initial task setup prior to provider dispatch.
    Preparing,
    /// Waiting in [`crate::TaskScheduler`] FIFO queue for this exact `(task_id, turn_id)`.
    Queued,
    /// Actively executing on a live provider session for this exact `(task_id, turn_id)`.
    Running,
    /// Paused awaiting user response to a tool permission request.
    WaitingApproval { request_id: Option<String> },
    /// Paused awaiting user response to an interactive questionnaire.
    WaitingQuestion { request_id: Option<String> },
    /// Provably no longer running (completed, cancelled, failed, disconnected locally, or taken over).
    Inactive,
    /// Linked Task row no longer exists.
    TaskDeleted,
    /// Persisted state shows unfinished/active or remote SSH transport dropped without a verifiable
    /// live session; requires reconciliation.
    Unknown,
}

impl ManagedTurnActivity {
    /// Returns `true` while the managed turn is actively executing, queued, preparing, or waiting.
    pub const fn is_active(&self) -> bool {
        matches!(
            self,
            Self::Preparing
                | Self::Queued
                | Self::Running
                | Self::WaitingApproval { .. }
                | Self::WaitingQuestion { .. }
        )
    }

    /// Returns `true` when the runtime cannot verify whether the remote/local process has exited.
    pub const fn is_unknown(&self) -> bool {
        matches!(self, Self::Unknown)
    }
}

/// Terminal outcome extracted solely from persisted `(task_id, turn_id)` events, Turn rows,
/// and read-only Git worktree diff stats.
#[derive(Debug, Clone, PartialEq)]
pub struct ExtractedStepOutcome {
    pub status: BotStepStatus,
    pub stop_reason: Option<StopReason>,
    pub reason_code: Option<BotReasonCode>,
    pub after_seq: u64,
    /// Full untruncated final assistant message text from this managed turn (never from later turns).
    pub raw_assistant_text: Option<String>,
    /// Bounded UTF-8 summary excerpt (`<= BOT_MAX_SUMMARY_BYTES`) ready for `bot_steps.summary`.
    pub summary: Option<String>,
    /// Bounded UTF-8 safe error text (`<= BOT_MAX_ERROR_BYTES`) ready for `bot_steps.error`.
    pub error: Option<String>,
    /// Authoritative token usage from the managed turn (`None` if unreported; never fabricated as 0
    /// after a model call).
    pub usage: Option<TokenUsage>,
    /// `true` iff `usage.is_some()`.
    pub usage_known: bool,
    /// Read-only Git diff statistics for the managed turn (including uncommitted worktree edits).
    pub diff_stats: Option<DiffStats>,
    /// Always [`BotVerificationStatus::Unverified`] unless an explicit verification command ran.
    pub verification_status: BotVerificationStatus,
    /// `true` when the user started one or more subsequent turns on this Task after the managed turn.
    pub taken_over: bool,
}

/// Result of reading/reconciling a managed step solely from persisted SQLite data and runtime state.
///
/// Reused uniformly across normal completion, `EventBus` `Lagged` catch-up, stream closure,
/// and WP-159 startup recovery.
#[derive(Debug, Clone, PartialEq)]
pub enum PersistedStepOutcome {
    /// Reserved step was never claimed for launch (`launch_claimed == false`).
    /// Startup recovery must never auto-dispatch it.
    NotLaunched { step: BotStep },
    /// Step already has a terminal status persisted in `bot_steps`.
    AlreadySettled { step: BotStep },
    /// Managed turn reached a terminal outcome extracted from persisted events/turns/diff.
    Settled(ExtractedStepOutcome),
    /// Managed turn is still actively executing or waiting in-process.
    StillRunning {
        activity: ManagedTurnActivity,
        after_seq: u64,
        waiting_request_id: Option<String>,
    },
    /// Linked Task row was deleted from SQLite.
    TaskDeleted { after_seq: u64 },
    /// Managed turn has no terminal event and is not live in-process.
    ///
    /// - When `transport_unverified == true` (e.g. SSH disconnect or active remote state with no
    ///   live session), WP-159 should keep the Run/Step in `reconciling`.
    /// - When `transport_unverified == false` (e.g. local task proven stopped on restart after
    ///   `recover_interrupted_tasks` or crash before Task creation), WP-159 can mark `interrupted`.
    MissingTerminal {
        after_seq: u64,
        transport_unverified: bool,
        task_never_created: bool,
        reason_code: BotReasonCode,
        error: String,
    },
}
