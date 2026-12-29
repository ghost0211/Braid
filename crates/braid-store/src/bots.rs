//! Transactional SQLite persistence and atomic reservation repository for Braid Bots (`0009_bots.sql`).
//!
//! Every write executes inside an `IMMEDIATE` SQLite transaction on the single `braid-store` worker
//! thread and never awaits Git, SSH, filesystem memory I/O, or provider processes.

mod clock;
mod crypto;
mod queries;
mod types;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use braid_protocol::{
    BOT_EMPTY_MEMORY_REVISION, BOT_MAX_ERROR_BYTES, BOT_MAX_GOAL_BYTES, BOT_MAX_NAME_BYTES,
    BOT_MAX_PLAN_ITEM_PROMPT_BYTES, BOT_MAX_PLAN_ITEM_TITLE_BYTES, BOT_MAX_PLAN_JSON_BYTES,
    BOT_MAX_PURPOSE_BYTES, BOT_MAX_REQUEST_ID_BYTES, BOT_MAX_RULES_BYTES, BOT_MAX_SUMMARY_BYTES,
    BOT_MAX_TARGET_KEY_BYTES, BOT_MAX_WORKER_TARGETS, BOT_MAX_WORKERS_LIMIT,
    BOT_PLAN_SCHEMA_VERSION, BotAuditAction, BotAuditEntry, BotDailyQuotaUsage,
    BotExecutionOutcome, BotPlan, BotPlanItem, BotProfile, BotReasonCode, BotReconcileAction,
    BotRun, BotRunAcceptInput, BotRunCursor, BotRunMode, BotRunPage, BotRunReconcileInput,
    BotRunStatus, BotSaveInput, BotStep, BotStepKind, BotStepStatus, BotStopOutcome, BotSummary,
    BotTarget,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use crate::{Database, Result, StoreError, enum_text};

pub use clock::{BotClock, MS_PER_UTC_DAY, ManualBotClock, next_utc_midnight_ms, utc_day_from_ms};
pub use types::{
    AppendBotAuditInput, BotAuditQuery, BotCancelTarget, BotStepRuntimeMeta, CancelRunOutcome,
    ConfirmPlanInput, ConfirmPlanOutcome, CreateBotRunInput, CreateBotRunOutcome, FinalizeRunInput,
    MarkRunInterruptedInput, MarkRunReconcilingInput, MarkStepRunningInput, PreallocatedStepIds,
    RecordPlanDraftInput, SetStepWaitingInput, SettleStepInput, SettleStepOutcome, StepLaunchClaim,
    StepWaitingState, StopAllPlan, StopAllRunPlan, UpdateMemoryRevisionInput,
};

use clock::{BotClockSource, generate_ulid_at};
use crypto::{canonical_plan_confirm_digest, canonical_run_request_fingerprint};
use queries::{
    BOT_SELECT_SQL, MAX_SAFE_SEQ, RUN_COLUMNS, append_audit_in, bot_conflict, build_bot_summary,
    build_run_summary, compute_daily_quota_for_day_in, compute_daily_quota_in, load_bot_row_in,
    load_run_row_in, load_step_row_in, load_steps_for_run_in, map_audit_row, map_bot_row,
    map_bot_sqlite_error, map_run_row_without_steps, map_step_row, sync_result_task_missing,
    synthesize_result_from_steps,
};
use types::{FrozenRunConfig, STORED_BOT_CONFIG_VERSION, StoredBotConfig};

const DEFAULT_AUDIT_LIMIT: u32 = 100;
const MAX_AUDIT_LIMIT: u32 = 500;

/// Transactional repository for Braid Bots, Runs, atomic Step reservations, daily quotas, and audit logs.
#[derive(Clone)]
pub struct Bots<'a> {
    db: &'a Database,
    clock: BotClockSource,
}

impl<'a> Bots<'a> {
    pub(crate) fn new(db: &'a Database) -> Self {
        Self {
            db,
            clock: BotClockSource::System,
        }
    }

    /// Returns a handle bound to an injected [`BotClock`] (for deterministic UTC rollover & tests).
    pub fn with_clock(&self, clock: Arc<dyn BotClock>) -> Self {
        Self {
            db: self.db,
            clock: BotClockSource::Shared(clock),
        }
    }

    /// Returns a handle pinned to an explicit Unix epoch millisecond timestamp `now_ms`.
    pub fn at(&self, now_ms: i64) -> Self {
        Self {
            db: self.db,
            clock: BotClockSource::Fixed(now_ms),
        }
    }

    fn now_ms(&self) -> i64 {
        self.clock.now_ms()
    }

