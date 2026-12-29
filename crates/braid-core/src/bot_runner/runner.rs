//! Core [`BotRunner`] scheduling, orchestration, cancellation, and graceful shutdown service.
//!
//! Wires together:
//! - WP-155 transactional repository (`Store::bots()` with optional injected `BotClock`)
//! - WP-156 Markdown memory store (`BotMemoryStore`), secret scanning, prompt assembly, and strict
//!   coordinator plan parsing / confirmation validation (`bot_context::*`)
//! - WP-158 isolated Worktree execution, turn-scoped cancellation, and persisted outcome
//!   extraction (`BotStepExecutor`)

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use braid_protocol::{
    BOT_MAX_GOAL_BYTES, BOT_MAX_NAME_BYTES, BOT_MAX_PLAN_ITEM_TITLE_BYTES, BOT_MAX_PLAN_JSON_BYTES,
    BOT_MAX_PURPOSE_BYTES, BOT_MAX_REQUEST_ID_BYTES, BOT_MAX_RULES_BYTES, BOT_MAX_TARGET_KEY_BYTES,
    BOT_MAX_WORKER_TARGETS, BotAuditAction, BotMemory, BotMemorySaveInput, BotPendingAction,
    BotPendingKind, BotPlanConfirmInput, BotProfile, BotReasonCode, BotRun, BotRunAcceptInput,
    BotRunCursor, BotRunMode, BotRunPage, BotRunStartInput, BotRunStatus, BotSaveInput,
    BotStepKind, BotStepStatus, BotStopItem, BotStopOutcome, BotStopReport, BotSummary, BotTarget,
    TokenUsage,
};
use braid_store::{
    AppendBotAuditInput, BotCancelTarget, BotClock, Bots, ConfirmPlanInput, CreateBotRunInput,
    FinalizeRunInput, MarkRunInterruptedInput, MarkRunReconcilingInput, RecordPlanDraftInput,
    SettleStepInput, Store, UpdateMemoryRevisionInput,
};
use parking_lot::Mutex as SyncMutex;
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};
use tokio::task::JoinSet;
use tracing::{debug, warn};

use crate::approval::ApprovalBroker;
use crate::bot_context::{
    BotMemoryStore, CoordinatorPromptInput, PlanConfirmReplayCheck, WorkerPromptInput,
    assemble_coordinator_prompt, assemble_worker_prompt, compare_confirmed_digest,
    compute_confirmed_plan_digest, ensure_no_secrets, parse_coordinator_plan, scan_for_secrets,
    truncate_error_text, truncate_utf8_bytes, validate_confirmed_plan,
};
use crate::bot_execution::{
    BotStepExecutionResult, BotStepExecutor, DEFAULT_CANCEL_CONFIRM_TIMEOUT,
    DEFAULT_LIVENESS_POLL_INTERVAL, ExecuteBotStepRequest, ManagedCancelOutcome,
    PersistedStepOutcome, validate_target_host_match, validate_workspace_and_target,
};
use crate::bot_runner::aggregate::{
    RunSettlementDecision, build_cancelled_result, build_plan_rejected_result,
    classify_and_aggregate_run, redact_bot_run_secrets, sanitize_summary_text,
};
use crate::bot_runner::error::{
    bot_not_found, bot_reason_error, map_bot_execution_error, run_store_retry, sanitize_error_opt,
    sanitize_error_text,
};
use crate::bot_runner::recovery::is_store_auto_plan_rejected_reason;
use crate::error::{BraidError, Result};
use crate::question::QuestionBroker;
use crate::registry::ProviderRegistry;
use crate::session::SessionManager;
use crate::support::now_ms as system_now_ms;
use crate::workspace::is_scratch_workspace_id;

/// Default grace period given to active Bot coordinator/worker driver tasks during shutdown.
pub const DEFAULT_BOT_SHUTDOWN_GRACE_TIMEOUT: Duration = Duration::from_millis(600);

/// Deterministic fault-injection hook for testing crash boundaries from `docs/07-bots-design.md` §7.
///
/// Production code leaves this unset (`None`). Integration tests can inject crashes at exact
/// boundaries without racing wall-clock timers.
pub trait BotRunnerFaultHook: Send + Sync {
    /// Invoked right after `create_or_reuse_run` commits and before spawning the coordinator task.
    /// Returning `false` skips spawning (simulating a crash right after DB persist before launch).
    fn should_spawn_coordinator(&self, _run: &BotRun) -> bool {
        true
    }

    /// Invoked right after the coordinator step settles and before `record_plan_draft` / `finalize_run`.
    /// Returning `false` skips finalizing (simulating a crash between turn completion and aggregation).
    fn should_finalize_coordinator(&self, _run_id: &str) -> bool {
        true
    }

    /// Invoked right after `confirm_plan_and_reserve_workers` commits and before spawning workers.
    /// Returning `false` skips spawning (simulating a crash right after reservation before launch).
    fn should_spawn_workers(&self, _run: &BotRun) -> bool {
        true
    }

    /// Invoked right after all workers finish and before `finalize_run`.
    /// Returning `false` skips finalizing (simulating a crash between worker completion and aggregation).
    fn should_finalize_workers(&self, _run_id: &str) -> bool {
        true
    }
}

/// Optional configuration overrides for [`BotRunner`] (primarily deterministic clocks, timeouts,
/// and fault hooks in integration tests).
#[derive(Clone)]
pub struct BotRunnerConfig {
    pub clock: Option<Arc<dyn BotClock>>,
    pub cancel_confirm_timeout: Duration,
    pub liveness_poll_interval: Duration,
    pub step_timeout_override: Option<Duration>,
    pub shutdown_grace_timeout: Duration,
    pub fault_hook: Option<Arc<dyn BotRunnerFaultHook>>,
}

impl Default for BotRunnerConfig {
    fn default() -> Self {
        Self {
            clock: None,
            cancel_confirm_timeout: DEFAULT_CANCEL_CONFIRM_TIMEOUT,
            liveness_poll_interval: DEFAULT_LIVENESS_POLL_INTERVAL,
            step_timeout_override: None,
            shutdown_grace_timeout: DEFAULT_BOT_SHUTDOWN_GRACE_TIMEOUT,
            fault_hook: None,
        }
    }
}

/// Top-level Bot orchestration service owned by [`crate::BraidCore`].
pub struct BotRunner {
    pub(crate) store: Store,
    registry: Arc<ProviderRegistry>,
    approvals: Arc<ApprovalBroker>,
    questions: Arc<QuestionBroker>,
    memory: BotMemoryStore,
    pub(crate) executor: BotStepExecutor,
    clock: Option<Arc<dyn BotClock>>,
    cancel_confirm_timeout: Duration,
    step_timeout_override: Option<Duration>,
    shutdown_grace_timeout: Duration,
    fault_hook: Option<Arc<dyn BotRunnerFaultHook>>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    tasks: Arc<AsyncMutex<JoinSet<()>>>,
    bot_intake_locks: Arc<SyncMutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
    run_settle_locks: Arc<SyncMutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
    owns_shutdown: bool,
}

impl Drop for BotRunner {
    fn drop(&mut self) {
        if self.owns_shutdown {
            let _ = self.shutdown_tx.send(true);
        }
    }
}

impl BotRunner {
    /// Constructs a [`BotRunner`] wired to existing `BraidCore` subsystems.
    pub fn new(
        store: Store,
        registry: Arc<ProviderRegistry>,
        sessions: Arc<SessionManager>,
        approvals: Arc<ApprovalBroker>,
        questions: Arc<QuestionBroker>,
        config: BotRunnerConfig,
    ) -> Self {
        let memory = BotMemoryStore::from_data_paths(store.paths());
        let mut executor = BotStepExecutor::new(sessions)
            .with_liveness_poll_interval(config.liveness_poll_interval);
        if let Some(clock) = &config.clock {
            executor = executor.with_clock(Arc::clone(clock));
        }
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        Self {
            store,
            registry,
            approvals,
            questions,
            memory,
            executor,
            clock: config.clock,
            cancel_confirm_timeout: config.cancel_confirm_timeout,
            step_timeout_override: config.step_timeout_override,
            shutdown_grace_timeout: config.shutdown_grace_timeout,
            fault_hook: config.fault_hook,
            shutdown_tx,
            shutdown_rx,
            tasks: Arc::new(AsyncMutex::new(JoinSet::new())),
            bot_intake_locks: Arc::new(SyncMutex::new(HashMap::new())),
            run_settle_locks: Arc::new(SyncMutex::new(HashMap::new())),
            owns_shutdown: true,
        }
    }

