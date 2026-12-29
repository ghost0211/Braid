//! Deterministic [`BotResult`] aggregation and final [`BotRunStatus`] classification from
//! persisted [`BotStep`] rows.
//!
//! Guarantees:
//! - Never triggers a second model call for result aggregation.
//! - Strictly separates execution outcome from explicit user acceptance (`accepted_at`).
//! - Never marks `verification_status` as `Passed` or sets `has_verification_evidence = true`
//!   without an actual verification script execution under Braid control.
//! - Preserves exact usage completeness (`Complete` / `Partial` / `Unknown`) without fabricating
//!   zero token counts for executed steps whose usage was not reported.

use braid_protocol::{
    BotExecutionOutcome, BotReasonCode, BotResult, BotResultItem, BotRun, BotRunStatus, BotStep,
    BotStepKind, BotStepStatus, BotUsageCompleteness, BotUsageSummary, BotVerificationStatus,
    DiffStats,
};

use crate::bot_context::{
    BOT_REDACTED_SECRET_PLACEHOLDER, sanitize_optional_secret_text, sanitize_secret_text,
    scan_for_secrets, truncate_error_text,
};

/// Redacts a step summary if it contains any recognized credential pattern.
pub fn sanitize_summary_text(summary: Option<&str>) -> Option<String> {
    sanitize_optional_secret_text(summary)
}

/// Redacts an error message if it contains any recognized credential pattern.
pub fn sanitize_error_text(error: Option<&str>) -> Option<String> {
    sanitize_optional_secret_text(error)
}

fn redact_optional_field(field: &mut Option<String>) {
    if let Some(text) = field.as_deref()
        && !scan_for_secrets(text).is_empty()
    {
        *field = Some(BOT_REDACTED_SECRET_PLACEHOLDER.to_owned());
    }
}

/// Redacts any recognized secret patterns from all `BotRun` text fields before returning over IPC.
///
/// Acts as a defense-in-depth boundary so even legacy persisted rows containing secret fragments
/// are never returned verbatim to callers or frontend views.
pub fn redact_bot_run_secrets(mut run: BotRun) -> BotRun {
    redact_optional_field(&mut run.error);
    if let Some(raw_plan) = run.raw_plan_output.as_deref()
        && !scan_for_secrets(raw_plan).is_empty()
    {
        run.raw_plan_output = None;
    }
    for step in &mut run.steps {
        redact_optional_field(&mut step.summary);
        redact_optional_field(&mut step.error);
    }
    if let Some(result) = run.result.as_mut() {
        redact_optional_field(&mut result.headline);
        redact_optional_field(&mut result.verification_note);
        for item in &mut result.items {
            redact_optional_field(&mut item.summary);
            redact_optional_field(&mut item.error);
            redact_optional_field(&mut item.verification_note);
        }
    }
    run
}

/// Deterministic decision produced from a Run's settled steps.
#[derive(Debug, Clone)]
pub enum RunSettlementDecision {
    /// At least one step requires reconciliation; the Bot's active slot remains held.
    Reconciling {
        step_ids: Vec<String>,
        reason_code: BotReasonCode,
        error: String,
    },
    /// All steps are settled and the Run can transition to a slot-releasing status.
    Finalize {
        status: BotRunStatus,
        reason_code: Option<BotReasonCode>,
        error: Option<String>,
        result: BotResult,
    },
    /// Run should transition via `mark_run_interrupted` (zero completed steps, at least one interrupted).
    Interrupted {
        reason_code: BotReasonCode,
        error: String,
        result: BotResult,
    },
}