    /// Creates, updates, disables, archives, or restores a [`BotProfile`] with optimistic revision checks.
    ///
    /// Rules enforced atomically:
    /// - `workspace_id` is immutable after creation (`WorkspaceImmutable`).
    /// - When a bound workspace is missing (`workspace_missing`), only archiving (`archived = true, enabled = false`)
    ///   with unchanged config is permitted (`WorkspaceMissing`).
    /// - While an active slot-occupying Run exists, only disabling (`enabled = false`) without mutating
    ///   config or archiving is allowed (`ActiveRunExists`); disabling cancels any `awaitingPlan` Run and
    ///   all unstarted (`launch_claimed = 0`) steps while allowing already-launched steps to finish.
    pub async fn save_bot(&self, input: BotSaveInput) -> Result<BotProfile> {
        let now_ms = self.now_ms();
        let validated = validate_bot_save_input(&input)?;
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let profile = match validated.id.as_deref() {
                    None => create_bot_in(&tx, &validated, now_ms)?,
                    Some(bot_id) => update_bot_in(&tx, bot_id, &validated, now_ms)?,
                };
                tx.commit()?;
                Ok(profile)
            })
            .await
    }

    /// Loads one [`BotProfile`] by ID, preserving `workspace_missing` if the bound workspace was deleted.
    pub async fn get_bot(&self, bot_id: &str) -> Result<Option<BotProfile>> {
        let bot_id = bot_id.to_owned();
        self.db
            .run(move |db| Ok(load_bot_row_in(db, &bot_id)?.map(|loaded| loaded.profile)))
            .await
    }

    /// Lists lightweight [`BotSummary`] rows (never loading `MEMORY.md` Markdown body or full rules).
    pub async fn list_bot_summaries(&self, include_archived: bool) -> Result<Vec<BotSummary>> {
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction()?;
                let sql = format!(
                    "{BOT_SELECT_SQL}
                     WHERE (?1 OR b.archived = 0)
                     ORDER BY b.updated_at DESC, b.id DESC"
                );
                let bots: Vec<BotProfile> = {
                    let mut stmt = tx.prepare(&sql)?;
                    let rows = stmt.query_map([include_archived], map_bot_row)?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                        .into_iter()
                        .map(|loaded| loaded.profile)
                        .collect()
                };

                let mut summaries = Vec::with_capacity(bots.len());
                for bot in bots {
                    let runs = load_summary_runs_for_bot_in(&tx, &bot.id)?;
                    let daily = compute_daily_quota_in(
                        &tx,
                        &bot.id,
                        bot.limits.daily_steps,
                        bot.limits.daily_tokens,
                        now_ms,
                    )?;
                    summaries.push(build_bot_summary(&bot, &runs, daily.usage));
                }
                tx.commit()?;
                Ok(summaries)
            })
            .await
    }

    /// Synchronizes a Bot's persisted `memory_revision` without incrementing `BotProfile.revision`.
    pub async fn update_memory_revision(
        &self,
        input: UpdateMemoryRevisionInput,
    ) -> Result<BotProfile> {
        let now_ms = self.now_ms();
        let new_rev = input.new_memory_revision.trim().to_owned();
        if new_rev.is_empty() || new_rev.len() > 128 {
            return Err(bot_conflict(
                BotReasonCode::ValidationFailed,
                "memory revision must be a non-empty digest string",
            ));
        }
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_bot_row_in(&tx, &input.bot_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot",
                        id: input.bot_id.clone(),
                    })?;

                if let Some(expected_rev) = input.expected_memory_revision.as_deref() {
                    if loaded.profile.workspace_missing {
                        return Err(bot_conflict(
                            BotReasonCode::WorkspaceMissing,
                            "bound workspace is missing; memory modification is forbidden",
                        ));
                    }
                    if loaded.profile.archived {
                        return Err(bot_conflict(
                            BotReasonCode::BotArchived,
                            "archived Bot cannot modify memory",
                        ));
                    }
                    if has_active_run_in(&tx, &loaded.profile.id)? {
                        return Err(bot_conflict(
                            BotReasonCode::ActiveRunExists,
                            "Bot has an active run; memory modification is forbidden",
                        ));
                    }
                    if loaded.profile.memory_revision != expected_rev {
                        append_audit_in(
                            &tx,
                            &loaded.profile.id,
                            None,
                            None,
                            BotAuditAction::MemoryConflict,
                            Some(loaded.profile.revision),
                            Some(BotReasonCode::MemoryConflict),
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Err(bot_conflict(
                            BotReasonCode::MemoryConflict,
                            "memory revision mismatch; reload before saving",
                        ));
                    }
                }

                tx.execute(
                    "UPDATE bots
                     SET memory_revision = ?2,
                         updated_at = max(updated_at, ?3)
                     WHERE id = ?1",
                    params![loaded.profile.id, new_rev, now_ms],
                )?;

                if input.expected_memory_revision.is_some() {
                    let action = if input.is_cleared {
                        BotAuditAction::MemoryCleared
                    } else {
                        BotAuditAction::MemorySaved
                    };
                    append_audit_in(
                        &tx,
                        &loaded.profile.id,
                        None,
                        None,
                        action,
                        Some(loaded.profile.revision),
                        None,
                        now_ms,
                    )?;
                }

                let updated = load_bot_row_in(&tx, &loaded.profile.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot",
                        id: loaded.profile.id.clone(),
                    })?
                    .profile;
                tx.commit()?;
                Ok(updated)
            })
            .await
    }

    /// Atomically creates a new [`BotRun`] (with pre-allocated coordinator step) or replays an
    /// existing Run matching `(bot_id, request_id)` and request content fingerprint.
    pub async fn create_or_reuse_run(
        &self,
        input: CreateBotRunInput,
    ) -> Result<CreateBotRunOutcome> {
        let now_ms = self.now_ms();
        let request_id = input.request_id.trim().to_owned();
        if request_id.is_empty() {
            return Err(bot_conflict(
                BotReasonCode::ValidationFailed,
                "request_id must not be empty",
            ));
        }
        if request_id.len() > BOT_MAX_REQUEST_ID_BYTES {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "request_id exceeds UTF-8 byte limit",
            ));
        }
        let goal = input.goal.trim().to_owned();
        if goal.is_empty() {
            return Err(bot_conflict(
                BotReasonCode::ValidationFailed,
                "delegation goal must not be empty",
            ));
        }
        if goal.len() > BOT_MAX_GOAL_BYTES {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "delegation goal exceeds UTF-8 byte limit",
            ));
        }
        let base_commit = input.base_commit.trim().to_owned();
        if base_commit.is_empty() {
            return Err(bot_conflict(
                BotReasonCode::WorkspaceNoCommit,
                "base_commit must not be empty",
            ));
        }
        let coord_title = input.coordinator_step_title.trim().to_owned();
        if coord_title.is_empty() {
            return Err(bot_conflict(
                BotReasonCode::ValidationFailed,
                "coordinator step title must not be empty",
            ));
        }
        if coord_title.len() > BOT_MAX_PLAN_ITEM_TITLE_BYTES {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "coordinator step title exceeds UTF-8 byte limit",
            ));
        }

        let fingerprint = canonical_run_request_fingerprint(
            input.mode,
            &goal,
            input.expected_profile_revision,
            &input.expected_memory_revision,
        )?;

        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded_bot =
                    load_bot_row_in(&tx, &input.bot_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot",
                        id: input.bot_id.clone(),
                    })?;
                let bot = loaded_bot.profile;

                // 1. Idempotency check BEFORE slot, version, or quota checks.
                let existing: Option<(String, String, i64)> = tx
                    .query_row(
                        "SELECT id, request_fingerprint, revision
                         FROM bot_runs
                         WHERE bot_id = ?1 AND request_id = ?2",
                        params![bot.id, request_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?;

                if let Some((existing_run_id, stored_fingerprint, existing_rev)) = existing {
                    if stored_fingerprint == fingerprint {
                        let rev_u64 = u64::try_from(existing_rev).unwrap_or(1);
                        append_audit_in(
                            &tx,
                            &bot.id,
                            Some(&existing_run_id),
                            None,
                            BotAuditAction::RunIdempotentReplay,
                            Some(rev_u64),
                            None,
                            now_ms,
                        )?;
                        let run = load_run_row_in(&tx, &existing_run_id)?
                            .ok_or_else(|| StoreError::NotFound {
                                entity: "bot_run",
                                id: existing_run_id.clone(),
                            })?
                            .run;
                        tx.commit()?;
                        return Ok(CreateBotRunOutcome {
                            run,
                            replayed: true,
                        });
                    }
                    return Err(bot_conflict(
                        BotReasonCode::IdempotencyConflict,
                        "request_id is already bound to a different request payload",
                    ));
                }

                // 2. Bot, workspace, host, revision, and memory checks.
                if bot.archived {
                    return Err(bot_conflict(
                        BotReasonCode::BotArchived,
                        "archived Bot cannot start runs",
                    ));
                }
                if !bot.enabled {
                    return Err(bot_conflict(
                        BotReasonCode::BotDisabled,
                        "disabled Bot cannot start runs",
                    ));
                }
                if bot.workspace_missing {
                    return Err(bot_conflict(
                        BotReasonCode::WorkspaceMissing,
                        "bound workspace is missing",
                    ));
                }
                let live_ws = loaded_bot.live_workspace.ok_or_else(|| {
                    bot_conflict(BotReasonCode::WorkspaceMissing, "bound workspace is missing")
                })?;
                if !live_ws.is_git {
                    return Err(bot_conflict(
                        BotReasonCode::WorkspaceNotGit,
                        "bound workspace is not a Git repository",
                    ));
                }
                if live_ws.ssh_host_id != bot.ssh_host_id {
                    return Err(bot_conflict(
                        BotReasonCode::WorkspaceHostMismatch,
                        "workspace SSH host no longer matches Bot configuration",
                    ));
                }
                if input.expected_profile_revision != bot.revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "Bot profile revision mismatch",
                    ));
                }
                if input.expected_memory_revision != bot.memory_revision {
                    return Err(bot_conflict(
                        BotReasonCode::MemoryConflict,
                        "Bot memory revision mismatch",
                    ));
                }

                // 3. Single active slot check (also enforced by idx_bot_runs_active_slot).
                if has_active_run_in(&tx, &bot.id)? {
                    return Err(bot_conflict(
                        BotReasonCode::ActiveRunExists,
                        "Bot already has an active run occupying its slot",
                    ));
                }

                // 4. UTC daily Step & Token budget check (including unknown-usage block).
                let daily = compute_daily_quota_in(
                    &tx,
                    &bot.id,
                    bot.limits.daily_steps,
                    bot.limits.daily_tokens,
                    now_ms,
                )?;
                if daily.usage.steps_used.saturating_add(1) > daily.usage.steps_limit {
                    append_audit_in(
                        &tx,
                        &bot.id,
                        None,
                        None,
                        BotAuditAction::BudgetBlocked,
                        Some(bot.revision),
                        Some(BotReasonCode::DailyStepLimitReached),
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Err(bot_conflict(
                        BotReasonCode::DailyStepLimitReached,
                        "daily UTC step limit reached",
                    ));
                }
                if let Some(token_limit) = bot.limits.daily_tokens {
                    if daily.unmeasured_steps > 0 {
                        append_audit_in(
                            &tx,
                            &bot.id,
                            None,
                            None,
                            BotAuditAction::BudgetBlocked,
                            Some(bot.revision),
                            Some(BotReasonCode::TokenUsageIncomplete),
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Err(bot_conflict(
                            BotReasonCode::TokenUsageIncomplete,
                            "unknown token usage on today's steps blocks new dispatch while daily token limit is set",
                        ));
                    }
                    if daily.usage.tokens_used >= token_limit {
                        append_audit_in(
                            &tx,
                            &bot.id,
                            None,
                            None,
                            BotAuditAction::BudgetBlocked,
                            Some(bot.revision),
                            Some(BotReasonCode::DailyTokenLimitReached),
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Err(bot_conflict(
                            BotReasonCode::DailyTokenLimitReached,
                            "daily UTC token threshold reached",
                        ));
                    }
                }

                // 5. Insert Run and pre-allocated Coordinator Step in one atomic transaction.
                let run_id = input.run_id.unwrap_or_else(|| generate_ulid_at(now_ms));
                let step_id = input
                    .coordinator_step_id
                    .unwrap_or_else(|| generate_ulid_at(now_ms));
                let task_id = input
                    .coordinator_task_id
                    .unwrap_or_else(|| generate_ulid_at(now_ms));
                let turn_id = input
                    .coordinator_turn_id
                    .unwrap_or_else(|| generate_ulid_at(now_ms));
                let mode_text = enum_text(&input.mode)?;
                let billing_day = utc_day_from_ms(now_ms);
                let frozen_config = FrozenRunConfig {
                    schema_version: STORED_BOT_CONFIG_VERSION,
                    bot_revision: bot.revision,
                    memory_revision: bot.memory_revision.clone(),
                    workspace_id: bot.workspace_id.clone(),
                    ssh_host_id: bot.ssh_host_id.clone(),
                    coordinator: bot.coordinator.clone(),
                    workers: bot.workers.clone(),
                    limits: bot.limits.clone(),
                };
                let frozen_config_json = serde_json::to_string(&frozen_config)?;
                let target_json = serde_json::to_string(&bot.coordinator)?;
                let base_branch = input
                    .base_branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);

                tx.execute(
                    "INSERT INTO bot_runs (
                        id, bot_id, request_id, request_fingerprint, revision, mode, goal,
                        profile_revision, memory_revision, workspace_id, base_commit, base_branch,
                        status, frozen_config_json, created_at, updated_at
                    ) VALUES (
                        ?1, ?2, ?3, ?4, 1, ?5, ?6,
                        ?7, ?8, ?9, ?10, ?11,
                        'planning', ?12, ?13, ?13
                    )",
                    params![
                        run_id,
                        bot.id,
                        request_id,
                        fingerprint,
                        mode_text,
                        goal,
                        i64::try_from(bot.revision).unwrap_or(1),
                        bot.memory_revision,
                        bot.workspace_id,
                        base_commit,
                        base_branch,
                        frozen_config_json,
                        now_ms,
                    ],
                )
                .map_err(map_bot_sqlite_error)?;

                tx.execute(
                    "INSERT INTO bot_steps (
                        id, run_id, bot_id, kind, ordinal, plan_item_id, title, target_json,
                        task_id, turn_id, after_seq, status, usage_known, usage_settled,
                        settled_tokens, task_missing, billing_day, launch_claimed,
                        created_at, updated_at
                    ) VALUES (
                        ?1, ?2, ?3, 'coordinator', 0, NULL, ?4, ?5,
                        ?6, ?7, 0, 'reserved', 0, 0,
                        0, 0, ?8, 0,
                        ?9, ?9
                    )",
                    params![
                        step_id,
                        run_id,
                        bot.id,
                        coord_title,
                        target_json,
                        task_id,
                        turn_id,
                        billing_day,
                        now_ms,
                    ],
                )
                .map_err(map_bot_sqlite_error)?;

                append_audit_in(
                    &tx,
                    &bot.id,
                    Some(&run_id),
                    Some(&step_id),
                    BotAuditAction::RunStarted,
                    Some(1),
                    None,
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &run_id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: run_id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(CreateBotRunOutcome {
                    run,
                    replayed: false,
                })
            })
            .await
    }

    /// Persists a validated coordinator plan draft and transitions the Run `planning -> awaitingPlan`
    /// (or `reconciling -> awaitingPlan` when a plan-mode coordinator step completes during
    /// recovery / reconciliation with zero worker steps and no existing plan).
    pub async fn record_plan_draft(&self, input: RecordPlanDraftInput) -> Result<BotRun> {
        let now_ms = self.now_ms();
        validate_plan_draft_for_store(&input.plan)?;
        let plan_json = serde_json::to_string(&input.plan)?;
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;
                if loaded.run.revision != input.expected_revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while recording plan draft",
                    ));
                }
                let from_reconciling = loaded.run.status == BotRunStatus::Reconciling;
                let can_record_from_reconciling = from_reconciling
                    && loaded.run.plan.is_none()
                    && !loaded
                        .run
                        .steps
                        .iter()
                        .any(|s| s.kind == BotStepKind::Worker);
                if loaded.run.mode != BotRunMode::Plan
                    || (loaded.run.status != BotRunStatus::Planning && !can_record_from_reconciling)
                    || (loaded.run.status == BotRunStatus::Planning
                        && loaded.cancel_requested_at.is_some())
                {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only an active non-cancelled plan-mode run in planning or pre-plan reconciling status can record a plan draft",
                    ));
                }

                let next_rev = loaded.run.revision + 1;
                let changed = tx.execute(
                    "UPDATE bot_runs
                     SET status = 'awaitingPlan',
                         plan_json = ?2,
                         reason_code = NULL,
                         error = NULL,
                         cancel_requested_at = CASE
                             WHEN status = 'reconciling' THEN NULL
                             ELSE cancel_requested_at
                         END,
                         cancel_reason_code = CASE
                             WHEN status = 'reconciling' THEN NULL
                             ELSE cancel_reason_code
                         END,
                         revision = ?3,
                         updated_at = max(updated_at, ?4)
                     WHERE id = ?1 AND revision = ?5 AND status IN ('planning', 'reconciling')",
                    params![
                        loaded.run.id,
                        plan_json,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                        i64::try_from(input.expected_revision).unwrap_or(i64::MAX),
                    ],
                )?;
                if changed == 0 {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision changed concurrently while recording plan draft",
                    ));
                }

                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::PlanParsed,
                    Some(next_rev),
                    None,
                    now_ms,
                )?;
                if from_reconciling {
                    append_audit_in(
                        &tx,
                        &loaded.run.bot_id,
                        Some(&loaded.run.id),
                        None,
                        BotAuditAction::RunReconciled,
                        Some(next_rev),
                        None,
                        now_ms,
                    )?;
                }

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Atomically verifies version, status, bot/workspace/memory integrity, whitelist targets, and UTC daily
    /// Step/Token budgets, freezes the confirmed plan and target snapshots, and reserves all Worker steps
    /// with pre-allocated `task_id`/`turn_id` in one SQLite transaction.
    ///
    /// Replaying the exact same confirmed item set returns `replayed: true` idempotently; replaying
    /// different items returns `BotConflict { reason: IdempotencyConflict }`.
    pub async fn confirm_plan_and_reserve_workers(
        &self,
        input: ConfirmPlanInput,
    ) -> Result<ConfirmPlanOutcome> {
        let now_ms = self.now_ms();
        let digest = canonical_plan_confirm_digest(&input.items)?;
        if let Some(ids) = &input.preallocated_ids
            && ids.len() != input.items.len()
        {
            return Err(StoreError::InvalidInput(
                "preallocated_ids length must match confirmed items length".into(),
            ));
        }

        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded_run =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;

                // 1. Idempotent replay vs conflict check BEFORE expected_revision / status checks.
                if let Some(existing_digest) = loaded_run.confirmed_digest.as_deref() {
                    if existing_digest == digest {
                        append_audit_in(
                            &tx,
                            &loaded_run.run.bot_id,
                            Some(&loaded_run.run.id),
                            None,
                            BotAuditAction::PlanConfirmReplay,
                            Some(loaded_run.run.revision),
                            None,
                            now_ms,
                        )?;
                        let run = load_run_row_in(&tx, &loaded_run.run.id)?
                            .ok_or_else(|| StoreError::NotFound {
                                entity: "bot_run",
                                id: loaded_run.run.id.clone(),
                            })?
                            .run;
                        tx.commit()?;
                        return Ok(ConfirmPlanOutcome {
                            run,
                            replayed: true,
                        });
                    }
                    return Err(bot_conflict(
                        BotReasonCode::IdempotencyConflict,
                        "plan was already confirmed with different items",
                    ));
                }

                // 2. Status, cancel, and expected revision checks.
                if loaded_run.cancel_requested_at.is_some()
                    || loaded_run.run.status != BotRunStatus::AwaitingPlan
                {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "run is not in non-cancelled awaitingPlan state",
                    ));
                }
                if loaded_run.run.revision != input.expected_revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while confirming plan",
                    ));
                }

                let existing_plan = loaded_run.run.plan.as_ref().ok_or_else(|| {
                    bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "run has no persisted plan draft to confirm",
                    )
                })?;

                // 3. Bot, workspace, host, config revision, and memory revision checks.
                let loaded_bot = load_bot_row_in(&tx, &loaded_run.run.bot_id)?.ok_or_else(|| {
                    StoreError::NotFound {
                        entity: "bot",
                        id: loaded_run.run.bot_id.clone(),
                    }
                })?;
                let bot = loaded_bot.profile;
                if bot.archived {
                    return Err(bot_conflict(
                        BotReasonCode::BotArchived,
                        "archived Bot cannot confirm plan",
                    ));
                }
                if !bot.enabled {
                    return Err(bot_conflict(
                        BotReasonCode::BotDisabled,
                        "disabled Bot cannot confirm plan",
                    ));
                }
                if bot.workspace_missing {
                    return Err(bot_conflict(
                        BotReasonCode::WorkspaceMissing,
                        "bound workspace is missing",
                    ));
                }
                let live_ws = loaded_bot.live_workspace.ok_or_else(|| {
                    bot_conflict(BotReasonCode::WorkspaceMissing, "bound workspace is missing")
                })?;
                if !live_ws.is_git {
                    return Err(bot_conflict(
                        BotReasonCode::WorkspaceNotGit,
                        "bound workspace is not a Git repository",
                    ));
                }
                if live_ws.ssh_host_id != bot.ssh_host_id {
                    return Err(bot_conflict(
                        BotReasonCode::WorkspaceHostMismatch,
                        "workspace SSH host no longer matches Bot configuration",
                    ));
                }
                if loaded_run.run.profile_revision != bot.revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "Bot configuration changed after planning; cancel and reopen",
                    ));
                }
                if loaded_run.run.memory_revision != bot.memory_revision {
                    return Err(bot_conflict(
                        BotReasonCode::MemoryConflict,
                        "Bot memory changed after planning; cancel and reopen",
                    ));
                }

                // 4. Validate confirmed items against original plan items and worker whitelist.
                if input.items.is_empty() {
                    return Err(bot_conflict(
                        BotReasonCode::PlanEmpty,
                        "confirmed plan must contain at least one item",
                    ));
                }
                if input.items.len() > bot.limits.max_workers as usize
                    || input.items.len() > BOT_MAX_WORKERS_LIMIT as usize
                {
                    return Err(bot_conflict(
                        BotReasonCode::PlanLimitExceeded,
                        "confirmed plan exceeds max_workers limit",
                    ));
                }

                let allowed_ids: HashSet<&str> = existing_plan
                    .items
                    .iter()
                    .map(|item| item.id.as_str())
                    .collect();
                let workers_by_key: HashMap<&str, &BotTarget> = bot
                    .workers
                    .iter()
                    .map(|target| (target.key.as_str(), target))
                    .collect();
                let mut seen_ids = HashSet::with_capacity(input.items.len());
                let mut frozen_items = Vec::with_capacity(input.items.len());

                for item in &input.items {
                    if !seen_ids.insert(item.id.as_str()) {
                        return Err(bot_conflict(
                            BotReasonCode::PlanDuplicateItemId,
                            "confirmed plan contains duplicate item ID",
                        ));
                    }
                    if !allowed_ids.contains(item.id.as_str()) {
                        return Err(bot_conflict(
                            BotReasonCode::PlanUnknownItemId,
                            "confirmed plan contains an unknown item ID",
                        ));
                    }
                    let title = item.title.trim();
                    let prompt = item.prompt.trim();
                    let target_key = item.target_key.trim();
                    if title.is_empty() || prompt.is_empty() {
                        return Err(bot_conflict(
                            BotReasonCode::ValidationFailed,
                            "plan item title and prompt must not be empty",
                        ));
                    }
                    if title.len() > BOT_MAX_PLAN_ITEM_TITLE_BYTES {
                        return Err(bot_conflict(
                            BotReasonCode::ByteLimitExceeded,
                            "plan item title exceeds UTF-8 byte limit",
                        ));
                    }
                    if prompt.len() > BOT_MAX_PLAN_ITEM_PROMPT_BYTES {
                        return Err(bot_conflict(
                            BotReasonCode::ByteLimitExceeded,
                            "plan item prompt exceeds UTF-8 byte limit",
                        ));
                    }
                    let Some(&resolved_target) = workers_by_key.get(target_key) else {
                        return Err(bot_conflict(
                            BotReasonCode::PlanUnauthorizedTarget,
                            "plan item target_key is not in the Bot worker whitelist",
                        ));
                    };
                    frozen_items.push(BotPlanItem {
                        id: item.id.clone(),
                        title: title.to_owned(),
                        target_key: target_key.to_owned(),
                        prompt: prompt.to_owned(),
                        resolved_target: resolved_target.clone(),
                    });
                }

                // 5. Check UTC daily Step & Token quota atomically for all workers.
                let daily = compute_daily_quota_in(
                    &tx,
                    &bot.id,
                    bot.limits.daily_steps,
                    bot.limits.daily_tokens,
                    now_ms,
                )?;
                let needed_steps = frozen_items.len() as u32;
                if daily.usage.steps_used.saturating_add(needed_steps) > daily.usage.steps_limit {
                    append_audit_in(
                        &tx,
                        &bot.id,
                        Some(&loaded_run.run.id),
                        None,
                        BotAuditAction::BudgetBlocked,
                        Some(loaded_run.run.revision),
                        Some(BotReasonCode::DailyStepLimitReached),
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Err(bot_conflict(
                        BotReasonCode::DailyStepLimitReached,
                        "confirming all plan items exceeds remaining daily UTC step budget",
                    ));
                }
                if let Some(token_limit) = bot.limits.daily_tokens {
                    if daily.unmeasured_steps > 0 {
                        append_audit_in(
                            &tx,
                            &bot.id,
                            Some(&loaded_run.run.id),
                            None,
                            BotAuditAction::BudgetBlocked,
                            Some(loaded_run.run.revision),
                            Some(BotReasonCode::TokenUsageIncomplete),
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Err(bot_conflict(
                            BotReasonCode::TokenUsageIncomplete,
                            "unknown token usage on today's steps blocks plan confirmation while daily token limit is set",
                        ));
                    }
                    if daily.usage.tokens_used >= token_limit {
                        append_audit_in(
                            &tx,
                            &bot.id,
                            Some(&loaded_run.run.id),
                            None,
                            BotAuditAction::BudgetBlocked,
                            Some(loaded_run.run.revision),
                            Some(BotReasonCode::DailyTokenLimitReached),
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Err(bot_conflict(
                            BotReasonCode::DailyTokenLimitReached,
                            "daily UTC token threshold reached",
                        ));
                    }
                }

                // 6. Freeze plan & config snapshot, transition awaitingPlan -> executing, reserve all workers.
                let confirmed_plan = BotPlan {
                    version: existing_plan.version,
                    items: frozen_items,
                    confirmed_digest: Some(digest.clone()),
                    confirmed_at: Some(now_ms),
                };
                let frozen_config = FrozenRunConfig {
                    schema_version: STORED_BOT_CONFIG_VERSION,
                    bot_revision: bot.revision,
                    memory_revision: bot.memory_revision.clone(),
                    workspace_id: bot.workspace_id.clone(),
                    ssh_host_id: bot.ssh_host_id.clone(),
                    coordinator: bot.coordinator.clone(),
                    workers: bot.workers.clone(),
                    limits: bot.limits.clone(),
                };
                let plan_json = serde_json::to_string(&confirmed_plan)?;
                let frozen_config_json = serde_json::to_string(&frozen_config)?;
                let next_rev = loaded_run.run.revision + 1;

                let changed = tx.execute(
                    "UPDATE bot_runs
                     SET status = 'executing',
                         plan_json = ?2,
                         confirmed_digest = ?3,
                         frozen_config_json = ?4,
                         revision = ?5,
                         updated_at = max(updated_at, ?6)
                     WHERE id = ?1
                       AND revision = ?7
                       AND status = 'awaitingPlan'
                       AND confirmed_digest IS NULL",
                    params![
                        loaded_run.run.id,
                        plan_json,
                        digest,
                        frozen_config_json,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                        i64::try_from(input.expected_revision).unwrap_or(i64::MAX),
                    ],
                )?;
                if changed == 0 {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run changed concurrently while confirming plan",
                    ));
                }

                let billing_day = utc_day_from_ms(now_ms);
                for (idx, item) in confirmed_plan.items.iter().enumerate() {
                    let ordinal = (idx + 1) as u32;
                    let (step_id, task_id, turn_id) = match &input.preallocated_ids {
                        Some(ids) => (
                            ids[idx].step_id.clone(),
                            ids[idx].task_id.clone(),
                            ids[idx].turn_id.clone(),
                        ),
                        None => (
                            generate_ulid_at(now_ms),
                            generate_ulid_at(now_ms),
                            generate_ulid_at(now_ms),
                        ),
                    };
                    let target_json = serde_json::to_string(&item.resolved_target)?;
                    tx.execute(
                        "INSERT INTO bot_steps (
                            id, run_id, bot_id, kind, ordinal, plan_item_id, title, target_json,
                            task_id, turn_id, after_seq, status, usage_known, usage_settled,
                            settled_tokens, task_missing, billing_day, launch_claimed,
                            created_at, updated_at
                        ) VALUES (
                            ?1, ?2, ?3, 'worker', ?4, ?5, ?6, ?7,
                            ?8, ?9, 0, 'reserved', 0, 0,
                            0, 0, ?10, 0,
                            ?11, ?11
                        )",
                        params![
                            step_id,
                            loaded_run.run.id,
                            bot.id,
                            i64::from(ordinal),
                            item.id,
                            item.title,
                            target_json,
                            task_id,
                            turn_id,
                            billing_day,
                            now_ms,
                        ],
                    )
                    .map_err(map_bot_sqlite_error)?;
                }

                append_audit_in(
                    &tx,
                    &bot.id,
                    Some(&loaded_run.run.id),
                    None,
                    BotAuditAction::PlanConfirmed,
                    Some(next_rev),
                    None,
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &loaded_run.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded_run.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(ConfirmPlanOutcome {
                    run,
                    replayed: false,
                })
            })
            .await
    }

    /// One-shot atomic CAS claiming launch ownership for a `reserved` step.
    ///
    /// At most one caller can ever receive [`StepLaunchClaim::Claimed`]. Re-validates persisted
    /// cancel intent, Bot enabled/archived/workspace state, and UTC daily Step/Token budgets
    /// (including cross-UTC-day recalculation and unknown-usage blocking).
    pub async fn claim_step_launch(&self, step_id: &str) -> Result<StepLaunchClaim> {
        let now_ms = self.now_ms();
        let step_id = step_id.to_owned();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded_step =
                    load_step_row_in(&tx, &step_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: step_id.clone(),
                    })?;

                // 1. One-shot guard: already claimed or no longer reserved.
                if loaded_step.meta.launch_claimed
                    || loaded_step.step.status != BotStepStatus::Reserved
                {
                    tx.commit()?;
                    return Ok(StepLaunchClaim::AlreadyClaimed {
                        step: loaded_step.step,
                    });
                }

                let loaded_run =
                    load_run_row_in(&tx, &loaded_step.step.run_id)?.ok_or_else(|| {
                        StoreError::NotFound {
                            entity: "bot_run",
                            id: loaded_step.step.run_id.clone(),
                        }
                    })?;
                let loaded_bot = load_bot_row_in(&tx, &loaded_step.meta.bot_id)?.ok_or_else(|| {
                    StoreError::NotFound {
                        entity: "bot",
                        id: loaded_step.meta.bot_id.clone(),
                    }
                })?;
                let bot = loaded_bot.profile;

                let today = utc_day_from_ms(now_ms);

                // 2. Persisted cancel intent / run status check.
                if loaded_step.meta.cancel_requested_at.is_some()
                    || loaded_run.cancel_requested_at.is_some()
                    || !matches!(
                        loaded_run.run.status,
                        BotRunStatus::Planning | BotRunStatus::Executing
                    )
                {
                    let reason = loaded_run
                        .cancel_reason_code
                        .unwrap_or(BotReasonCode::UserCancelled);
                    let step = block_reserved_step_in(
                        &tx,
                        &step_id,
                        &bot.id,
                        &loaded_run.run.id,
                        BotStepStatus::Cancelled,
                        reason,
                        BotAuditAction::RunCancelled,
                        None,
                        &today,
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Ok(StepLaunchClaim::Blocked { step, reason });
                }

                // 3. Bot enabled / archived / workspace check.
                if bot.archived {
                    let step = block_reserved_step_in(
                        &tx,
                        &step_id,
                        &bot.id,
                        &loaded_run.run.id,
                        BotStepStatus::Blocked,
                        BotReasonCode::BotArchived,
                        BotAuditAction::StepFailed,
                        Some("Bot is archived"),
                        &today,
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Ok(StepLaunchClaim::Blocked {
                        step,
                        reason: BotReasonCode::BotArchived,
                    });
                }
                if !bot.enabled {
                    let step = block_reserved_step_in(
                        &tx,
                        &step_id,
                        &bot.id,
                        &loaded_run.run.id,
                        BotStepStatus::Cancelled,
                        BotReasonCode::BotDisabledCancelled,
                        BotAuditAction::RunCancelled,
                        Some("Bot is disabled"),
                        &today,
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Ok(StepLaunchClaim::Blocked {
                        step,
                        reason: BotReasonCode::BotDisabledCancelled,
                    });
                }
                if bot.workspace_missing {
                    let step = block_reserved_step_in(
                        &tx,
                        &step_id,
                        &bot.id,
                        &loaded_run.run.id,
                        BotStepStatus::Blocked,
                        BotReasonCode::WorkspaceMissing,
                        BotAuditAction::StepFailed,
                        Some("Bound workspace is missing"),
                        &today,
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Ok(StepLaunchClaim::Blocked {
                        step,
                        reason: BotReasonCode::WorkspaceMissing,
                    });
                }

                // 4. Same-day & cross-UTC-day daily Step/Token budget check.
                let daily = compute_daily_quota_in(
                    &tx,
                    &bot.id,
                    bot.limits.daily_steps,
                    bot.limits.daily_tokens,
                    now_ms,
                )?;
                let same_day = loaded_step.step.billing_day.as_deref() == Some(today.as_str());
                let projected_steps = if same_day {
                    daily.usage.steps_used
                } else {
                    daily.usage.steps_used.saturating_add(1)
                };
                if projected_steps > daily.usage.steps_limit {
                    let step = block_reserved_step_in(
                        &tx,
                        &step_id,
                        &bot.id,
                        &loaded_run.run.id,
                        BotStepStatus::Blocked,
                        BotReasonCode::DailyStepLimitReached,
                        BotAuditAction::BudgetBlocked,
                        Some("Daily UTC step limit reached"),
                        &today,
                        now_ms,
                    )?;
                    tx.commit()?;
                    return Ok(StepLaunchClaim::Blocked {
                        step,
                        reason: BotReasonCode::DailyStepLimitReached,
                    });
                }
                if let Some(token_limit) = bot.limits.daily_tokens {
                    if daily.unmeasured_steps > 0 {
                        let step = block_reserved_step_in(
                            &tx,
                            &step_id,
                            &bot.id,
                            &loaded_run.run.id,
                            BotStepStatus::Blocked,
                            BotReasonCode::TokenUsageIncomplete,
                            BotAuditAction::BudgetBlocked,
                            Some("Unknown token usage blocks dispatch while daily token limit is set"),
                            &today,
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Ok(StepLaunchClaim::Blocked {
                            step,
                            reason: BotReasonCode::TokenUsageIncomplete,
                        });
                    }
                    if daily.usage.tokens_used >= token_limit {
                        let step = block_reserved_step_in(
                            &tx,
                            &step_id,
                            &bot.id,
                            &loaded_run.run.id,
                            BotStepStatus::Blocked,
                            BotReasonCode::DailyTokenLimitReached,
                            BotAuditAction::BudgetBlocked,
                            Some("Daily UTC token threshold reached"),
                            &today,
                            now_ms,
                        )?;
                        tx.commit()?;
                        return Ok(StepLaunchClaim::Blocked {
                            step,
                            reason: BotReasonCode::DailyTokenLimitReached,
                        });
                    }
                }

                // 5. Atomic one-shot CAS transition: launch_claimed 0 -> 1, reserved -> preparing.
                let changed = tx.execute(
                    "UPDATE bot_steps
                     SET launch_claimed = 1,
                         launch_claimed_at = ?2,
                         status = 'preparing',
                         billing_day = ?3,
                         updated_at = max(updated_at, ?2)
                     WHERE id = ?1 AND launch_claimed = 0 AND status = 'reserved'",
                    params![step_id, now_ms, today],
                )?;
                if changed == 0 {
                    let current = load_step_row_in(&tx, &step_id)?
                        .ok_or_else(|| StoreError::NotFound {
                            entity: "bot_step",
                            id: step_id.clone(),
                        })?
                        .step;
                    tx.commit()?;
                    return Ok(StepLaunchClaim::AlreadyClaimed { step: current });
                }

                append_audit_in(
                    &tx,
                    &bot.id,
                    Some(&loaded_run.run.id),
                    Some(&step_id),
                    BotAuditAction::StepDispatched,
                    Some(loaded_run.run.revision),
                    None,
                    now_ms,
                )?;

                let claimed = load_step_row_in(&tx, &step_id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: step_id.clone(),
                    })?
                    .step;
                tx.commit()?;
                Ok(StepLaunchClaim::Claimed(claimed))
            })
            .await
    }

    /// Transitions a claimed `preparing` step to `running` after worktree and Task/Turn setup,
    /// rejecting if a cancel request arrived during preparation.
    pub async fn mark_step_running(&self, input: MarkStepRunningInput) -> Result<BotStep> {
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded_step =
                    load_step_row_in(&tx, &input.step_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: input.step_id.clone(),
                    })?;
                let loaded_run =
                    load_run_row_in(&tx, &loaded_step.step.run_id)?.ok_or_else(|| {
                        StoreError::NotFound {
                            entity: "bot_run",
                            id: loaded_step.step.run_id.clone(),
                        }
                    })?;

                if loaded_step.meta.cancel_requested_at.is_some()
                    || loaded_run.cancel_requested_at.is_some()
                {
                    let reason = loaded_run
                        .cancel_reason_code
                        .unwrap_or(BotReasonCode::UserCancelled);
                    return Err(bot_conflict(
                        reason,
                        "cancellation was requested before step entered running state",
                    ));
                }
                if !loaded_step.meta.launch_claimed
                    || loaded_step.step.status != BotStepStatus::Preparing
                {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only a claimed step in preparing status can transition to running",
                    ));
                }

                tx.execute(
                    "UPDATE bot_steps
                     SET status = 'running',
                         worktree_path = COALESCE(?2, worktree_path),
                         worktree_branch = COALESCE(?3, worktree_branch),
                         started_at = COALESCE(started_at, ?4),
                         updated_at = max(updated_at, ?4)
                     WHERE id = ?1 AND status = 'preparing' AND launch_claimed = 1",
                    params![
                        input.step_id,
                        input.worktree_path,
                        input.worktree_branch,
                        now_ms,
                    ],
                )?;

                let updated = load_step_row_in(&tx, &input.step_id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: input.step_id.clone(),
                    })?
                    .step;
                tx.commit()?;
                Ok(updated)
            })
            .await
    }

    /// Persists cancellation intent for one Run, immediately cancels unstarted (`launch_claimed = 0`)
    /// steps and releases their daily Step reservations, keeps already-launched steps' reservations,
    /// and returns launched steps requiring live cancellation confirmation.
    ///
    /// Late cancellations after a Run has already released its slot are idempotent no-ops and never
    /// overwrite finished results.
    pub async fn request_run_cancel(
        &self,
        run_id: &str,
        reason: BotReasonCode,
    ) -> Result<CancelRunOutcome> {
        let now_ms = self.now_ms();
        let run_id = run_id.to_owned();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let outcome = request_run_cancel_in(&tx, &run_id, reason, false, now_ms)?;
                tx.commit()?;
                Ok(outcome)
            })
            .await
    }

    /// Atomically persists cancellation intent for all currently slot-occupying Bot Runs.
    /// Never touches ordinary non-Bot tasks.
    pub async fn request_stop_all(&self) -> Result<StopAllPlan> {
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let targets: Vec<(String, String, String)> = {
                    let mut stmt = tx.prepare(
                        "SELECT r.id, r.bot_id, b.name
                         FROM bot_runs r
                         JOIN bots b ON b.id = r.bot_id
                         WHERE r.status IN ('planning', 'awaitingPlan', 'executing', 'cancelling', 'reconciling')
                         ORDER BY r.created_at DESC, r.id DESC",
                    )?;
                    let rows = stmt.query_map([], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })?;
                    rows.collect::<rusqlite::Result<_>>()?
                };

                let mut runs = Vec::with_capacity(targets.len());
                for (run_id, bot_id, bot_name) in targets {
                    let outcome = request_run_cancel_in(
                        &tx,
                        &run_id,
                        BotReasonCode::UserCancelled,
                        true,
                        now_ms,
                    )?;
                    let immediate_outcome = match outcome.run.status {
                        BotRunStatus::Reconciling => BotStopOutcome::Unverified,
                        status if status.has_released_slot() => BotStopOutcome::Stopped,
                        _ if outcome.already_finished => BotStopOutcome::Stopped,
                        _ => BotStopOutcome::CancelRequested,
                    };
                    runs.push(StopAllRunPlan {
                        bot_id,
                        bot_name,
                        run: outcome.run,
                        immediate_outcome,
                        cancelled_unstarted_steps: outcome.cancelled_unstarted_steps,
                        stop_targets: outcome.stop_targets,
                    });
                }

                tx.commit()?;
                Ok(StopAllPlan {
                    requested_at: now_ms,
                    runs,
                })
            })
            .await
    }

    /// Monotonically advances a step's persisted `after_seq` (`MAX(after_seq, new_after_seq)`).
    pub async fn advance_step_seq(&self, step_id: &str, new_after_seq: u64) -> Result<u64> {
        if new_after_seq > MAX_SAFE_SEQ {
            return Err(StoreError::SequenceExhausted(step_id.to_owned()));
        }
        let now_ms = self.now_ms();
        let step_id = step_id.to_owned();
        self.db
            .run(move |db| {
                let updated: Option<i64> = db
                    .query_row(
                        "UPDATE bot_steps
                         SET after_seq = max(after_seq, ?2),
                             updated_at = max(updated_at, ?3)
                         WHERE id = ?1
                         RETURNING after_seq",
                        params![step_id, new_after_seq as i64, now_ms],
                        |row| row.get(0),
                    )
                    .optional()?;
                let seq = updated.ok_or(StoreError::NotFound {
                    entity: "bot_step",
                    id: step_id,
                })?;
                Ok(u64::try_from(seq).unwrap_or(0))
            })
            .await
    }

    /// Updates a running step's interactive waiting state (`WaitingApproval` / `WaitingQuestion` / `Running`)
    /// and optionally advances `after_seq` monotonically in the same transaction.
    pub async fn set_step_waiting(&self, input: SetStepWaitingInput) -> Result<BotStep> {
        if let Some(seq) = input.after_seq
            && seq > MAX_SAFE_SEQ
        {
            return Err(StoreError::SequenceExhausted(input.step_id));
        }
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_step_row_in(&tx, &input.step_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: input.step_id.clone(),
                    })?;

                if !matches!(
                    loaded.step.status,
                    BotStepStatus::Preparing
                        | BotStepStatus::Running
                        | BotStepStatus::WaitingApproval
                        | BotStepStatus::WaitingQuestion
                ) {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "step cannot change waiting state from its current status",
                    ));
                }

                let (next_status, next_request_id) = match input.state {
                    StepWaitingState::Running => (BotStepStatus::Running, None),
                    StepWaitingState::Approval => (
                        BotStepStatus::WaitingApproval,
                        input
                            .request_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned),
                    ),
                    StepWaitingState::Question => (
                        BotStepStatus::WaitingQuestion,
                        input
                            .request_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned),
                    ),
                };
                let status_text = enum_text(&next_status)?;
                let seq_i64 = input.after_seq.map(|s| s as i64);

                tx.execute(
                    "UPDATE bot_steps
                     SET status = ?2,
                         waiting_request_id = ?3,
                         after_seq = max(after_seq, COALESCE(?4, after_seq)),
                         updated_at = max(updated_at, ?5)
                     WHERE id = ?1",
                    params![input.step_id, status_text, next_request_id, seq_i64, now_ms],
                )?;

                let updated = load_step_row_in(&tx, &input.step_id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: input.step_id.clone(),
                    })?
                    .step;
                tx.commit()?;
                Ok(updated)
            })
            .await
    }

    /// Atomically advances `after_seq`, transitions a step to a terminal outcome, and settles its
    /// UTC daily token usage at most once per step (duplicate calls are strictly idempotent).
    pub async fn settle_and_finish_step(
        &self,
        input: SettleStepInput,
    ) -> Result<SettleStepOutcome> {
        if !input.status.is_terminal() {
            return Err(bot_conflict(
                BotReasonCode::InvalidStateTransition,
                "settle_and_finish_step requires a terminal step status",
            ));
        }
        if let Some(seq) = input.after_seq
            && seq > MAX_SAFE_SEQ
        {
            return Err(StoreError::SequenceExhausted(input.step_id));
        }
        if let Some(summary) = &input.summary
            && summary.len() > BOT_MAX_SUMMARY_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "step summary exceeds UTF-8 byte limit",
            ));
        }
        if let Some(error) = &input.error
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "step error message exceeds UTF-8 byte limit",
            ));
        }

        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded_step =
                    load_step_row_in(&tx, &input.step_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: input.step_id.clone(),
                    })?;
                let loaded_bot = load_bot_row_in(&tx, &loaded_step.meta.bot_id)?.ok_or_else(|| {
                    StoreError::NotFound {
                        entity: "bot",
                        id: loaded_step.meta.bot_id.clone(),
                    }
                })?;
                let bot = loaded_bot.profile;

                let billing_day = loaded_step
                    .step
                    .billing_day
                    .clone()
                    .unwrap_or_else(|| utc_day_from_ms(now_ms));

                // Idempotent duplicate-settlement guard: already settled or already terminal.
                if loaded_step.meta.usage_settled || loaded_step.step.status.is_terminal() {
                    let daily = compute_daily_quota_for_day_in(
                        &tx,
                        &bot.id,
                        bot.limits.daily_steps,
                        bot.limits.daily_tokens,
                        &billing_day,
                        next_utc_midnight_ms(now_ms),
                    )?;
                    tx.commit()?;
                    return Ok(SettleStepOutcome {
                        step: loaded_step.step,
                        newly_settled: false,
                        daily_usage: daily.usage,
                    });
                }

                let launched =
                    loaded_step.meta.launch_claimed || loaded_step.step.started_at.is_some();
                let (usage_settled, usage_known, settled_tokens) = if launched {
                    if let Some(usage) = &input.usage {
                        let total = usage.input.saturating_add(usage.output);
                        (true, true, total)
                    } else {
                        (true, false, 0)
                    }
                } else {
                    (false, false, 0)
                };

                let status_text = enum_text(&input.status)?;
                let stop_reason_text = input.stop_reason.as_ref().map(enum_text).transpose()?;
                let reason_code_text = input.reason_code.as_ref().map(enum_text).transpose()?;
                let usage_json = input
                    .usage
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?;
                let diff_json = input
                    .diff_stats
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?;
                let seq_i64 = input.after_seq.map(|s| s as i64);
                let settled_tokens_i64 = i64::try_from(settled_tokens).unwrap_or(i64::MAX);

                let changed = tx.execute(
                    "UPDATE bot_steps
                     SET status = ?2,
                         stop_reason = ?3,
                         reason_code = ?4,
                         waiting_request_id = NULL,
                         after_seq = max(after_seq, COALESCE(?5, after_seq)),
                         usage_json = ?6,
                         usage_known = ?7,
                         usage_settled = ?8,
                         settled_tokens = ?9,
                         summary = COALESCE(?10, summary),
                         error = CASE
                             WHEN ?2 = 'completed' THEN ?11
                             ELSE COALESCE(?11, error)
                         END,
                         diff_json = COALESCE(?12, diff_json),
                         worktree_path = COALESCE(?13, worktree_path),
                         worktree_branch = COALESCE(?14, worktree_branch),
                         billing_day = ?15,
                         finished_at = COALESCE(finished_at, ?16),
                         updated_at = max(updated_at, ?16)
                     WHERE id = ?1
                       AND usage_settled = 0
                       AND status NOT IN (
                           'completed', 'incomplete', 'failed', 'cancelled', 'blocked', 'interrupted'
                       )",
                    params![
                        input.step_id,
                        status_text,
                        stop_reason_text,
                        reason_code_text,
                        seq_i64,
                        usage_json,
                        usage_known,
                        usage_settled,
                        settled_tokens_i64,
                        input.summary,
                        input.error,
                        diff_json,
                        input.worktree_path,
                        input.worktree_branch,
                        billing_day,
                        now_ms,
                    ],
                )?;

                if changed == 0 {
                    let current = load_step_row_in(&tx, &input.step_id)?
                        .ok_or_else(|| StoreError::NotFound {
                            entity: "bot_step",
                            id: input.step_id.clone(),
                        })?
                        .step;
                    let daily = compute_daily_quota_for_day_in(
                        &tx,
                        &bot.id,
                        bot.limits.daily_steps,
                        bot.limits.daily_tokens,
                        &billing_day,
                        next_utc_midnight_ms(now_ms),
                    )?;
                    tx.commit()?;
                    return Ok(SettleStepOutcome {
                        step: current,
                        newly_settled: false,
                        daily_usage: daily.usage,
                    });
                }

                let audit_action = match input.status {
                    BotStepStatus::Completed => BotAuditAction::StepCompleted,
                    BotStepStatus::Cancelled => BotAuditAction::RunCancelled,
                    BotStepStatus::Blocked
                        if matches!(
                            input.reason_code,
                            Some(
                                BotReasonCode::DailyStepLimitReached
                                    | BotReasonCode::DailyTokenLimitReached
                                    | BotReasonCode::TokenUsageIncomplete
                            )
                        ) =>
                    {
                        BotAuditAction::BudgetBlocked
                    }
                    _ => BotAuditAction::StepFailed,
                };
                append_audit_in(
                    &tx,
                    &bot.id,
                    Some(&loaded_step.step.run_id),
                    Some(&input.step_id),
                    audit_action,
                    None,
                    input.reason_code,
                    now_ms,
                )?;

                let step = load_step_row_in(&tx, &input.step_id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_step",
                        id: input.step_id.clone(),
                    })?
                    .step;
                let daily = compute_daily_quota_for_day_in(
                    &tx,
                    &bot.id,
                    bot.limits.daily_steps,
                    bot.limits.daily_tokens,
                    &billing_day,
                    next_utc_midnight_ms(now_ms),
                )?;
                tx.commit()?;
                Ok(SettleStepOutcome {
                    step,
                    newly_settled: true,
                    daily_usage: daily.usage,
                })
            })
            .await
    }

    /// Finalizes a slot-occupying Run into `review`, `partial`, `failed`, `cancelled`, or `interrupted`,
    /// releasing the Bot's active execution slot.
    pub async fn finalize_run(&self, input: FinalizeRunInput) -> Result<BotRun> {
        if !matches!(
            input.status,
            BotRunStatus::Review
                | BotRunStatus::Partial
                | BotRunStatus::Failed
                | BotRunStatus::Cancelled
                | BotRunStatus::Interrupted
        ) {
            return Err(bot_conflict(
                BotReasonCode::InvalidStateTransition,
                "finalize_run only accepts review, partial, failed, cancelled, or interrupted",
            ));
        }
        if let Some(error) = &input.error
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "run error message exceeds UTF-8 byte limit",
            ));
        }
        if let Some(raw_plan) = &input.raw_plan_output
            && raw_plan.len() > BOT_MAX_PLAN_JSON_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "raw_plan_output exceeds UTF-8 byte limit",
            ));
        }

        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;
                if let Some(expected) = input.expected_revision
                    && loaded.run.revision != expected
                {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while finalizing",
                    ));
                }
                if !loaded.run.status.occupies_slot() {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "run has already released its active slot",
                    ));
                }

                let next_rev = loaded.run.revision + 1;
                let status_text = enum_text(&input.status)?;
                let reason_text = input.reason_code.as_ref().map(enum_text).transpose()?;
                let result_json = input
                    .result
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?;

                tx.execute(
                    "UPDATE bot_runs
                     SET status = ?2,
                         reason_code = ?3,
                         error = ?4,
                         raw_plan_output = COALESCE(?5, raw_plan_output),
                         result_json = COALESCE(?6, result_json),
                         revision = ?7,
                         updated_at = max(updated_at, ?8)
                     WHERE id = ?1",
                    params![
                        loaded.run.id,
                        status_text,
                        reason_text,
                        input.error,
                        input.raw_plan_output,
                        result_json,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                    ],
                )?;

                let audit_action = match input.status {
                    BotRunStatus::Cancelled => Some(BotAuditAction::RunCancelled),
                    BotRunStatus::Interrupted => Some(BotAuditAction::RunInterrupted),
                    BotRunStatus::Failed
                        if matches!(
                            input.reason_code,
                            Some(
                                BotReasonCode::PlanParseFailed
                                    | BotReasonCode::PlanEmpty
                                    | BotReasonCode::PlanDuplicateItemId
                                    | BotReasonCode::PlanUnknownItemId
                                    | BotReasonCode::PlanUnauthorizedTarget
                                    | BotReasonCode::PlanLimitExceeded
                            )
                        ) =>
                    {
                        Some(BotAuditAction::PlanRejected)
                    }
                    _ if loaded.run.status == BotRunStatus::Reconciling => {
                        Some(BotAuditAction::RunReconciled)
                    }
                    _ => None,
                };
                if let Some(action) = audit_action {
                    append_audit_in(
                        &tx,
                        &loaded.run.bot_id,
                        Some(&loaded.run.id),
                        None,
                        action,
                        Some(next_rev),
                        input.reason_code,
                        now_ms,
                    )?;
                }

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Explicitly marks a `review` Run as `accepted` after verifying `expected_revision`.
    /// Preserves `BotResult` (and its `verification_status`) untouched.
    pub async fn accept_run(&self, input: BotRunAcceptInput) -> Result<BotRun> {
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;
                if loaded.run.revision != input.expected_revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while accepting",
                    ));
                }
                if !loaded.run.status.can_accept() {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only runs in review status can be accepted",
                    ));
                }

                let next_rev = loaded.run.revision + 1;
                let changed = tx.execute(
                    "UPDATE bot_runs
                     SET status = 'accepted',
                         accepted_at = ?2,
                         revision = ?3,
                         updated_at = max(updated_at, ?2)
                     WHERE id = ?1 AND revision = ?4 AND status = 'review'",
                    params![
                        loaded.run.id,
                        now_ms,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        i64::try_from(input.expected_revision).unwrap_or(i64::MAX),
                    ],
                )?;
                if changed == 0 {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run state changed concurrently while accepting",
                    ));
                }

                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::RunAccepted,
                    Some(next_rev),
                    None,
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Loads one full [`BotRun`] (including steps ordered by `ordinal ASC`), synchronizing `task_missing`.
    pub async fn get_run(&self, run_id: &str) -> Result<Option<BotRun>> {
        let run_id = run_id.to_owned();
        self.db
            .run(move |db| Ok(load_run_row_in(db, &run_id)?.map(|loaded| loaded.run)))
            .await
    }

    /// Loads one [`BotStep`] by step ID.
    pub async fn get_step(&self, step_id: &str) -> Result<Option<BotStep>> {
        let step_id = step_id.to_owned();
        self.db
            .run(move |db| Ok(load_step_row_in(db, &step_id)?.map(|loaded| loaded.step)))
            .await
    }

    /// Loads the [`BotStep`] bound to a Braid `task_id` (via partial unique index `idx_bot_steps_task_id`).
    pub async fn get_step_by_task_id(&self, task_id: &str) -> Result<Option<BotStep>> {
        let task_id = task_id.to_owned();
        self.db
            .run(move |db| {
                let sql = format!(
                    "SELECT {} FROM bot_steps WHERE task_id = ?1",
                    queries::STEP_COLUMNS
                );
                Ok(db
                    .query_row(&sql, [task_id], map_step_row)
                    .optional()?
                    .map(|loaded| loaded.step))
            })
            .await
    }

    /// Reads internal execution/recovery metadata (`launch_claimed`, `cancel_requested_at`, `usage_settled`)
    /// for one step without changing protocol DTOs.
    pub async fn get_step_runtime_meta(&self, step_id: &str) -> Result<Option<BotStepRuntimeMeta>> {
        let step_id = step_id.to_owned();
        self.db
            .run(move |db| Ok(load_step_row_in(db, &step_id)?.map(|loaded| loaded.meta)))
            .await
    }

    /// Lists internal execution/recovery metadata for every step in a Run ordered by `ordinal ASC`.
    pub async fn list_run_step_runtime_meta(
        &self,
        run_id: &str,
    ) -> Result<Vec<BotStepRuntimeMeta>> {
        let run_id = run_id.to_owned();
        self.db
            .run(move |db| {
                Ok(load_steps_for_run_in(db, &run_id)?
                    .into_iter()
                    .map(|s| s.meta)
                    .collect())
            })
            .await
    }

    /// Lists lightweight [`BotRunSummary`] entries for a Bot using keyset pagination on `(created_at DESC, id DESC)`.
    pub async fn list_runs(
        &self,
        bot_id: &str,
        cursor: Option<BotRunCursor>,
        limit: Option<u32>,
    ) -> Result<BotRunPage> {
        let bot_id = bot_id.to_owned();
        let cap = BotRunPage::clamp_limit(limit);
        self.db
            .run(move |db| {
                let tx = db.transaction()?;
                let bot_exists: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM bots WHERE id = ?1)",
                    [&bot_id],
                    |row| row.get(0),
                )?;
                if !bot_exists {
                    return Err(StoreError::NotFound {
                        entity: "bot",
                        id: bot_id,
                    });
                }

                let fetch_limit = i64::from(cap) + 1;
                let (cursor_ts, cursor_id) = match &cursor {
                    Some(c) => (Some(c.created_at), Some(c.id.as_str())),
                    None => (None, None),
                };
                let sql = format!(
                    "SELECT {RUN_COLUMNS} FROM bot_runs
                     WHERE bot_id = ?1
                       AND (?2 IS NULL OR created_at < ?2 OR (created_at = ?2 AND id < ?3))
                     ORDER BY created_at DESC, id DESC
                     LIMIT ?4"
                );
                let mut rows: Vec<BotRun> = {
                    let mut stmt = tx.prepare(&sql)?;
                    let iter = stmt.query_map(
                        params![bot_id, cursor_ts, cursor_id, fetch_limit],
                        map_run_row_without_steps,
                    )?;
                    iter.collect::<rusqlite::Result<Vec<_>>>()?
                        .into_iter()
                        .map(|loaded| loaded.run)
                        .collect()
                };

                let has_more = rows.len() > cap as usize;
                if has_more {
                    rows.truncate(cap as usize);
                }

                for run in &mut rows {
                    run.steps = load_steps_for_run_in(&tx, &run.id)?
                        .into_iter()
                        .map(|s| s.step)
                        .collect();
                    sync_result_task_missing(run);
                }

                let next_cursor = if has_more {
                    rows.last().map(|last| BotRunCursor {
                        created_at: last.created_at,
                        id: last.id.clone(),
                    })
                } else {
                    None
                };

                let items = rows.iter().map(build_run_summary).collect();
                tx.commit()?;
                Ok(BotRunPage {
                    items,
                    next_cursor,
                    has_more,
                })
            })
            .await
    }

    /// Scans all slot-occupying non-terminal Runs (`planning`, `awaitingPlan`, `executing`,
    /// `cancelling`, `reconciling`) for startup reconciliation, ordered oldest first.
    pub async fn list_recoverable_runs(&self) -> Result<Vec<BotRun>> {
        self.db
            .run(|db| {
                let tx = db.transaction()?;
                let sql = format!(
                    "SELECT {RUN_COLUMNS} FROM bot_runs
                     WHERE status IN ('planning', 'awaitingPlan', 'executing', 'cancelling', 'reconciling')
                     ORDER BY created_at ASC, id ASC"
                );
                let mut runs: Vec<BotRun> = {
                    let mut stmt = tx.prepare(&sql)?;
                    let iter = stmt.query_map([], map_run_row_without_steps)?;
                    iter.collect::<rusqlite::Result<Vec<_>>>()?
                        .into_iter()
                        .map(|loaded| loaded.run)
                        .collect()
                };
                for run in &mut runs {
                    run.steps = load_steps_for_run_in(&tx, &run.id)?
                        .into_iter()
                        .map(|s| s.step)
                        .collect();
                    sync_result_task_missing(run);
                }
                tx.commit()?;
                Ok(runs)
            })
            .await
    }

    /// Marks a slot-occupying Run (and specified or all active launched steps) as `reconciling`.
    /// The Bot's exclusive active slot remains held until reconciliation finishes.
    pub async fn mark_run_reconciling(&self, input: MarkRunReconcilingInput) -> Result<BotRun> {
        if let Some(error) = &input.error
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "reconciling error message exceeds UTF-8 byte limit",
            ));
        }
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;
                if let Some(expected) = input.expected_revision
                    && loaded.run.revision != expected
                {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while marking reconciling",
                    ));
                }
                if !loaded.run.status.occupies_slot() {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only slot-occupying runs can enter reconciling status",
                    ));
                }

                let reason_text = enum_text(&input.reason_code)?;
                let steps = load_steps_for_run_in(&tx, &loaded.run.id)?;
                let filter_set: HashSet<&str> = input.step_ids.iter().map(String::as_str).collect();
                for loaded_step in steps {
                    if !loaded_step.step.status.is_active() {
                        continue;
                    }
                    let should_mark = if filter_set.is_empty() {
                        loaded_step.meta.launch_claimed
                    } else {
                        filter_set.contains(loaded_step.step.id.as_str())
                    };
                    if should_mark {
                        tx.execute(
                            "UPDATE bot_steps
                             SET status = 'reconciling',
                                 waiting_request_id = NULL,
                                 reason_code = ?2,
                                 error = COALESCE(?3, error),
                                 updated_at = max(updated_at, ?4)
                             WHERE id = ?1",
                            params![loaded_step.step.id, reason_text, input.error, now_ms],
                        )?;
                    }
                }

                let next_rev = loaded.run.revision + 1;
                tx.execute(
                    "UPDATE bot_runs
                     SET status = 'reconciling',
                         reason_code = ?2,
                         error = COALESCE(?3, error),
                         revision = ?4,
                         updated_at = max(updated_at, ?5)
                     WHERE id = ?1",
                    params![
                        loaded.run.id,
                        reason_text,
                        input.error,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                    ],
                )?;

                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::RunReconciled,
                    Some(next_rev),
                    Some(input.reason_code),
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Marks a slot-occupying Run as `interrupted` after confirming no active process remains,
    /// releasing unstarted reservations while retaining launched-step accounting and releasing the slot.
    pub async fn mark_run_interrupted(&self, input: MarkRunInterruptedInput) -> Result<BotRun> {
        if let Some(error) = &input.error
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "interrupted error message exceeds UTF-8 byte limit",
            ));
        }
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;
                if let Some(expected) = input.expected_revision
                    && loaded.run.revision != expected
                {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while marking interrupted",
                    ));
                }
                if !loaded.run.status.occupies_slot() {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only slot-occupying runs can transition to interrupted",
                    ));
                }

                let reason_text = enum_text(&input.reason_code)?;
                let steps = load_steps_for_run_in(&tx, &loaded.run.id)?;
                for loaded_step in steps {
                    if !loaded_step.step.status.is_active() {
                        continue;
                    }
                    let settle_launched =
                        loaded_step.meta.launch_claimed || loaded_step.step.started_at.is_some();
                    tx.execute(
                        "UPDATE bot_steps
                         SET status = 'interrupted',
                             waiting_request_id = NULL,
                             reason_code = ?2,
                             error = COALESCE(?3, error),
                             usage_settled = CASE WHEN ?4 THEN 1 ELSE usage_settled END,
                             finished_at = COALESCE(finished_at, ?5),
                             updated_at = max(updated_at, ?5)
                         WHERE id = ?1",
                        params![
                            loaded_step.step.id,
                            reason_text,
                            input.error,
                            settle_launched,
                            now_ms,
                        ],
                    )?;
                }

                let refreshed_steps: Vec<BotStep> = load_steps_for_run_in(&tx, &loaded.run.id)?
                    .into_iter()
                    .map(|s| s.step)
                    .collect();
                let result = input.result.unwrap_or_else(|| {
                    synthesize_result_from_steps(
                        BotExecutionOutcome::Interrupted,
                        "Run interrupted without a complete result",
                        &refreshed_steps,
                        now_ms,
                    )
                });
                let result_json = serde_json::to_string(&result)?;
                let next_rev = loaded.run.revision + 1;

                tx.execute(
                    "UPDATE bot_runs
                     SET status = 'interrupted',
                         reason_code = ?2,
                         error = COALESCE(?3, error),
                         result_json = ?4,
                         revision = ?5,
                         updated_at = max(updated_at, ?6)
                     WHERE id = ?1",
                    params![
                        loaded.run.id,
                        reason_text,
                        input.error,
                        result_json,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                    ],
                )?;

                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::RunInterrupted,
                    Some(next_rev),
                    Some(input.reason_code),
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Atomically blocks all unstarted (`status = 'reserved' AND launch_claimed = 0`) steps of a
    /// Run, releasing their unused UTC daily step reservations and appending redacted audit entries
    /// while leaving already-launched and finished steps untouched.
    pub async fn block_unstarted_steps(
        &self,
        run_id: &str,
        reason: BotReasonCode,
        error_message: Option<&str>,
    ) -> Result<u32> {
        if let Some(error) = error_message
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "step error message exceeds UTF-8 byte limit",
            ));
        }
        let now_ms = self.now_ms();
        let run_id = run_id.to_owned();
        let error_message = error_message.map(str::to_owned);
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded_run =
                    load_run_row_in(&tx, &run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: run_id.clone(),
                    })?;

                let reason_text = enum_text(&reason)?;
                let steps = load_steps_for_run_in(&tx, &run_id)?;
                let mut blocked_count = 0u32;

                for loaded_step in steps {
                    if loaded_step.meta.launch_claimed
                        || loaded_step.step.status != BotStepStatus::Reserved
                    {
                        continue;
                    }
                    let changed = tx.execute(
                        "UPDATE bot_steps
                         SET status = 'blocked',
                             reason_code = ?2,
                             error = COALESCE(?3, error),
                             launch_claimed = 0,
                             finished_at = COALESCE(finished_at, ?4),
                             updated_at = max(updated_at, ?4)
                         WHERE id = ?1 AND launch_claimed = 0 AND status = 'reserved'",
                        params![loaded_step.step.id, reason_text, error_message, now_ms],
                    )?;
                    if changed > 0 {
                        blocked_count += 1;
                        append_audit_in(
                            &tx,
                            &loaded_run.run.bot_id,
                            Some(&loaded_run.run.id),
                            Some(&loaded_step.step.id),
                            BotAuditAction::StepFailed,
                            None,
                            Some(reason),
                            now_ms,
                        )?;
                    }
                }

                if blocked_count > 0 {
                    let next_rev = loaded_run.run.revision + 1;
                    tx.execute(
                        "UPDATE bot_runs
                         SET revision = ?2,
                             updated_at = max(updated_at, ?3)
                         WHERE id = ?1",
                        params![
                            loaded_run.run.id,
                            i64::try_from(next_rev).unwrap_or(i64::MAX),
                            now_ms,
                        ],
                    )?;
                }

                tx.commit()?;
                Ok(blocked_count)
            })
            .await
    }

    /// Records an inconclusive `Reprobe` on a `reconciling` Run, keeping it in `reconciling` with
    /// its execution slot held, updating the safe error note, incrementing `revision`, and
    /// appending a redacted [`BotAuditAction::RunReconciled`] audit entry.
    pub async fn touch_reconciling_reprobe(
        &self,
        run_id: &str,
        expected_revision: u64,
        reason_code: BotReasonCode,
        error_message: Option<&str>,
    ) -> Result<BotRun> {
        if let Some(error) = error_message
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "reconciling error message exceeds UTF-8 byte limit",
            ));
        }
        let now_ms = self.now_ms();
        let run_id = run_id.to_owned();
        let error_message = error_message.map(str::to_owned);
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: run_id.clone(),
                    })?;
                if !loaded.run.status.can_reconcile() {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only runs in reconciling status can be reconciled",
                    ));
                }
                if loaded.run.revision != expected_revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while reconciling",
                    ));
                }

                let next_rev = loaded.run.revision + 1;
                let reason_text = enum_text(&reason_code)?;
                let changed = tx.execute(
                    "UPDATE bot_runs
                     SET reason_code = ?2,
                         error = COALESCE(?3, error),
                         revision = ?4,
                         updated_at = max(updated_at, ?5)
                     WHERE id = ?1 AND revision = ?6 AND status = 'reconciling'",
                    params![
                        loaded.run.id,
                        reason_text,
                        error_message,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                        i64::try_from(expected_revision).unwrap_or(i64::MAX),
                    ],
                )?;
                if changed == 0 {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run state changed concurrently while reconciling",
                    ));
                }

                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::RunReconciled,
                    Some(next_rev),
                    Some(reason_code),
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Atomically resolves a `reconciling` Run via explicit user [`BotReconcileAction::ConfirmStopped`]:
    /// settles all `reconciling` and non-terminal steps as `interrupted`, preserves every completed
    /// step and its evidence, releases unused reservations for unstarted steps, computes the final
    /// Run status (`partial` if >=1 target step completed, otherwise `interrupted`), synthesizes an
    /// `Unverified` [`BotResult`], releases the execution slot, and appends redacted
    /// `RunReconciled` + `RunInterrupted` audit entries.
    pub async fn confirm_reconciling_run_stopped(
        &self,
        input: BotRunReconcileInput,
        error_message: Option<&str>,
    ) -> Result<BotRun> {
        if input.action != BotReconcileAction::ConfirmStopped {
            return Err(bot_conflict(
                BotReasonCode::InvalidStateTransition,
                "confirm_reconciling_run_stopped requires BotReconcileAction::ConfirmStopped",
            ));
        }
        if let Some(error) = error_message
            && error.len() > BOT_MAX_ERROR_BYTES
        {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "reconciling error message exceeds UTF-8 byte limit",
            ));
        }
        let now_ms = self.now_ms();
        let error_message = error_message.map(str::to_owned);
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let loaded =
                    load_run_row_in(&tx, &input.run_id)?.ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: input.run_id.clone(),
                    })?;
                if !loaded.run.status.can_reconcile() {
                    return Err(bot_conflict(
                        BotReasonCode::InvalidStateTransition,
                        "only runs in reconciling status can be reconciled",
                    ));
                }
                if loaded.run.revision != input.expected_revision {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run revision mismatch while reconciling",
                    ));
                }

                let effective_reason = match loaded.run.reason_code {
                    Some(BotReasonCode::InterruptedOnRestart) => {
                        BotReasonCode::InterruptedOnRestart
                    }
                    _ => BotReasonCode::StopUnverified,
                };
                let effective_error = error_message.unwrap_or_else(|| {
                    "用户已人工确认远端或子进程已停止，已释放执行槽（未验证完整输出）。".to_owned()
                });

                let steps = load_steps_for_run_in(&tx, &loaded.run.id)?;
                for loaded_step in steps {
                    if !loaded_step.step.status.is_active() {
                        continue;
                    }
                    let settle_launched =
                        loaded_step.meta.launch_claimed || loaded_step.step.started_at.is_some();
                    let step_reason = match loaded_step.step.reason_code {
                        Some(BotReasonCode::InterruptedOnRestart) => {
                            BotReasonCode::InterruptedOnRestart
                        }
                        _ => effective_reason,
                    };
                    let step_reason_text = enum_text(&step_reason)?;
                    tx.execute(
                        "UPDATE bot_steps
                         SET status = 'interrupted',
                             waiting_request_id = NULL,
                             reason_code = ?2,
                             error = COALESCE(?3, error),
                             usage_settled = CASE WHEN ?4 THEN 1 ELSE usage_settled END,
                             finished_at = COALESCE(finished_at, ?5),
                             updated_at = max(updated_at, ?5)
                         WHERE id = ?1",
                        params![
                            loaded_step.step.id,
                            step_reason_text,
                            effective_error,
                            settle_launched,
                            now_ms,
                        ],
                    )?;
                }

                let refreshed_steps: Vec<BotStep> = load_steps_for_run_in(&tx, &loaded.run.id)?
                    .into_iter()
                    .map(|s| s.step)
                    .collect();
                let has_workers = refreshed_steps
                    .iter()
                    .any(|s| s.kind == BotStepKind::Worker);
                let any_target_completed = if has_workers {
                    refreshed_steps.iter().any(|s| {
                        s.kind == BotStepKind::Worker && s.status == BotStepStatus::Completed
                    })
                } else {
                    refreshed_steps
                        .iter()
                        .any(|s| s.status == BotStepStatus::Completed)
                };

                let (next_status, outcome, headline) = if any_target_completed {
                    (
                        BotRunStatus::Partial,
                        BotExecutionOutcome::Partial,
                        "部分完成：已人工确认待核实步骤停止并释放执行槽",
                    )
                } else {
                    (
                        BotRunStatus::Interrupted,
                        BotExecutionOutcome::Interrupted,
                        "已人工确认停止并释放执行槽（未取得完整结果）",
                    )
                };
                let result =
                    synthesize_result_from_steps(outcome, headline, &refreshed_steps, now_ms);
                let result_json = serde_json::to_string(&result)?;
                let status_text = enum_text(&next_status)?;
                let reason_text = enum_text(&effective_reason)?;
                let next_rev = loaded.run.revision + 1;

                let changed = tx.execute(
                    "UPDATE bot_runs
                     SET status = ?2,
                         reason_code = ?3,
                         error = ?4,
                         result_json = ?5,
                         revision = ?6,
                         updated_at = max(updated_at, ?7)
                     WHERE id = ?1 AND revision = ?8 AND status = 'reconciling'",
                    params![
                        loaded.run.id,
                        status_text,
                        reason_text,
                        effective_error,
                        result_json,
                        i64::try_from(next_rev).unwrap_or(i64::MAX),
                        now_ms,
                        i64::try_from(input.expected_revision).unwrap_or(i64::MAX),
                    ],
                )?;
                if changed == 0 {
                    return Err(bot_conflict(
                        BotReasonCode::RevisionMismatch,
                        "run state changed concurrently while confirming stopped",
                    ));
                }

                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::RunReconciled,
                    Some(next_rev),
                    Some(effective_reason),
                    now_ms,
                )?;
                append_audit_in(
                    &tx,
                    &loaded.run.bot_id,
                    Some(&loaded.run.id),
                    None,
                    BotAuditAction::RunInterrupted,
                    Some(next_rev),
                    Some(effective_reason),
                    now_ms,
                )?;

                let run = load_run_row_in(&tx, &loaded.run.id)?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "bot_run",
                        id: loaded.run.id.clone(),
                    })?
                    .run;
                tx.commit()?;
                Ok(run)
            })
            .await
    }

    /// Appends one redacted entry to `bot_audit` (never stores prompt, memory, or model text).
    pub async fn append_audit(&self, input: AppendBotAuditInput) -> Result<BotAuditEntry> {
        let now_ms = self.now_ms();
        self.db
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let bot_exists: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM bots WHERE id = ?1)",
                    [&input.bot_id],
                    |row| row.get(0),
                )?;
                if !bot_exists {
                    return Err(StoreError::NotFound {
                        entity: "bot",
                        id: input.bot_id,
                    });
                }
                let entry = append_audit_in(
                    &tx,
                    &input.bot_id,
                    input.run_id.as_deref(),
                    input.step_id.as_deref(),
                    input.action,
                    input.revision,
                    input.reason_code,
                    now_ms,
                )?;
                tx.commit()?;
                Ok(entry)
            })
            .await
    }

    /// Queries redacted `bot_audit` entries ordered newest first `(created_at DESC, id DESC)`.
    pub async fn list_audit(&self, query: BotAuditQuery) -> Result<Vec<BotAuditEntry>> {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_AUDIT_LIMIT)
            .clamp(1, MAX_AUDIT_LIMIT);
        self.db
            .run(move |db| {
                let mut stmt = db.prepare(
                    "SELECT id, bot_id, run_id, step_id, action, revision, reason_code, created_at
                     FROM bot_audit
                     WHERE (?1 IS NULL OR bot_id = ?1)
                       AND (?2 IS NULL OR run_id = ?2)
                     ORDER BY created_at DESC, id DESC
                     LIMIT ?3",
                )?;
                let rows = stmt.query_map(
                    params![query.bot_id, query.run_id, i64::from(limit)],
                    map_audit_row,
                )?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Computes a Bot's UTC daily Step & Token quota usage for the clock's current UTC calendar day.
    pub async fn daily_quota_usage(&self, bot_id: &str) -> Result<BotDailyQuotaUsage> {
        let now_ms = self.now_ms();
        let bot_id = bot_id.to_owned();
        self.db
            .run(move |db| {
                let loaded = load_bot_row_in(db, &bot_id)?.ok_or_else(|| StoreError::NotFound {
                    entity: "bot",
                    id: bot_id.clone(),
                })?;
                let daily = compute_daily_quota_in(
                    db,
                    &loaded.profile.id,
                    loaded.profile.limits.daily_steps,
                    loaded.profile.limits.daily_tokens,
                    now_ms,
                )?;
                Ok(daily.usage)
            })
            .await
    }
}

// ---------------------------------------------------------------------------
// Internal transactional helpers
// ---------------------------------------------------------------------------

struct ValidatedBotSave {
    id: Option<String>,
    expected_revision: Option<u64>,
    name: String,
    workspace_id: String,
    config: StoredBotConfig,
    enabled: bool,
    archived: bool,
}

fn validate_target(raw: &BotTarget) -> Result<BotTarget> {
    let key = raw.key.trim();
    if key.is_empty() {
        return Err(bot_conflict(
            BotReasonCode::ValidationFailed,
            "target key must not be empty",
        ));
    }
    if key.len() > BOT_MAX_TARGET_KEY_BYTES {
        return Err(bot_conflict(
            BotReasonCode::ByteLimitExceeded,
            "target key exceeds UTF-8 byte limit",
        ));
    }
    let provider = raw.provider.trim();
    if provider.is_empty() {
        return Err(bot_conflict(
            BotReasonCode::ValidationFailed,
            "target provider must not be empty",
        ));
    }
    Ok(BotTarget {
        key: key.to_owned(),
        label: raw
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        provider: provider.to_owned(),
        model: raw
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        effort: raw.effort.clone(),
    })
}

fn validate_bot_save_input(input: &BotSaveInput) -> Result<ValidatedBotSave> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(bot_conflict(
            BotReasonCode::ValidationFailed,
            "Bot name must not be empty",
        ));
    }
    if name.len() > BOT_MAX_NAME_BYTES {
        return Err(bot_conflict(
            BotReasonCode::ByteLimitExceeded,
            "Bot name exceeds UTF-8 byte limit",
        ));
    }
    let purpose = input.purpose.trim();
    if purpose.is_empty() {
        return Err(bot_conflict(
            BotReasonCode::ValidationFailed,
            "Bot purpose must not be empty",
        ));
    }
    if purpose.len() > BOT_MAX_PURPOSE_BYTES {
        return Err(bot_conflict(
            BotReasonCode::ByteLimitExceeded,
            "Bot purpose exceeds UTF-8 byte limit",
        ));
    }
    if input.rules.len() > BOT_MAX_RULES_BYTES {
        return Err(bot_conflict(
            BotReasonCode::ByteLimitExceeded,
            "Bot rules exceed UTF-8 byte limit",
        ));
    }
    input
        .limits
        .validate()
        .map_err(|reason| bot_conflict(reason, "Bot limits failed validation"))?;

    let coordinator = validate_target(&input.coordinator)?;
    if input.workers.len() > BOT_MAX_WORKER_TARGETS {
        return Err(bot_conflict(
            BotReasonCode::ValidationFailed,
            "worker target count exceeds limit",
        ));
    }
    let mut workers = Vec::with_capacity(input.workers.len());
    let mut seen_keys = HashSet::with_capacity(input.workers.len() + 1);
    seen_keys.insert(coordinator.key.clone());
    for raw_worker in &input.workers {
        let worker = validate_target(raw_worker)?;
        if !seen_keys.insert(worker.key.clone()) {
            return Err(bot_conflict(
                BotReasonCode::DuplicateTargetKey,
                "duplicate target key in Bot configuration",
            ));
        }
        workers.push(worker);
    }

    let workspace_id = input.workspace_id.trim();
    if workspace_id.is_empty() {
        return Err(bot_conflict(
            BotReasonCode::ValidationFailed,
            "workspace_id must not be empty",
        ));
    }

    Ok(ValidatedBotSave {
        id: input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        expected_revision: input.expected_revision,
        name: name.to_owned(),
        workspace_id: workspace_id.to_owned(),
        config: StoredBotConfig {
            schema_version: STORED_BOT_CONFIG_VERSION,
            avatar: input.avatar,
            purpose: purpose.to_owned(),
            rules: input.rules.clone(),
            coordinator,
            workers,
            limits: input.limits.clone(),
        },
        enabled: input.enabled,
        archived: input.archived,
    })
}