    pub(crate) fn bots_repo(&self) -> Bots<'_> {
        match &self.clock {
            Some(clock) => self.store.bots().with_clock(Arc::clone(clock)),
            None => self.store.bots(),
        }
    }

    pub(crate) fn now_ms(&self) -> i64 {
        match &self.clock {
            Some(clock) => clock.now_ms(),
            None => system_now_ms(),
        }
    }

    /// Returns a handle to the underlying [`BotMemoryStore`].
    pub fn memory_store(&self) -> &BotMemoryStore {
        &self.memory
    }

    /// Returns a reference to the underlying [`BotStepExecutor`].
    pub fn executor(&self) -> &BotStepExecutor {
        &self.executor
    }

    /// Signals shutdown immediately so no new runs, plan confirmations, or workers dispatch.
    pub fn signal_shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// Returns whether shutdown has been signaled.
    pub fn is_shutting_down(&self) -> bool {
        *self.shutdown_rx.borrow()
    }

    /// Returns the number of currently tracked background driver tasks (useful for shutdown tests).
    pub async fn active_background_task_count(&self) -> usize {
        let mut guard = self.tasks.lock().await;
        while guard.try_join_next().is_some() {}
        guard.len()
    }

    /// Gracefully stops all Bot background dispatch/watch tasks within `shutdown_grace_timeout`,
    /// aborting any stragglers so zero listeners or tasks leak on exit. Unsettled runs remain
    /// untouched in SQLite for next-startup recovery.
    pub async fn shutdown(&self) {
        self.signal_shutdown();
        let mut drained = {
            let mut guard = self.tasks.lock().await;
            std::mem::take(&mut *guard)
        };
        if drained.is_empty() {
            return;
        }
        let waited = tokio::time::timeout(self.shutdown_grace_timeout, async {
            while drained.join_next().await.is_some() {}
        })
        .await;
        if waited.is_err() {
            let remaining = drained.len();
            warn!(
                remaining,
                timeout_ms = self.shutdown_grace_timeout.as_millis() as u64,
                "BotRunner shutdown timed out waiting for background drivers; aborting remaining tasks"
            );
            drained.abort_all();
            while drained.join_next().await.is_some() {}
        }
    }

    fn bot_lock(&self, bot_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.bot_intake_locks.lock();
        Arc::clone(
            map.entry(bot_id.to_owned())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    pub(crate) fn run_settle_lock(&self, run_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.run_settle_locks.lock();
        Arc::clone(
            map.entry(run_id.to_owned())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    fn step_timeout_for(&self, profile: &BotProfile) -> Duration {
        self.step_timeout_override
            .unwrap_or_else(|| Duration::from_secs(u64::from(profile.limits.timeout_minutes) * 60))
    }

    async fn spawn_managed_task<F>(&self, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if self.is_shutting_down() {
            return;
        }
        let mut guard = self.tasks.lock().await;
        while guard.try_join_next().is_some() {}
        if self.is_shutting_down() {
            return;
        }
        guard.spawn(fut);
    }

    async fn read_memory_revision_best_effort(&self, bot_id: &str) -> Option<String> {
        let memory = self.memory.clone();
        let id = bot_id.to_owned();
        match tokio::task::spawn_blocking(move || memory.read_revision(&id)).await {
            Ok(Ok(rev)) => Some(rev),
            Ok(Err(err)) => {
                debug!(bot_id, error = %err, "Skipped lightweight MEMORY.md revision sync");
                None
            }
            Err(_) => None,
        }
    }

    // -------------------------------------------------------------------------
    // 1. bot_list
    // -------------------------------------------------------------------------

    /// Lists lightweight [`BotSummary`] entries without ever returning `MEMORY.md` Markdown text.
    ///
    /// Enriches `pending_actions` with live `ApprovalBroker` / `QuestionBroker` `(taskId, turnId, requestId)`
    /// tuples for active managed steps so unified inbox deduplication (WP-160) stays accurate even
    /// before asynchronous event persistence catches up.
    pub async fn bot_list(&self, include_archived: bool) -> Result<Vec<BotSummary>> {
        let mut summaries =
            run_store_retry!(self.bots_repo().list_bot_summaries(include_archived)).await?;

        // Sync lightweight SHA-256 memory_revision (never reads or exposes Markdown body).
        let bot_ids: Vec<String> = summaries.iter().map(|s| s.id.clone()).collect();
        let memory = self.memory.clone();
        let disk_revisions: Vec<Option<String>> = tokio::task::spawn_blocking(move || {
            bot_ids
                .into_iter()
                .map(|id| memory.read_revision(&id).ok())
                .collect()
        })
        .await
        .unwrap_or_default();

        for (summary, disk_rev) in summaries.iter_mut().zip(disk_revisions) {
            if let Some(rev) = disk_rev {
                summary.memory_revision = rev;
            }
        }

        // Enrich active runs' pending_actions with live pending approvals / questions.
        let live_approvals = self.approvals.list_pending();
        let live_questions = self.questions.list_pending();
        if !live_approvals.is_empty() || !live_questions.is_empty() {
            for summary in &mut summaries {
                if summary.active_task_ids.is_empty() {
                    continue;
                }
                let active_set: HashSet<&str> =
                    summary.active_task_ids.iter().map(String::as_str).collect();
                let matching_approvals: Vec<_> = live_approvals
                    .iter()
                    .filter(|a| active_set.contains(a.task_id.as_str()))
                    .collect();
                let matching_questions: Vec<_> = live_questions
                    .iter()
                    .filter(|q| active_set.contains(q.task_id.as_str()))
                    .collect();
                if matching_approvals.is_empty() && matching_questions.is_empty() {
                    continue;
                }

                let Some(current_run) = summary.current_run.as_mut() else {
                    continue;
                };
                let Ok(Some(full_run)) = self.bots_repo().get_run(&current_run.id).await else {
                    continue;
                };

                let mut added_for_current = 0u32;
                for approval in matching_approvals {
                    let Some(step) = full_run
                        .steps
                        .iter()
                        .find(|s| s.task_id.as_deref() == Some(approval.task_id.as_str()))
                    else {
                        continue;
                    };
                    if !step.status.is_active() {
                        continue;
                    }
                    let already_present = summary.pending_actions.iter().any(|action| {
                        action.kind == BotPendingKind::Approval
                            && action.task_id.as_deref() == Some(approval.task_id.as_str())
                            && action.request_id.as_deref() == Some(approval.request_id.as_str())
                    });
                    if !already_present {
                        // Replace any placeholder Approval action on the same step missing request_id.
                        if let Some(existing) = summary.pending_actions.iter_mut().find(|action| {
                            action.kind == BotPendingKind::Approval
                                && action.step_id.as_deref() == Some(step.id.as_str())
                                && action.request_id.is_none()
                        }) {
                            existing.request_id = Some(approval.request_id.clone());
                            existing.turn_id = step.turn_id.clone();
                        } else {
                            summary.pending_actions.push(BotPendingAction {
                                kind: BotPendingKind::Approval,
                                bot_id: summary.id.clone(),
                                run_id: full_run.id.clone(),
                                step_id: Some(step.id.clone()),
                                task_id: step.task_id.clone(),
                                turn_id: step.turn_id.clone(),
                                request_id: Some(approval.request_id.clone()),
                                created_at: approval.requested_at,
                            });
                            added_for_current += 1;
                        }
                    }
                }

                for question in matching_questions {
                    let Some(step) = full_run
                        .steps
                        .iter()
                        .find(|s| s.task_id.as_deref() == Some(question.task_id.as_str()))
                    else {
                        continue;
                    };
                    if !step.status.is_active() {
                        continue;
                    }
                    let already_present = summary.pending_actions.iter().any(|action| {
                        action.kind == BotPendingKind::Question
                            && action.task_id.as_deref() == Some(question.task_id.as_str())
                            && action.request_id.as_deref() == Some(question.request_id.as_str())
                    });
                    if !already_present {
                        if let Some(existing) = summary.pending_actions.iter_mut().find(|action| {
                            action.kind == BotPendingKind::Question
                                && action.step_id.as_deref() == Some(step.id.as_str())
                                && action.request_id.is_none()
                        }) {
                            existing.request_id = Some(question.request_id.clone());
                            existing.turn_id = step.turn_id.clone();
                        } else {
                            summary.pending_actions.push(BotPendingAction {
                                kind: BotPendingKind::Question,
                                bot_id: summary.id.clone(),
                                run_id: full_run.id.clone(),
                                step_id: Some(step.id.clone()),
                                task_id: step.task_id.clone(),
                                turn_id: step.turn_id.clone(),
                                request_id: Some(question.request_id.clone()),
                                created_at: question.requested_at,
                            });
                            added_for_current += 1;
                        }
                    }
                }

                summary.pending_count = summary.pending_actions.len() as u32;
                summary.pending_kind = summary.pending_actions.first().map(|a| a.kind);
                if added_for_current > 0 {
                    current_run.pending_count =
                        current_run.pending_count.saturating_add(added_for_current);
                    if current_run.pending_kind.is_none() {
                        current_run.pending_kind = summary.pending_kind;
                    }
                }
            }
        }

        Ok(summaries)
    }

    // -------------------------------------------------------------------------
    // 2. bot_get
    // -------------------------------------------------------------------------

    /// Loads one [`BotProfile`] by ID (never includes `MEMORY.md` Markdown body).
    pub async fn bot_get(&self, bot_id: &str) -> Result<BotProfile> {
        let mut profile = run_store_retry!(self.bots_repo().get_bot(bot_id))
            .await?
            .ok_or_else(|| bot_not_found("Bot", bot_id))?;
        if let Some(rev) = self.read_memory_revision_best_effort(&profile.id).await {
            profile.memory_revision = rev;
        }
        Ok(profile)
    }

    // -------------------------------------------------------------------------
    // 3. bot_save
    // -------------------------------------------------------------------------

    /// Creates, edits, disables, archives, or restores a [`BotProfile`].
    pub async fn bot_save(&self, input: BotSaveInput) -> Result<BotProfile> {
        self.validate_bot_save_fields(&input)?;

        let bot_id_opt = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let _lock = bot_id_opt.as_ref().map(|id| self.bot_lock(id));
        let _guard = match &_lock {
            Some(lock) => Some(lock.lock().await),
            None => None,
        };

        if let Some(bot_id) = &bot_id_opt {
            let existing = run_store_retry!(self.bots_repo().get_bot(bot_id))
                .await?
                .ok_or_else(|| bot_not_found("Bot", bot_id))?;

            if input.expected_revision != Some(existing.revision) {
                return Err(bot_reason_error(
                    BraidError::CONFLICT,
                    BotReasonCode::RevisionMismatch,
                    "Bot 配置版本已变更，请重新加载后再保存。",
                ));
            }
            if input.workspace_id.trim() != existing.workspace_id {
                return Err(bot_reason_error(
                    BraidError::CONFLICT,
                    BotReasonCode::WorkspaceImmutable,
                    "Bot 创建后不可更改绑定项目；如需切换项目请新建 Bot。",
                ));
            }

            let archiving_missing = existing.workspace_missing && input.archived && !input.enabled;
            let has_active_run = self.has_active_run_for_bot(&existing.id).await?;

            // Validate workspace & host alignment unless archiving a missing-workspace Bot
            // or disabling an active Bot (store enforces unchanged-config guard atomically).
            if !archiving_missing && !has_active_run && !input.archived {
                self.validate_bot_workspace_and_targets_host(
                    &existing.workspace_id,
                    Some(existing.ssh_host_id.as_deref()),
                    &input.coordinator,
                    &input.workers,
                    false,
                )
                .await?;
            }
        } else {
            if input.expected_revision.is_some() {
                return Err(bot_reason_error(
                    BraidError::CONFLICT,
                    BotReasonCode::RevisionMismatch,
                    "新建 Bot 不应传入 expectedRevision。",
                ));
            }
            self.validate_bot_workspace_and_targets_host(
                input.workspace_id.trim(),
                None,
                &input.coordinator,
                &input.workers,
                true,
            )
            .await?;
        }

        let mut profile = run_store_retry!(self.bots_repo().save_bot(input.clone())).await?;
        if let Some(rev) = self.read_memory_revision_best_effort(&profile.id).await {
            profile.memory_revision = rev;
        }
        Ok(profile)
    }

    fn validate_bot_save_fields(&self, input: &BotSaveInput) -> Result<()> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                "Bot 名称不能为空。",
            ));
        }
        if name.len() > BOT_MAX_NAME_BYTES {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ByteLimitExceeded,
                format!("Bot 名称超出 {BOT_MAX_NAME_BYTES} 字节 UTF-8 上限。"),
            ));
        }

        let purpose = input.purpose.trim();
        if purpose.is_empty() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                "Bot 职责不能为空。",
            ));
        }
        if purpose.len() > BOT_MAX_PURPOSE_BYTES {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ByteLimitExceeded,
                format!("Bot 职责超出 {BOT_MAX_PURPOSE_BYTES} 字节 UTF-8 上限。"),
            ));
        }

        if input.rules.len() > BOT_MAX_RULES_BYTES {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ByteLimitExceeded,
                format!("Bot 规则超出 {BOT_MAX_RULES_BYTES} 字节 UTF-8 上限。"),
            ));
        }

        // Secret scanning across all user-supplied text fields (zero secret leakage in errors).
        ensure_no_secrets(name, "name")?;
        ensure_no_secrets(purpose, "purpose")?;
        ensure_no_secrets(&input.rules, "rules")?;

        input.limits.validate().map_err(|reason| {
            bot_reason_error(
                BraidError::CONFLICT,
                reason,
                "Bot 执行限额配置超出允许范围。",
            )
        })?;

        if input.workers.len() > BOT_MAX_WORKER_TARGETS {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                format!("Worker 目标数量不能超过 {BOT_MAX_WORKER_TARGETS}。"),
            ));
        }

        let mut seen_keys = HashSet::with_capacity(input.workers.len() + 1);
        validate_target_fields(&input.coordinator)?;
        seen_keys.insert(input.coordinator.key.trim().to_owned());

        for worker in &input.workers {
            validate_target_fields(worker)?;
            if !seen_keys.insert(worker.key.trim().to_owned()) {
                return Err(bot_reason_error(
                    BraidError::CONFLICT,
                    BotReasonCode::DuplicateTargetKey,
                    "Bot 协调器与 Worker 目标 key 不能重复。",
                ));
            }
        }

        if input.workspace_id.trim().is_empty() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                "workspaceId 不能为空。",
            ));
        }

        Ok(())
    }

    async fn validate_bot_workspace_and_targets_host(
        &self,
        workspace_id: &str,
        expected_ssh_host_id: Option<Option<&str>>,
        coordinator: &BotTarget,
        workers: &[BotTarget],
        is_create: bool,
    ) -> Result<()> {
        if is_scratch_workspace_id(workspace_id) {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::WorkspaceNotGit,
                "Bot 必须绑定已注册的 Git 工作区，禁止绑定临时工作区。",
            ));
        }
        let ws = run_store_retry!(self.store.workspaces().get(workspace_id))
            .await?
            .ok_or_else(|| {
                let code = if is_create {
                    BraidError::NOT_FOUND
                } else {
                    BraidError::CONFLICT
                };
                bot_reason_error(
                    code,
                    BotReasonCode::WorkspaceMissing,
                    format!("工作区 '{workspace_id}' 不存在或已被移除。"),
                )
            })?;
        if !ws.is_git {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::WorkspaceNotGit,
                "首版 Bot 仅支持绑定已初始化的 Git 工作区。",
            ));
        }
        if let Some(expected_host) = expected_ssh_host_id
            && ws.ssh_host_id.as_deref() != expected_host
        {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::WorkspaceHostMismatch,
                "工作区绑定主机与 Bot 原绑定主机不一致。",
            ));
        }
        let ws_host = ws.ssh_host_id.as_deref();
        validate_target_host_match(&coordinator.provider, ws_host)
            .map_err(map_bot_execution_error)?;
        for worker in workers {
            validate_target_host_match(&worker.provider, ws_host)
                .map_err(map_bot_execution_error)?;
        }
        Ok(())
    }

    // -------------------------------------------------------------------------
    // 4. bot_memory_get
    // -------------------------------------------------------------------------

    /// Reads `<data_dir>/bots/<botId>/MEMORY.md` inside `spawn_blocking` after verifying Bot exists.
    pub async fn bot_memory_get(&self, bot_id: &str) -> Result<BotMemory> {
        let profile = run_store_retry!(self.bots_repo().get_bot(bot_id))
            .await?
            .ok_or_else(|| bot_not_found("Bot", bot_id))?;

        let memory = self.memory.clone();
        let canonical_id = profile.id.clone();
        let loaded = tokio::task::spawn_blocking(move || memory.read(&canonical_id))
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("读取 Bot 记忆任务中断：{err}"),
                )
            })??;
        Ok(loaded)
    }

    // -------------------------------------------------------------------------
    // 5. bot_memory_save
    // -------------------------------------------------------------------------

    /// Atomically saves or clears (`markdown == ""`) `<data_dir>/bots/<botId>/MEMORY.md`.
    ///
    /// Rejects archived Bots, missing workspaces, active slot-occupying Runs, > 16 KiB UTF-8
    /// payloads, embedded credentials, and optimistic revision conflicts.
    pub async fn bot_memory_save(&self, input: BotMemorySaveInput) -> Result<BotMemory> {
        let bot_lock = self.bot_lock(&input.bot_id);
        let _guard = bot_lock.lock().await;

        let profile = run_store_retry!(self.bots_repo().get_bot(&input.bot_id))
            .await?
            .ok_or_else(|| bot_not_found("Bot", &input.bot_id))?;

        if profile.workspace_missing {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::WorkspaceMissing,
                "绑定项目已缺失，禁止修改记忆。",
            ));
        }
        if profile.archived {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::BotArchived,
                "已归档的 Bot 禁止修改记忆。",
            ));
        }
        if self.has_active_run_for_bot(&profile.id).await? {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ActiveRunExists,
                "Bot 当前存在活动中的委托，禁止在运行期间修改记忆。",
            ));
        }

        let memory = self.memory.clone();
        let save_input = BotMemorySaveInput {
            bot_id: profile.id.clone(),
            markdown: input.markdown,
            expected_revision: input.expected_revision,
        };
        let save_result = tokio::task::spawn_blocking(move || memory.save(&save_input))
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("保存 Bot 记忆任务中断：{err}"),
                )
            })?;

        let saved = match save_result {
            Ok(mem) => mem,
            Err(ctx_err) => {
                if ctx_err.reason_code() == Some(BotReasonCode::MemoryConflict) {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: profile.id.clone(),
                            run_id: None,
                            step_id: None,
                            action: BotAuditAction::MemoryConflict,
                            revision: Some(profile.revision),
                            reason_code: Some(BotReasonCode::MemoryConflict),
                        })
                        .await;
                }
                return Err(ctx_err.into());
            }
        };

        let is_cleared = saved.markdown.is_empty();
        let _ = run_store_retry!(self.bots_repo().update_memory_revision(
            UpdateMemoryRevisionInput {
                bot_id: profile.id.clone(),
                expected_memory_revision: None,
                new_memory_revision: saved.revision.clone(),
                is_cleared,
            }
        ))
        .await?;

        let action = if is_cleared {
            BotAuditAction::MemoryCleared
        } else {
            BotAuditAction::MemorySaved
        };
        let _ = self
            .bots_repo()
            .append_audit(AppendBotAuditInput {
                bot_id: profile.id.clone(),
                run_id: None,
                step_id: None,
                action,
                revision: Some(profile.revision),
                reason_code: None,
            })
            .await;

        Ok(saved)
    }

    // -------------------------------------------------------------------------
    // 6. bot_run_start
    // -------------------------------------------------------------------------

    /// Validates preconditions, locks committed Git `HEAD`, atomically persists (or replays) the
    /// [`BotRun`] and coordinator step, and spawns the background coordinator driver.
    pub async fn bot_run_start(&self, input: BotRunStartInput) -> Result<BotRun> {
        if self.is_shutting_down() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::InvalidStateTransition,
                "应用正在退出，已关闭新委托派发。",
            ));
        }

        let request_id = input.request_id.trim();
        if request_id.is_empty() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                "requestId 不能为空。",
            ));
        }
        if request_id.len() > BOT_MAX_REQUEST_ID_BYTES {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ByteLimitExceeded,
                format!("requestId 超出 {BOT_MAX_REQUEST_ID_BYTES} 字节 UTF-8 上限。"),
            ));
        }

        let goal = input.goal.trim();
        if goal.is_empty() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                "委托目标不能为空。",
            ));
        }
        if goal.len() > BOT_MAX_GOAL_BYTES {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ByteLimitExceeded,
                format!("委托目标超出 {BOT_MAX_GOAL_BYTES} 字节 UTF-8 上限。"),
            ));
        }
        ensure_no_secrets(goal, "goal")?;

        let bot_lock = self.bot_lock(&input.bot_id);
        let _guard = bot_lock.lock().await;

        let profile = run_store_retry!(self.bots_repo().get_bot(&input.bot_id))
            .await?
            .ok_or_else(|| bot_not_found("Bot", &input.bot_id))?;

        // Fast idempotency check: if `(bot_id, request_id)` already exists, delegate straight to
        // `create_or_reuse_run` so retries after timeout/config change replay or report conflict
        // without re-running Git/provider checks or failing on `ActiveRunExists`.
        if let Some(existing_run) = self.find_run_by_request_id(&profile.id, request_id).await? {
            let outcome =
                run_store_retry!(self.bots_repo().create_or_reuse_run(CreateBotRunInput {
                    bot_id: profile.id.clone(),
                    request_id: request_id.to_owned(),
                    mode: input.mode,
                    goal: goal.to_owned(),
                    expected_profile_revision: input.expected_profile_revision,
                    expected_memory_revision: input.expected_memory_revision.clone(),
                    base_commit: existing_run.base_commit.clone(),
                    base_branch: existing_run.base_branch.clone(),
                    coordinator_step_title: build_coordinator_step_title(&profile.name, input.mode),
                    run_id: None,
                    coordinator_step_id: None,
                    coordinator_task_id: None,
                    coordinator_turn_id: None,
                }))
                .await?;
            debug_assert!(outcome.replayed);
            return Ok(redact_bot_run_secrets(outcome.run));
        }

        // Bot lifecycle & version checks.
        if profile.archived {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::BotArchived,
                "已归档的 Bot 不能发起新委托。",
            ));
        }
        if !profile.enabled {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::BotDisabled,
                "已停用的 Bot 不能发起新委托。",
            ));
        }
        if profile.workspace_missing {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::WorkspaceMissing,
                "绑定工作区已缺失，不能发起新委托。",
            ));
        }
        if input.expected_profile_revision != profile.revision {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::RevisionMismatch,
                "Bot 配置版本已变更，请重新加载后再发起委托。",
            ));
        }
        if self.has_active_run_for_bot(&profile.id).await? {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ActiveRunExists,
                "当前 Bot 已有正在执行的委托，请等待完成或先取消。",
            ));
        }

        if input.mode == BotRunMode::Plan && profile.workers.is_empty() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::ValidationFailed,
                "拆分任务模式至少需要配置一个 Worker 执行目标。",
            ));
        }

        // Read real on-disk `MEMORY.md` and verify optimistic memory revision.
        let memory_store = self.memory.clone();
        let bot_id_for_read = profile.id.clone();
        let disk_memory = tokio::task::spawn_blocking(move || memory_store.read(&bot_id_for_read))
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("读取 Bot 记忆任务中断：{err}"),
                )
            })??;

        if disk_memory.revision != profile.memory_revision {
            let _ = run_store_retry!(self.bots_repo().update_memory_revision(
                UpdateMemoryRevisionInput {
                    bot_id: profile.id.clone(),
                    expected_memory_revision: None,
                    new_memory_revision: disk_memory.revision.clone(),
                    is_cleared: disk_memory.markdown.is_empty(),
                }
            ))
            .await?;
        }

        if input.expected_memory_revision.trim() != disk_memory.revision {
            let _ = self
                .bots_repo()
                .append_audit(AppendBotAuditInput {
                    bot_id: profile.id.clone(),
                    run_id: None,
                    step_id: None,
                    action: BotAuditAction::MemoryConflict,
                    revision: Some(profile.revision),
                    reason_code: Some(BotReasonCode::MemoryConflict),
                })
                .await;
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::MemoryConflict,
                "Bot 记忆版本已变更，请重新加载记忆后再发起委托。",
            ));
        }

        // Verify workspace, host alignment, and coordinator Provider readiness (no fallback).
        let workspace = validate_workspace_and_target(
            &self.store,
            &self.registry,
            &profile.workspace_id,
            profile.ssh_host_id.as_deref(),
            &profile.coordinator,
        )
        .await
        .map_err(map_bot_execution_error)?;

        // Lock immutable Git HEAD commit OID before persisting Run.
        let resolved_head = self
            .executor
            .resolve_workspace_git_head(&profile.workspace_id, profile.ssh_host_id.as_deref())
            .await
            .map_err(map_bot_execution_error)?;

        // Assemble bounded coordinator prompt (also validates rules/purpose/memory/goal secrets).
        let assembled = assemble_coordinator_prompt(&CoordinatorPromptInput {
            bot_id: &profile.id,
            bot_name: &profile.name,
            purpose: &profile.purpose,
            rules: &profile.rules,
            workspace_id: &workspace.id,
            workspace_name: &workspace.name,
            base_commit: &resolved_head.base_commit,
            memory_markdown: &disk_memory.markdown,
            memory_revision: &disk_memory.revision,
            mode: input.mode,
            goal,
            coordinator: &profile.coordinator,
            allowed_workers: &profile.workers,
            max_workers: profile.limits.max_workers,
        })?;

        let coord_title = build_coordinator_step_title(&profile.name, input.mode);
        let outcome = run_store_retry!(self.bots_repo().create_or_reuse_run(CreateBotRunInput {
            bot_id: profile.id.clone(),
            request_id: request_id.to_owned(),
            mode: input.mode,
            goal: goal.to_owned(),
            expected_profile_revision: input.expected_profile_revision,
            expected_memory_revision: disk_memory.revision.clone(),
            base_commit: resolved_head.base_commit.clone(),
            base_branch: resolved_head.base_branch.clone(),
            coordinator_step_title: coord_title.clone(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        }))
        .await?;

        if outcome.replayed {
            return Ok(redact_bot_run_secrets(outcome.run));
        }

        let should_spawn = self
            .fault_hook
            .as_ref()
            .is_none_or(|hook| hook.should_spawn_coordinator(&outcome.run));
        if should_spawn {
            let runner = self.clone_handle();
            let run_for_bg = outcome.run.clone();
            let profile_for_bg = profile.clone();
            let prompt_text = assembled.text;
            self.spawn_managed_task(async move {
                runner
                    .drive_coordinator_run(run_for_bg, profile_for_bg, prompt_text)
                    .await;
            })
            .await;
        }

        Ok(redact_bot_run_secrets(outcome.run))
    }

    // -------------------------------------------------------------------------
    // 7. bot_run_list
    // -------------------------------------------------------------------------

    /// Paginates a Bot's runs ordered `(created_at DESC, id DESC)` using keyset cursor.
    pub async fn bot_run_list(
        &self,
        bot_id: &str,
        cursor: Option<BotRunCursor>,
        limit: Option<u32>,
    ) -> Result<BotRunPage> {
        run_store_retry!(self.bots_repo().list_runs(bot_id, cursor.clone(), limit)).await
    }

    // -------------------------------------------------------------------------
    // 8. bot_run_get
    // -------------------------------------------------------------------------

    /// Loads one full [`BotRun`] with its latest steps, plan, and result.
    pub async fn bot_run_get(&self, run_id: &str) -> Result<BotRun> {
        run_store_retry!(self.bots_repo().get_run(run_id))
            .await?
            .map(redact_bot_run_secrets)
            .ok_or_else(|| bot_not_found("BotRun", run_id))
    }

    // -------------------------------------------------------------------------
    // 9. bot_plan_confirm
    // -------------------------------------------------------------------------

    /// Validates user-edited plan items, verifies versions/memory/targets/quotas, atomically
    /// reserves all confirmed Worker steps, and dispatches them under `max_parallel`.
    pub async fn bot_plan_confirm(&self, input: BotPlanConfirmInput) -> Result<BotRun> {
        if self.is_shutting_down() {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::InvalidStateTransition,
                "应用正在退出，已关闭计划确认派发。",
            ));
        }

        let initial_run = run_store_retry!(self.bots_repo().get_run(&input.run_id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", &input.run_id))?;

        let bot_lock = self.bot_lock(&initial_run.bot_id);
        let _guard = bot_lock.lock().await;

        let run = run_store_retry!(self.bots_repo().get_run(&input.run_id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", &input.run_id))?;

        // 1. Already confirmed? Distinguish identical idempotent replay vs conflicting payload.
        if let Some(existing_digest) = run
            .plan
            .as_ref()
            .and_then(|p| p.confirmed_digest.as_deref())
        {
            let candidate_digest = compute_confirmed_plan_digest(&input.items)?;
            return match compare_confirmed_digest(existing_digest, &candidate_digest) {
                PlanConfirmReplayCheck::IdenticalReplay => {
                    let outcome = run_store_retry!(
                        self.bots_repo()
                            .confirm_plan_and_reserve_workers(ConfirmPlanInput {
                                run_id: input.run_id.clone(),
                                expected_revision: input.expected_revision,
                                items: input.items.clone(),
                                preallocated_ids: None,
                            })
                    )
                    .await?;
                    debug_assert!(outcome.replayed);
                    Ok(redact_bot_run_secrets(outcome.run))
                }
                PlanConfirmReplayCheck::ConflictingPayload => Err(bot_reason_error(
                    BraidError::CONFLICT,
                    BotReasonCode::IdempotencyConflict,
                    "该计划已使用不同内容确认，不能覆盖或重复确认。",
                )),
            };
        }

        // 2. Must be in `awaitingPlan` with matching `expected_revision`.
        if run.status != BotRunStatus::AwaitingPlan {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::InvalidStateTransition,
                "仅待确认计划（awaitingPlan）状态允许确认派发。",
            ));
        }
        if run.revision != input.expected_revision {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::RevisionMismatch,
                "委托版本已变更，请刷新后重新确认计划。",
            ));
        }
        let existing_plan = run.plan.as_ref().ok_or_else(|| {
            bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::InvalidStateTransition,
                "当前委托缺少待确认的计划草案。",
            )
        })?;

        // 3. Re-verify Bot, workspace, config revision, and on-disk MEMORY.md revision.
        let profile = run_store_retry!(self.bots_repo().get_bot(&run.bot_id))
            .await?
            .ok_or_else(|| bot_not_found("Bot", &run.bot_id))?;

        if profile.archived {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::BotArchived,
                "已归档的 Bot 不能确认计划。",
            ));
        }
        if !profile.enabled {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::BotDisabled,
                "已停用的 Bot 不能确认计划。",
            ));
        }
        if profile.workspace_missing {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::WorkspaceMissing,
                "绑定工作区已缺失，不能确认计划。",
            ));
        }
        if profile.revision != run.profile_revision {
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::RevisionMismatch,
                "Bot 配置在规划后已修改，请取消并重新发起委托。",
            ));
        }

        let memory_store = self.memory.clone();
        let bot_id_for_read = profile.id.clone();
        let disk_memory = tokio::task::spawn_blocking(move || memory_store.read(&bot_id_for_read))
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("读取 Bot 记忆任务中断：{err}"),
                )
            })??;

        if disk_memory.revision != run.memory_revision
            || disk_memory.revision != profile.memory_revision
        {
            let _ = self
                .bots_repo()
                .append_audit(AppendBotAuditInput {
                    bot_id: profile.id.clone(),
                    run_id: Some(run.id.clone()),
                    step_id: None,
                    action: BotAuditAction::MemoryConflict,
                    revision: Some(run.revision),
                    reason_code: Some(BotReasonCode::MemoryConflict),
                })
                .await;
            return Err(bot_reason_error(
                BraidError::CONFLICT,
                BotReasonCode::MemoryConflict,
                "Bot 记忆在规划后发生变化，请取消并重新发起委托。",
            ));
        }

        // 4. Strict WP-156 post-edit plan validation (original IDs, whitelist, limits, secrets).
        let validated = validate_confirmed_plan(
            existing_plan,
            &input.items,
            &profile.workers,
            profile.limits.max_workers as usize,
        )?;

        // 5. Verify workspace, host alignment, and Provider readiness for every target in the plan.
        let mut checked_targets = HashSet::new();
        let mut resolved_workspace_name = profile
            .workspace_name
            .clone()
            .unwrap_or_else(|| profile.workspace_id.clone());
        for item in &validated.items {
            if checked_targets.insert(item.resolved_target.key.clone()) {
                let ws = validate_workspace_and_target(
                    &self.store,
                    &self.registry,
                    &profile.workspace_id,
                    profile.ssh_host_id.as_deref(),
                    &item.resolved_target,
                )
                .await
                .map_err(map_bot_execution_error)?;
                resolved_workspace_name = ws.name;
            }
        }

        // 6. Pre-assemble every Worker prompt BEFORE committing the reservation transaction.
        let mut prompt_by_plan_item_id = HashMap::with_capacity(validated.items.len());
        for item in &validated.items {
            let assembled = assemble_worker_prompt(&WorkerPromptInput {
                bot_id: &profile.id,
                bot_name: &profile.name,
                purpose: &profile.purpose,
                rules: &profile.rules,
                workspace_id: &profile.workspace_id,
                workspace_name: &resolved_workspace_name,
                base_commit: &run.base_commit,
                memory_markdown: &disk_memory.markdown,
                memory_revision: &disk_memory.revision,
                plan_item: item,
            })?;
            prompt_by_plan_item_id.insert(item.id.clone(), assembled.text);
        }

        // 7. Single atomic SQLite transaction: verify revision/quotas & reserve all Worker steps.
        let outcome = run_store_retry!(self.bots_repo().confirm_plan_and_reserve_workers(
            ConfirmPlanInput {
                run_id: input.run_id.clone(),
                expected_revision: input.expected_revision,
                items: input.items.clone(),
                preallocated_ids: None,
            }
        ))
        .await?;

        if outcome.replayed {
            return Ok(redact_bot_run_secrets(outcome.run));
        }

        let should_spawn = self
            .fault_hook
            .as_ref()
            .is_none_or(|hook| hook.should_spawn_workers(&outcome.run));
        if should_spawn {
            let runner = self.clone_handle();
            let run_for_bg = outcome.run.clone();
            let profile_for_bg = profile.clone();
            self.spawn_managed_task(async move {
                runner
                    .drive_confirmed_workers(run_for_bg, profile_for_bg, prompt_by_plan_item_id)
                    .await;
            })
            .await;
        }

        Ok(redact_bot_run_secrets(outcome.run))
    }

    // -------------------------------------------------------------------------
    // 10. bot_run_cancel
    // -------------------------------------------------------------------------

    /// Persists cancellation intent first, immediately cancels unstarted steps, issues turn-scoped
    /// cancellation for launched steps, preserves already-finished outcomes, marks unverified stops
    /// as `reconciling`, and finalizes confirmed stops.
    pub async fn bot_run_cancel(&self, run_id: &str) -> Result<BotRun> {
        let cancel_outcome = run_store_retry!(
            self.bots_repo()
                .request_run_cancel(run_id, BotReasonCode::UserCancelled)
        )
        .await?;

        if cancel_outcome.already_finished {
            if cancel_outcome.run.status.occupies_slot() {
                return self.settle_already_finished_run(run_id).await;
            }
            return Ok(redact_bot_run_secrets(cancel_outcome.run));
        }

        if cancel_outcome.stop_targets.is_empty() {
            return Ok(redact_bot_run_secrets(cancel_outcome.run));
        }

        let _ = self
            .stop_launched_targets_and_settle_run(
                run_id,
                cancel_outcome.stop_targets,
                BotReasonCode::UserCancelled,
            )
            .await?;

        self.bot_run_get(run_id).await
    }

    /// Settles a Run whose steps had ALREADY all reached terminal states before a late
    /// `bot_run_cancel` / `bot_stop_all` arrived, without ever overwriting completed outcomes as
    /// `Cancelled` (BUG-06).
    async fn settle_already_finished_run(&self, run_id: &str) -> Result<BotRun> {
        let settle_lock = self.run_settle_lock(run_id);
        let _settle_guard = settle_lock.lock().await;

        let latest_run = run_store_retry!(self.bots_repo().get_run(run_id))
            .await?
            .ok_or_else(|| bot_not_found("BotRun", run_id))?;
        if !latest_run.status.occupies_slot()
            || matches!(
                latest_run.status,
                BotRunStatus::AwaitingPlan | BotRunStatus::Reconciling
            )
        {
            return Ok(redact_bot_run_secrets(latest_run));
        }
        if latest_run.steps.iter().any(|s| s.status.is_active()) {
            return Ok(redact_bot_run_secrets(latest_run));
        }

        if latest_run.mode == BotRunMode::Plan
            && latest_run.plan.is_none()
            && !latest_run
                .steps
                .iter()
                .any(|s| s.kind == BotStepKind::Worker)
            && latest_run
                .steps
                .iter()
                .find(|s| s.kind == BotStepKind::Coordinator)
                .is_some_and(|s| s.status == BotStepStatus::Completed)
        {
            let mut coordinator_raw_text: Option<String> = None;
            if let Some(coord) = latest_run
                .steps
                .iter()
                .find(|s| s.kind == BotStepKind::Coordinator)
                && let (Some(task_id), Some(turn_id)) =
                    (coord.task_id.as_deref(), coord.turn_id.as_deref())
                && let Ok(PersistedStepOutcome::Settled(extracted)) = self
                    .executor
                    .extract_persisted_step_outcome(task_id, turn_id, None)
                    .await
            {
                coordinator_raw_text = extracted.raw_assistant_text;
            }
            let _ = self
                .recover_completed_plan_coordinator(&latest_run, coordinator_raw_text.as_deref())
                .await?;
            return self.bot_run_get(run_id).await;
        }

        self.finalize_run_from_persisted_steps(run_id).await;
        self.bot_run_get(run_id).await
    }

    // -------------------------------------------------------------------------
    // 11. bot_stop_all
    // -------------------------------------------------------------------------

    /// Persists cancellation intent for all currently active Bot Runs and stops only their managed
    /// turns — never touching ordinary non-Bot tasks.
    pub async fn bot_stop_all(&self) -> Result<BotStopReport> {
        let stop_plan = run_store_retry!(self.bots_repo().request_stop_all()).await?;

        let mut join_set = JoinSet::new();
        for (idx, run_plan) in stop_plan.runs.into_iter().enumerate() {
            let runner = self.clone_handle();
            join_set.spawn(async move {
                let mut affected_task_ids: Vec<String> = run_plan
                    .stop_targets
                    .iter()
                    .filter_map(|t| t.task_id.clone())
                    .collect();
                for step in &run_plan.run.steps {
                    if step.status.is_active()
                        && let Some(tid) = &step.task_id
                        && !affected_task_ids.contains(tid)
                    {
                        affected_task_ids.push(tid.clone());
                    }
                }

                if run_plan.stop_targets.is_empty() {
                    let latest_run = if matches!(
                        run_plan.run.status,
                        BotRunStatus::Planning | BotRunStatus::Executing | BotRunStatus::Cancelling
                    ) && !run_plan.run.steps.is_empty()
                        && run_plan.run.steps.iter().all(|s| s.status.is_terminal())
                    {
                        runner
                            .settle_already_finished_run(&run_plan.run.id)
                            .await
                            .unwrap_or(run_plan.run)
                    } else {
                        run_plan.run
                    };
                    let message = match run_plan.immediate_outcome {
                        BotStopOutcome::Stopped => Some("已确认停止".to_owned()),
                        BotStopOutcome::Unverified => {
                            Some("存在未证实停止的步骤，已标记待核实".to_owned())
                        }
                        BotStopOutcome::CancelRequested => {
                            Some("已发出取消请求，后台追踪中".to_owned())
                        }
                    };
                    return (
                        idx,
                        BotStopItem {
                            bot_id: run_plan.bot_id,
                            bot_name: run_plan.bot_name,
                            run_id: latest_run.id,
                            outcome: run_plan.immediate_outcome,
                            status: latest_run.status,
                            reason_code: latest_run.reason_code,
                            message,
                            affected_task_ids,
                        },
                    );
                }

                let stop_res = runner
                    .stop_launched_targets_and_settle_run(
                        &run_plan.run.id,
                        run_plan.stop_targets,
                        BotReasonCode::UserCancelled,
                    )
                    .await;

                let latest = runner
                    .bots_repo()
                    .get_run(&run_plan.run.id)
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or(run_plan.run);

                let (outcome, reason_code, message) = match stop_res {
                    Ok(StopBatchOutcome::Stopped) => (
                        BotStopOutcome::Stopped,
                        latest.reason_code,
                        Some("已确认停止".to_owned()),
                    ),
                    Ok(StopBatchOutcome::CancelRequested) => (
                        BotStopOutcome::CancelRequested,
                        latest.reason_code,
                        Some("已发出取消指令，等待确认停止".to_owned()),
                    ),
                    Ok(StopBatchOutcome::Unverified { reason, message }) => {
                        (BotStopOutcome::Unverified, Some(reason), Some(message))
                    }
                    Err(err) => (
                        BotStopOutcome::Unverified,
                        Some(BotReasonCode::StopUnverified),
                        Some(truncate_error_text(&err.message)),
                    ),
                };

                (
                    idx,
                    BotStopItem {
                        bot_id: run_plan.bot_id,
                        bot_name: run_plan.bot_name,
                        run_id: latest.id,
                        outcome,
                        status: latest.status,
                        reason_code,
                        message,
                        affected_task_ids,
                    },
                )
            });
        }

        let mut indexed = Vec::new();
        while let Some(res) = join_set.join_next().await {
            if let Ok(item) = res {
                indexed.push(item);
            }
        }
        indexed.sort_by_key(|(idx, _)| *idx);

        let items: Vec<BotStopItem> = indexed.into_iter().map(|(_, item)| item).collect();
        let requested_count = items.len() as u32;
        let unverified_count = items
            .iter()
            .filter(|item| item.outcome == BotStopOutcome::Unverified)
            .count() as u32;

        Ok(BotStopReport {
            requested_at: stop_plan.requested_at,
            items,
            requested_count,
            unverified_count,
        })
    }

    // -------------------------------------------------------------------------
    // 12. bot_run_accept
    // -------------------------------------------------------------------------

    /// Explicitly marks a `review` Run as `accepted` while keeping execution evidence and
    /// `verification_status` intact.
    pub async fn bot_run_accept(&self, input: BotRunAcceptInput) -> Result<BotRun> {
        run_store_retry!(self.bots_repo().accept_run(input.clone()))
            .await
            .map(redact_bot_run_secrets)
    }

    // -------------------------------------------------------------------------
    // Background Coordinator & Worker Execution Drivers
    // -------------------------------------------------------------------------

    async fn drive_coordinator_run(&self, run: BotRun, profile: BotProfile, prompt_text: String) {
        let Some(coord_step) = run
            .steps
            .iter()
            .find(|s| s.kind == BotStepKind::Coordinator)
        else {
            warn!(run_id = %run.id, "Coordinator step missing on newly created BotRun");
            return;
        };

        let mut req = ExecuteBotStepRequest::new(
            coord_step.id.clone(),
            run.id.clone(),
            profile.workspace_id.clone(),
            profile.ssh_host_id.clone(),
            run.base_commit.clone(),
            coord_step.title.clone(),
            prompt_text,
        );
        req.step_timeout = Some(self.step_timeout_for(&profile));
        req.cancel_confirm_timeout = self.cancel_confirm_timeout;
        req.shutdown_rx = Some(self.shutdown_rx.clone());

        let exec_result = self.executor.execute_step(req).await;

        // If app shutdown is underway, leave unsettled runs/steps intact for next-startup recovery.
        if self.is_shutting_down() {
            debug!(run_id = %run.id, "Bot coordinator driver exiting cleanly on shutdown");
            return;
        }

        let settle_lock = self.run_settle_lock(&run.id);
        let _settle_guard = settle_lock.lock().await;

        match exec_result {
            Ok(BotStepExecutionResult::AlreadyClaimed { .. }) => {}
            Ok(BotStepExecutionResult::Blocked { .. }) => {
                self.finalize_run_from_persisted_steps(&run.id).await;
            }
            Ok(BotStepExecutionResult::NeedsReconciliation(rec)) => {
                if self.is_shutting_down() {
                    return;
                }
                let safe_error = sanitize_error_text(&rec.message);
                let _ = run_store_retry!(self.bots_repo().mark_run_reconciling(
                    MarkRunReconcilingInput {
                        run_id: run.id.clone(),
                        expected_revision: None,
                        step_ids: vec![rec.step_id.clone()],
                        reason_code: rec.reason_code,
                        error: Some(safe_error.clone()),
                    }
                ))
                .await;
            }
            Ok(BotStepExecutionResult::Settled(settled)) => {
                let should_finalize = self
                    .fault_hook
                    .as_ref()
                    .is_none_or(|hook| hook.should_finalize_coordinator(&run.id));
                if !should_finalize || self.is_shutting_down() {
                    return;
                }

                let Ok(Some(latest_run)) =
                    run_store_retry!(self.bots_repo().get_run(&run.id)).await
                else {
                    return;
                };
                if !latest_run.status.occupies_slot() {
                    return;
                }

                match latest_run.mode {
                    BotRunMode::Answer => {
                        // Answer mode NEVER parses plan JSON.
                        self.finalize_run_from_persisted_steps(&run.id).await;
                    }
                    BotRunMode::Plan => {
                        self.handle_plan_coordinator_settled(
                            &latest_run,
                            &profile,
                            settled.step.status,
                            settled.raw_assistant_text.as_deref(),
                        )
                        .await;
                    }
                }
            }
            Err(err) => {
                if self.is_shutting_down() {
                    return;
                }
                let reason = err.reason_code().unwrap_or(BotReasonCode::TurnError);
                let safe_error = sanitize_error_text(&err.safe_error_text());
                let _ =
                    run_store_retry!(self.bots_repo().settle_and_finish_step(SettleStepInput {
                        step_id: coord_step.id.clone(),
                        status: BotStepStatus::Failed,
                        stop_reason: None,
                        reason_code: Some(reason),
                        after_seq: None,
                        usage: None,
                        summary: None,
                        error: Some(safe_error.clone()),
                        diff_stats: None,
                        worktree_path: None,
                        worktree_branch: None,
                    }))
                    .await;
                self.finalize_run_from_persisted_steps(&run.id).await;
            }
        }
    }

    async fn handle_plan_coordinator_settled(
        &self,
        latest_run: &BotRun,
        original_profile: &BotProfile,
        step_status: BotStepStatus,
        raw_assistant_text: Option<&str>,
    ) {
        let now_ms = self.now_ms();

        if step_status != BotStepStatus::Completed {
            self.finalize_run_from_persisted_steps(&latest_run.id).await;
            return;
        }

        // If cancellation was requested before plan recording, finish as Cancelled without
        // overwriting the coordinator step's Completed outcome.
        if latest_run.status == BotRunStatus::Cancelling {
            let reason = latest_run
                .reason_code
                .unwrap_or(BotReasonCode::UserCancelled);
            let result = build_cancelled_result(latest_run, "本次委托在确认计划前已取消", now_ms);
            let _ = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                run_id: latest_run.id.clone(),
                expected_revision: None,
                status: BotRunStatus::Cancelled,
                reason_code: Some(reason),
                error: None,
                raw_plan_output: None,
                result: Some(result.clone()),
            }))
            .await;
            return;
        }

        // If the Bot was disabled or archived while coordinator was running, cancel cleanly so
        // the Bot is not left with an unconfirmable `awaitingPlan` run.
        if let Ok(Some(live_bot)) =
            run_store_retry!(self.bots_repo().get_bot(&latest_run.bot_id)).await
            && (!live_bot.enabled || live_bot.archived || live_bot.workspace_missing)
        {
            let reason = if live_bot.workspace_missing {
                BotReasonCode::WorkspaceMissing
            } else {
                BotReasonCode::BotDisabledCancelled
            };
            let result = build_cancelled_result(
                latest_run,
                "因 Bot 已停用或项目失效，未进入计划确认",
                now_ms,
            );
            let _ = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                run_id: latest_run.id.clone(),
                expected_revision: None,
                status: BotRunStatus::Cancelled,
                reason_code: Some(reason),
                error: None,
                raw_plan_output: None,
                result: Some(result.clone()),
            }))
            .await;
            return;
        }

        // Parse untruncated final assistant output strictly via WP-156.
        let raw_text = raw_assistant_text.unwrap_or("");
        match parse_coordinator_plan(
            raw_text,
            &original_profile.workers,
            original_profile.limits.max_workers as usize,
        ) {
            Ok(plan) => {
                match run_store_retry!(self.bots_repo().record_plan_draft(RecordPlanDraftInput {
                    run_id: latest_run.id.clone(),
                    expected_revision: latest_run.revision,
                    plan: plan.clone(),
                }))
                .await
                {
                    Ok(_) => {
                        // Zero workers created or launched until explicit user confirmation!
                    }
                    Err(err) => {
                        debug!(
                            run_id = %latest_run.id,
                            error = %err,
                            "record_plan_draft lost race (e.g. concurrent cancel/disable); reconciling"
                        );
                        if let Ok(Some(refreshed)) =
                            run_store_retry!(self.bots_repo().get_run(&latest_run.id)).await
                            && refreshed.status == BotRunStatus::Cancelling
                        {
                            let reason = refreshed
                                .reason_code
                                .unwrap_or(BotReasonCode::UserCancelled);
                            let result = build_cancelled_result(
                                &refreshed,
                                "本次委托在确认计划前已取消",
                                self.now_ms(),
                            );
                            let _ =
                                run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                                    run_id: refreshed.id.clone(),
                                    expected_revision: None,
                                    status: BotRunStatus::Cancelled,
                                    reason_code: Some(reason),
                                    error: None,
                                    raw_plan_output: None,
                                    result: Some(result.clone()),
                                }))
                                .await;
                        }
                    }
                }
            }
            Err(parse_err) => {
                // Never auto-retry; preserve bounded raw_plan_output ONLY when free of secrets.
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
                let result = build_plan_rejected_result(latest_run, reason, &error_text, now_ms);
                if let Ok(finalized) =
                    run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                        run_id: latest_run.id.clone(),
                        expected_revision: None,
                        status: BotRunStatus::Failed,
                        reason_code: Some(reason),
                        error: Some(error_text.clone()),
                        raw_plan_output: raw_plan_output.clone(),
                        result: Some(result.clone()),
                    }))
                    .await
                    && !is_store_auto_plan_rejected_reason(reason)
                {
                    let _ = self
                        .bots_repo()
                        .append_audit(AppendBotAuditInput {
                            bot_id: latest_run.bot_id.clone(),
                            run_id: Some(latest_run.id.clone()),
                            step_id: None,
                            action: BotAuditAction::PlanRejected,
                            revision: Some(finalized.revision),
                            reason_code: Some(reason),
                        })
                        .await;
                }
            }
        }
    }

    async fn drive_confirmed_workers(
        &self,
        run: BotRun,
        profile: BotProfile,
        prompt_by_plan_item_id: HashMap<String, String>,
    ) {
        let max_parallel = profile.limits.max_parallel.max(1) as usize;
        let semaphore = Arc::new(Semaphore::new(max_parallel));
        let step_timeout = self.step_timeout_for(&profile);
        let confirmed_at = run.plan.as_ref().and_then(|p| p.confirmed_at);
        let worker_steps: Vec<_> = run
            .steps
            .iter()
            .filter(|s| s.kind == BotStepKind::Worker)
            .cloned()
            .collect();

        // Shared run-level halt channel: once ANY worker hits NeedsReconciliation (BUG-03),
        // TaskDeleted, or user takeover in the original session (BUG-05), stop dispatching all
        // remaining unstarted workers immediately.
        let (halt_tx, mut halt_rx) = watch::channel::<Option<BotReasonCode>>(None);
        let mut dispatcher_shutdown_rx = self.shutdown_rx.clone();
        let mut join_set: JoinSet<Option<(String, BotReasonCode, String)>> = JoinSet::new();
        let mut reconcile_items: Vec<(String, BotReasonCode, String)> = Vec::new();

        for step in worker_steps {
            if *dispatcher_shutdown_rx.borrow() || halt_rx.borrow_and_update().is_some() {
                break;
            }

            let permit = loop {
                if *dispatcher_shutdown_rx.borrow() || halt_rx.borrow_and_update().is_some() {
                    break None;
                }
                tokio::select! {
                    biased;
                    res = dispatcher_shutdown_rx.changed() => {
                        if res.is_err() || *dispatcher_shutdown_rx.borrow() {
                            break None;
                        }
                    }
                    res = halt_rx.changed() => {
                        if res.is_err() || halt_rx.borrow_and_update().is_some() {
                            break None;
                        }
                    }
                    joined = join_set.join_next(), if !join_set.is_empty() => {
                        if let Some(Ok(Some(rec))) = joined {
                            reconcile_items.push(rec);
                        }
                        if halt_rx.borrow_and_update().is_some() {
                            break None;
                        }
                    }
                    acquired = Arc::clone(&semaphore).acquire_owned() => {
                        match acquired {
                            Ok(p) => break Some(p),
                            Err(_) => break None,
                        }
                    }
                }
            };

            let Some(permit) = permit else {
                break;
            };

            if *dispatcher_shutdown_rx.borrow() || halt_rx.borrow_and_update().is_some() {
                drop(permit);
                break;
            }

            if let Some((reason, msg)) =
                self.detect_run_halt_from_store(&run.id, confirmed_at).await
            {
                let safe_msg = sanitize_error_text(msg);
                halt_tx.send_if_modified(|cur| {
                    if cur.is_none() {
                        *cur = Some(reason);
                        true
                    } else {
                        false
                    }
                });
                let _ = run_store_retry!(self.bots_repo().block_unstarted_steps(
                    &run.id,
                    reason,
                    Some(&safe_msg),
                ))
                .await;
                drop(permit);
                break;
            }

            let executor = self.executor.clone();
            let store = self.store.clone();
            let clock = self.clock.clone();
            let shutdown_rx = self.shutdown_rx.clone();
            let worker_halt_tx = halt_tx.clone();
            let worker_halt_rx = halt_rx.clone();
            let cancel_confirm_timeout = self.cancel_confirm_timeout;
            let run_id = run.id.clone();
            let workspace_id = profile.workspace_id.clone();
            let ssh_host_id = profile.ssh_host_id.clone();
            let base_commit = run.base_commit.clone();
            let prompt_text = step
                .plan_item_id
                .as_deref()
                .and_then(|id| prompt_by_plan_item_id.get(id))
                .cloned();

            join_set.spawn(async move {
                if *shutdown_rx.borrow() || worker_halt_rx.borrow().is_some() {
                    drop(permit);
                    return None;
                }

                let bots_for = || match &clock {
                    Some(c) => store.bots().with_clock(Arc::clone(c)),
                    None => store.bots(),
                };

                let Some(prompt) = prompt_text else {
                    let _ = run_store_retry!(bots_for().settle_and_finish_step(SettleStepInput {
                        step_id: step.id.clone(),
                        status: BotStepStatus::Failed,
                        stop_reason: None,
                        reason_code: Some(BotReasonCode::InvalidStateTransition),
                        after_seq: None,
                        usage: Some(zero_usage()),
                        summary: None,
                        error: Some(sanitize_error_text("缺少已确认计划项对应的提示词。")),
                        diff_stats: None,
                        worktree_path: None,
                        worktree_branch: None,
                    }))
                    .await;
                    drop(permit);
                    return None;
                };

                let mut req = ExecuteBotStepRequest::new(
                    step.id.clone(),
                    run_id.clone(),
                    workspace_id,
                    ssh_host_id,
                    base_commit,
                    step.title.clone(),
                    prompt,
                );
                req.step_timeout = Some(step_timeout);
                req.cancel_confirm_timeout = cancel_confirm_timeout;
                req.shutdown_rx = Some(shutdown_rx.clone());

                let res = executor.execute_step(req).await;

                if *shutdown_rx.borrow() {
                    drop(permit);
                    return None;
                }

                match res {
                    Ok(BotStepExecutionResult::NeedsReconciliation(rec)) => {
                        // BUG-03 guard: NEVER drop the permit when stop/process state is
                        // unverified; retain concurrency capacity via `permit.forget()`, halt
                        // further dispatch, atomically block remaining unstarted steps (releasing
                        // their unused daily quota), and persist `reconciling` immediately.
                        permit.forget();
                        worker_halt_tx.send_if_modified(|cur| {
                            if cur.is_none() {
                                *cur = Some(BotReasonCode::ReconciliationPending);
                                true
                            } else {
                                false
                            }
                        });
                        let safe_block_msg = sanitize_error_text(
                            "同批次步骤进入待核实状态（执行槽仍被占用），已阻止剩余未启动步骤派发。",
                        );
                        let _ = run_store_retry!(bots_for().block_unstarted_steps(
                            &run_id,
                            BotReasonCode::ReconciliationPending,
                            Some(&safe_block_msg),
                        ))
                        .await;
                        let safe_rec_msg = sanitize_error_text(&rec.message);
                        let _ = run_store_retry!(bots_for().mark_run_reconciling(
                            MarkRunReconcilingInput {
                                run_id: run_id.clone(),
                                expected_revision: None,
                                step_ids: vec![rec.step_id.clone()],
                                reason_code: rec.reason_code,
                                error: Some(safe_rec_msg.clone()),
                            }
                        ))
                        .await;
                        Some((rec.step_id, rec.reason_code, safe_rec_msg))
                    }
                    Ok(BotStepExecutionResult::Settled(settled)) => {
                        // BUG-05 guard: if a managed Task was deleted or taken over by the user,
                        // halt and atomically block all remaining unstarted steps BEFORE releasing
                        // `permit` so no queued worker can start.
                        let halt_trigger =
                            if settled.step.reason_code == Some(BotReasonCode::TaskDeleted) {
                                Some((
                                    BotReasonCode::TaskDeleted,
                                    "已启动子任务关联的会话已被删除，已中止剩余未启动步骤。",
                                ))
                            } else if settled.taken_over {
                                Some((
                                    BotReasonCode::TaskTakenOver,
                                    "用户在原会话接管了托管任务，已中止剩余未启动步骤。",
                                ))
                            } else {
                                None
                            };
                        if let Some((halt_code, halt_msg)) = halt_trigger {
                            let safe_msg = sanitize_error_text(halt_msg);
                            worker_halt_tx.send_if_modified(|cur| {
                                if cur.is_none() {
                                    *cur = Some(halt_code);
                                    true
                                } else {
                                    false
                                }
                            });
                            let _ = run_store_retry!(bots_for().block_unstarted_steps(
                                &run_id,
                                halt_code,
                                Some(&safe_msg),
                            ))
                            .await;
                        }
                        drop(permit);
                        None
                    }
                    Ok(
                        BotStepExecutionResult::AlreadyClaimed { .. }
                        | BotStepExecutionResult::Blocked { .. },
                    ) => {
                        drop(permit);
                        None
                    }
                    Err(err) => {
                        let safe_err = sanitize_error_text(&err.safe_error_text());
                        let _ = run_store_retry!(bots_for().settle_and_finish_step(SettleStepInput {
                            step_id: step.id.clone(),
                            status: BotStepStatus::Failed,
                            stop_reason: None,
                            reason_code: err.reason_code().or(Some(BotReasonCode::TurnError)),
                            after_seq: None,
                            usage: None,
                            summary: None,
                            error: Some(safe_err.clone()),
                            diff_stats: None,
                            worktree_path: None,
                            worktree_branch: None,
                        }))
                        .await;
                        drop(permit);
                        None
                    }
                }
            });
        }

        while let Some(joined) = join_set.join_next().await {
            if let Ok(Some(rec)) = joined {
                reconcile_items.push(rec);
            }
        }

        if self.is_shutting_down() {
            debug!(run_id = %run.id, "Bot worker dispatcher exiting cleanly on shutdown");
            return;
        }

        let final_halt_code = *halt_rx.borrow();
        if let Some(halt_code) = final_halt_code {
            let halt_msg = match halt_code {
                BotReasonCode::TaskDeleted => "关联的 Braid 任务已被删除，已中止剩余未启动步骤。",
                BotReasonCode::TaskTakenOver => {
                    "用户在原会话接管了托管任务，已中止剩余未启动步骤。"
                }
                _ => "同批次步骤进入待核实状态（执行槽仍被占用），已阻止剩余未启动步骤派发。",
            };
            let _ = run_store_retry!(self.bots_repo().block_unstarted_steps(
                &run.id,
                halt_code,
                Some(halt_msg),
            ))
            .await;
        }

        let should_finalize = self
            .fault_hook
            .as_ref()
            .is_none_or(|hook| hook.should_finalize_workers(&run.id));
        if !should_finalize {
            return;
        }

        let settle_lock = self.run_settle_lock(&run.id);
        let _settle_guard = settle_lock.lock().await;

        if !reconcile_items.is_empty() {
            let step_ids: Vec<String> = reconcile_items
                .iter()
                .map(|(id, _, _)| id.clone())
                .collect();
            let reason_code = reconcile_items[0].1;
            let error = sanitize_error_text(&reconcile_items[0].2);
            let should_mark_reconciling = run_store_retry!(self.bots_repo().get_run(&run.id))
                .await
                .ok()
                .flatten()
                .is_some_and(|latest| {
                    latest.status.occupies_slot()
                        && (latest.status != BotRunStatus::Reconciling
                            || !step_ids.iter().all(|sid| {
                                latest
                                    .steps
                                    .iter()
                                    .find(|s| &s.id == sid)
                                    .is_some_and(|s| s.status == BotStepStatus::Reconciling)
                            }))
                });
            if should_mark_reconciling {
                let _ = run_store_retry!(self.bots_repo().mark_run_reconciling(
                    MarkRunReconcilingInput {
                        run_id: run.id.clone(),
                        expected_revision: None,
                        step_ids: step_ids.clone(),
                        reason_code,
                        error: Some(error.clone()),
                    }
                ))
                .await;
            }
            return;
        }

        self.finalize_run_from_persisted_steps(&run.id).await;
    }

    async fn detect_run_halt_from_store(
        &self,
        run_id: &str,
        confirmed_at: Option<i64>,
    ) -> Option<(BotReasonCode, &'static str)> {
        let Ok(Some(latest_run)) = run_store_retry!(self.bots_repo().get_run(run_id)).await else {
            return None;
        };
        let Ok(metas) = run_store_retry!(self.bots_repo().list_run_step_runtime_meta(run_id)).await
        else {
            return None;
        };
        let claimed_by_id: HashMap<&str, bool> = metas
            .iter()
            .map(|m| (m.step_id.as_str(), m.launch_claimed))
            .collect();

        for step in &latest_run.steps {
            let was_launched = claimed_by_id
                .get(step.id.as_str())
                .copied()
                .unwrap_or(false)
                || step.started_at.is_some();
            if !was_launched {
                continue;
            }
            if step.task_missing || step.reason_code == Some(BotReasonCode::TaskDeleted) {
                return Some((
                    BotReasonCode::TaskDeleted,
                    "关联的 Braid 任务已被删除，已中止剩余未启动步骤。",
                ));
            }
            if let (Some(task_id), Some(managed_turn_id)) =
                (step.task_id.as_deref(), step.turn_id.as_deref())
                && let Ok(turns) = self.store.turns().list_by_task(task_id).await
            {
                let managed_idx = turns
                    .iter()
                    .find(|t| t.id == managed_turn_id)
                    .map(|t| t.idx);
                let taken_over = turns.iter().any(|t| {
                    if t.id == managed_turn_id {
                        return false;
                    }
                    let after_managed = managed_idx.is_none_or(|idx| t.idx > idx);
                    if !after_managed {
                        return false;
                    }
                    if step.kind == BotStepKind::Coordinator {
                        confirmed_at.is_none_or(|ts| t.started_at >= ts)
                    } else {
                        true
                    }
                });
                if taken_over {
                    return Some((
                        BotReasonCode::TaskTakenOver,
                        "用户在原会话接管了托管任务，已中止剩余未启动步骤。",
                    ));
                }
            }
        }
        None
    }

    async fn finalize_run_from_persisted_steps(&self, run_id: &str) {
        let Ok(Some(latest_run)) = run_store_retry!(self.bots_repo().get_run(run_id)).await else {
            return;
        };
        if !latest_run.status.occupies_slot() {
            return;
        }

        // Guard: if any step is still active (e.g. a sibling hasn't finished yet), do not finalize
        // prematurely unless it is `Reconciling`.
        let has_non_reconciling_active = latest_run
            .steps
            .iter()
            .any(|s| s.status.is_active() && s.status != BotStepStatus::Reconciling);
        if has_non_reconciling_active {
            return;
        }

        match classify_and_aggregate_run(&latest_run, self.now_ms()) {
            RunSettlementDecision::Reconciling {
                step_ids,
                reason_code,
                error,
            } => {
                let safe_error = sanitize_error_text(&error);
                let _ = run_store_retry!(self.bots_repo().mark_run_reconciling(
                    MarkRunReconcilingInput {
                        run_id: run_id.to_owned(),
                        expected_revision: None,
                        step_ids: step_ids.clone(),
                        reason_code,
                        error: Some(safe_error.clone()),
                    }
                ))
                .await;
            }
            RunSettlementDecision::Interrupted {
                reason_code,
                error,
                result,
            } => {
                let safe_error = sanitize_error_text(&error);
                let _ = run_store_retry!(self.bots_repo().mark_run_interrupted(
                    MarkRunInterruptedInput {
                        run_id: run_id.to_owned(),
                        expected_revision: None,
                        reason_code,
                        error: Some(safe_error.clone()),
                        result: Some(result.clone()),
                    }
                ))
                .await;
            }
            RunSettlementDecision::Finalize {
                status,
                reason_code,
                error,
                result,
            } => {
                let safe_error = sanitize_error_opt(error.as_deref());
                let _ = run_store_retry!(self.bots_repo().finalize_run(FinalizeRunInput {
                    run_id: run_id.to_owned(),
                    expected_revision: None,
                    status,
                    reason_code,
                    error: safe_error.clone(),
                    raw_plan_output: None,
                    result: Some(result.clone()),
                }))
                .await;
            }
        }
    }

    async fn stop_launched_targets_and_settle_run(
        &self,
        run_id: &str,
        targets: Vec<BotCancelTarget>,
        cancel_reason: BotReasonCode,
    ) -> Result<StopBatchOutcome> {
        // Cancel all launched targets concurrently so slow stops do not block siblings.
        let mut join_set = JoinSet::new();
        for target in targets {
            let runner = self.clone_handle();
            join_set.spawn(async move {
                let step_id = target.step_id.clone();
                let cancel_res = runner
                    .executor
                    .cancel_step(&step_id, runner.cancel_confirm_timeout)
                    .await;
                match cancel_res {
                    Ok(outcome) if outcome.is_confirmed_inactive() => {
                        let is_stopped = matches!(outcome, ManagedCancelOutcome::Stopped { .. });
                        runner
                            .reconcile_stopped_step_after_cancel(
                                &step_id,
                                cancel_reason,
                                is_stopped,
                            )
                            .await
                    }
                    Ok(ManagedCancelOutcome::CancelRequested { .. }) => {
                        StepCancelResult::CancelRequested { step_id }
                    }
                    Ok(ManagedCancelOutcome::Unverified {
                        reason_code,
                        message,
                        ..
                    }) => StepCancelResult::Unverified {
                        step_id,
                        reason_code,
                        message: sanitize_error_text(&message),
                    },
                    Ok(_) => StepCancelResult::Confirmed,
                    Err(err) => StepCancelResult::Unverified {
                        step_id,
                        reason_code: err.reason_code().unwrap_or(BotReasonCode::StopUnverified),
                        message: sanitize_error_text(&err.safe_error_text()),
                    },
                }
            });
        }

        let mut unverified_steps: Vec<(String, BotReasonCode, String)> = Vec::new();
        let mut cancel_requested_steps: Vec<String> = Vec::new();

        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(StepCancelResult::Confirmed) => {}
                Ok(StepCancelResult::CancelRequested { step_id }) => {
                    cancel_requested_steps.push(step_id);
                }
                Ok(StepCancelResult::Unverified {
                    step_id,
                    reason_code,
                    message,
                }) => {
                    unverified_steps.push((step_id, reason_code, message));
                }
                Err(_) => {
                    unverified_steps.push((
                        String::new(),
                        BotReasonCode::StopUnverified,
                        truncate_error_text("取消任务异常退出，状态待核实。"),
                    ));
                }
            }
        }

        let settle_lock = self.run_settle_lock(run_id);
        let _settle_guard = settle_lock.lock().await;

        let Some(latest_run) = run_store_retry!(self.bots_repo().get_run(run_id)).await? else {
            return Ok(StopBatchOutcome::Stopped);
        };
        if !latest_run.status.occupies_slot() {
            return Ok(StopBatchOutcome::Stopped);
        }

        if !unverified_steps.is_empty() {
            let step_ids: Vec<String> = unverified_steps
                .iter()
                .map(|(id, _, _)| id.clone())
                .filter(|id| !id.is_empty())
                .collect();
            let reason = unverified_steps[0].1;
            let message = unverified_steps[0].2.clone();
            let _ = run_store_retry!(self.bots_repo().mark_run_reconciling(
                MarkRunReconcilingInput {
                    run_id: run_id.to_owned(),
                    expected_revision: None,
                    step_ids: step_ids.clone(),
                    reason_code: reason,
                    error: Some(message.clone()),
                }
            ))
            .await;
            return Ok(StopBatchOutcome::Unverified { reason, message });
        }

        if !cancel_requested_steps.is_empty() {
            return Ok(StopBatchOutcome::CancelRequested);
        }

        // If any step is still active (e.g. coordinator/worker raced right before final settlement),
        // wait briefly or mark reconciling instead of claiming stopped.
        let still_active: Vec<String> = latest_run
            .steps
            .iter()
            .filter(|s| s.status.is_active())
            .map(|s| s.id.clone())
            .collect();
        if !still_active.is_empty() {
            let message = truncate_error_text("部分步骤仍未落盘终态，已标记待核实。");
            let _ = run_store_retry!(self.bots_repo().mark_run_reconciling(
                MarkRunReconcilingInput {
                    run_id: run_id.to_owned(),
                    expected_revision: None,
                    step_ids: still_active.clone(),
                    reason_code: BotReasonCode::StopUnverified,
                    error: Some(message.clone()),
                }
            ))
            .await;
            return Ok(StopBatchOutcome::Unverified {
                reason: BotReasonCode::StopUnverified,
                message,
            });
        }

        // All steps are settled. Notice: in `Plan` mode without workers, if coordinator completed
        // before cancel arrived, cancelling the Run transitions to `Cancelled` (keeping coordinator
        // step's `Completed` status intact).
        if latest_run.mode == BotRunMode::Plan && latest_run.plan.is_none() {
            let result = build_cancelled_result(&latest_run, "本次委托已取消", self.now_ms());
            let _ = self
                .bots_repo()
                .finalize_run(FinalizeRunInput {
                    run_id: run_id.to_owned(),
                    expected_revision: None,
                    status: BotRunStatus::Cancelled,
                    reason_code: Some(cancel_reason),
                    error: None,
                    raw_plan_output: None,
                    result: Some(result),
                })
                .await;
            return Ok(StopBatchOutcome::Stopped);
        }

        self.finalize_run_from_persisted_steps(run_id).await;
        Ok(StopBatchOutcome::Stopped)
    }

    async fn reconcile_stopped_step_after_cancel(
        &self,
        step_id: &str,
        cancel_reason: BotReasonCode,
        confirmed_stopped: bool,
    ) -> StepCancelResult {
        match self.executor.reconcile_step_from_store(step_id).await {
            Ok(PersistedStepOutcome::AlreadySettled { .. }) => StepCancelResult::Confirmed,
            Ok(PersistedStepOutcome::NotLaunched { .. }) => {
                let _ = self
                    .bots_repo()
                    .settle_and_finish_step(SettleStepInput {
                        step_id: step_id.to_owned(),
                        status: BotStepStatus::Cancelled,
                        stop_reason: Some(braid_protocol::StopReason::Cancelled),
                        reason_code: Some(cancel_reason),
                        after_seq: None,
                        usage: Some(zero_usage()),
                        summary: None,
                        error: None,
                        diff_stats: None,
                        worktree_path: None,
                        worktree_branch: None,
                    })
                    .await;
                StepCancelResult::Confirmed
            }
            Ok(PersistedStepOutcome::Settled(extracted)) => {
                // Preserves original Completed/Failed/Incomplete outcome if the turn actually
                // finished before cancel took effect!
                let safe_summary = sanitize_summary_text(extracted.summary.as_deref());
                let safe_error = sanitize_error_opt(extracted.error.as_deref());
                let _ = self
                    .bots_repo()
                    .settle_and_finish_step(SettleStepInput {
                        step_id: step_id.to_owned(),
                        status: extracted.status,
                        stop_reason: extracted.stop_reason,
                        reason_code: extracted.reason_code,
                        after_seq: Some(extracted.after_seq),
                        usage: extracted.usage,
                        summary: safe_summary,
                        error: safe_error,
                        diff_stats: extracted.diff_stats,
                        worktree_path: None,
                        worktree_branch: None,
                    })
                    .await;
                StepCancelResult::Confirmed
            }
            Ok(PersistedStepOutcome::TaskDeleted { after_seq }) => {
                let _ = self
                    .bots_repo()
                    .settle_and_finish_step(SettleStepInput {
                        step_id: step_id.to_owned(),
                        status: BotStepStatus::Failed,
                        stop_reason: None,
                        reason_code: Some(BotReasonCode::TaskDeleted),
                        after_seq: Some(after_seq),
                        usage: None,
                        summary: None,
                        error: Some(truncate_error_text("关联的 Braid 任务已被删除。")),
                        diff_stats: None,
                        worktree_path: None,
                        worktree_branch: None,
                    })
                    .await;
                StepCancelResult::Confirmed
            }
            Ok(PersistedStepOutcome::MissingTerminal {
                transport_unverified: true,
                reason_code,
                error,
                ..
            }) => StepCancelResult::Unverified {
                step_id: step_id.to_owned(),
                reason_code,
                message: sanitize_error_text(&error),
            },
            Ok(PersistedStepOutcome::MissingTerminal {
                after_seq,
                transport_unverified: false,
                task_never_created,
                reason_code,
                error,
            }) => {
                if task_never_created || confirmed_stopped {
                    let _ = self
                        .bots_repo()
                        .settle_and_finish_step(SettleStepInput {
                            step_id: step_id.to_owned(),
                            status: BotStepStatus::Cancelled,
                            stop_reason: Some(braid_protocol::StopReason::Cancelled),
                            reason_code: Some(cancel_reason),
                            after_seq: Some(after_seq),
                            usage: task_never_created.then_some(zero_usage()),
                            summary: None,
                            error: None,
                            diff_stats: None,
                            worktree_path: None,
                            worktree_branch: None,
                        })
                        .await;
                    StepCancelResult::Confirmed
                } else {
                    StepCancelResult::Unverified {
                        step_id: step_id.to_owned(),
                        reason_code,
                        message: sanitize_error_text(&error),
                    }
                }
            }
            Ok(PersistedStepOutcome::StillRunning { .. }) => StepCancelResult::Unverified {
                step_id: step_id.to_owned(),
                reason_code: BotReasonCode::StopUnverified,
                message: truncate_error_text("托管回合仍在执行，停止状态待核实。"),
            },
            Err(err) => StepCancelResult::Unverified {
                step_id: step_id.to_owned(),
                reason_code: err.reason_code().unwrap_or(BotReasonCode::StopUnverified),
                message: sanitize_error_text(&err.safe_error_text()),
            },
        }
    }

    async fn has_active_run_for_bot(&self, bot_id: &str) -> Result<bool> {
        let recoverable = run_store_retry!(self.bots_repo().list_recoverable_runs()).await?;
        Ok(recoverable.iter().any(|run| run.bot_id == bot_id))
    }

    async fn find_run_by_request_id(
        &self,
        bot_id: &str,
        request_id: &str,
    ) -> Result<Option<BotRun>> {
        // Fast check active runs first.
        let recoverable = run_store_retry!(self.bots_repo().list_recoverable_runs()).await?;
        if let Some(active) = recoverable
            .into_iter()
            .find(|r| r.bot_id == bot_id && r.request_id == request_id)
        {
            return Ok(Some(active));
        }

        // Scan paginated history for completed runs matching `request_id`.
        let mut cursor: Option<BotRunCursor> = None;
        loop {
            let page = run_store_retry!(self.bots_repo().list_runs(
                bot_id,
                cursor.clone(),
                Some(100)
            ))
            .await?;
            if let Some(summary) = page.items.iter().find(|s| s.request_id == request_id) {
                return run_store_retry!(self.bots_repo().get_run(&summary.id)).await;
            }
            if !page.has_more || page.next_cursor.is_none() {
                break;
            }
            cursor = page.next_cursor;
        }
        Ok(None)
    }

    /// Cheap shallow clone of internal handles for spawning managed background tasks.
    ///
    /// Shares the exact same `tasks`, `bot_intake_locks`, and `run_settle_locks` maps, and sets
    /// `owns_shutdown = false` so dropping a finished background task never triggers shutdown.
    fn clone_handle(&self) -> Self {
        Self {
            store: self.store.clone(),
            registry: Arc::clone(&self.registry),
            approvals: Arc::clone(&self.approvals),
            questions: Arc::clone(&self.questions),
            memory: self.memory.clone(),
            executor: self.executor.clone(),
            clock: self.clock.clone(),
            cancel_confirm_timeout: self.cancel_confirm_timeout,
            step_timeout_override: self.step_timeout_override,
            shutdown_grace_timeout: self.shutdown_grace_timeout,
            fault_hook: self.fault_hook.clone(),
            shutdown_tx: self.shutdown_tx.clone(),
            shutdown_rx: self.shutdown_rx.clone(),
            tasks: Arc::clone(&self.tasks),
            bot_intake_locks: Arc::clone(&self.bot_intake_locks),
            run_settle_locks: Arc::clone(&self.run_settle_locks),
            owns_shutdown: false,
        }
    }
}