/// Classifies a Run's final state and aggregates its [`BotResult`] purely from persisted steps.
///
/// Classification priority for target steps (worker steps when any exist; otherwise coordinator step):
/// 1. Any step `Reconciling` → `Reconciling` (keeps active slot).
/// 2. All target steps `Completed` → `Review` (`Succeeded`).
/// 3. At least one target step `Completed` and at least one non-completed → `Partial` (`Partial`).
/// 4. All target steps `Cancelled` → `Cancelled` (`Cancelled`).
/// 5. Zero `Completed` and at least one `Interrupted` → `Interrupted` (`Interrupted`).
/// 6. Remaining (zero `Completed`, e.g. `Failed` / `Incomplete` / `Blocked`) → `Failed` (`Failed`).
pub fn classify_and_aggregate_run(run: &BotRun, now_ms: i64) -> RunSettlementDecision {
    let target_steps = select_report_steps(&run.steps);

    let reconciling_steps: Vec<&BotStep> = run
        .steps
        .iter()
        .filter(|s| s.status == BotStepStatus::Reconciling)
        .collect();
    if !reconciling_steps.is_empty() {
        let first = reconciling_steps[0];
        return RunSettlementDecision::Reconciling {
            step_ids: reconciling_steps.iter().map(|s| s.id.clone()).collect(),
            reason_code: first
                .reason_code
                .unwrap_or(BotReasonCode::ReconciliationPending),
            error: sanitize_error_text(first.error.as_deref())
                .map(|err| truncate_error_text(&err))
                .unwrap_or_else(|| truncate_error_text("存在待核实的托管步骤，请先人工确认。")),
        };
    }

    if target_steps.is_empty() {
        let reason = run.reason_code.unwrap_or(BotReasonCode::TurnError);
        let error = sanitize_error_text(run.error.as_deref())
            .map(|err| truncate_error_text(&err))
            .unwrap_or_else(|| truncate_error_text("本次委托未产生可汇总的执行步骤。"));
        let result = build_bot_result(
            BotExecutionOutcome::Failed,
            "执行失败：未产生可汇总的步骤",
            &run.steps,
            &target_steps,
            now_ms,
            None,
        );
        return RunSettlementDecision::Finalize {
            status: BotRunStatus::Failed,
            reason_code: Some(reason),
            error: Some(error),
            result,
        };
    }

    let total = target_steps.len();
    let completed = target_steps
        .iter()
        .filter(|s| s.status == BotStepStatus::Completed)
        .count();
    let all_cancelled = target_steps
        .iter()
        .all(|s| s.status == BotStepStatus::Cancelled);
    let any_interrupted = target_steps
        .iter()
        .any(|s| s.status == BotStepStatus::Interrupted);

    let has_workers = run.steps.iter().any(|s| s.kind == BotStepKind::Worker);

    if completed == total {
        let headline = if has_workers {
            format!("全部 {total} 项子任务执行完成（未运行验收脚本，等待审阅）")
        } else {
            "直接答复已完成（未运行验收脚本，等待审阅）".to_owned()
        };
        let note = if has_workers {
            "未执行项目验收脚本，请人工核对各子任务会话与 Diff 后决定是否验收。"
        } else {
            "未执行项目验收脚本，请人工审阅回复与会话记录后决定是否验收。"
        };
        let result = build_bot_result(
            BotExecutionOutcome::Succeeded,
            headline,
            &run.steps,
            &target_steps,
            now_ms,
            Some(note),
        );
        return RunSettlementDecision::Finalize {
            status: BotRunStatus::Review,
            reason_code: None,
            error: None,
            result,
        };
    }

    if completed > 0 {
        let first_issue = target_steps
            .iter()
            .find(|s| s.status != BotStepStatus::Completed);
        let reason_code = first_issue.and_then(|s| s.reason_code);
        let error = first_issue
            .and_then(|s| sanitize_error_text(s.error.as_deref()))
            .map(|err| truncate_error_text(&err));
        let headline = format!(
            "部分完成：{completed} 项完成，{} 项未完成或已中止",
            total - completed
        );
        let result = build_bot_result(
            BotExecutionOutcome::Partial,
            headline,
            &run.steps,
            &target_steps,
            now_ms,
            Some("部分子任务未取得完整结果，未执行项目验收脚本。"),
        );
        return RunSettlementDecision::Finalize {
            status: BotRunStatus::Partial,
            reason_code,
            error,
            result,
        };
    }

    if all_cancelled {
        let reason_code = target_steps
            .iter()
            .find_map(|s| s.reason_code)
            .or(run.reason_code)
            .unwrap_or(BotReasonCode::UserCancelled);
        let headline = if reason_code == BotReasonCode::BotDisabledCancelled {
            "因 Bot 已停用，本次委托已取消"
        } else {
            "本次委托已取消"
        };
        let result = build_bot_result(
            BotExecutionOutcome::Cancelled,
            headline,
            &run.steps,
            &target_steps,
            now_ms,
            None,
        );
        return RunSettlementDecision::Finalize {
            status: BotRunStatus::Cancelled,
            reason_code: Some(reason_code),
            error: None,
            result,
        };
    }

    if any_interrupted {
        let first_interrupted = target_steps
            .iter()
            .find(|s| s.status == BotStepStatus::Interrupted);
        let reason_code = first_interrupted
            .and_then(|s| s.reason_code)
            .or(run.reason_code)
            .unwrap_or(BotReasonCode::InterruptedOnRestart);
        let error = first_interrupted
            .and_then(|s| sanitize_error_text(s.error.as_deref()))
            .or_else(|| sanitize_error_text(run.error.as_deref()))
            .map(|err| truncate_error_text(&err))
            .unwrap_or_else(|| truncate_error_text("应用重启或中断时未取得完整结果，未自动重发。"));
        let result = build_bot_result(
            BotExecutionOutcome::Interrupted,
            "委托因中断未完成（已确认停止，未自动重发）",
            &run.steps,
            &target_steps,
            now_ms,
            None,
        );
        return RunSettlementDecision::Interrupted {
            reason_code,
            error,
            result,
        };
    }

    let first_issue = target_steps
        .iter()
        .find(|s| {
            matches!(
                s.status,
                BotStepStatus::Failed | BotStepStatus::Incomplete | BotStepStatus::Blocked
            )
        })
        .unwrap_or(&target_steps[0]);
    let reason_code = first_issue
        .reason_code
        .or(run.reason_code)
        .unwrap_or(BotReasonCode::TurnError);
    let error = sanitize_error_text(first_issue.error.as_deref())
        .or_else(|| sanitize_error_text(run.error.as_deref()))
        .map(|err| truncate_error_text(&err))
        .unwrap_or_else(|| truncate_error_text("本次委托未取得可用结果。"));
    let headline = match first_issue.status {
        BotStepStatus::Incomplete => "执行未完成：模型截断、拒答或返回空内容",
        BotStepStatus::Blocked => "执行已阻止：受限额、权限或状态约束未启动",
        _ => "执行失败：未取得可用结果",
    };
    let result = build_bot_result(
        BotExecutionOutcome::Failed,
        headline,
        &run.steps,
        &target_steps,
        now_ms,
        None,
    );
    RunSettlementDecision::Finalize {
        status: BotRunStatus::Failed,
        reason_code: Some(reason_code),
        error: Some(error),
        result,
    }
}

