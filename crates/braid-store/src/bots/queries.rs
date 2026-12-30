//! Internal SQLite row mapping, summary/quota queries, and audit helpers for [`crate::Bots`].

use std::collections::HashMap;

use braid_protocol::{
    BotAuditAction, BotAuditEntry, BotDailyQuotaUsage, BotExecutionOutcome, BotPendingAction,
    BotPendingKind, BotProfile, BotReasonCode, BotResult, BotResultItem, BotRun, BotRunStatus,
    BotRunSummary, BotStep, BotStepKind, BotStepStatus, BotSummary, BotUsageCompleteness,
    BotUsageSummary, BotVerificationStatus, DiffStats,
};
use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::{
    Result, StoreError, enum_column, enum_text, json_column, optional_enum_column,
    optional_json_column,
};

use super::clock::{generate_ulid_at, next_utc_midnight_ms, utc_day_from_ms};
use super::types::{BotStepRuntimeMeta, StoredBotConfig};

pub(super) const MAX_SAFE_SEQ: u64 = 9_007_199_254_740_991;

pub(super) const BOT_SELECT_SQL: &str = "
SELECT
    b.id, b.revision, b.name, b.workspace_id, b.workspace_name, b.ssh_host_id,
    b.workspace_missing, b.config_json, b.enabled, b.archived, b.memory_revision,
    b.created_at, b.updated_at,
    w.id AS live_workspace_id,
    w.name AS live_workspace_name,
    w.is_git AS live_workspace_is_git,
    w.ssh_host_id AS live_workspace_ssh_host_id
FROM bots b
LEFT JOIN workspaces w ON w.id = b.workspace_id
";

pub(super) const RUN_COLUMNS: &str = "
    id, bot_id, request_id, request_fingerprint, revision, mode, goal,
    profile_revision, memory_revision, workspace_id, base_commit, base_branch,
    status, reason_code, error, frozen_config_json, plan_json, confirmed_digest,
    raw_plan_output, result_json, cancel_requested_at, cancel_reason_code,
    accepted_at, created_at, updated_at
";

pub(super) const STEP_COLUMNS: &str = "
    id, run_id, bot_id, kind, ordinal, plan_item_id, title, target_json,
    task_id, turn_id, after_seq, status, stop_reason, reason_code,
    waiting_request_id, usage_json, usage_known, usage_settled, settled_tokens,
    summary, error, task_missing, worktree_path, worktree_branch, diff_json,
    billing_day, launch_claimed, launch_claimed_at, cancel_requested_at,
    started_at, finished_at, created_at, updated_at
";

pub(super) struct LiveWorkspaceInfo {
    pub is_git: bool,
    pub ssh_host_id: Option<String>,
}

pub(super) struct LoadedBotRow {
    pub profile: BotProfile,
    pub live_workspace: Option<LiveWorkspaceInfo>,
}

pub(super) struct LoadedRunRow {
    pub run: BotRun,
    pub confirmed_digest: Option<String>,
    pub cancel_requested_at: Option<i64>,
    pub cancel_reason_code: Option<BotReasonCode>,
}

pub(super) struct LoadedStepRow {
    pub step: BotStep,
    pub meta: BotStepRuntimeMeta,
}

pub(super) struct DailyQuotaRaw {
    pub usage: BotDailyQuotaUsage,
    pub unmeasured_steps: u32,
}

pub(super) fn bot_conflict(reason: BotReasonCode, message: impl Into<String>) -> StoreError {
    StoreError::BotConflict {
        reason,
        message: message.into(),
    }
}

pub(super) fn map_bot_sqlite_error(err: rusqlite::Error) -> StoreError {
    if let rusqlite::Error::SqliteFailure(sqlite_err, Some(ref msg)) = err
        && sqlite_err.code == rusqlite::ErrorCode::ConstraintViolation
    {
        if msg.contains("bot_runs.bot_id, bot_runs.request_id") {
            return bot_conflict(
                BotReasonCode::IdempotencyConflict,
                "request_id already exists for this Bot",
            );
        }
        if msg.contains("bot_runs.bot_id") || msg.contains("idx_bot_runs_active_slot") {
            return bot_conflict(
                BotReasonCode::ActiveRunExists,
                "Bot already has an active slot-occupying run",
            );
        }
        if msg.contains("bot_steps.run_id, bot_steps.plan_item_id")
            || msg.contains("idx_bot_steps_run_plan_item")
        {
            return bot_conflict(
                BotReasonCode::PlanDuplicateItemId,
                "plan item ID is already reserved for this run",
            );
        }
        if msg.contains("bot_steps.task_id") || msg.contains("idx_bot_steps_task_id") {
            return bot_conflict(
                BotReasonCode::IdempotencyConflict,
                "pre-allocated task_id is already bound to another Bot step",
            );
        }
        if msg.contains("bot_steps.run_id, bot_steps.ordinal") {
            return bot_conflict(
                BotReasonCode::InvalidStateTransition,
                "step ordinal is already occupied for this run",
            );
        }
    }
    StoreError::Sqlite(err)
}

