//! Startup recovery and persisted reconciliation for active Bot Runs.
//!
//! Strictly executes AFTER `BraidCore::recover_interrupted_tasks()` so interrupted local Braid
//! tasks have already transitioned to `Disconnected` with `INTERRUPTED_RECOVERY_NOTICE`.
//!
//! Guarantees:
//! - NEVER re-dispatches `NotLaunched` (`launch_claimed == false`) steps.
//! - Preserves valid `awaitingPlan` runs for user confirmation; safely cancels `awaitingPlan`
//!   runs whose Bot is disabled/archived or whose bound workspace is missing/invalidated.
//! - Performs one-time persisted settlement for steps whose managed turns actually completed
//!   before the crash (including parsing a completed `plan`-mode coordinator reply).
//! - Marks remote/SSH or unverified transport drops as `reconciling` without guessing stopped.
//! - Marks locally proven interrupted runs as `interrupted` (or `partial` / `review` when some
//!   or all steps already succeeded before restart).

use braid_protocol::{
    BOT_MAX_PLAN_JSON_BYTES, BotAuditAction, BotReasonCode, BotReconcileAction, BotRun, BotRunId,
    BotRunMode, BotRunReconcileInput, BotRunStatus, BotStep, BotStepKind, BotStepStatus,
    TokenUsage,
};
use braid_store::{
    AppendBotAuditInput, FinalizeRunInput, MarkRunInterruptedInput, MarkRunReconcilingInput,
    RecordPlanDraftInput, SettleStepInput,
};
use tracing::{debug, info, warn};

use crate::bot_context::{
    parse_coordinator_plan, scan_for_secrets, truncate_error_text, truncate_utf8_bytes,
};
use crate::bot_execution::{BotExecutionError, ExtractedStepOutcome, PersistedStepOutcome};
use crate::bot_runner::aggregate::{
    RunSettlementDecision, build_cancelled_result, build_plan_rejected_result,
    classify_and_aggregate_run, redact_bot_run_secrets, sanitize_summary_text,
};
use crate::bot_runner::error::{
    bot_not_found, bot_reason_error, run_store_retry, sanitize_error_opt, sanitize_error_text,
};
use crate::bot_runner::runner::BotRunner;
use crate::error::{BraidError, Result};

/// Per-run recovery outcome recorded in [`BotRecoveryReport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BotRunRecoveryAction {
    PreservedAwaitingPlan,
    DraftRecordedAwaitingPlan,
    Finalized(BotRunStatus),
    MarkedInterrupted,
    MarkedReconciling,
    KeptReconciling,
    Cancelled,
}

/// Summary report returned by [`BotRunner::recover_bots_on_startup`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotRecoveryReport {
    pub scanned_runs: usize,
    pub preserved_awaiting_plan: usize,
    pub settled_runs: usize,
    pub interrupted_runs: usize,
    pub reconciling_runs: usize,
    pub cancelled_runs: usize,
    pub actions: Vec<(BotRunId, BotRunRecoveryAction)>,
}

impl BotRecoveryReport {
    /// Returns `true` when no recoverable runs were scanned.
    pub fn is_empty(&self) -> bool {
        self.scanned_runs == 0
    }
}

enum CachedCoordinatorText {
    NotFetched,
    Fetched(Option<String>),
}

struct SettledRunResult {
    run: BotRun,
    action: BotRunRecoveryAction,
}

impl BotRunner {
    /// Scans all slot-occupying Bot Runs on startup and reconciles them strictly from persisted
    /// SQLite data without ever auto-re-dispatching unlaunched steps.
    ///
    /// Must be invoked strictly AFTER `BraidCore::recover_interrupted_tasks()`.
    pub async fn recover_bots_on_startup(&self) -> Result<BotRecoveryReport> {
        let recoverable = run_store_retry!(self.bots_repo().list_recoverable_runs()).await?;
        let mut report = BotRecoveryReport {
            scanned_runs: recoverable.len(),
            ..BotRecoveryReport::default()
        };

        for run in recoverable {
            match self.recover_single_run(run).await {
                Ok((run_id, action)) => {
                    match &action {
                        BotRunRecoveryAction::PreservedAwaitingPlan
                        | BotRunRecoveryAction::DraftRecordedAwaitingPlan => {
                            report.preserved_awaiting_plan += 1;
                        }
                        BotRunRecoveryAction::Finalized(BotRunStatus::Cancelled)
                        | BotRunRecoveryAction::Cancelled => {
                            report.cancelled_runs += 1;
                        }
                        BotRunRecoveryAction::Finalized(_) => {
                            report.settled_runs += 1;
                        }
                        BotRunRecoveryAction::MarkedInterrupted => {
                            report.interrupted_runs += 1;
                        }
                        BotRunRecoveryAction::MarkedReconciling
                        | BotRunRecoveryAction::KeptReconciling => {
                            report.reconciling_runs += 1;
                        }
                    }
                    report.actions.push((run_id, action));
                }
                Err(err) => {
                    warn!(error = %err, "Failed to recover one active Bot run during startup");
                }
            }
        }

        if report.scanned_runs > 0 {
            info!(
                scanned = report.scanned_runs,
                preserved = report.preserved_awaiting_plan,
                settled = report.settled_runs,
                interrupted = report.interrupted_runs,
                reconciling = report.reconciling_runs,
                cancelled = report.cancelled_runs,
                "Completed startup Bot run recovery"
            );
        }

        Ok(report)
    }