/// Builds a [`BotResult`] for an explicit plan-rejection failure after coordinator completion.
pub fn build_plan_rejected_result(
    run: &BotRun,
    reason_code: BotReasonCode,
    error_text: &str,
    now_ms: i64,
) -> BotResult {
    let report_steps = select_report_steps(&run.steps);
    let mut result = build_bot_result(
        BotExecutionOutcome::Failed,
        "计划解析或校验失败（未派发任何 Worker，未自动重试）",
        &run.steps,
        &report_steps,
        now_ms,
        None,
    );
    if let Some(coord_item) = result
        .items
        .iter_mut()
        .find(|i| i.kind == BotStepKind::Coordinator)
    {
        if coord_item.reason_code.is_none() {
            coord_item.reason_code = Some(reason_code);
        }
        if coord_item.error.is_none() {
            coord_item.error = Some(truncate_error_text(&sanitize_secret_text(error_text)));
        }
    }
    result
}

/// Builds a [`BotResult`] for a cancelled run (e.g. coordinator completed in plan mode but the
/// run was cancelled or Bot disabled before confirmation).
pub fn build_cancelled_result(run: &BotRun, headline: &str, now_ms: i64) -> BotResult {
    let report_steps = select_report_steps(&run.steps);
    build_bot_result(
        BotExecutionOutcome::Cancelled,
        headline,
        &run.steps,
        &report_steps,
        now_ms,
        None,
    )
}