pub(super) fn i64_to_u64(row: &Row<'_>, column: &str) -> rusqlite::Result<u64> {
    let val: i64 = row.get(column)?;
    let idx = row.as_ref().column_index(column)?;
    u64::try_from(val).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(idx, val))
}

pub(super) fn i64_to_u32(row: &Row<'_>, column: &str) -> rusqlite::Result<u32> {
    let val: i64 = row.get(column)?;
    let idx = row.as_ref().column_index(column)?;
    u32::try_from(val).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(idx, val))
}

pub(super) fn optional_i64_to_u64(row: &Row<'_>, column: &str) -> rusqlite::Result<Option<u64>> {
    let val: Option<i64> = row.get(column)?;
    let idx = row.as_ref().column_index(column)?;
    val.map(|v| u64::try_from(v).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(idx, v)))
        .transpose()
}

pub(super) fn map_bot_row(row: &Row<'_>) -> rusqlite::Result<LoadedBotRow> {
    let config: StoredBotConfig = json_column(row, "config_json")?;
    let stored_missing: bool = row.get("workspace_missing")?;
    let live_ws_id: Option<String> = row.get("live_workspace_id")?;
    let live_ws_name: Option<String> = row.get("live_workspace_name")?;
    let live_ws_is_git: Option<bool> = row.get("live_workspace_is_git")?;
    let live_ws_ssh_host_id: Option<String> = row.get("live_workspace_ssh_host_id")?;
    let stored_ws_name: Option<String> = row.get("workspace_name")?;

    let workspace_missing = stored_missing || live_ws_id.is_none();
    let workspace_name = live_ws_name.or(stored_ws_name);
    let live_workspace = live_ws_id.map(|_| LiveWorkspaceInfo {
        is_git: live_ws_is_git.unwrap_or(false),
        ssh_host_id: live_ws_ssh_host_id,
    });

    let profile = BotProfile {
        id: row.get("id")?,
        revision: i64_to_u64(row, "revision")?,
        name: row.get("name")?,
        avatar: config.avatar,
        purpose: config.purpose,
        rules: config.rules,
        workspace_id: row.get("workspace_id")?,
        workspace_name,
        ssh_host_id: row.get("ssh_host_id")?,
        workspace_missing,
        coordinator: config.coordinator,
        workers: config.workers,
        limits: config.limits,
        enabled: row.get("enabled")?,
        archived: row.get("archived")?,
        memory_revision: row.get("memory_revision")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    };
    Ok(LoadedBotRow {
        profile,
        live_workspace,
    })
}

pub(super) fn load_bot_row_in(db: &Connection, bot_id: &str) -> Result<Option<LoadedBotRow>> {
    let sql = format!("{BOT_SELECT_SQL} WHERE b.id = ?1");
    Ok(db.query_row(&sql, [bot_id], map_bot_row).optional()?)
}