fn validate_plan_draft_for_store(plan: &BotPlan) -> Result<()> {
    if plan.version != BOT_PLAN_SCHEMA_VERSION {
        return Err(bot_conflict(
            BotReasonCode::PlanParseFailed,
            "unsupported plan schema version",
        ));
    }
    if plan.items.is_empty() {
        return Err(bot_conflict(
            BotReasonCode::PlanEmpty,
            "plan draft must contain at least one item",
        ));
    }
    if plan.items.len() > BOT_MAX_WORKERS_LIMIT as usize {
        return Err(bot_conflict(
            BotReasonCode::PlanLimitExceeded,
            "plan draft exceeds maximum worker count",
        ));
    }
    if plan.confirmed_digest.is_some() || plan.confirmed_at.is_some() {
        return Err(bot_conflict(
            BotReasonCode::InvalidStateTransition,
            "plan draft must not carry confirmation fields",
        ));
    }
    let mut seen_ids = HashSet::with_capacity(plan.items.len());
    for item in &plan.items {
        if item.id.trim().is_empty() || !seen_ids.insert(item.id.as_str()) {
            return Err(bot_conflict(
                BotReasonCode::PlanDuplicateItemId,
                "plan draft contains empty or duplicate item ID",
            ));
        }
        if item.title.trim().is_empty() || item.prompt.trim().is_empty() {
            return Err(bot_conflict(
                BotReasonCode::ValidationFailed,
                "plan draft item title and prompt must not be empty",
            ));
        }
        if item.title.len() > BOT_MAX_PLAN_ITEM_TITLE_BYTES {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "plan draft item title exceeds UTF-8 byte limit",
            ));
        }
        if item.prompt.len() > BOT_MAX_PLAN_ITEM_PROMPT_BYTES {
            return Err(bot_conflict(
                BotReasonCode::ByteLimitExceeded,
                "plan draft item prompt exceeds UTF-8 byte limit",
            ));
        }
    }
    Ok(())
}