fn select_report_steps(steps: &[BotStep]) -> Vec<&BotStep> {
    if steps.iter().any(|s| s.kind == BotStepKind::Worker) {
        steps
            .iter()
            .filter(|s| s.kind == BotStepKind::Worker)
            .collect()
    } else {
        steps.iter().collect()
    }
}

fn build_bot_result(
    outcome: BotExecutionOutcome,
    headline: impl Into<String>,
    all_steps: &[BotStep],
    report_steps: &[&BotStep],
    now_ms: i64,
    verification_note: Option<&str>,
) -> BotResult {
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
            summary: sanitize_summary_text(step.summary.as_deref()),
            error: sanitize_error_text(step.error.as_deref()),
            verification_status: BotVerificationStatus::Unverified,
            verification_note: Some("未执行验收脚本".to_owned()),
        })
        .collect();

    let mut diff_stats = DiffStats {
        files: 0,
        additions: 0,
        deletions: 0,
    };
    for step in report_steps {
        if let Some(d) = &step.diff_stats {
            diff_stats.files = diff_stats.files.saturating_add(d.files);
            diff_stats.additions = diff_stats.additions.saturating_add(d.additions);
            diff_stats.deletions = diff_stats.deletions.saturating_add(d.deletions);
        }
    }

    let usage = compute_usage_summary(all_steps);
    let safe_headline = sanitize_secret_text(&headline.into());
    let safe_verification_note = sanitize_optional_secret_text(verification_note);

    BotResult {
        outcome,
        headline: Some(safe_headline),
        items,
        usage,
        verification_status: BotVerificationStatus::Unverified,
        has_verification_evidence: false,
        verification_note: safe_verification_note,
        diff_stats,
        generated_at: now_ms,
    }
}

