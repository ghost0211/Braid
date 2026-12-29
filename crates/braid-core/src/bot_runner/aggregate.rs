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

use crate::bot_context::{scan_for_secrets, truncate_error_text};

const REDACTED_SECRET_SUMMARY: &str = "[已脱敏：检测到疑似密钥片段]";

/// Redacts a step summary if it contains any recognized credential pattern.
pub fn sanitize_summary_text(summary: Option<&str>) -> Option<String> {
    summary.map(|text| {
        if scan_for_secrets(text).is_empty() {
            text.to_owned()
        } else {
            REDACTED_SECRET_SUMMARY.to_owned()
        }
    })
}

/// Redacts any recognized secret patterns from `BotRun` output fields before returning over IPC.
pub fn redact_bot_run_secrets(mut run: BotRun) -> BotRun {
    for step in &mut run.steps {
        if let Some(summary) = step.summary.as_deref()
            && !scan_for_secrets(summary).is_empty()
        {
            step.summary = Some(REDACTED_SECRET_SUMMARY.to_owned());
        }
    }
    if let Some(raw_plan) = run.raw_plan_output.as_deref()
        && !scan_for_secrets(raw_plan).is_empty()
    {
        run.raw_plan_output = None;
    }
    if let Some(result) = run.result.as_mut() {
        for item in &mut result.items {
            if let Some(summary) = item.summary.as_deref()
                && !scan_for_secrets(summary).is_empty()
            {
                item.summary = Some(REDACTED_SECRET_SUMMARY.to_owned());
            }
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
            error: first
                .error
                .clone()
                .unwrap_or_else(|| truncate_error_text("存在待核实的托管步骤，请先人工确认。")),
        };
    }

    if target_steps.is_empty() {
        let reason = run.reason_code.unwrap_or(BotReasonCode::TurnError);
        let error = run
            .error
            .clone()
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
        let error = first_issue.and_then(|s| s.error.clone());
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
            .and_then(|s| s.error.clone())
            .or_else(|| run.error.clone())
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
    let error = first_issue
        .error
        .clone()
        .or_else(|| run.error.clone())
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
            coord_item.error = Some(truncate_error_text(error_text));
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
            error: step.error.clone(),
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

    BotResult {
        outcome,
        headline: Some(headline.into()),
        items,
        usage,
        verification_status: BotVerificationStatus::Unverified,
        has_verification_evidence: false,
        verification_note: verification_note.map(str::to_owned),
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