pub(super) fn map_step_row(row: &Row<'_>) -> rusqlite::Result<LoadedStepRow> {
    let step_id: String = row.get("id")?;
    let run_id: String = row.get("run_id")?;
    let bot_id: String = row.get("bot_id")?;
    let step = BotStep {
        id: step_id.clone(),
        run_id: run_id.clone(),
        kind: enum_column(row, "kind")?,
        ordinal: i64_to_u32(row, "ordinal")?,
        plan_item_id: row.get("plan_item_id")?,
        title: row.get("title")?,
        target: json_column(row, "target_json")?,
        task_id: row.get("task_id")?,
        turn_id: row.get("turn_id")?,
        after_seq: i64_to_u64(row, "after_seq")?,
        status: enum_column(row, "status")?,
        stop_reason: optional_enum_column(row, "stop_reason")?,
        reason_code: optional_enum_column(row, "reason_code")?,
        waiting_request_id: row.get("waiting_request_id")?,
        usage: optional_json_column(row, "usage_json")?,
        usage_known: row.get("usage_known")?,
        summary: row.get("summary")?,
        error: row.get("error")?,
        task_missing: row.get("task_missing")?,
        worktree_path: row.get("worktree_path")?,
        worktree_branch: row.get("worktree_branch")?,
        diff_stats: optional_json_column(row, "diff_json")?,
        billing_day: row.get("billing_day")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
    };
    let meta = BotStepRuntimeMeta {
        step_id,
        run_id,
        bot_id,
        launch_claimed: row.get("launch_claimed")?,
        launch_claimed_at: row.get("launch_claimed_at")?,
        cancel_requested_at: row.get("cancel_requested_at")?,
        usage_settled: row.get("usage_settled")?,
        settled_tokens: i64_to_u64(row, "settled_tokens")?,
    };
    Ok(LoadedStepRow { step, meta })
}

pub(super) fn load_step_row_in(db: &Connection, step_id: &str) -> Result<Option<LoadedStepRow>> {
    let sql = format!("SELECT {STEP_COLUMNS} FROM bot_steps WHERE id = ?1");
    Ok(db.query_row(&sql, [step_id], map_step_row).optional()?)
}