fn compute_usage_summary(all_steps: &[BotStep]) -> BotUsageSummary {
    let mut input_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut measured_steps = 0u32;
    let mut unmeasured_steps = 0u32;

    for step in all_steps {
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

    BotUsageSummary {
        input_tokens,
        output_tokens,
        total_tokens: input_tokens.saturating_add(output_tokens),
        completeness,
        measured_steps,
        unmeasured_steps,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::{BOT_EMPTY_MEMORY_REVISION, BotRunMode, BotTarget, StopReason};

    fn sample_target(key: &str) -> BotTarget {
        BotTarget {
            key: key.to_owned(),
            label: None,
            provider: "mock".to_owned(),
            model: Some("mock-fast".to_owned()),
            effort: None,
        }
    }

    fn sample_step(
        id: &str,
        kind: BotStepKind,
        status: BotStepStatus,
        summary: Option<&str>,
        error: Option<&str>,
    ) -> BotStep {
        BotStep {
            id: id.to_owned(),
            run_id: "run-1".to_owned(),
            kind,
            ordinal: if kind == BotStepKind::Coordinator {
                0
            } else {
                1
            },
            plan_item_id: None,
            title: "步骤".to_owned(),
            target: sample_target("worker"),
            task_id: Some("task-1".to_owned()),
            turn_id: Some("turn-1".to_owned()),
            after_seq: 1,
            status,
            stop_reason: Some(StopReason::Error),
            reason_code: Some(BotReasonCode::TurnError),
            waiting_request_id: None,
            usage: None,
            usage_known: false,
            summary: summary.map(str::to_owned),
            error: error.map(str::to_owned),
            task_missing: false,
            worktree_path: None,
            worktree_branch: None,
            diff_stats: None,
            billing_day: Some("2026-12-29".to_owned()),
            started_at: Some(1_000),
            finished_at: Some(2_000),
        }
    }

    fn sample_run(steps: Vec<BotStep>, run_error: Option<&str>) -> BotRun {
        BotRun {
            id: "run-1".to_owned(),
            bot_id: "01JBOT00000000000000000001".to_owned(),
            request_id: "req-1".to_owned(),
            revision: 1,
            mode: BotRunMode::Answer,
            goal: "检查敏感信息脱敏".to_owned(),
            profile_revision: 1,
            memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            workspace_id: "ws-1".to_owned(),
            base_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            base_branch: Some("main".to_owned()),
            status: BotRunStatus::Failed,
            reason_code: Some(BotReasonCode::TurnError),
            error: run_error.map(str::to_owned),
            plan: None,
            raw_plan_output: None,
            steps,
            result: None,
            accepted_at: None,
            created_at: 1_000,
            updated_at: 2_000,
        }
    }

    #[test]
    fn sanitize_error_and_summary_helpers_redact_secrets_and_preserve_clean_text() {
        assert_eq!(sanitize_summary_text(None), None);
        assert_eq!(sanitize_error_text(None), None);
        assert_eq!(
            sanitize_summary_text(Some("干净摘要")),
            Some("干净摘要".to_owned())
        );
        assert_eq!(
            sanitize_error_text(Some("普通错误文案")),
            Some("普通错误文案".to_owned())
        );

        let key = "sk-ant-api03-CANARYSECRET998877665544332211";
        assert_eq!(
            sanitize_summary_text(Some(&format!("reply {key}"))),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER.to_owned())
        );
        assert_eq!(
            sanitize_error_text(Some(&format!("provider failed: {key}"))),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER.to_owned())
        );
        assert_eq!(
            sanitize_error_text(Some("upstream failed api_key=custom_live_key_9988776655")),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER.to_owned())
        );
    }

    #[test]
    fn redact_bot_run_secrets_scrubs_every_field_of_dirty_legacy_record() {
        let canary_run_err = "sk-ant-api03-CANARYRUNERR9988776655443322";
        let canary_raw_plan = "sk-proj-CANARYRAWPLAN1122334455667788";
        let canary_step_sum = "ghp_CANARYSTEPSUMMARY1234567890abcdef";
        let canary_step_err = "AKIAIOSFODNN7EXAMPLE";
        let canary_headline = "AIzaSyD-CANARYHEADLINE9876543210abcdef";
        let canary_verif = "xoxb-1234567890-1234567890-CANARYVERIF";
        let canary_item_sum = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.CANARYITEMSUM.sig";
        let canary_item_err = "api_key=canary_item_error_secret_123456";
        let canary_item_note = "token=canary_item_note_secret_987654";

        let dirty_step = sample_step(
            "step-dirty",
            BotStepKind::Coordinator,
            BotStepStatus::Failed,
            Some(&format!("leaked summary {canary_step_sum}")),
            Some(&format!("leaked step error {canary_step_err}")),
        );
        let clean_step = sample_step(
            "step-clean",
            BotStepKind::Worker,
            BotStepStatus::Completed,
            Some("干净步骤摘要"),
            Some("干净步骤错误"),
        );

        let mut dirty_run = sample_run(
            vec![dirty_step, clean_step],
            Some(&format!("run error with {canary_run_err}")),
        );
        dirty_run.raw_plan_output = Some(format!(r#"{{"prompt":"use {canary_raw_plan}"}}"#));
        dirty_run.result = Some(BotResult {
            outcome: BotExecutionOutcome::Failed,
            headline: Some(format!("headline {canary_headline}")),
            items: vec![
                BotResultItem {
                    step_id: "step-dirty".to_owned(),
                    kind: BotStepKind::Coordinator,
                    ordinal: 0,
                    title: "协调步骤".to_owned(),
                    target: sample_target("coordinator"),
                    status: BotStepStatus::Failed,
                    stop_reason: Some(StopReason::Error),
                    reason_code: Some(BotReasonCode::TurnError),
                    task_id: Some("task-1".to_owned()),
                    task_missing: false,
                    worktree_path: None,
                    diff_stats: None,
                    usage: None,
                    usage_known: false,
                    summary: Some(canary_item_sum.to_owned()),
                    error: Some(format!("item error {canary_item_err}")),
                    verification_status: BotVerificationStatus::Unverified,
                    verification_note: Some(format!("note {canary_item_note}")),
                },
                BotResultItem {
                    step_id: "step-clean".to_owned(),
                    kind: BotStepKind::Worker,
                    ordinal: 1,
                    title: "干净子任务".to_owned(),
                    target: sample_target("worker"),
                    status: BotStepStatus::Completed,
                    stop_reason: Some(StopReason::EndTurn),
                    reason_code: None,
                    task_id: Some("task-2".to_owned()),
                    task_missing: false,
                    worktree_path: None,
                    diff_stats: None,
                    usage: None,
                    usage_known: false,
                    summary: Some("干净项摘要".to_owned()),
                    error: None,
                    verification_status: BotVerificationStatus::Unverified,
                    verification_note: Some("未执行验收脚本".to_owned()),
                },
            ],
            usage: BotUsageSummary::default(),
            verification_status: BotVerificationStatus::Unverified,
            has_verification_evidence: false,
            verification_note: Some(format!("verify {canary_verif}")),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            generated_at: 2_500,
        });

        let redacted = redact_bot_run_secrets(dirty_run);

        assert_eq!(
            redacted.error.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert!(redacted.raw_plan_output.is_none());
        assert_eq!(
            redacted.steps[0].summary.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(
            redacted.steps[0].error.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(redacted.steps[1].summary.as_deref(), Some("干净步骤摘要"));
        assert_eq!(redacted.steps[1].error.as_deref(), Some("干净步骤错误"));

        let res = redacted.result.as_ref().expect("result preserved");
        assert_eq!(
            res.headline.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(
            res.verification_note.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(
            res.items[0].summary.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(
            res.items[0].error.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(
            res.items[0].verification_note.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(res.items[1].summary.as_deref(), Some("干净项摘要"));
        assert_eq!(
            res.items[1].verification_note.as_deref(),
            Some("未执行验收脚本")
        );

        let serialized = serde_json::to_string(&redacted).unwrap();
        for canary in [
            canary_run_err,
            canary_raw_plan,
            canary_step_sum,
            canary_step_err,
            canary_headline,
            canary_verif,
            "CANARYITEMSUM",
            "canary_item_error_secret_123456",
            "canary_item_note_secret_987654",
        ] {
            assert!(
                !serialized.contains(canary),
                "redacted BotRun leaked secret fragment '{canary}': {serialized}"
            );
        }
    }

    #[test]
    fn classify_and_aggregate_run_and_plan_rejected_redact_all_decision_errors() {
        let canary = "sk-ant-api03-CANARYAGGREGATE998877665544";

        // 1. Reconciling decision redacts step error.
        let rec_run = sample_run(
            vec![sample_step(
                "s-rec",
                BotStepKind::Coordinator,
                BotStepStatus::Reconciling,
                None,
                Some(&format!("ssh drop {canary}")),
            )],
            None,
        );
        match classify_and_aggregate_run(&rec_run, 3_000) {
            RunSettlementDecision::Reconciling { error, .. } => {
                assert_eq!(error, BOT_REDACTED_SECRET_PLACEHOLDER);
                assert!(!error.contains(canary));
            }
            other => panic!("expected Reconciling, got {other:?}"),
        }

        // 2. Finalize(Failed) decision redacts step summary/error and result items.
        let fail_run = sample_run(
            vec![sample_step(
                "s-fail",
                BotStepKind::Coordinator,
                BotStepStatus::Failed,
                Some(&format!("partial reply {canary}")),
                Some(&format!("provider error {canary}")),
            )],
            Some(&format!("run fallback {canary}")),
        );
        match classify_and_aggregate_run(&fail_run, 3_000) {
            RunSettlementDecision::Finalize {
                status,
                error,
                result,
                ..
            } => {
                assert_eq!(status, BotRunStatus::Failed);
                assert_eq!(error.as_deref(), Some(BOT_REDACTED_SECRET_PLACEHOLDER));
                assert_eq!(
                    result.items[0].summary.as_deref(),
                    Some(BOT_REDACTED_SECRET_PLACEHOLDER)
                );
                assert_eq!(
                    result.items[0].error.as_deref(),
                    Some(BOT_REDACTED_SECRET_PLACEHOLDER)
                );
                assert!(!serde_json::to_string(&result).unwrap().contains(canary));
            }
            other => panic!("expected Finalize(Failed), got {other:?}"),
        }

        // 3. Finalize(Partial) decision redacts non-completed worker error.
        let partial_run = sample_run(
            vec![
                sample_step(
                    "w-ok",
                    BotStepKind::Worker,
                    BotStepStatus::Completed,
                    Some("ok"),
                    None,
                ),
                sample_step(
                    "w-fail",
                    BotStepKind::Worker,
                    BotStepStatus::Failed,
                    None,
                    Some(&format!("worker failed {canary}")),
                ),
            ],
            None,
        );
        match classify_and_aggregate_run(&partial_run, 3_000) {
            RunSettlementDecision::Finalize {
                status,
                error,
                result,
                ..
            } => {
                assert_eq!(status, BotRunStatus::Partial);
                assert_eq!(error.as_deref(), Some(BOT_REDACTED_SECRET_PLACEHOLDER));
                assert!(!serde_json::to_string(&result).unwrap().contains(canary));
            }
            other => panic!("expected Finalize(Partial), got {other:?}"),
        }

        // 4. Interrupted decision redacts step & run error.
        let int_run = sample_run(
            vec![sample_step(
                "s-int",
                BotStepKind::Coordinator,
                BotStepStatus::Interrupted,
                None,
                Some(&format!("interrupted {canary}")),
            )],
            None,
        );
        match classify_and_aggregate_run(&int_run, 3_000) {
            RunSettlementDecision::Interrupted { error, result, .. } => {
                assert_eq!(error, BOT_REDACTED_SECRET_PLACEHOLDER);
                assert!(!serde_json::to_string(&result).unwrap().contains(canary));
            }
            other => panic!("expected Interrupted, got {other:?}"),
        }

        // 5. Empty target steps fallback redacts run.error.
        let empty_run = sample_run(vec![], Some(&format!("empty run err {canary}")));
        match classify_and_aggregate_run(&empty_run, 3_000) {
            RunSettlementDecision::Finalize { error, .. } => {
                assert_eq!(error.as_deref(), Some(BOT_REDACTED_SECRET_PLACEHOLDER));
            }
            other => panic!("expected Finalize(Failed), got {other:?}"),
        }

        // 6. build_plan_rejected_result redacts injected error_text & coordinator summary.
        let coord_ok = sample_run(
            vec![sample_step(
                "s-coord",
                BotStepKind::Coordinator,
                BotStepStatus::Completed,
                Some(&format!("raw plan {canary}")),
                None,
            )],
            None,
        );
        let rejected = build_plan_rejected_result(
            &coord_ok,
            BotReasonCode::SecretDetected,
            &format!("rejected due to {canary}"),
            3_000,
        );
        assert_eq!(
            rejected.items[0].summary.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert_eq!(
            rejected.items[0].error.as_deref(),
            Some(BOT_REDACTED_SECRET_PLACEHOLDER)
        );
        assert!(!serde_json::to_string(&rejected).unwrap().contains(canary));
    }
}