fn create_bot_in(tx: &Connection, validated: &ValidatedBotSave, now_ms: i64) -> Result<BotProfile> {
    if validated.expected_revision.is_some() {
        return Err(bot_conflict(
            BotReasonCode::RevisionMismatch,
            "new Bot creation must not specify expected_revision",
        ));
    }
    let ws: Option<(String, bool, Option<String>)> = tx
        .query_row(
            "SELECT name, is_git, ssh_host_id FROM workspaces WHERE id = ?1",
            [&validated.workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((ws_name, is_git, ssh_host_id)) = ws else {
        return Err(StoreError::NotFound {
            entity: "workspace",
            id: validated.workspace_id.clone(),
        });
    };
    if !is_git {
        return Err(bot_conflict(
            BotReasonCode::WorkspaceNotGit,
            "Bot can only bind to a Git workspace",
        ));
    }

    let bot_id = generate_ulid_at(now_ms);
    let enabled = if validated.archived {
        false
    } else {
        validated.enabled
    };
    let config_json = serde_json::to_string(&validated.config)?;

    tx.execute(
        "INSERT INTO bots (
            id, revision, name, workspace_id, workspace_name, ssh_host_id,
            workspace_missing, config_json, enabled, archived, memory_revision,
            created_at, updated_at
        ) VALUES (
            ?1, 1, ?2, ?3, ?4, ?5,
            0, ?6, ?7, ?8, ?9,
            ?10, ?10
        )",
        params![
            bot_id,
            validated.name,
            validated.workspace_id,
            ws_name,
            ssh_host_id,
            config_json,
            enabled,
            validated.archived,
            BOT_EMPTY_MEMORY_REVISION,
            now_ms,
        ],
    )?;

    append_audit_in(
        tx,
        &bot_id,
        None,
        None,
        BotAuditAction::BotCreated,
        Some(1),
        None,
        now_ms,
    )?;

    Ok(load_bot_row_in(tx, &bot_id)?
        .ok_or_else(|| StoreError::NotFound {
            entity: "bot",
            id: bot_id.clone(),
        })?
        .profile)
}

fn update_bot_in(
    tx: &Connection,
    bot_id: &str,
    validated: &ValidatedBotSave,
    now_ms: i64,
) -> Result<BotProfile> {
    let loaded = load_bot_row_in(tx, bot_id)?.ok_or_else(|| StoreError::NotFound {
        entity: "bot",
        id: bot_id.to_owned(),
    })?;
    let existing = loaded.profile;

    if validated.expected_revision != Some(existing.revision) {
        return Err(bot_conflict(
            BotReasonCode::RevisionMismatch,
            "Bot revision mismatch; reload before saving",
        ));
    }
    if validated.workspace_id != existing.workspace_id {
        return Err(bot_conflict(
            BotReasonCode::WorkspaceImmutable,
            "Bot workspace_id is immutable after creation",
        ));
    }

    let existing_config = StoredBotConfig {
        schema_version: STORED_BOT_CONFIG_VERSION,
        avatar: existing.avatar,
        purpose: existing.purpose.clone(),
        rules: existing.rules.clone(),
        coordinator: existing.coordinator.clone(),
        workers: existing.workers.clone(),
        limits: existing.limits.clone(),
    };
    let config_mutated = validated.name != existing.name || validated.config != existing_config;
    let next_archived = validated.archived;
    let next_enabled = if next_archived {
        false
    } else {
        validated.enabled
    };

    if existing.workspace_missing && (!next_archived || next_enabled || config_mutated) {
        return Err(bot_conflict(
            BotReasonCode::WorkspaceMissing,
            "bound workspace is missing; only archiving with unchanged config is permitted",
        ));
    }

    let active_run_id: Option<String> = tx
        .query_row(
            "SELECT id FROM bot_runs
             WHERE bot_id = ?1
               AND status IN ('planning', 'awaitingPlan', 'executing', 'cancelling', 'reconciling')
             LIMIT 1",
            [&existing.id],
            |row| row.get(0),
        )
        .optional()?;

    if let Some(active_id) = active_run_id {
        if config_mutated || next_archived != existing.archived || next_enabled {
            return Err(bot_conflict(
                BotReasonCode::ActiveRunExists,
                "Bot has an active run; only disabling (enabled=false) is permitted",
            ));
        }
        cancel_unstarted_for_disable_in(tx, &active_id, now_ms)?;
    } else if !next_archived && !existing.workspace_missing {
        let Some(live_ws) = loaded.live_workspace else {
            return Err(bot_conflict(
                BotReasonCode::WorkspaceMissing,
                "bound workspace is missing; only archiving is permitted",
            ));
        };
        if !live_ws.is_git {
            return Err(bot_conflict(
                BotReasonCode::WorkspaceNotGit,
                "bound workspace is not a Git repository",
            ));
        }
        if live_ws.ssh_host_id != existing.ssh_host_id {
            return Err(bot_conflict(
                BotReasonCode::WorkspaceHostMismatch,
                "workspace SSH host no longer matches Bot configuration",
            ));
        }
    }

    let next_rev = existing.revision + 1;
    let config_json = serde_json::to_string(&validated.config)?;
    let changed = tx.execute(
        "UPDATE bots
         SET revision = ?2,
             name = ?3,
             workspace_name = COALESCE(?4, workspace_name),
             workspace_missing = ?5,
             config_json = ?6,
             enabled = ?7,
             archived = ?8,
             updated_at = max(updated_at, ?9)
         WHERE id = ?1 AND revision = ?10",
        params![
            existing.id,
            i64::try_from(next_rev).unwrap_or(i64::MAX),
            validated.name,
            existing.workspace_name,
            existing.workspace_missing,
            config_json,
            next_enabled,
            next_archived,
            now_ms,
            i64::try_from(existing.revision).unwrap_or(i64::MAX),
        ],
    )?;
    if changed == 0 {
        return Err(bot_conflict(
            BotReasonCode::RevisionMismatch,
            "Bot revision changed concurrently",
        ));
    }

    let audit_action = if !existing.archived && next_archived {
        BotAuditAction::BotArchived
    } else if existing.archived && !next_archived {
        BotAuditAction::BotRestored
    } else if existing.enabled && !next_enabled {
        BotAuditAction::BotDisabled
    } else if !existing.enabled && next_enabled {
        BotAuditAction::BotEnabled
    } else {
        BotAuditAction::BotUpdated
    };
    append_audit_in(
        tx,
        &existing.id,
        None,
        None,
        audit_action,
        Some(next_rev),
        None,
        now_ms,
    )?;

    Ok(load_bot_row_in(tx, &existing.id)?
        .ok_or_else(|| StoreError::NotFound {
            entity: "bot",
            id: existing.id.clone(),
        })?
        .profile)
}

fn cancel_unstarted_for_disable_in(tx: &Connection, run_id: &str, now_ms: i64) -> Result<()> {
    let Some(loaded) = load_run_row_in(tx, run_id)? else {
        return Ok(());
    };
    if loaded.run.status == BotRunStatus::AwaitingPlan {
        let _ = request_run_cancel_in(
            tx,
            run_id,
            BotReasonCode::BotDisabledCancelled,
            false,
            now_ms,
        )?;
        return Ok(());
    }

    let reason_text = enum_text(&BotReasonCode::BotDisabledCancelled)?;
    let cancelled = tx.execute(
        "UPDATE bot_steps
         SET status = 'cancelled',
             reason_code = ?2,
             cancel_requested_at = COALESCE(cancel_requested_at, ?3),
             finished_at = COALESCE(finished_at, ?3),
             updated_at = max(updated_at, ?3)
         WHERE run_id = ?1 AND status = 'reserved' AND launch_claimed = 0",
        params![run_id, reason_text, now_ms],
    )?;

    if cancelled == 0 {
        return Ok(());
    }

    let steps: Vec<BotStep> = load_steps_for_run_in(tx, run_id)?
        .into_iter()
        .map(|s| s.step)
        .collect();
    let any_active = steps.iter().any(|step| step.status.is_active());
    let next_rev = loaded.run.revision + 1;

    if any_active {
        tx.execute(
            "UPDATE bot_runs
             SET revision = ?2,
                 updated_at = max(updated_at, ?3)
             WHERE id = ?1",
            params![run_id, i64::try_from(next_rev).unwrap_or(i64::MAX), now_ms],
        )?;
        return Ok(());
    }

    let any_worker_completed = steps
        .iter()
        .any(|step| step.kind == BotStepKind::Worker && step.status == BotStepStatus::Completed);
    let (next_status, outcome, headline) = if any_worker_completed {
        (
            BotRunStatus::Partial,
            BotExecutionOutcome::Partial,
            "Partially completed before Bot was disabled",
        )
    } else {
        (
            BotRunStatus::Cancelled,
            BotExecutionOutcome::Cancelled,
            "Cancelled because Bot was disabled",
        )
    };
    let result = synthesize_result_from_steps(outcome, headline, &steps, now_ms);
    let result_json = serde_json::to_string(&result)?;
    let status_text = enum_text(&next_status)?;
    tx.execute(
        "UPDATE bot_runs
         SET status = ?2,
             reason_code = ?3,
             cancel_requested_at = COALESCE(cancel_requested_at, ?4),
             cancel_reason_code = COALESCE(cancel_reason_code, ?3),
             result_json = ?5,
             revision = ?6,
             updated_at = max(updated_at, ?4)
         WHERE id = ?1",
        params![
            run_id,
            status_text,
            reason_text,
            now_ms,
            result_json,
            i64::try_from(next_rev).unwrap_or(i64::MAX),
        ],
    )?;
    append_audit_in(
        tx,
        &loaded.run.bot_id,
        Some(run_id),
        None,
        BotAuditAction::RunCancelled,
        Some(next_rev),
        Some(BotReasonCode::BotDisabledCancelled),
        now_ms,
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn block_reserved_step_in(
    tx: &Connection,
    step_id: &str,
    bot_id: &str,
    run_id: &str,
    status: BotStepStatus,
    reason: BotReasonCode,
    audit_action: BotAuditAction,
    error: Option<&str>,
    billing_day: &str,
    now_ms: i64,
) -> Result<BotStep> {
    let status_text = enum_text(&status)?;
    let reason_text = enum_text(&reason)?;
    tx.execute(
        "UPDATE bot_steps
         SET status = ?2,
             reason_code = ?3,
             error = COALESCE(?4, error),
             billing_day = ?5,
             launch_claimed = 0,
             finished_at = COALESCE(finished_at, ?6),
             updated_at = max(updated_at, ?6)
         WHERE id = ?1 AND launch_claimed = 0 AND status = 'reserved'",
        params![
            step_id,
            status_text,
            reason_text,
            error,
            billing_day,
            now_ms
        ],
    )?;
    append_audit_in(
        tx,
        bot_id,
        Some(run_id),
        Some(step_id),
        audit_action,
        None,
        Some(reason),
        now_ms,
    )?;
    Ok(load_step_row_in(tx, step_id)?
        .ok_or_else(|| StoreError::NotFound {
            entity: "bot_step",
            id: step_id.to_owned(),
        })?
        .step)
}

fn request_run_cancel_in(
    tx: &Connection,
    run_id: &str,
    reason: BotReasonCode,
    from_stop_all: bool,
    now_ms: i64,
) -> Result<CancelRunOutcome> {
    let loaded_run = load_run_row_in(tx, run_id)?.ok_or_else(|| StoreError::NotFound {
        entity: "bot_run",
        id: run_id.to_owned(),
    })?;

    if !loaded_run.run.status.occupies_slot() {
        return Ok(CancelRunOutcome {
            run: loaded_run.run,
            cancelled_unstarted_steps: 0,
            stop_targets: Vec::new(),
            already_finished: true,
        });
    }

    let reason_text = enum_text(&reason)?;
    let steps = load_steps_for_run_in(tx, run_id)?;
    let mut cancelled_unstarted_steps = 0u32;
    let mut stop_targets = Vec::new();

    for loaded_step in &steps {
        if !loaded_step.step.status.is_active() {
            continue;
        }
        if !loaded_step.meta.launch_claimed && loaded_step.step.status == BotStepStatus::Reserved {
            // Unstarted step: cancel immediately and release its daily Step reservation.
            tx.execute(
                "UPDATE bot_steps
                 SET status = 'cancelled',
                     reason_code = ?2,
                     cancel_requested_at = COALESCE(cancel_requested_at, ?3),
                     finished_at = COALESCE(finished_at, ?3),
                     updated_at = max(updated_at, ?3)
                 WHERE id = ?1 AND launch_claimed = 0 AND status = 'reserved'",
                params![loaded_step.step.id, reason_text, now_ms],
            )?;
            cancelled_unstarted_steps += 1;
        } else {
            // Launched step: persist cancel intent, DO NOT release reservation, return stop target.
            let next_step_status = if loaded_step.step.status == BotStepStatus::Reconciling {
                BotStepStatus::Reconciling
            } else {
                BotStepStatus::Cancelling
            };
            let next_step_status_text = enum_text(&next_step_status)?;
            tx.execute(
                "UPDATE bot_steps
                 SET status = ?2,
                     waiting_request_id = NULL,
                     reason_code = COALESCE(reason_code, ?3),
                     cancel_requested_at = COALESCE(cancel_requested_at, ?4),
                     updated_at = max(updated_at, ?4)
                 WHERE id = ?1",
                params![
                    loaded_step.step.id,
                    next_step_status_text,
                    reason_text,
                    now_ms,
                ],
            )?;
            stop_targets.push(BotCancelTarget {
                bot_id: loaded_run.run.bot_id.clone(),
                run_id: loaded_run.run.id.clone(),
                step_id: loaded_step.step.id.clone(),
                kind: loaded_step.step.kind,
                ordinal: loaded_step.step.ordinal,
                task_id: loaded_step.step.task_id.clone(),
                turn_id: loaded_step.step.turn_id.clone(),
                previous_status: loaded_step.step.status,
            });
        }
    }

    let next_rev = loaded_run.run.revision + 1;
    let refreshed_steps: Vec<BotStep> = load_steps_for_run_in(tx, run_id)?
        .into_iter()
        .map(|s| s.step)
        .collect();

    if stop_targets.is_empty() {
        // 1. Never allow cancel to bypass a `reconciling` run even if no active step rows remain.
        if loaded_run.run.status == BotRunStatus::Reconciling {
            tx.execute(
                "UPDATE bot_runs
                 SET reason_code = COALESCE(reason_code, ?2),
                     cancel_requested_at = COALESCE(cancel_requested_at, ?3),
                     cancel_reason_code = COALESCE(cancel_reason_code, ?2),
                     revision = ?4,
                     updated_at = max(updated_at, ?3)
                 WHERE id = ?1",
                params![
                    run_id,
                    reason_text,
                    now_ms,
                    i64::try_from(next_rev).unwrap_or(i64::MAX),
                ],
            )?;
            let action = if from_stop_all {
                BotAuditAction::StopAllRequested
            } else {
                BotAuditAction::RunCancelRequested
            };
            append_audit_in(
                tx,
                &loaded_run.run.bot_id,
                Some(run_id),
                None,
                action,
                Some(next_rev),
                Some(reason),
                now_ms,
            )?;
            let run = load_run_row_in(tx, run_id)?
                .ok_or_else(|| StoreError::NotFound {
                    entity: "bot_run",
                    id: run_id.to_owned(),
                })?
                .run;
            return Ok(CancelRunOutcome {
                run,
                cancelled_unstarted_steps,
                stop_targets,
                already_finished: false,
            });
        }

        // 2. All steps were ALREADY terminal before this cancel arrived (only awaiting run
        //    aggregation / draft persistence). Never overwrite completed outcomes with `cancelled`!
        let all_steps_already_terminal = loaded_run.run.status != BotRunStatus::AwaitingPlan
            && cancelled_unstarted_steps == 0
            && !refreshed_steps.is_empty()
            && refreshed_steps.iter().all(|s| s.status.is_terminal());
        if all_steps_already_terminal {
            return Ok(CancelRunOutcome {
                run: loaded_run.run,
                cancelled_unstarted_steps: 0,
                stop_targets: Vec::new(),
                already_finished: true,
            });
        }

        // 3. `awaitingPlan` abandonment OR unstarted remaining steps cancelled just now.
        //    Preserve completed target steps as `Partial` instead of wiping them as `Cancelled`.
        let has_workers = refreshed_steps
            .iter()
            .any(|s| s.kind == BotStepKind::Worker);
        let any_target_completed = loaded_run.run.status != BotRunStatus::AwaitingPlan
            && if has_workers {
                refreshed_steps
                    .iter()
                    .any(|s| s.kind == BotStepKind::Worker && s.status == BotStepStatus::Completed)
            } else {
                refreshed_steps
                    .iter()
                    .any(|s| s.status == BotStepStatus::Completed)
            };

        let (next_status, outcome, headline) = if any_target_completed {
            (
                BotRunStatus::Partial,
                BotExecutionOutcome::Partial,
                "部分完成：剩余未启动步骤已取消",
            )
        } else {
            (
                BotRunStatus::Cancelled,
                BotExecutionOutcome::Cancelled,
                "Run cancelled",
            )
        };
        let next_status_text = enum_text(&next_status)?;
        let result = loaded_run.run.result.clone().unwrap_or_else(|| {
            synthesize_result_from_steps(outcome, headline, &refreshed_steps, now_ms)
        });
        let result_json = serde_json::to_string(&result)?;
        tx.execute(
            "UPDATE bot_runs
             SET status = ?2,
                 reason_code = ?3,
                 cancel_requested_at = COALESCE(cancel_requested_at, ?4),
                 cancel_reason_code = COALESCE(cancel_reason_code, ?3),
                 result_json = ?5,
                 revision = ?6,
                 updated_at = max(updated_at, ?4)
             WHERE id = ?1",
            params![
                run_id,
                next_status_text,
                reason_text,
                now_ms,
                result_json,
                i64::try_from(next_rev).unwrap_or(i64::MAX),
            ],
        )?;
        if from_stop_all {
            append_audit_in(
                tx,
                &loaded_run.run.bot_id,
                Some(run_id),
                None,
                BotAuditAction::StopAllRequested,
                Some(next_rev),
                Some(reason),
                now_ms,
            )?;
        }
        append_audit_in(
            tx,
            &loaded_run.run.bot_id,
            Some(run_id),
            None,
            BotAuditAction::RunCancelled,
            Some(next_rev),
            Some(reason),
            now_ms,
        )?;
    } else {
        let next_run_status = if loaded_run.run.status == BotRunStatus::Reconciling {
            BotRunStatus::Reconciling
        } else {
            BotRunStatus::Cancelling
        };
        let next_run_status_text = enum_text(&next_run_status)?;
        tx.execute(
            "UPDATE bot_runs
             SET status = ?2,
                 reason_code = COALESCE(reason_code, ?3),
                 cancel_requested_at = COALESCE(cancel_requested_at, ?4),
                 cancel_reason_code = COALESCE(cancel_reason_code, ?3),
                 revision = ?5,
                 updated_at = max(updated_at, ?4)
             WHERE id = ?1",
            params![
                run_id,
                next_run_status_text,
                reason_text,
                now_ms,
                i64::try_from(next_rev).unwrap_or(i64::MAX),
            ],
        )?;
        let action = if from_stop_all {
            BotAuditAction::StopAllRequested
        } else {
            BotAuditAction::RunCancelRequested
        };
        append_audit_in(
            tx,
            &loaded_run.run.bot_id,
            Some(run_id),
            None,
            action,
            Some(next_rev),
            Some(reason),
            now_ms,
        )?;
    }

    let run = load_run_row_in(tx, run_id)?
        .ok_or_else(|| StoreError::NotFound {
            entity: "bot_run",
            id: run_id.to_owned(),
        })?
        .run;
    Ok(CancelRunOutcome {
        run,
        cancelled_unstarted_steps,
        stop_targets,
        already_finished: false,
    })
}

fn has_active_run_in(tx: &Connection, bot_id: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM bot_runs
            WHERE bot_id = ?1
              AND status IN ('planning', 'awaitingPlan', 'executing', 'cancelling', 'reconciling')
        )",
        [bot_id],
        |row| row.get(0),
    )?)
}

fn load_summary_runs_for_bot_in(tx: &Connection, bot_id: &str) -> Result<Vec<BotRun>> {
    // Load active runs, unaccepted review runs, and the single most recent run (deduplicated)
    // so list_bot_summaries stays lightweight even with thousands of historical runs.
    let sql = format!(
        "SELECT {RUN_COLUMNS} FROM bot_runs
         WHERE bot_id = ?1
           AND (
               status IN ('planning', 'awaitingPlan', 'executing', 'cancelling', 'reconciling')
               OR (status = 'review' AND accepted_at IS NULL)
               OR id = (
                   SELECT id FROM bot_runs
                   WHERE bot_id = ?1
                   ORDER BY created_at DESC, id DESC
                   LIMIT 1
               )
           )
         ORDER BY created_at DESC, id DESC"
    );
    let mut runs: Vec<BotRun> = {
        let mut stmt = tx.prepare(&sql)?;
        let rows = stmt.query_map([bot_id], map_run_row_without_steps)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(|loaded| loaded.run)
            .collect()
    };
    for run in &mut runs {
        run.steps = load_steps_for_run_in(tx, &run.id)?
            .into_iter()
            .map(|s| s.step)
            .collect();
        sync_result_task_missing(run);
    }
    Ok(runs)
}