enum StepCancelResult {
    Confirmed,
    CancelRequested {
        step_id: String,
    },
    Unverified {
        step_id: String,
        reason_code: BotReasonCode,
        message: String,
    },
}

enum StopBatchOutcome {
    Stopped,
    CancelRequested,
    Unverified {
        reason: BotReasonCode,
        message: String,
    },
}

fn validate_target_fields(target: &BotTarget) -> Result<()> {
    let key = target.key.trim();
    if key.is_empty() {
        return Err(bot_reason_error(
            BraidError::CONFLICT,
            BotReasonCode::ValidationFailed,
            "目标 key 不能为空。",
        ));
    }
    if key.len() > BOT_MAX_TARGET_KEY_BYTES {
        return Err(bot_reason_error(
            BraidError::CONFLICT,
            BotReasonCode::ByteLimitExceeded,
            format!("目标 key 超出 {BOT_MAX_TARGET_KEY_BYTES} 字节 UTF-8 上限。"),
        ));
    }
    if target.provider.trim().is_empty() {
        return Err(bot_reason_error(
            BraidError::CONFLICT,
            BotReasonCode::ValidationFailed,
            "目标 provider 不能为空。",
        ));
    }
    ensure_no_secrets(key, "target.key")?;
    if let Some(label) = target.label.as_deref() {
        ensure_no_secrets(label, "target.label")?;
    }
    Ok(())
}

fn build_coordinator_step_title(bot_name: &str, mode: BotRunMode) -> String {
    let suffix = match mode {
        BotRunMode::Answer => "直接答复",
        BotRunMode::Plan => "任务规划",
    };
    truncate_utf8_bytes(
        &format!("[Bot] {} · {suffix}", bot_name.trim()),
        BOT_MAX_PLAN_ITEM_TITLE_BYTES,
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