    async fn recover_single_run(&self, run: BotRun) -> Result<(BotRunId, BotRunRecoveryAction)> {
        let run_id = run.id.clone();

        // 1. `awaitingPlan`: keep waiting if Bot & workspace remain valid; otherwise cancel safely.
        if run.status == BotRunStatus::AwaitingPlan {
            if let Some(cancel_reason) = self.awaiting_plan_invalidation_reason(&run).await? {
                let _ =
                    run_store_retry!(self.bots_repo().request_run_cancel(&run_id, cancel_reason))
                        .await?;
                return Ok((run_id, BotRunRecoveryAction::Cancelled));
            }
            return Ok((run_id, BotRunRecoveryAction::PreservedAwaitingPlan));
        }

        // 2. Reconcile every non-terminal step strictly from persisted SQLite data (never re-dispatch!).
        let mut unverified_step_ids: Vec<String> = Vec::new();
        let mut unverified_reason: Option<BotReasonCode> = None;
        let mut unverified_error: Option<String> = None;
        let mut coordinator_raw_text = CachedCoordinatorText::NotFetched;

        for step in &run.steps {
            if step.status.is_terminal() {
                continue;
            }

            let reconciled = self.executor.reconcile_step_from_store(&step.id).await;
            match reconciled {
                Ok(PersistedStepOutcome::AlreadySettled { .. }) => {}
                Ok(PersistedStepOutcome::NotLaunched { .. }) => {
                    // STRICTLY NEVER RE-DISPATCH unlaunched steps on restart.
                    let (status, reason, error) = if run.status == BotRunStatus::Cancelling {
                        (
                            BotStepStatus::Cancelled,
                            run.reason_code.unwrap_or(BotReasonCode::UserCancelled),
                            None,
                        )
                    } else {
                        (
                            BotStepStatus::Interrupted,
                            BotReasonCode::InterruptedOnRestart,
                            Some(truncate_error_text(
                                "应用重启前该步骤尚未启动，未自动重发。",
                            )),
                        )
                    };
                    let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(
                        SettleStepInput {
                            step_id: step.id.clone(),
                            status,
                            stop_reason: None,
                            reason_code: Some(reason),
                            after_seq: None,
                            usage: None,
                            summary: None,
                            error: error.clone(),
                            diff_stats: None,
                            worktree_path: None,
                            worktree_branch: None,
                        }
                    ))
                    .await?;
                }
                Ok(PersistedStepOutcome::Settled(extracted)) => {
                    if step.kind == BotStepKind::Coordinator {
                        coordinator_raw_text =
                            CachedCoordinatorText::Fetched(extracted.raw_assistant_text.clone());
                    }
                    self.settle_extracted_step(step, &extracted).await?;
                }
                Ok(PersistedStepOutcome::TaskDeleted { after_seq }) => {
                    self.settle_task_deleted_step(step, after_seq).await?;
                }
                Ok(PersistedStepOutcome::MissingTerminal {
                    after_seq,
                    transport_unverified: true,
                    reason_code,
                    error,
                    ..
                }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    unverified_step_ids.push(step.id.clone());
                    if unverified_reason.is_none() {
                        unverified_reason = Some(reason_code);
                        unverified_error = Some(sanitize_error_text(&error));
                    }
                }
                Ok(PersistedStepOutcome::MissingTerminal {
                    after_seq,
                    transport_unverified: false,
                    task_never_created,
                    reason_code,
                    error,
                }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    let safe_error = sanitize_error_text(&error);
                    let (status, settle_reason, settle_error, usage) =
                        if run.status == BotRunStatus::Cancelling && task_never_created {
                            (
                                BotStepStatus::Cancelled,
                                run.reason_code.unwrap_or(BotReasonCode::UserCancelled),
                                None,
                                Some(zero_usage()),
                            )
                        } else {
                            (
                                BotStepStatus::Interrupted,
                                reason_code,
                                Some(safe_error),
                                task_never_created.then_some(zero_usage()),
                            )
                        };
                    let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(
                        SettleStepInput {
                            step_id: step.id.clone(),
                            status,
                            stop_reason: None,
                            reason_code: Some(settle_reason),
                            after_seq: Some(after_seq),
                            usage: usage.clone(),
                            summary: None,
                            error: settle_error.clone(),
                            diff_stats: None,
                            worktree_path: None,
                            worktree_branch: None,
                        }
                    ))
                    .await?;
                }
                Ok(PersistedStepOutcome::StillRunning { after_seq, .. }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    unverified_step_ids.push(step.id.clone());
                    if unverified_reason.is_none() {
                        unverified_reason = Some(BotReasonCode::ReconciliationPending);
                        unverified_error = Some(truncate_error_text(
                            "重启核对时步骤仍标记为活动态，待人工核实。",
                        ));
                    }
                }
                Err(err) => {
                    debug!(
                        run_id = %run_id,
                        step_id = %step.id,
                        error = %err,
                        "Reconcile failed for step during startup recovery; marking reconciling"
                    );
                    unverified_step_ids.push(step.id.clone());
                    if unverified_reason.is_none() {
                        unverified_reason = err
                            .reason_code()
                            .or(Some(BotReasonCode::ReconciliationPending));
                        unverified_error = Some(sanitize_error_text(&err.safe_error_text()));
                    }
                }
            }
        }

        // 3. Reload the Run with all settled steps and determine final Run state.
        let Some(latest_run) = run_store_retry!(self.bots_repo().get_run(&run_id)).await? else {
            return Ok((run_id, BotRunRecoveryAction::Cancelled));
        };
        if !latest_run.status.occupies_slot() {
            return Ok((run_id, BotRunRecoveryAction::Finalized(latest_run.status)));
        }

        // 3a. Any unverified step keeps the Run in `reconciling`.
        if !unverified_step_ids.is_empty() {
            let already_reconciling = latest_run.status == BotRunStatus::Reconciling
                && unverified_step_ids.iter().all(|sid| {
                    latest_run
                        .steps
                        .iter()
                        .find(|s| &s.id == sid)
                        .is_some_and(|s| s.status == BotStepStatus::Reconciling)
                });
            if already_reconciling {
                return Ok((run_id, BotRunRecoveryAction::KeptReconciling));
            }
            let reason_code = unverified_reason.unwrap_or(BotReasonCode::ReconciliationPending);
            let error = unverified_error.unwrap_or_else(|| {
                truncate_error_text("重启后无法证实托管步骤停止状态，需人工核实。")
            });
            let _ = run_store_retry!(self.bots_repo().mark_run_reconciling(
                MarkRunReconcilingInput {
                    run_id: run_id.clone(),
                    expected_revision: None,
                    step_ids: unverified_step_ids.clone(),
                    reason_code,
                    error: Some(error.clone()),
                }
            ))
            .await?;
            return Ok((run_id, BotRunRecoveryAction::MarkedReconciling));
        }

        // 3b & 3c. Shared settlement for `plan`-mode coordinator recovery and standard aggregation.
        let emit_reconciled_audit = latest_run.status == BotRunStatus::Reconciling;
        let settled = self
            .settle_reconciled_run(
                &latest_run,
                coordinator_raw_text,
                None,
                emit_reconciled_audit,
            )
            .await?;
        Ok((run_id, settled.action))
    }

    /// Re-probes or manually confirms stop for a `reconciling` Bot Run (contract v1.67 / BUG-04 / WP-166).
    ///
    /// - [`BotReconcileAction::Reprobe`]: checks live activity and persisted events for every
    ///   non-terminal step. If all steps are provably stopped or terminal, settles them once,
    ///   runs strict `plan`-mode validation when applicable or aggregates via
    ///   [`classify_and_aggregate_run`], releases the active execution slot (or enters
    ///   `awaitingPlan`), and records a redacted `RunReconciled` audit entry. If any step remains
    ///   unverified, keeps the Run in `reconciling`, increments `revision`, and appends `RunReconciled`.
    /// - [`BotReconcileAction::ConfirmStopped`]: first inspects every non-terminal step's live
    ///   runtime and persisted state. If ANY step is provably still active (`StillRunning`),
    ///   rejects with `conflict [stopUnverified]` without releasing the slot (preventing
    ///   `maxParallel` bypass). Otherwise settles all arrived persisted outcomes first (preserving
    ///   completed replies/usage/diffs and validating `plan`-mode JSON if all steps settled), and
    ///   only marks genuinely unverified steps (`MissingTerminal { transport_unverified: true }`)
    ///   as `interrupted` via `confirm_reconciling_run_stopped`.
    pub async fn bot_run_reconcile(&self, input: BotRunReconcileInput) -> Result<BotRun> {
        let settle_lock = self.run_settle_lock(&input.run_id);
        let _settle_guard = settle_lock.lock().await;

        match input.action {
            BotReconcileAction::ConfirmStopped => self.confirm_reconciling_run(&input).await,
            BotReconcileAction::Reprobe => self.reprobe_reconciling_run(&input).await,
        }
    }

    async fn confirm_reconciling_run(&self, input: &BotRunReconcileInput) -> Result<BotRun> {
        let run = run_store_retry!(self.bots_repo().get_run(&input.run_id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", &input.run_id))?;

        if !run.status.can_reconcile() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::InvalidStateTransition,
                "仅待核实（reconciling）状态的委托允许执行核实操作。",
            ));
        }
        if run.revision != input.expected_revision {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::RevisionMismatch,
                "委托版本已变更，请刷新后再执行核实操作。",
            ));
        }

        // Phase 1 (P1-01): Read-only liveness & persisted inspection across ALL non-terminal steps
        // BEFORE mutating anything. If any local managed turn is provably still active, forbid
        // releasing the execution slot so `maxParallel` can never be exceeded.
        let mut inspected: Vec<(
            &BotStep,
            std::result::Result<PersistedStepOutcome, BotExecutionError>,
        )> = Vec::new();
        for step in &run.steps {
            if step.status.is_terminal() {
                continue;
            }
            let outcome = self.executor.reconcile_step_from_store(&step.id).await;
            let is_provably_alive = match &outcome {
                Ok(PersistedStepOutcome::StillRunning { .. }) => true,
                Err(_) => {
                    if let (Some(task_id), Some(turn_id)) =
                        (step.task_id.as_deref(), step.turn_id.as_deref())
                    {
                        self.executor
                            .is_managed_turn_active(task_id, turn_id)
                            .await
                            .is_ok_and(|activity| activity.is_active())
                    } else {
                        false
                    }
                }
                _ => false,
            };
            if is_provably_alive {
                return Err(bot_reason_error(
                    BraidError::CONFLICT,
                    BotReasonCode::StopUnverified,
                    "检测到本地托管回合仍在运行，请先停止活动会话后再核实，禁止直接释放执行槽。",
                ));
            }
            inspected.push((step, outcome));
        }

        // Phase 2 (P1-02): Settle every step whose persisted terminal/stopped evidence has already
        // arrived so completed replies, token usage, diff stats, and untruncated plan output are
        // never overwritten as `Interrupted`.
        let mut coordinator_raw_text = CachedCoordinatorText::NotFetched;
        let mut truly_unverified_step_ids: Vec<String> = Vec::new();
        let mut not_launched_step_ids: Vec<String> = Vec::new();

        for (step, outcome) in inspected {
            match outcome {
                Ok(PersistedStepOutcome::AlreadySettled { .. }) => {}
                Ok(PersistedStepOutcome::NotLaunched { .. }) => {
                    not_launched_step_ids.push(step.id.clone());
                }
                Ok(PersistedStepOutcome::Settled(extracted)) => {
                    if step.kind == BotStepKind::Coordinator {
                        coordinator_raw_text =
                            CachedCoordinatorText::Fetched(extracted.raw_assistant_text.clone());
                    }
                    self.settle_extracted_step(step, &extracted).await?;
                }
                Ok(PersistedStepOutcome::TaskDeleted { after_seq }) => {
                    self.settle_task_deleted_step(step, after_seq).await?;
                }
                Ok(PersistedStepOutcome::MissingTerminal {
                    after_seq,
                    transport_unverified: false,
                    task_never_created,
                    reason_code,
                    error,
                }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    let safe_error = sanitize_error_text(&error);
                    let usage = task_never_created.then_some(zero_usage());
                    let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(
                        SettleStepInput {
                            step_id: step.id.clone(),
                            status: BotStepStatus::Interrupted,
                            stop_reason: None,
                            reason_code: Some(reason_code),
                            after_seq: Some(after_seq),
                            usage: usage.clone(),
                            summary: None,
                            error: Some(safe_error.clone()),
                            diff_stats: None,
                            worktree_path: None,
                            worktree_branch: None,
                        }
                    ))
                    .await?;
                }
                Ok(PersistedStepOutcome::MissingTerminal {
                    after_seq,
                    transport_unverified: true,
                    ..
                }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    truly_unverified_step_ids.push(step.id.clone());
                }
                Ok(PersistedStepOutcome::StillRunning { .. }) => {
                    return Err(bot_reason_error(
                        BraidError::CONFLICT,
                        BotReasonCode::StopUnverified,
                        "检测到本地托管回合仍在运行，请先停止活动会话后再核实，禁止直接释放执行槽。",
                    ));
                }
                Err(_) => {
                    truly_unverified_step_ids.push(step.id.clone());
                }
            }
        }

        // Never auto-dispatch unstarted steps; block them and release unused daily reservations.
        self.block_not_launched_reconcile_steps(not_launched_step_ids)
            .await?;

        // Phase 3: If genuinely unverified steps remain, mark ONLY those remaining active steps
        // `Interrupted` via `confirm_reconciling_run_stopped` while preserving every Completed step
        // settled earlier or in Phase 2 (`Partial` if >=1 target step completed, else `Interrupted`).
        if !truly_unverified_step_ids.is_empty() {
            let msg = sanitize_error_text(
                "用户已人工确认远端或子进程已停止，已释放执行槽（未验证完整输出）。",
            );
            return run_store_retry!(
                self.bots_repo()
                    .confirm_reconciling_run_stopped(input.clone(), Some(&msg))
            )
            .await
            .map(redact_bot_run_secrets);
        }

        // Zero truly unverified steps remain: settle strictly from the real persisted outcomes
        // (including strict P1-03 `plan`-mode validation!) without overwriting arrived completions.
        let latest_run = run_store_retry!(self.bots_repo().get_run(&run.id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", &run.id))?;
        if !latest_run.status.occupies_slot() {
            return Ok(redact_bot_run_secrets(latest_run));
        }

        let settled = self
            .settle_reconciled_run(
                &latest_run,
                coordinator_raw_text,
                Some(input.expected_revision),
                true,
            )
            .await?;
        Ok(redact_bot_run_secrets(settled.run))
    }

    async fn reprobe_reconciling_run(&self, input: &BotRunReconcileInput) -> Result<BotRun> {
        let run = run_store_retry!(self.bots_repo().get_run(&input.run_id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", &input.run_id))?;

        if !run.status.can_reconcile() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::InvalidStateTransition,
                "仅待核实（reconciling）状态的委托允许执行核实操作。",
            ));
        }
        if run.revision != input.expected_revision {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::RevisionMismatch,
                "委托版本已变更，请刷新后再执行核实操作。",
            ));
        }

        let mut has_unverified = false;
        let mut unverified_reason: Option<BotReasonCode> = None;
        let mut unverified_error: Option<String> = None;
        let mut not_launched_step_ids: Vec<String> = Vec::new();
        let mut coordinator_raw_text = CachedCoordinatorText::NotFetched;

        for step in &run.steps {
            if step.status.is_terminal() {
                continue;
            }
            match self.executor.reconcile_step_from_store(&step.id).await {
                Ok(PersistedStepOutcome::AlreadySettled { .. }) => {}
                Ok(PersistedStepOutcome::NotLaunched { .. }) => {
                    not_launched_step_ids.push(step.id.clone());
                }
                Ok(PersistedStepOutcome::Settled(extracted)) => {
                    if step.kind == BotStepKind::Coordinator {
                        coordinator_raw_text =
                            CachedCoordinatorText::Fetched(extracted.raw_assistant_text.clone());
                    }
                    self.settle_extracted_step(step, &extracted).await?;
                }
                Ok(PersistedStepOutcome::TaskDeleted { after_seq }) => {
                    self.settle_task_deleted_step(step, after_seq).await?;
                }
                Ok(PersistedStepOutcome::MissingTerminal {
                    after_seq,
                    transport_unverified: false,
                    task_never_created,
                    reason_code,
                    error,
                }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    let safe_error = sanitize_error_text(&error);
                    let usage = task_never_created.then_some(zero_usage());
                    let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(
                        SettleStepInput {
                            step_id: step.id.clone(),
                            status: BotStepStatus::Interrupted,
                            stop_reason: None,
                            reason_code: Some(reason_code),
                            after_seq: Some(after_seq),
                            usage: usage.clone(),
                            summary: None,
                            error: Some(safe_error.clone()),
                            diff_stats: None,
                            worktree_path: None,
                            worktree_branch: None,
                        }
                    ))
                    .await?;
                }
                Ok(PersistedStepOutcome::MissingTerminal {
                    after_seq,
                    transport_unverified: true,
                    reason_code,
                    error,
                    ..
                }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    has_unverified = true;
                    if unverified_reason.is_none() {
                        unverified_reason = Some(reason_code);
                        unverified_error = Some(sanitize_error_text(&error));
                    }
                }
                Ok(PersistedStepOutcome::StillRunning { after_seq, .. }) => {
                    if after_seq > 0 {
                        let _ = self.bots_repo().advance_step_seq(&step.id, after_seq).await;
                    }
                    has_unverified = true;
                    if unverified_reason.is_none() {
                        unverified_reason =
                            Some(run.reason_code.unwrap_or(BotReasonCode::StopUnverified));
                        unverified_error = Some(sanitize_error_text(
                            "已重新核实，仍有托管回合处于活动态，远端或子进程停止状态尚未证实。",
                        ));
                    }
                }
                Err(err) => {
                    has_unverified = true;
                    if unverified_reason.is_none() {
                        unverified_reason = err
                            .reason_code()
                            .or(run.reason_code)
                            .or(Some(BotReasonCode::ReconciliationPending));
                        unverified_error = Some(sanitize_error_text(&err.safe_error_text()));
                    }
                }
            }
        }

        if has_unverified {
            let reason = unverified_reason
                .or(run.reason_code)
                .unwrap_or(BotReasonCode::StopUnverified);
            let error = unverified_error.unwrap_or_else(|| {
                sanitize_error_text(
                    "已重新核实，仍无法证实远端或子进程已停止（执行槽保持占用）；请确认进程已退出后执行「确认已停止」。",
                )
            });
            return run_store_retry!(self.bots_repo().touch_reconciling_reprobe(
                &run.id,
                input.expected_revision,
                reason,
                Some(&error),
            ))
            .await
            .map(redact_bot_run_secrets);
        }

        // All launched steps are now proven terminal; settle any unstarted steps as Blocked
        // (never re-dispatching) and run the unified settlement flow.
        self.block_not_launched_reconcile_steps(not_launched_step_ids)
            .await?;

        let latest_run = run_store_retry!(self.bots_repo().get_run(&run.id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", &run.id))?;
        if !latest_run.status.occupies_slot() {
            return Ok(redact_bot_run_secrets(latest_run));
        }

        let settled = self
            .settle_reconciled_run(
                &latest_run,
                coordinator_raw_text,
                Some(input.expected_revision),
                true,
            )
            .await?;
        Ok(redact_bot_run_secrets(settled.run))
    }

    async fn settle_extracted_step(
        &self,
        step: &BotStep,
        extracted: &ExtractedStepOutcome,
    ) -> Result<()> {
        let safe_summary = sanitize_summary_text(extracted.summary.as_deref());
        let safe_error = sanitize_error_opt(extracted.error.as_deref());
        let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(SettleStepInput {
            step_id: step.id.clone(),
            status: extracted.status,
            stop_reason: extracted.stop_reason.clone(),
            reason_code: extracted.reason_code,
            after_seq: Some(extracted.after_seq),
            usage: extracted.usage.clone(),
            summary: safe_summary.clone(),
            error: safe_error.clone(),
            diff_stats: extracted.diff_stats.clone(),
            worktree_path: None,
            worktree_branch: None,
        }))
        .await?;
        Ok(())
    }

    async fn settle_task_deleted_step(&self, step: &BotStep, after_seq: u64) -> Result<()> {
        let usage = step.started_at.is_none().then_some(zero_usage());
        let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(SettleStepInput {
            step_id: step.id.clone(),
            status: BotStepStatus::Failed,
            stop_reason: None,
            reason_code: Some(BotReasonCode::TaskDeleted),
            after_seq: Some(after_seq),
            usage: usage.clone(),
            summary: None,
            error: Some(sanitize_error_text("关联的 Braid 任务已被删除。")),
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        }))
        .await?;
        Ok(())
    }

    async fn block_not_launched_reconcile_steps(
        &self,
        not_launched_step_ids: Vec<String>,
    ) -> Result<()> {
        for step_id in not_launched_step_ids {
            let _ = run_store_retry!(self.bots_repo().settle_and_finish_step(SettleStepInput {
                step_id: step_id.clone(),
                status: BotStepStatus::Blocked,
                stop_reason: None,
                reason_code: Some(BotReasonCode::ReconciliationPending),
                after_seq: None,
                usage: None,
                summary: None,
                error: Some(sanitize_error_text(
                    "核实收尾前该步骤尚未启动，未自动派发。"
                )),
                diff_stats: None,
                worktree_path: None,
                worktree_branch: None,
            }))
            .await?;
        }
        Ok(())
    }

    /// Unified finalization entrypoint shared by startup recovery (`recover_single_run`),
    /// `Reprobe` (`reprobe_reconciling_run`), and `ConfirmStopped` (`confirm_reconciling_run`).
    ///
    /// Enforces P1-03 strictly BEFORE [`classify_and_aggregate_run`]: a `plan`-mode Run whose
    /// coordinator completed with no plan draft and zero Worker steps MUST undergo WP-156
    /// `parse_coordinator_plan` validation (entering `awaitingPlan` or `failed`) and can NEVER
    /// bypass into `review / succeeded`.
    async fn settle_reconciled_run(
        &self,
        latest_run: &BotRun,
        coordinator_raw_text: CachedCoordinatorText,
        expected_revision: Option<u64>,
        emit_reconciled_audit: bool,
    ) -> Result<SettledRunResult> {
        let run_id = latest_run.id.clone();

        let has_workers = latest_run
            .steps
            .iter()
            .any(|s| s.kind == BotStepKind::Worker);
        if latest_run.mode == BotRunMode::Plan
            && latest_run.plan.is_none()
            && !has_workers
            && latest_run
                .steps
                .iter()
                .find(|s| s.kind == BotStepKind::Coordinator)
                .is_some_and(|s| s.status == BotStepStatus::Completed)
        {
            let resolved_raw_text = self
                .resolve_coordinator_raw_text(latest_run, coordinator_raw_text)
                .await;
            return self
                .settle_completed_plan_coordinator(
                    latest_run,
                    resolved_raw_text.as_deref(),
                    expected_revision,
                    emit_reconciled_audit,
                )
                .await;
        }

        let now_ms = self.now_ms();
        match classify_and_aggregate_run(latest_run, now_ms) {
            RunSettlementDecision::Reconciling {
                step_ids,
                reason_code,
                error,
            } => {
                let safe_error = sanitize_error_text(&error);
                if let Some(expected_rev) = expected_revision {
                    let updated = run_store_retry!(self.bots_repo().touch_reconciling_reprobe(
                        &run_id,
                        expected_rev,
                        reason_code,
                        Some(&safe_error),
                    ))
                    .await?;
                    return Ok(SettledRunResult {
                        run: updated,
                        action: BotRunRecoveryAction::KeptReconciling,
                    });
                }
                if latest_run.status == BotRunStatus::Reconciling {
                    return Ok(SettledRunResult {
                        run: latest_run.clone(),
                        action: BotRunRecoveryAction::KeptReconciling,
                    });
                }
                let updated = run_store_retry!(self.bots_repo().mark_run_reconciling(
                    MarkRunReconcilingInput {
                        run_id: run_id.clone(),
                        expected_revision: None,
                        step_ids: step_ids.clone(),
                        reason_code,
                        error: Some(safe_error.clone()),
                    }
                ))
                .await?;
                Ok(SettledRunResult {
                    run: updated,
                    action: BotRunRecoveryAction::MarkedReconciling,
                })
            }
            RunSettlementDecision::Interrupted {
                reason_code,
                error,
                result,
            } => {
                let safe_error = sanitize_error_text(&error);
                let updated = run_store_retry!(self.bots_repo().mark_run_interrupted(
                    MarkRunInterruptedInput {
                        run_id: run_id.clone(),
                        expected_revision,
                        reason_code,
                        error: Some(safe_error.clone()),
                        result: Some(result.clone()),
                    }
                ))
                .await?;
                if emit_reconciled_audit {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: updated.bot_id.clone(),
                            run_id: Some(updated.id.clone()),
                            step_id: None,
                            action: BotAuditAction::RunReconciled,
                            revision: Some(updated.revision),
                            reason_code: Some(reason_code),
                        })
                        .await;
                }
                Ok(SettledRunResult {
                    run: updated,
                    action: BotRunRecoveryAction::MarkedInterrupted,
                })
            }
            RunSettlementDecision::Finalize {
                status,
                reason_code,
                error,
                result,
            } => {
                let safe_error = sanitize_error_opt(error.as_deref());
                let updated = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                    run_id: run_id.clone(),
                    expected_revision,
                    status,
                    reason_code,
                    error: safe_error.clone(),
                    raw_plan_output: None,
                    result: Some(result.clone()),
                }))
                .await?;
                let store_emitted_reconciled = latest_run.status == BotRunStatus::Reconciling
                    && (matches!(status, BotRunStatus::Review | BotRunStatus::Partial)
                        || (status == BotRunStatus::Failed
                            && !reason_code.is_some_and(is_store_auto_plan_rejected_reason)));
                if emit_reconciled_audit && !store_emitted_reconciled {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: updated.bot_id.clone(),
                            run_id: Some(updated.id.clone()),
                            step_id: None,
                            action: BotAuditAction::RunReconciled,
                            revision: Some(updated.revision),
                            reason_code,
                        })
                        .await;
                }
                Ok(SettledRunResult {
                    run: updated,
                    action: BotRunRecoveryAction::Finalized(status),
                })
            }
        }
    }

    async fn resolve_coordinator_raw_text(
        &self,
        run: &BotRun,
        cached: CachedCoordinatorText,
    ) -> Option<String> {
        if let CachedCoordinatorText::Fetched(raw) = cached {
            return raw;
        }
        let coord = run
            .steps
            .iter()
            .find(|s| s.kind == BotStepKind::Coordinator)?;
        if let (Some(task_id), Some(turn_id)) = (coord.task_id.as_deref(), coord.turn_id.as_deref())
            && let Ok(PersistedStepOutcome::Settled(extracted)) = self
                .executor
                .extract_persisted_step_outcome(task_id, turn_id, None)
                .await
        {
            return extracted.raw_assistant_text;
        }
        coord.summary.clone()
    }

    async fn awaiting_plan_invalidation_reason(
        &self,
        run: &BotRun,
    ) -> Result<Option<BotReasonCode>> {
        let Some(bot) = run_store_retry!(self.bots_repo().get_bot(&run.bot_id)).await? else {
            return Ok(Some(BotReasonCode::BotDisabledCancelled));
        };
        if bot.archived || !bot.enabled {
            return Ok(Some(BotReasonCode::BotDisabledCancelled));
        }
        if bot.workspace_missing {
            return Ok(Some(BotReasonCode::WorkspaceMissing));
        }
        let Some(ws) = run_store_retry!(self.store.workspaces().get(&bot.workspace_id)).await?
        else {
            return Ok(Some(BotReasonCode::WorkspaceMissing));
        };
        if !ws.is_git {
            return Ok(Some(BotReasonCode::WorkspaceNotGit));
        }
        if ws.ssh_host_id != bot.ssh_host_id {
            return Ok(Some(BotReasonCode::WorkspaceHostMismatch));
        }
        if bot.revision != run.profile_revision {
            return Ok(Some(BotReasonCode::BotDisabledCancelled));
        }
        Ok(None)
    }

    pub(crate) async fn recover_completed_plan_coordinator(
        &self,
        run: &BotRun,
        raw_assistant_text: Option<&str>,
    ) -> Result<(BotRunId, BotRunRecoveryAction)> {
        let resolved_raw_text = match raw_assistant_text {
            Some(text) => Some(text.to_owned()),
            None => {
                self.resolve_coordinator_raw_text(run, CachedCoordinatorText::NotFetched)
                    .await
            }
        };
        let settled = self
            .settle_completed_plan_coordinator(
                run,
                resolved_raw_text.as_deref(),
                None,
                run.status == BotRunStatus::Reconciling,
            )
            .await?;
        Ok((run.id.clone(), settled.action))
    }

    async fn settle_completed_plan_coordinator(
        &self,
        run: &BotRun,
        raw_assistant_text: Option<&str>,
        expected_revision: Option<u64>,
        emit_reconciled_audit: bool,
    ) -> Result<SettledRunResult> {
        let run_id = run.id.clone();
        let now_ms = self.now_ms();

        if run.status == BotRunStatus::Cancelling {
            let reason = run.reason_code.unwrap_or(BotReasonCode::UserCancelled);
            let result = build_cancelled_result(run, "本次委托在确认计划前已取消", now_ms);
            let finalized = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                run_id: run_id.clone(),
                expected_revision,
                status: BotRunStatus::Cancelled,
                reason_code: Some(reason),
                error: None,
                raw_plan_output: None,
                result: Some(result.clone()),
            }))
            .await?;
            return Ok(SettledRunResult {
                run: finalized,
                action: BotRunRecoveryAction::Cancelled,
            });
        }

        if let Some(cancel_reason) = self.awaiting_plan_invalidation_reason(run).await? {
            let result = build_cancelled_result(
                run,
                "重启或核实时 Bot 已停用或工作区失效，待确认计划已取消",
                now_ms,
            );
            let finalized = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                run_id: run_id.clone(),
                expected_revision,
                status: BotRunStatus::Cancelled,
                reason_code: Some(cancel_reason),
                error: None,
                raw_plan_output: None,
                result: Some(result.clone()),
            }))
            .await?;
            if emit_reconciled_audit {
                let _ = self
                    .bots_repo()
                    .append_audit(AppendBotAuditInput {
                        bot_id: finalized.bot_id.clone(),
                        run_id: Some(finalized.id.clone()),
                        step_id: None,
                        action: BotAuditAction::RunReconciled,
                        revision: Some(finalized.revision),
                        reason_code: Some(cancel_reason),
                    })
                    .await;
            }
            return Ok(SettledRunResult {
                run: finalized,
                action: BotRunRecoveryAction::Cancelled,
            });
        }

        let Some(profile) = run_store_retry!(self.bots_repo().get_bot(&run.bot_id)).await? else {
            return Ok(SettledRunResult {
                run: run.clone(),
                action: BotRunRecoveryAction::Cancelled,
            });
        };

        let raw_text = raw_assistant_text.unwrap_or("");
        match parse_coordinator_plan(
            raw_text,
            &profile.workers,
            profile.limits.max_workers as usize,
        ) {
            Ok(plan) => {
                if matches!(
                    run.status,
                    BotRunStatus::Planning | BotRunStatus::Reconciling
                ) {
                    let updated = run_store_retry!(self.bots_repo().record_plan_draft(
                        RecordPlanDraftInput {
                            run_id: run_id.clone(),
                            expected_revision: expected_revision.unwrap_or(run.revision),
                            plan: plan.clone(),
                        }
                    ))
                    .await?;
                    // `record_plan_draft` emits `PlanParsed` and (when transitioning from
                    // `Reconciling`) atomically emits `RunReconciled` inside the same transaction.
                    if emit_reconciled_audit && run.status != BotRunStatus::Reconciling {
                        let _ = self
                            .bots_repo()
                            .append_audit(AppendBotAuditInput {
                                bot_id: updated.bot_id.clone(),
                                run_id: Some(updated.id.clone()),
                                step_id: None,
                                action: BotAuditAction::RunReconciled,
                                revision: Some(updated.revision),
                                reason_code: None,
                            })
                            .await;
                    }
                    return Ok(SettledRunResult {
                        run: updated,
                        action: BotRunRecoveryAction::DraftRecordedAwaitingPlan,
                    });
                }
                let result =
                    build_cancelled_result(run, "重启核对时运行状态已变更，请重新发起委托", now_ms);
                let finalized = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                    run_id: run_id.clone(),
                    expected_revision,
                    status: BotRunStatus::Interrupted,
                    reason_code: Some(BotReasonCode::InterruptedOnRestart),
                    error: Some(truncate_error_text(
                        "重启前运行状态已偏离规划态，未自动派发 Worker。",
                    )),
                    raw_plan_output: None,
                    result: Some(result.clone()),
                }))
                .await?;
                if emit_reconciled_audit {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: finalized.bot_id.clone(),
                            run_id: Some(finalized.id.clone()),
                            step_id: None,
                            action: BotAuditAction::RunReconciled,
                            revision: Some(finalized.revision),
                            reason_code: Some(BotReasonCode::InterruptedOnRestart),
                        })
                        .await;
                }
                Ok(SettledRunResult {
                    run: finalized,
                    action: BotRunRecoveryAction::MarkedInterrupted,
                })
            }
            Err(parse_err) => {
                let reason = parse_err
                    .reason_code()
                    .unwrap_or(BotReasonCode::PlanParseFailed);
                let error_text = sanitize_error_text(&parse_err.to_string());
                let raw_plan_output =
                    if !raw_text.is_empty() && scan_for_secrets(raw_text).is_empty() {
                        Some(truncate_utf8_bytes(raw_text, BOT_MAX_PLAN_JSON_BYTES))
                    } else {
                        None
                    };
                let result = build_plan_rejected_result(run, reason, &error_text, now_ms);
                let finalized = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                    run_id: run_id.clone(),
                    expected_revision,
                    status: BotRunStatus::Failed,
                    reason_code: Some(reason),
                    error: Some(error_text.clone()),
                    raw_plan_output: raw_plan_output.clone(),
                    result: Some(result.clone()),
                }))
                .await?;
                let store_emitted_plan_rejected = is_store_auto_plan_rejected_reason(reason);
                let store_emitted_reconciled =
                    run.status == BotRunStatus::Reconciling && !store_emitted_plan_rejected;
                if !store_emitted_plan_rejected {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: run.bot_id.clone(),
                            run_id: Some(run_id.clone()),
                            step_id: None,
                            action: BotAuditAction::PlanRejected,
                            revision: Some(finalized.revision),
                            reason_code: Some(reason),
                        })
                        .await;
                }
                if emit_reconciled_audit && !store_emitted_reconciled {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: run.bot_id.clone(),
                            run_id: Some(run_id.clone()),
                            step_id: None,
                            action: BotAuditAction::RunReconciled,
                            revision: Some(finalized.revision),
                            reason_code: Some(reason),
                        })
                        .await;
                }
                Ok(SettledRunResult {
                    run: finalized,
                    action: BotRunRecoveryAction::Finalized(BotRunStatus::Failed),
                })
            }
        }
    }
}

pub(crate) const fn is_store_auto_plan_rejected_reason(reason: BotReasonCode) -> bool {
    matches!(
        reason,
        BotReasonCode::PlanParseFailed
            | BotReasonCode::PlanEmpty
            | BotReasonCode::PlanDuplicateItemId
            | BotReasonCode::PlanUnknownItemId
            | BotReasonCode::PlanUnauthorizedTarget
            | BotReasonCode::PlanLimitExceeded
    )
}

const fn zero_usage() -> TokenUsage {
    TokenUsage {
        input: 0,
        output: 0,
        cached: None,
        reasoning: None,
    }
}
