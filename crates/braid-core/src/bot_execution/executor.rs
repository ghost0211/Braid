//! End-to-end executor for a single atomically pre-reserved [`BotStep`].
//!
//! Coordinates:
//! 1. One-shot `Store::bots().claim_step_launch(&step_id)` CAS gate.
//! 2. Pre-launch workspace/host/provider verification and isolated Git Worktree preparation
//!    pinned to `base_commit` (never copying `braid.json` `worktree.copyFiles`, never falling
//!    back to the source workspace directory).
//! 3. Atomic `Store::bots().mark_step_running` cancellation/eligibility gate prior to creating
//!    the Braid Task and dispatching Turn 1.
//! 4. Subscribe-before-dispatch `EventBus` tracking filtered strictly by `(task_id, turn_id)`
//!    and monotonic `seq > after_seq`, syncing `WaitingApproval` / `WaitingQuestion` / `Running`
//!    and falling back to persisted catch-up on `RecvError::Lagged` or channel closure.
//! 5. Turn-scoped cancellation (`cancel_step` / `cancel_managed_turn`) across Preparing, Queued,
//!    WaitingApproval/WaitingQuestion, and Running without touching user takeover turns,
//!    ordinary tasks, or sibling tasks in a shared provider process pool.

use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use braid_protocol::{
    BotReasonCode, BotStepId, BotStepStatus, BotVerificationStatus, ContentBlock, TaskEvent,
    TaskEventEnvelope, TaskId, TaskStatus, TokenUsage, TurnId,
};
use braid_store::{
    BotClock, Bots, MarkStepRunningInput, SetStepWaitingInput, SettleStepInput, StepLaunchClaim,
    StepWaitingState, StoreError,
};
use parking_lot::Mutex;
use tokio::sync::{broadcast, watch};
use tracing::debug;

use crate::bot_context::{
    sanitize_optional_secret_text, sanitize_secret_text, truncate_error_text, truncate_summary,
};
use crate::bot_execution::error::{BotExecutionError, BotExecutionResult};
use crate::bot_execution::isolation::validate_workspace_and_target;
use crate::bot_execution::outcome::{
    extract_persisted_step_outcome, reconcile_step_from_store_with_activity,
};
use crate::bot_execution::types::{
    BotStepExecutionResult, DEFAULT_LIVENESS_POLL_INTERVAL, ExecuteBotStepRequest,
    ManagedCancelOutcome, ManagedTurnActivity, PersistedStepOutcome, ReconcileBotStep,
    ResolvedGitHead, SettledBotStep,
};
use crate::event_bus::CoreEvent;
use crate::session::{ManagedBotTaskRequest, SessionManager};
use crate::ssh::SSH_DISCONNECT_NOTICE;

struct PreparingHandle {
    task_id: TaskId,
    turn_id: TurnId,
    cancelled: Arc<AtomicBool>,
    cancel_tx: watch::Sender<bool>,
    handed_off: AtomicBool,
    done_tx: watch::Sender<bool>,
    done_rx: watch::Receiver<bool>,
}

struct PreparingGuard {
    map: Arc<Mutex<HashMap<BotStepId, Arc<PreparingHandle>>>>,
    step_id: BotStepId,
    handle: Arc<PreparingHandle>,
}

impl Drop for PreparingGuard {
    fn drop(&mut self) {
        self.map.lock().remove(&self.step_id);
        let _ = self.handle.done_tx.send(true);
    }
}

/// Manages isolated execution, turn-scoped cancellation, live activity inspection, and
/// persisted outcome extraction for individual Bot Steps.
///
/// Designed for direct consumption by WP-159 (`BotRunner`) inside `BraidCore`.
#[derive(Clone)]
pub struct BotStepExecutor {
    sessions: Arc<SessionManager>,
    clock: Option<Arc<dyn BotClock>>,
    preparing: Arc<Mutex<HashMap<BotStepId, Arc<PreparingHandle>>>>,
    liveness_poll_interval: Duration,
}

impl BotStepExecutor {
    /// Creates a new executor reusing the core [`SessionManager`] and its shared subsystems.
    pub fn new(sessions: Arc<SessionManager>) -> Self {
        Self {
            sessions,
            clock: None,
            preparing: Arc::new(Mutex::new(HashMap::new())),
            liveness_poll_interval: DEFAULT_LIVENESS_POLL_INTERVAL,
        }
    }

    /// Injects a deterministic [`BotClock`] for UTC day quota settlement and tests.
    pub fn with_clock(mut self, clock: Arc<dyn BotClock>) -> Self {
        self.clock = Some(clock);
        self
    }

    /// Overrides the background liveness fallback poll interval (useful in fast tests).
    pub fn with_liveness_poll_interval(mut self, interval: Duration) -> Self {
        self.liveness_poll_interval = interval.max(Duration::from_millis(10));
        self
    }