pub(super) fn load_steps_for_run_in(db: &Connection, run_id: &str) -> Result<Vec<LoadedStepRow>> {
    let sql =
        format!("SELECT {STEP_COLUMNS} FROM bot_steps WHERE run_id = ?1 ORDER BY ordinal ASC");
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map([run_id], map_step_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(super) fn map_run_row_without_steps(row: &Row<'_>) -> rusqlite::Result<LoadedRunRow> {
    let run = BotRun {
        id: row.get("id")?,
        bot_id: row.get("bot_id")?,
        request_id: row.get("request_id")?,
        revision: i64_to_u64(row, "revision")?,
        mode: enum_column(row, "mode")?,
        goal: row.get("goal")?,
        profile_revision: i64_to_u64(row, "profile_revision")?,
        memory_revision: row.get("memory_revision")?,
        workspace_id: row.get("workspace_id")?,
        base_commit: row.get("base_commit")?,
        base_branch: row.get("base_branch")?,
        status: enum_column(row, "status")?,
        reason_code: optional_enum_column(row, "reason_code")?,
        error: row.get("error")?,
        plan: optional_json_column(row, "plan_json")?,
        raw_plan_output: row.get("raw_plan_output")?,
        steps: Vec::new(),
        result: optional_json_column(row, "result_json")?,
        accepted_at: row.get("accepted_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    };
    Ok(LoadedRunRow {
        run,
        confirmed_digest: row.get("confirmed_digest")?,
        cancel_requested_at: row.get("cancel_requested_at")?,
        cancel_reason_code: optional_enum_column(row, "cancel_reason_code")?,
    })
}

pub(super) fn sync_result_task_missing(run: &mut BotRun) {
    let Some(result) = run.result.as_mut() else {
        return;
    };
    let missing_by_step: HashMap<&str, bool> = run
        .steps
        .iter()
        .map(|step| (step.id.as_str(), step.task_missing))
        .collect();
    for item in &mut result.items {
        if let Some(&missing) = missing_by_step.get(item.step_id.as_str()) {
            item.task_missing = item.task_missing || missing;
        }
    }
}

pub(super) fn load_run_row_in(db: &Connection, run_id: &str) -> Result<Option<LoadedRunRow>> {
    let sql = format!("SELECT {RUN_COLUMNS} FROM bot_runs WHERE id = ?1");
    let Some(mut loaded) = db
        .query_row(&sql, [run_id], map_run_row_without_steps)
        .optional()?
    else {
        return Ok(None);
    };
    loaded.run.steps = load_steps_for_run_in(db, run_id)?
        .into_iter()
        .map(|s| s.step)
        .collect();
    sync_result_task_missing(&mut loaded.run);
    Ok(Some(loaded))
}

pub(super) fn compute_daily_quota_in(
    db: &Connection,
    bot_id: &str,
    steps_limit: u32,
    tokens_limit: Option<u64>,
    now_ms: i64,
) -> Result<DailyQuotaRaw> {
    let utc_day = utc_day_from_ms(now_ms);
    let resets_at = next_utc_midnight_ms(now_ms);
    compute_daily_quota_for_day_in(db, bot_id, steps_limit, tokens_limit, &utc_day, resets_at)
}

pub(super) fn compute_daily_quota_for_day_in(
    db: &Connection,
    bot_id: &str,
    steps_limit: u32,
    tokens_limit: Option<u64>,
    utc_day: &str,
    resets_at: i64,
) -> Result<DailyQuotaRaw> {
    let (steps_used, tokens_used, measured_steps, unmeasured_steps): (u32, u64, u32, u32) = db
        .query_row(
            "SELECT
                COALESCE(SUM(CASE
                    WHEN launch_claimed = 1
                      OR started_at IS NOT NULL
                      OR status IN (
                          'reserved', 'preparing', 'running',
                          'waitingApproval', 'waitingQuestion',
                          'cancelling', 'reconciling'
                      )
                    THEN 1 ELSE 0 END), 0) AS steps_used,
                COALESCE(SUM(CASE
                    WHEN usage_settled = 1 AND usage_known = 1
                    THEN settled_tokens ELSE 0 END), 0) AS tokens_used,
                COALESCE(SUM(CASE
                    WHEN usage_settled = 1 AND usage_known = 1
                    THEN 1 ELSE 0 END), 0) AS measured_steps,
                COALESCE(SUM(CASE
                    WHEN usage_settled = 1 AND usage_known = 0
                    THEN 1 ELSE 0 END), 0) AS unmeasured_steps
             FROM bot_steps
             WHERE bot_id = ?1 AND billing_day = ?2",
            params![bot_id, utc_day],
            |row| {
                Ok((
                    i64_to_u32(row, "steps_used")?,
                    i64_to_u64(row, "tokens_used")?,
                    i64_to_u32(row, "measured_steps")?,
                    i64_to_u32(row, "unmeasured_steps")?,
                ))
            },
        )?;

    let token_completeness = if unmeasured_steps == 0 {
        BotUsageCompleteness::Complete
    } else if measured_steps > 0 {
        BotUsageCompleteness::Partial
    } else {
        BotUsageCompleteness::Unknown
    };

    Ok(DailyQuotaRaw {
        usage: BotDailyQuotaUsage {
            utc_day: utc_day.to_owned(),
            resets_at,
            steps_used,
            steps_limit,
            tokens_used,
            tokens_limit,
            token_completeness,
        },
        unmeasured_steps,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn append_audit_in(
    db: &Connection,
    bot_id: &str,
    run_id: Option<&str>,
    step_id: Option<&str>,
    action: BotAuditAction,
    revision: Option<u64>,
    reason_code: Option<BotReasonCode>,
    now_ms: i64,
) -> Result<BotAuditEntry> {
    let id = generate_ulid_at(now_ms);
    let action_text = enum_text(&action)?;
    let reason_text = reason_code.as_ref().map(enum_text).transpose()?;
    let rev_i64 = revision.map(i64::try_from).transpose().map_err(|_| {
        StoreError::InvalidInput("audit revision exceeds SQLite signed integer range".into())
    })?;
    db.execute(
        "INSERT INTO bot_audit (id, bot_id, run_id, step_id, action, revision, reason_code, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            id,
            bot_id,
            run_id,
            step_id,
            action_text,
            rev_i64,
            reason_text,
            now_ms,
        ],
    )?;
    Ok(BotAuditEntry {
        id,
        bot_id: bot_id.to_owned(),
        run_id: run_id.map(str::to_owned),
        step_id: step_id.map(str::to_owned),
        action,
        revision,
        reason_code,
        created_at: now_ms,
    })
}

pub(super) fn map_audit_row(row: &Row<'_>) -> rusqlite::Result<BotAuditEntry> {
    Ok(BotAuditEntry {
        id: row.get("id")?,
        bot_id: row.get("bot_id")?,
        run_id: row.get("run_id")?,
        step_id: row.get("step_id")?,
        action: enum_column(row, "action")?,
        revision: optional_i64_to_u64(row, "revision")?,
        reason_code: optional_enum_column(row, "reason_code")?,
        created_at: row.get("created_at")?,
    })
}

pub(super) fn truncate_goal_preview(goal: &str) -> String {
    let compact: String = goal.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = compact.chars();
    let preview: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        let shortened: String = preview.chars().take(77).collect();
        format!("{shortened}...")
    } else {
        preview
    }
}

pub(super) fn collect_pending_actions_for_run(run: &BotRun) -> Vec<BotPendingAction> {
    let mut actions = Vec::new();
    for step in &run.steps {
        match step.status {
            BotStepStatus::WaitingApproval => actions.push(BotPendingAction {
                kind: BotPendingKind::Approval,
                bot_id: run.bot_id.clone(),
                run_id: run.id.clone(),
                step_id: Some(step.id.clone()),
                task_id: step.task_id.clone(),
                turn_id: step.turn_id.clone(),
                request_id: step.waiting_request_id.clone(),
                created_at: step.started_at.unwrap_or(run.updated_at),
            }),
            BotStepStatus::WaitingQuestion => actions.push(BotPendingAction {
                kind: BotPendingKind::Question,
                bot_id: run.bot_id.clone(),
                run_id: run.id.clone(),
                step_id: Some(step.id.clone()),
                task_id: step.task_id.clone(),
                turn_id: step.turn_id.clone(),
                request_id: step.waiting_request_id.clone(),
                created_at: step.started_at.unwrap_or(run.updated_at),
            }),
            BotStepStatus::Reconciling => actions.push(BotPendingAction {
                kind: BotPendingKind::Reconcile,
                bot_id: run.bot_id.clone(),
                run_id: run.id.clone(),
                step_id: Some(step.id.clone()),
                task_id: step.task_id.clone(),
                turn_id: step.turn_id.clone(),
                request_id: None,
                created_at: run.updated_at,
            }),
            _ => {}
        }
    }

    match run.status {
        BotRunStatus::AwaitingPlan => actions.push(BotPendingAction {
            kind: BotPendingKind::PlanConfirm,
            bot_id: run.bot_id.clone(),
            run_id: run.id.clone(),
            step_id: None,
            task_id: None,
            turn_id: None,
            request_id: None,
            created_at: run.updated_at,
        }),
        BotRunStatus::Reconciling if actions.is_empty() => actions.push(BotPendingAction {
            kind: BotPendingKind::Reconcile,
            bot_id: run.bot_id.clone(),
            run_id: run.id.clone(),
            step_id: None,
            task_id: None,
            turn_id: None,
            request_id: None,
            created_at: run.updated_at,
        }),
        BotRunStatus::Review if run.accepted_at.is_none() => actions.push(BotPendingAction {
            kind: BotPendingKind::ReviewAccept,
            bot_id: run.bot_id.clone(),
            run_id: run.id.clone(),
            step_id: None,
            task_id: None,
            turn_id: None,
            request_id: None,
            created_at: run.updated_at,
        }),
        _ => {}
    }
    actions
}

pub(super) fn build_run_summary(run: &BotRun) -> BotRunSummary {
    let actions = collect_pending_actions_for_run(run);
    let task_ids: Vec<String> = run
        .steps
        .iter()
        .filter_map(|step| step.task_id.clone())
        .collect();
    let active_task_ids: Vec<String> = run
        .steps
        .iter()
        .filter(|step| step.status.is_active())
        .filter_map(|step| step.task_id.clone())
        .collect();
    let completed_step_count = run
        .steps
        .iter()
        .filter(|step| step.status == BotStepStatus::Completed)
        .count() as u32;

    BotRunSummary {
        id: run.id.clone(),
        bot_id: run.bot_id.clone(),
        request_id: run.request_id.clone(),
        revision: run.revision,
        mode: run.mode,
        goal_preview: truncate_goal_preview(&run.goal),
        status: run.status,
        outcome: run.result.as_ref().map(|res| res.outcome),
        reason_code: run.reason_code,
        step_count: run.steps.len() as u32,
        completed_step_count,
        pending_count: actions.len() as u32,
        pending_kind: actions.first().map(|a| a.kind),
        task_ids,
        active_task_ids,
        verification_status: run
            .result
            .as_ref()
            .map_or(BotVerificationStatus::Unverified, |r| r.verification_status),
        accepted_at: run.accepted_at,
        created_at: run.created_at,
        updated_at: run.updated_at,
    }
}

pub(super) fn build_bot_summary(
    bot: &BotProfile,
    runs: &[BotRun],
    daily_usage: BotDailyQuotaUsage,
) -> BotSummary {
    let active_run = runs.iter().find(|run| run.status.occupies_slot());
    let current_run = active_run.or_else(|| runs.first());

    let mut pending_actions = Vec::new();
    for run in runs {
        if run.status.occupies_slot() || run.status == BotRunStatus::Review {
            pending_actions.extend(collect_pending_actions_for_run(run));
        }
    }

    let active_task_ids: Vec<String> = active_run
        .map(|run| {
            run.steps
                .iter()
                .filter(|step| step.status.is_active())
                .filter_map(|step| step.task_id.clone())
                .collect()
        })
        .unwrap_or_default();

    BotSummary {
        id: bot.id.clone(),
        revision: bot.revision,
        name: bot.name.clone(),
        avatar: bot.avatar,
        purpose: bot.purpose.clone(),
        workspace_id: bot.workspace_id.clone(),
        workspace_name: bot.workspace_name.clone(),
        ssh_host_id: bot.ssh_host_id.clone(),
        workspace_missing: bot.workspace_missing,
        coordinator_provider: bot.coordinator.provider.clone(),
        worker_count: bot.workers.len() as u32,
        enabled: bot.enabled,
        archived: bot.archived,
        memory_revision: bot.memory_revision.clone(),
        current_run: current_run.map(build_run_summary),
        pending_kind: pending_actions.first().map(|a| a.kind),
        pending_count: pending_actions.len() as u32,
        pending_actions,
        active_task_ids,
        daily_usage,
        created_at: bot.created_at,
        updated_at: bot.updated_at,
    }
}

pub(super) fn synthesize_result_from_steps(
    outcome: BotExecutionOutcome,
    headline: impl Into<String>,
    steps: &[BotStep],
    now_ms: i64,
) -> BotResult {
    let report_steps: Vec<&BotStep> = if steps.iter().any(|s| s.kind == BotStepKind::Worker) {
        steps
            .iter()
            .filter(|s| s.kind == BotStepKind::Worker)
            .collect()
    } else {
        steps.iter().collect()
    };

    let items: Vec<BotResultItem> = report_steps
        .iter()
        .map(|step| BotResultItem {
            step_id: step.id.clone(),
            kind: step.kind,
            ordinal: step.ordinal,
            title: step.title.clone(),
            target: step.target.clone(),
            status: step.status,
            stop_reason: step.stop_reason.clone(),
            reason_code: step.reason_code,
            task_id: step.task_id.clone(),
            task_missing: step.task_missing,
            worktree_path: step.worktree_path.clone(),
            diff_stats: step.diff_stats.clone(),
            usage: step.usage.clone(),
            usage_known: step.usage_known,
            summary: step.summary.clone(),
            error: step.error.clone(),
            verification_status: BotVerificationStatus::Unverified,
            verification_note: None,
        })
        .collect();

    let mut diff_stats = DiffStats {
        files: 0,
        additions: 0,
        deletions: 0,
    };
    for step in &report_steps {
        if let Some(d) = &step.diff_stats {
            diff_stats.files = diff_stats.files.saturating_add(d.files);
            diff_stats.additions = diff_stats.additions.saturating_add(d.additions);
            diff_stats.deletions = diff_stats.deletions.saturating_add(d.deletions);
        }
    }

    let mut input_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut measured_steps = 0u32;
    let mut unmeasured_steps = 0u32;
    for step in steps {
        let executed = matches!(
            step.status,
            BotStepStatus::Completed
                | BotStepStatus::Incomplete
                | BotStepStatus::Failed
                | BotStepStatus::Interrupted
        ) || (step.status == BotStepStatus::Cancelled && step.started_at.is_some());
        if !executed {
            continue;
        }
        if step.usage_known
            && let Some(usage) = &step.usage
        {
            input_tokens = input_tokens.saturating_add(usage.input);
            output_tokens = output_tokens.saturating_add(usage.output);
            measured_steps += 1;
        } else {
            unmeasured_steps += 1;
        }
    }

    let completeness = if measured_steps > 0 && unmeasured_steps == 0 {
        BotUsageCompleteness::Complete
    } else if measured_steps > 0 && unmeasured_steps > 0 {
        BotUsageCompleteness::Partial
    } else {
        BotUsageCompleteness::Unknown
    };

    BotResult {
        outcome,
        headline: Some(headline.into()),
        items,
        usage: BotUsageSummary {
            input_tokens,
            output_tokens,
            total_tokens: input_tokens.saturating_add(output_tokens),
            completeness,
            measured_steps,
            unmeasured_steps,
        },
        verification_status: BotVerificationStatus::Unverified,
        has_verification_evidence: false,
        verification_note: None,
        diff_stats,
        generated_at: now_ms,
    }
}