    fn bots_repo(&self) -> Bots<'_> {
        match &self.clock {
            Some(clock) => self.sessions.store().bots().with_clock(Arc::clone(clock)),
            None => self.sessions.store().bots(),
        }
    }

    /// Resolves the committed Git `HEAD` OID and optional branch name for a Bot's bound workspace.
    ///
    /// Intended for WP-159 Run intake so `BotRun.base_commit` pins an immutable commit OID before
    /// reserving coordinator/worker steps.
    pub async fn resolve_workspace_git_head(
        &self,
        workspace_id: &str,
        expected_ssh_host_id: Option<&str>,
    ) -> BotExecutionResult<ResolvedGitHead> {
        let workspace = self
            .sessions
            .store()
            .workspaces()
            .get(workspace_id)
            .await?
            .ok_or_else(|| BotExecutionError::WorkspaceMissing {
                workspace_id: workspace_id.to_owned(),
            })?;
        if workspace.ssh_host_id.as_deref() != expected_ssh_host_id {
            return Err(BotExecutionError::WorkspaceHostMismatch {
                detail: "工作区绑定主机与 Bot 配置主机不一致，无法确定基线提交。".into(),
            });
        }
        let (base_commit, base_branch) = self
            .sessions
            .worktrees()
            .resolve_workspace_head(&workspace)
            .await?;
        Ok(ResolvedGitHead {
            base_commit,
            base_branch,
        })
    }

    /// Executes one atomically pre-reserved [`BotStep`] from `claim_step_launch` through
    /// isolated worktree creation, Task/Turn launch, live event tracking, and one-time settlement.
    pub async fn execute_step(
        &self,
        req: ExecuteBotStepRequest,
    ) -> BotExecutionResult<BotStepExecutionResult> {
        let bots = self.bots_repo();

        // 1. Atomic one-shot CAS launch claim (prevents duplicate dispatch under concurrency).
        let claimed_step = match bots.claim_step_launch(&req.step_id).await? {
            StepLaunchClaim::Claimed(step) => step,
            StepLaunchClaim::AlreadyClaimed { step } => {
                return Ok(BotStepExecutionResult::AlreadyClaimed { step });
            }
            StepLaunchClaim::Blocked { step, reason } => {
                return Ok(BotStepExecutionResult::Blocked { step, reason });
            }
        };

        if claimed_step.run_id != req.run_id {
            return self
                .settle_pre_dispatch_failure(
                    &claimed_step.id,
                    BotStepStatus::Failed,
                    Some(BotReasonCode::InvalidStateTransition),
                    "预留步骤所属 Run 与执行请求不匹配。".into(),
                    None,
                    None,
                )
                .await;
        }

        let (Some(task_id), Some(turn_id)) =
            (claimed_step.task_id.clone(), claimed_step.turn_id.clone())
        else {
            return self
                .settle_pre_dispatch_failure(
                    &claimed_step.id,
                    BotStepStatus::Failed,
                    Some(BotReasonCode::InvalidStateTransition),
                    "预留步骤缺少预分配的 taskId 或 turnId。".into(),
                    None,
                    None,
                )
                .await;
        };

        // 2. Register in-flight preparing handle BEFORE slow workspace/Git/SSH work so
        //    `cancel_step` / `cancel_managed_turn` can signal cancellation immediately.
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (done_tx, done_rx) = watch::channel(false);
        let cancelled_flag = Arc::new(AtomicBool::new(false));
        let prep_handle = Arc::new(PreparingHandle {
            task_id: task_id.clone(),
            turn_id: turn_id.clone(),
            cancelled: Arc::clone(&cancelled_flag),
            cancel_tx,
            handed_off: AtomicBool::new(false),
            done_tx,
            done_rx,
        });
        self.preparing
            .lock()
            .insert(claimed_step.id.clone(), Arc::clone(&prep_handle));
        let prep_guard = PreparingGuard {
            map: Arc::clone(&self.preparing),
            step_id: claimed_step.id.clone(),
            handle: Arc::clone(&prep_handle),
        };

        // Re-check cancellation before workspace validation / worktree preparation.
        if let Some(cancel_reason) = self
            .check_pre_dispatch_cancel(&claimed_step.id, &cancelled_flag)
            .await?
        {
            drop(prep_guard);
            return self
                .settle_pre_dispatch_cancel(&claimed_step.id, cancel_reason)
                .await;
        }

        // 3. Validate workspace, SSH host match, and target provider availability (no fallback).
        let workspace = match validate_workspace_and_target(
            self.sessions.store(),
            self.sessions.registry(),
            &req.workspace_id,
            req.expected_ssh_host_id.as_deref(),
            &claimed_step.target,
        )
        .await
        {
            Ok(ws) => ws,
            Err(err) => {
                drop(prep_guard);
                return self
                    .settle_pre_dispatch_failure(
                        &claimed_step.id,
                        BotStepStatus::Failed,
                        err.reason_code(),
                        err.safe_error_text(),
                        None,
                        None,
                    )
                    .await;
            }
        };

        // 4. Prepare isolated Git Worktree pinned strictly to `req.base_commit` (NO copyFiles).
        let prepared_worktree = match self
            .sessions
            .worktrees()
            .prepare_for_managed_bot_step(
                &workspace,
                &task_id,
                claimed_step.ordinal,
                &req.base_commit,
            )
            .await
        {
            Ok(wt) => wt,
            Err(err) => {
                drop(prep_guard);
                let exec_err = BotExecutionError::from(err);
                return self
                    .settle_pre_dispatch_failure(
                        &claimed_step.id,
                        BotStepStatus::Failed,
                        exec_err.reason_code(),
                        exec_err.safe_error_text(),
                        None,
                        None,
                    )
                    .await;
            }
        };

        // Re-check cancellation after worktree preparation and before `mark_step_running` / Task insert.
        if let Some(cancel_reason) = self
            .check_pre_dispatch_cancel(&claimed_step.id, &cancelled_flag)
            .await?
        {
            self.sessions
                .worktrees()
                .rollback_prepared(&workspace, &prepared_worktree.info)
                .await;
            drop(prep_guard);
            return self
                .settle_pre_dispatch_cancel(&claimed_step.id, cancel_reason)
                .await;
        }

        // 5. Atomic DB gate (`mark_step_running`) BEFORE inserting Task or sending Turn 1.
        //    If a cancel request committed during preparation, `mark_step_running` rejects with
        //    `BotConflict` — abort and roll back worktree without ever inserting a `tasks` row.
        let wt_path = prepared_worktree.info.path.clone();
        let wt_branch = prepared_worktree.info.branch.clone();
        match bots
            .mark_step_running(MarkStepRunningInput {
                step_id: claimed_step.id.clone(),
                worktree_path: Some(wt_path.clone()),
                worktree_branch: Some(wt_branch.clone()),
            })
            .await
        {
            Ok(_) => {}
            Err(StoreError::BotConflict { reason, .. }) => {
                self.sessions
                    .worktrees()
                    .rollback_prepared(&workspace, &prepared_worktree.info)
                    .await;
                drop(prep_guard);
                return self
                    .settle_pre_dispatch_cancel(&claimed_step.id, reason)
                    .await;
            }
            Err(err) => {
                self.sessions
                    .worktrees()
                    .rollback_prepared(&workspace, &prepared_worktree.info)
                    .await;
                drop(prep_guard);
                return Err(BotExecutionError::from(err));
            }
        }

        // 6. Subscribe to EventBus BEFORE creating the managed Task & dispatching Turn 1 so
        //    even instantaneous MockProvider events cannot be missed.
        let bus_rx = self.sessions.event_bus().subscribe();

        // 7. Create managed Task with pre-allocated IDs, fixed Ask policy, and empty additional_dirs.
        let launch = match self
            .sessions
            .create_managed_bot_task(ManagedBotTaskRequest {
                step_id: claimed_step.id.clone(),
                task_id: task_id.clone(),
                turn_id: turn_id.clone(),
                workspace: workspace.clone(),
                prepared_worktree: prepared_worktree.clone(),
                expected_base_commit: req.base_commit.clone(),
                target: claimed_step.target.clone(),
                explicit_title: req.explicit_title.clone(),
                prompt: vec![ContentBlock::Text {
                    text: req.prompt_text.clone(),
                }],
                cancelled: Arc::clone(&cancelled_flag),
            })
            .await
        {
            Ok(launch) => launch,
            Err(BotExecutionError::CancelledBeforeDispatch { reason, .. }) => {
                self.sessions
                    .worktrees()
                    .rollback_prepared(&workspace, &prepared_worktree.info)
                    .await;
                drop(prep_guard);
                return self
                    .settle_pre_dispatch_cancel(&claimed_step.id, reason)
                    .await;
            }
            Err(err) => {
                // `create_managed_bot_task` rolls back the worktree on insert/history failures;
                // ensure isolation violations roll back too since Task was never inserted.
                if matches!(
                    err,
                    BotExecutionError::IsolationViolation { .. }
                        | BotExecutionError::InvalidStepReservation { .. }
                ) {
                    self.sessions
                        .worktrees()
                        .rollback_prepared(&workspace, &prepared_worktree.info)
                        .await;
                }
                drop(prep_guard);
                return self
                    .settle_pre_dispatch_failure(
                        &claimed_step.id,
                        BotStepStatus::Failed,
                        err.reason_code(),
                        err.safe_error_text(),
                        None,
                        None,
                    )
                    .await;
            }
        };

        // Mark preparing phase handed off to `SessionManager` before dropping `prep_guard` so any
        // concurrent `cancel_managed_turn` waiting on `done_rx` falls through to `SessionManager`.
        prep_handle.handed_off.store(true, Ordering::Release);
        drop(prep_guard);

        let _ = bots
            .advance_step_seq(&claimed_step.id, launch.turn_start_seq)
            .await;

        // 8. Watch EventBus (with Lagged catch-up, waiting state sync, timeout, cancel & shutdown).
        let watch_outcome = self
            .watch_managed_turn(
                &claimed_step.id,
                &task_id,
                &turn_id,
                launch.turn_start_seq,
                &launch.turn_state,
                bus_rx,
                &mut cancel_rx,
                req.step_timeout,
                req.cancel_confirm_timeout,
                req.shutdown_rx,
            )
            .await?;

        if let Some(reconcile) = watch_outcome.needs_reconciliation {
            return Ok(BotStepExecutionResult::NeedsReconciliation(
                ReconcileBotStep {
                    step_id: claimed_step.id,
                    task_id: Some(task_id),
                    turn_id: Some(turn_id),
                    reason_code: reconcile.reason_code,
                    after_seq: reconcile.after_seq,
                    message: truncate_error_text(&sanitize_secret_text(&reconcile.message)),
                    worktree_path: Some(wt_path),
                    worktree_branch: Some(wt_branch),
                },
            ));
        }

        // 9. Flush buffered deltas & wait for in-flight Git end_tree snapshots before final read.
        self.sessions.event_bus().flush().await;
        self.sessions
            .event_bus()
            .wait_pending_snapshots(&task_id)
            .await;

        let activity = self
            .sessions
            .is_managed_turn_active(&task_id, &turn_id)
            .await
            .unwrap_or(ManagedTurnActivity::Unknown);
        let cancel_reason_hint = match watch_outcome.cancel_reason_hint {
            Some(reason) => Some(reason),
            None => {
                if bots
                    .get_step_runtime_meta(&claimed_step.id)
                    .await?
                    .is_some_and(|m| m.cancel_requested_at.is_some())
                {
                    bots.get_step(&claimed_step.id)
                        .await?
                        .and_then(|s| s.reason_code)
                        .or(Some(BotReasonCode::UserCancelled))
                } else {
                    None
                }
            }
        };
        let provider_dispatched = launch
            .turn_state
            .provider_dispatched
            .load(Ordering::Acquire);
        let persisted = extract_persisted_step_outcome(
            self.sessions.store(),
            self.sessions.git(),
            &task_id,
            &turn_id,
            activity,
            cancel_reason_hint,
            Some(provider_dispatched),
        )
        .await?;

        match persisted {
            PersistedStepOutcome::Settled(extracted) => {
                self.sessions.clear_managed_bot_turn(&task_id, &turn_id);
                let safe_summary = sanitize_optional_secret_text(extracted.summary.as_deref())
                    .map(|text| truncate_summary(&text));
                let safe_error = sanitize_optional_secret_text(extracted.error.as_deref())
                    .map(|text| truncate_error_text(&text));
                let settled = bots
                    .settle_and_finish_step(SettleStepInput {
                        step_id: claimed_step.id.clone(),
                        status: extracted.status,
                        stop_reason: extracted.stop_reason,
                        reason_code: extracted.reason_code,
                        after_seq: Some(extracted.after_seq),
                        usage: extracted.usage,
                        summary: safe_summary,
                        error: safe_error,
                        diff_stats: extracted.diff_stats,
                        worktree_path: Some(wt_path),
                        worktree_branch: Some(wt_branch),
                    })
                    .await?;
                Ok(BotStepExecutionResult::Settled(SettledBotStep {
                    step: settled.step,
                    newly_settled: settled.newly_settled,
                    daily_usage: settled.daily_usage,
                    raw_assistant_text: extracted.raw_assistant_text,
                    taken_over: extracted.taken_over,
                    verification_status: BotVerificationStatus::Unverified,
                }))
            }
            PersistedStepOutcome::TaskDeleted { after_seq } => {
                self.sessions.clear_managed_bot_turn(&task_id, &turn_id);
                let usage = (!provider_dispatched).then_some(zero_usage());
                let settled = bots
                    .settle_and_finish_step(SettleStepInput {
                        step_id: claimed_step.id.clone(),
                        status: BotStepStatus::Failed,
                        stop_reason: None,
                        reason_code: Some(BotReasonCode::TaskDeleted),
                        after_seq: Some(after_seq.max(watch_outcome.after_seq)),
                        usage,
                        summary: None,
                        error: Some(truncate_error_text(&sanitize_secret_text(
                            "关联的 Braid 任务已被删除。",
                        ))),
                        diff_stats: None,
                        worktree_path: Some(wt_path),
                        worktree_branch: Some(wt_branch),
                    })
                    .await?;
                Ok(BotStepExecutionResult::Settled(SettledBotStep {
                    step: settled.step,
                    newly_settled: settled.newly_settled,
                    daily_usage: settled.daily_usage,
                    raw_assistant_text: None,
                    taken_over: false,
                    verification_status: BotVerificationStatus::Unverified,
                }))
            }
            PersistedStepOutcome::MissingTerminal {
                after_seq,
                reason_code,
                error,
                ..
            } => Ok(BotStepExecutionResult::NeedsReconciliation(
                ReconcileBotStep {
                    step_id: claimed_step.id,
                    task_id: Some(task_id),
                    turn_id: Some(turn_id),
                    reason_code,
                    after_seq: after_seq.max(watch_outcome.after_seq),
                    message: truncate_error_text(&sanitize_secret_text(&error)),
                    worktree_path: Some(wt_path),
                    worktree_branch: Some(wt_branch),
                },
            )),
            PersistedStepOutcome::StillRunning { after_seq, .. } => Ok(
                BotStepExecutionResult::NeedsReconciliation(ReconcileBotStep {
                    step_id: claimed_step.id,
                    task_id: Some(task_id),
                    turn_id: Some(turn_id),
                    reason_code: BotReasonCode::ReconciliationPending,
                    after_seq: after_seq.max(watch_outcome.after_seq),
                    message: truncate_error_text(&sanitize_secret_text(
                        "监听结束时托管回合仍在执行，待核实。",
                    )),
                    worktree_path: Some(wt_path),
                    worktree_branch: Some(wt_branch),
                }),
            ),
            PersistedStepOutcome::NotLaunched { step }
            | PersistedStepOutcome::AlreadySettled { step } => {
                Ok(BotStepExecutionResult::AlreadyClaimed { step })
            }
        }
    }

    /// Cancels a managed step by `step_id` across `Preparing`, `Queued`, `Starting`,
    /// `WaitingApproval`, `WaitingQuestion`, and `Running`.
    pub async fn cancel_step(
        &self,
        step_id: &str,
        wait_timeout: Duration,
    ) -> BotExecutionResult<ManagedCancelOutcome> {
        let step = self.bots_repo().get_step(step_id).await?.ok_or_else(|| {
            BotExecutionError::StepNotFound {
                step_id: step_id.to_owned(),
            }
        })?;
        let (Some(task_id), Some(turn_id)) = (step.task_id, step.turn_id) else {
            return Err(BotExecutionError::InvalidStepReservation {
                detail: "步骤缺少预分配的 taskId 或 turnId。".into(),
            });
        };
        self.cancel_managed_turn(&task_id, &turn_id, wait_timeout)
            .await
    }

    /// Cancels ONLY the exact managed `(task_id, turn_id)` across both worktree preparation
    /// and live `SessionManager` execution without ever touching user takeover turns, ordinary
    /// tasks, or sibling tasks in a shared process pool.
    pub async fn cancel_managed_turn(
        &self,
        task_id: &str,
        turn_id: &str,
        wait_timeout: Duration,
    ) -> BotExecutionResult<ManagedCancelOutcome> {
        let started = tokio::time::Instant::now();

        // Check in-flight worktree preparation first so cancelling during `Preparing` never
        // falsely reports `TaskDeleted`.
        let prep_handle = {
            let map = self.preparing.lock();
            map.values()
                .find(|h| h.task_id == task_id && h.turn_id == turn_id)
                .cloned()
        };

        if let Some(handle) = prep_handle {
            handle.cancelled.store(true, Ordering::Release);
            let _ = handle.cancel_tx.send(true);
            if wait_timeout.is_zero() {
                return Ok(ManagedCancelOutcome::CancelRequested {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                });
            }
            let mut done_rx = handle.done_rx.clone();
            let waited = tokio::time::timeout(wait_timeout, done_rx.wait_for(|done| *done)).await;
            match waited {
                Err(_) => {
                    return Ok(ManagedCancelOutcome::Unverified {
                        task_id: task_id.to_owned(),
                        turn_id: turn_id.to_owned(),
                        reason_code: BotReasonCode::StopUnverified,
                        message: "工作树准备阶段取消等待超时，状态待核实。".into(),
                    });
                }
                Ok(_) => {
                    if !handle.handed_off.load(Ordering::Acquire) {
                        return Ok(ManagedCancelOutcome::Stopped {
                            task_id: task_id.to_owned(),
                            turn_id: turn_id.to_owned(),
                        });
                    }
                    // Preparation just handed off to `SessionManager`; fall through with remaining budget.
                }
            }
        }

        let remaining = if wait_timeout.is_zero() {
            Duration::ZERO
        } else {
            wait_timeout
                .saturating_sub(started.elapsed())
                .max(Duration::from_millis(50))
        };

        // If the step already settled before any Task row was ever created (e.g. cancelled during
        // preparation), avoid falsely reporting `TaskDeleted`.
        if self.sessions.store().tasks().get(task_id).await?.is_none()
            && let Some(step) = self.bots_repo().get_step_by_task_id(task_id).await?
            && step.turn_id.as_deref() == Some(turn_id)
            && !step.task_missing
        {
            match step.status {
                BotStepStatus::Cancelled => {
                    return Ok(ManagedCancelOutcome::Stopped {
                        task_id: task_id.to_owned(),
                        turn_id: turn_id.to_owned(),
                    });
                }
                s if s.is_terminal() => {
                    return Ok(ManagedCancelOutcome::AlreadyFinished {
                        task_id: task_id.to_owned(),
                        turn_id: turn_id.to_owned(),
                        stop_reason: step.stop_reason,
                    });
                }
                _ => {}
            }
        }

        let outcome = self
            .sessions
            .cancel_managed_turn(task_id, turn_id, remaining)
            .await
            .map_err(|err| BotExecutionError::Internal {
                detail: sanitize_secret_text(&err.message),
            })?;
        Ok(match outcome {
            ManagedCancelOutcome::Unverified {
                task_id,
                turn_id,
                reason_code,
                message,
            } => ManagedCancelOutcome::Unverified {
                task_id,
                turn_id,
                reason_code,
                message: truncate_error_text(&sanitize_secret_text(&message)),
            },
            other => other,
        })
    }

    /// Checks whether one specific managed `(task_id, turn_id)` is currently active.
    pub async fn is_managed_turn_active(
        &self,
        task_id: &str,
        turn_id: &str,
    ) -> BotExecutionResult<ManagedTurnActivity> {
        let is_preparing = {
            let map = self.preparing.lock();
            map.values()
                .any(|h| h.task_id == task_id && h.turn_id == turn_id)
        };
        if is_preparing {
            return Ok(ManagedTurnActivity::Preparing);
        }
        self.sessions
            .is_managed_turn_active(task_id, turn_id)
            .await
            .map_err(|err| BotExecutionError::Internal {
                detail: sanitize_secret_text(&err.message),
            })
    }

    /// Extracts a managed turn's outcome strictly from persisted SQLite events, Turn rows,
    /// read-only Git worktree diff stats, and live activity inspection.
    pub async fn extract_persisted_step_outcome(
        &self,
        task_id: &str,
        turn_id: &str,
        cancel_reason_hint: Option<BotReasonCode>,
    ) -> BotExecutionResult<PersistedStepOutcome> {
        self.sessions.event_bus().flush().await;
        self.sessions
            .event_bus()
            .wait_pending_snapshots(task_id)
            .await;
        let activity = self.is_managed_turn_active(task_id, turn_id).await?;
        extract_persisted_step_outcome(
            self.sessions.store(),
            self.sessions.git(),
            task_id,
            turn_id,
            activity,
            cancel_reason_hint,
            None,
        )
        .await
    }

    /// Reconciles one persisted `BotStep` by `step_id` (checking `launch_claimed`, `task_missing`,
    /// terminal settlement, and live/persisted task state). Intended for WP-159 startup recovery
    /// and `Lagged`/reconciliation sweeps.
    pub async fn reconcile_step_from_store(
        &self,
        step_id: &str,
    ) -> BotExecutionResult<PersistedStepOutcome> {
        let step = self.bots_repo().get_step(step_id).await?.ok_or_else(|| {
            BotExecutionError::StepNotFound {
                step_id: step_id.to_owned(),
            }
        })?;
        let activity = match (step.task_id.as_deref(), step.turn_id.as_deref()) {
            (Some(task_id), Some(turn_id)) if !step.status.is_terminal() => {
                self.sessions.event_bus().flush().await;
                self.sessions
                    .event_bus()
                    .wait_pending_snapshots(task_id)
                    .await;
                Some(self.is_managed_turn_active(task_id, turn_id).await?)
            }
            _ => None,
        };
        reconcile_step_from_store_with_activity(
            self.sessions.store(),
            self.sessions.git(),
            step_id,
            activity,
        )
        .await
    }

    async fn check_pre_dispatch_cancel(
        &self,
        step_id: &str,
        cancelled_flag: &AtomicBool,
    ) -> BotExecutionResult<Option<BotReasonCode>> {
        if cancelled_flag.load(Ordering::Acquire) {
            let reason = self
                .bots_repo()
                .get_step(step_id)
                .await?
                .and_then(|s| s.reason_code)
                .unwrap_or(BotReasonCode::UserCancelled);
            return Ok(Some(reason));
        }
        if let Some(meta) = self.bots_repo().get_step_runtime_meta(step_id).await?
            && meta.cancel_requested_at.is_some()
        {
            cancelled_flag.store(true, Ordering::Release);
            let reason = self
                .bots_repo()
                .get_step(step_id)
                .await?
                .and_then(|s| s.reason_code)
                .unwrap_or(BotReasonCode::UserCancelled);
            return Ok(Some(reason));
        }
        Ok(None)
    }

    async fn settle_pre_dispatch_cancel(
        &self,
        step_id: &str,
        reason: BotReasonCode,
    ) -> BotExecutionResult<BotStepExecutionResult> {
        let settled = self
            .bots_repo()
            .settle_and_finish_step(SettleStepInput {
                step_id: step_id.to_owned(),
                status: BotStepStatus::Cancelled,
                stop_reason: Some(braid_protocol::StopReason::Cancelled),
                reason_code: Some(reason),
                after_seq: None,
                // Model was never invoked; explicitly record zero token usage so `daily_tokens`
                // is not poisoned by an unknown-usage flag.
                usage: Some(zero_usage()),
                summary: None,
                error: None,
                diff_stats: None,
                worktree_path: None,
                worktree_branch: None,
            })
            .await?;
        Ok(BotStepExecutionResult::Settled(SettledBotStep {
            step: settled.step,
            newly_settled: settled.newly_settled,
            daily_usage: settled.daily_usage,
            raw_assistant_text: None,
            taken_over: false,
            verification_status: BotVerificationStatus::Unverified,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn settle_pre_dispatch_failure(
        &self,
        step_id: &str,
        status: BotStepStatus,
        reason_code: Option<BotReasonCode>,
        error_text: String,
        worktree_path: Option<String>,
        worktree_branch: Option<String>,
    ) -> BotExecutionResult<BotStepExecutionResult> {
        let settled = self
            .bots_repo()
            .settle_and_finish_step(SettleStepInput {
                step_id: step_id.to_owned(),
                status,
                stop_reason: None,
                reason_code,
                after_seq: None,
                usage: Some(zero_usage()),
                summary: None,
                error: Some(truncate_error_text(&sanitize_secret_text(&error_text))),
                diff_stats: None,
                worktree_path,
                worktree_branch,
            })
            .await?;
        Ok(BotStepExecutionResult::Settled(SettledBotStep {
            step: settled.step,
            newly_settled: settled.newly_settled,
            daily_usage: settled.daily_usage,
            raw_assistant_text: None,
            taken_over: false,
            verification_status: BotVerificationStatus::Unverified,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn watch_managed_turn(
        &self,
        step_id: &str,
        task_id: &str,
        turn_id: &str,
        initial_after_seq: u64,
        turn_state: &Arc<crate::session::ManagedBotTurnState>,
        mut bus_rx: broadcast::Receiver<CoreEvent>,
        cancel_rx: &mut watch::Receiver<bool>,
        step_timeout: Option<Duration>,
        cancel_confirm_timeout: Duration,
        mut shutdown_rx: Option<watch::Receiver<bool>>,
    ) -> BotExecutionResult<WatchResult> {
        let mut tracker = LiveTurnTracker::new(initial_after_seq, turn_id);
        let mut cancel_reason_hint: Option<BotReasonCode> = None;

        let timeout_deadline = step_timeout.map(|dur| tokio::time::Instant::now() + dur);
        let mut liveness_ticker = tokio::time::interval(self.liveness_poll_interval);
        liveness_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Skip immediate first tick.
        liveness_ticker.tick().await;

        // Initial catch-up check in case the turn already completed synchronously before we entered select.
        if self
            .catch_up_persisted_events(step_id, task_id, &mut tracker)
            .await?
        {
            return Ok(WatchResult {
                after_seq: tracker.after_seq,
                cancel_reason_hint,
                needs_reconciliation: None,
            });
        }

        loop {
            if turn_state.deleted.load(Ordering::Acquire) {
                break;
            }
            if shutdown_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
                return Ok(WatchResult {
                    after_seq: tracker.after_seq,
                    cancel_reason_hint,
                    needs_reconciliation: None,
                });
            }

            tokio::select! {
                biased;

                () = async {
                    if let Some(rx) = shutdown_rx.as_mut() {
                        let _ = rx.changed().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                }, if shutdown_rx.is_some() => {
                    if shutdown_rx.as_ref().is_some_and(|rx| *rx.borrow()) {
                        return Ok(WatchResult {
                            after_seq: tracker.after_seq,
                            cancel_reason_hint,
                            needs_reconciliation: None,
                        });
                    }
                }

                () = turn_state.deleted_notify.notified() => {
                    if turn_state.deleted.load(Ordering::Acquire) {
                        break;
                    }
                }

                res = cancel_rx.changed() => {
                    if res.is_ok() && *cancel_rx.borrow() {
                        let reason = self
                            .bots_repo()
                            .get_step(step_id)
                            .await?
                            .and_then(|s| s.reason_code)
                            .unwrap_or(BotReasonCode::UserCancelled);
                        cancel_reason_hint = Some(reason);
                        if let Some(reconcile) = self
                            .drive_live_cancel(task_id, turn_id, cancel_confirm_timeout, tracker.after_seq)
                            .await?
                        {
                            return Ok(WatchResult {
                                after_seq: tracker.after_seq,
                                cancel_reason_hint,
                                needs_reconciliation: Some(reconcile),
                            });
                        }
                        break;
                    }
                }

                () = async {
                    if let Some(deadline) = timeout_deadline {
                        tokio::time::sleep_until(deadline).await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                }, if timeout_deadline.is_some() => {
                    cancel_reason_hint = Some(BotReasonCode::StepTimedOut);
                    if let Some(reconcile) = self
                        .drive_live_cancel(task_id, turn_id, cancel_confirm_timeout, tracker.after_seq)
                        .await?
                    {
                        return Ok(WatchResult {
                            after_seq: tracker.after_seq,
                            cancel_reason_hint,
                            needs_reconciliation: Some(reconcile),
                        });
                    }
                    break;
                }

                event = bus_rx.recv() => {
                    match event {
                        Ok(CoreEvent::TaskEvent(env)) if env.task_id == task_id => {
                            let done = self
                                .apply_live_envelope(step_id, &env, &mut tracker)
                                .await?;
                            if done {
                                break;
                            }
                            if matches!(env.event, TaskEvent::Error { .. })
                                && self.is_turn_ended_in_store(task_id, turn_id).await?
                            {
                                break;
                            }
                        }
                        Ok(CoreEvent::TaskUpdated(task)) if task.id == task_id => {
                            if matches!(
                                task.status,
                                TaskStatus::Failed | TaskStatus::Cancelled | TaskStatus::Disconnected
                            ) && self.is_turn_ended_or_inactive_in_store(task_id, turn_id).await?
                            {
                                let _ = self
                                    .catch_up_persisted_events(step_id, task_id, &mut tracker)
                                    .await?;
                                break;
                            }
                        }
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            debug!(
                                step_id,
                                task_id,
                                turn_id,
                                skipped,
                                "BotStepExecutor EventBus lagged; catching up from SQLite"
                            );
                            if self
                                .catch_up_persisted_events(step_id, task_id, &mut tracker)
                                .await?
                            {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            let _ = self
                                .catch_up_persisted_events(step_id, task_id, &mut tracker)
                                .await?;
                            break;
                        }
                    }
                }

                _ = liveness_ticker.tick() => {
                    if self.sessions.store().tasks().get(task_id).await?.is_none() {
                        break;
                    }
                    if let Some(meta) = self.bots_repo().get_step_runtime_meta(step_id).await?
                        && meta.cancel_requested_at.is_some()
                    {
                        let reason = self
                            .bots_repo()
                            .get_step(step_id)
                            .await?
                            .and_then(|s| s.reason_code)
                            .unwrap_or(BotReasonCode::UserCancelled);
                        cancel_reason_hint = Some(reason);
                        if let Some(reconcile) = self
                            .drive_live_cancel(task_id, turn_id, cancel_confirm_timeout, tracker.after_seq)
                            .await?
                        {
                            return Ok(WatchResult {
                                after_seq: tracker.after_seq,
                                cancel_reason_hint,
                                needs_reconciliation: Some(reconcile),
                            });
                        }
                        break;
                    }
                    if self
                        .catch_up_persisted_events(step_id, task_id, &mut tracker)
                        .await?
                    {
                        break;
                    }
                }
            }
        }

        Ok(WatchResult {
            after_seq: tracker.after_seq,
            cancel_reason_hint,
            needs_reconciliation: None,
        })
    }

    async fn drive_live_cancel(
        &self,
        task_id: &str,
        turn_id: &str,
        wait_timeout: Duration,
        after_seq: u64,
    ) -> BotExecutionResult<Option<WatchReconcile>> {
        let outcome = self
            .sessions
            .cancel_managed_turn(task_id, turn_id, wait_timeout)
            .await
            .map_err(|err| BotExecutionError::Internal {
                detail: sanitize_secret_text(&err.message),
            })?;
        match outcome {
            ManagedCancelOutcome::Unverified {
                reason_code,
                message,
                ..
            } => Ok(Some(WatchReconcile {
                reason_code,
                after_seq,
                message: truncate_error_text(&sanitize_secret_text(&message)),
            })),
            ManagedCancelOutcome::CancelRequested { .. } => Ok(Some(WatchReconcile {
                reason_code: BotReasonCode::StopUnverified,
                after_seq,
                message: truncate_error_text(&sanitize_secret_text(
                    "已发出取消指令，等待确认停止。",
                )),
            })),
            ManagedCancelOutcome::Stopped { .. }
            | ManagedCancelOutcome::AlreadyFinished { .. }
            | ManagedCancelOutcome::TurnNotOwned { .. }
            | ManagedCancelOutcome::TaskDeleted { .. } => Ok(None),
        }
    }

    async fn catch_up_persisted_events(
        &self,
        step_id: &str,
        task_id: &str,
        tracker: &mut LiveTurnTracker,
    ) -> BotExecutionResult<bool> {
        if self.sessions.store().tasks().get(task_id).await?.is_none() {
            return Ok(true);
        }

        loop {
            let page = self
                .sessions
                .store()
                .events()
                .after(task_id, tracker.after_seq, 1_000)
                .await?;
            if page.is_empty() {
                break;
            }
            let count = page.len();
            for env in &page {
                if self.apply_live_envelope(step_id, env, tracker).await? {
                    return Ok(true);
                }
            }
            if count < 1_000 {
                break;
            }
        }

        if self
            .is_turn_ended_in_store(task_id, &tracker.target_turn_id)
            .await?
        {
            return Ok(true);
        }
        Ok(false)
    }

    async fn apply_live_envelope(
        &self,
        step_id: &str,
        env: &TaskEventEnvelope,
        tracker: &mut LiveTurnTracker,
    ) -> BotExecutionResult<bool> {
        if env.seq <= tracker.after_seq {
            return Ok(false);
        }

        if let TaskEvent::TurnStarted { turn_id, .. } = &env.event {
            if turn_id != &tracker.target_turn_id {
                // User started a subsequent turn; stop listening to later-turn events and let
                // persisted extraction finalize our managed turn.
                tracker.taken_over = true;
                return Ok(true);
            }
            tracker.after_seq = env.seq;
            let _ = self.bots_repo().advance_step_seq(step_id, env.seq).await;
            return Ok(false);
        }

        if tracker.taken_over {
            return Ok(true);
        }

        let belongs_to_target = match env.turn_id.as_deref() {
            Some(tid) => tid == tracker.target_turn_id,
            None => matches!(
                env.event,
                TaskEvent::Error { .. } | TaskEvent::Notice { .. }
            ),
        };
        if !belongs_to_target {
            return Ok(false);
        }

        tracker.after_seq = env.seq;

        match &env.event {
            TaskEvent::TurnCompleted { turn_id, .. } if turn_id == &tracker.target_turn_id => {
                let _ = self.bots_repo().advance_step_seq(step_id, env.seq).await;
                return Ok(true);
            }
            TaskEvent::Notice { message, .. } if message == SSH_DISCONNECT_NOTICE => {
                let _ = self.bots_repo().advance_step_seq(step_id, env.seq).await;
                return Ok(true);
            }
            TaskEvent::PermissionRequested { request_id, .. } => {
                if !tracker.pending_approvals.contains(request_id) {
                    tracker.pending_approvals.push(request_id.clone());
                }
                self.sync_waiting_state(step_id, tracker).await;
            }
            TaskEvent::PermissionResolved { request_id, .. } => {
                tracker.pending_approvals.retain(|id| id != request_id);
                self.sync_waiting_state(step_id, tracker).await;
            }
            TaskEvent::QuestionRequested { request_id, .. } => {
                if !tracker.pending_questions.contains(request_id) {
                    tracker.pending_questions.push(request_id.clone());
                }
                self.sync_waiting_state(step_id, tracker).await;
            }
            TaskEvent::QuestionResolved { request_id, .. } => {
                tracker.pending_questions.retain(|id| id != request_id);
                self.sync_waiting_state(step_id, tracker).await;
            }
            _ => {
                let _ = self.bots_repo().advance_step_seq(step_id, env.seq).await;
            }
        }

        Ok(false)
    }

    async fn sync_waiting_state(&self, step_id: &str, tracker: &LiveTurnTracker) {
        let (state, request_id) = if let Some(req_id) = tracker.pending_approvals.last() {
            (StepWaitingState::Approval, Some(req_id.clone()))
        } else if let Some(req_id) = tracker.pending_questions.last() {
            (StepWaitingState::Question, Some(req_id.clone()))
        } else {
            (StepWaitingState::Running, None)
        };
        let res = self
            .bots_repo()
            .set_step_waiting(SetStepWaitingInput {
                step_id: step_id.to_owned(),
                state,
                request_id,
                after_seq: Some(tracker.after_seq),
            })
            .await;
        if let Err(err) = res {
            // Step may have concurrently entered `cancelling` / `reconciling`; still keep seq monotonic.
            debug!(step_id, error = %err, "Skipped waiting state update while advancing step seq");
            let _ = self
                .bots_repo()
                .advance_step_seq(step_id, tracker.after_seq)
                .await;
        }
    }

    async fn is_turn_ended_in_store(
        &self,
        task_id: &str,
        turn_id: &str,
    ) -> BotExecutionResult<bool> {
        let turns = self.sessions.store().turns().list_by_task(task_id).await?;
        Ok(turns
            .into_iter()
            .find(|t| t.id == turn_id)
            .is_some_and(|t| t.ended_at.is_some()))
    }

    async fn is_turn_ended_or_inactive_in_store(
        &self,
        task_id: &str,
        turn_id: &str,
    ) -> BotExecutionResult<bool> {
        if self.is_turn_ended_in_store(task_id, turn_id).await? {
            return Ok(true);
        }
        let Some(task) = self.sessions.store().tasks().get(task_id).await? else {
            return Ok(true);
        };
        Ok(matches!(
            task.status,
            TaskStatus::Failed | TaskStatus::Cancelled | TaskStatus::Disconnected
        ))
    }
}

struct LiveTurnTracker {
    target_turn_id: TurnId,
    after_seq: u64,
    pending_approvals: Vec<String>,
    pending_questions: Vec<String>,
    taken_over: bool,
}

impl LiveTurnTracker {
    fn new(initial_after_seq: u64, target_turn_id: &str) -> Self {
        Self {
            target_turn_id: target_turn_id.to_owned(),
            after_seq: initial_after_seq,
            pending_approvals: Vec::new(),
            pending_questions: Vec::new(),
            taken_over: false,
        }
    }
}

struct WatchReconcile {
    reason_code: BotReasonCode,
    after_seq: u64,
    message: String,
}

struct WatchResult {
    after_seq: u64,
    cancel_reason_hint: Option<BotReasonCode>,
    needs_reconciliation: Option<WatchReconcile>,
}

const fn zero_usage() -> TokenUsage {
    TokenUsage {
        input: 0,
        output: 0,
        cached: None,
        reasoning: None,
    }
}
