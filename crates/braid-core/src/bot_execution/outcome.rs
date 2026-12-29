//! Pure persisted outcome extraction and startup reconciliation for managed Bot steps.
//!
//! Shared across normal step completion, `EventBus` `Lagged` catch-up, stream close recovery,
//! and WP-159 restart reconciliation.

use std::collections::HashMap;
use std::path::Path;

use braid_git::{DiffTarget, Git};
use braid_protocol::{
    BotReasonCode, BotStepStatus, BotVerificationStatus, DiffStats, StopReason, Task, TaskEvent,
    TaskEventEnvelope, TaskStatus, TokenUsage,
};
use braid_store::{Store, Turn};
use tracing::debug;

use crate::bot_context::{
    sanitize_optional_secret_text, sanitize_secret_text, truncate_error_text, truncate_summary,
};
use crate::bot_execution::error::{BotExecutionError, BotExecutionResult};
use crate::bot_execution::types::{
    ExtractedStepOutcome, ManagedTurnActivity, PersistedStepOutcome,
};
use crate::lifecycle::INTERRUPTED_RECOVERY_NOTICE;
use crate::ssh::{SSH_DISCONNECT_NOTICE, provider_host};
use crate::workspace_backend::WorkspaceBackend;

const EVENT_PAGE_LIMIT: u32 = 1_000;

/// Extracts a managed turn's persisted outcome strictly from `(task_id, turn_id)` events,
/// its `turns` row, read-only Git diff stats (including uncommitted worktree edits), and live
/// activity status.
///
/// Guarantees:
/// - Ignores events belonging to any subsequent user turn (sets `taken_over = true` without
///   overwriting the managed turn's outcome).
/// - Distinguishes `EndTurn` with text/diff (`Completed`) from empty reply without diff
///   (`Incomplete` + `EmptyResponse`).
/// - Maps `MaxTokens` (`Incomplete` + `TurnMaxTokens`), `Refusal` (`Incomplete` + `TurnRefusal`),
///   `Error` (`Failed` + `TurnError`), `Cancelled` (`Cancelled` + `UserCancelled`/override).
/// - Detects SSH disconnect notices without a real `TurnCompleted` as `MissingTerminal` with
///   `transport_unverified = true` so callers mark `reconciling` instead of guessing stopped.
/// - Never fabricates `0` token usage when `usage` is missing (`usage_known = usage.is_some()`).
/// - Always sets `verification_status = BotVerificationStatus::Unverified`.
#[allow(clippy::too_many_arguments)]
pub async fn extract_persisted_step_outcome(
    store: &Store,
    git: Option<&Git>,
    task_id: &str,
    turn_id: &str,
    activity: ManagedTurnActivity,
    cancel_reason_hint: Option<BotReasonCode>,
    provider_dispatched_hint: Option<bool>,
) -> BotExecutionResult<PersistedStepOutcome> {
    let Some(task) = store.tasks().get(task_id).await? else {
        return Ok(PersistedStepOutcome::TaskDeleted { after_seq: 0 });
    };

    let turns = store.turns().list_by_task(task_id).await?;
    let events = load_all_task_events(store, task_id).await?;

    let scanned = scan_managed_turn_events(&events, &turns, turn_id);
    let is_remote = provider_host(&task.provider).is_some();

    // If an SSH disconnect notice interrupted this turn without an authoritative `TurnCompleted`
    // event, the remote agent's state cannot be verified even though `EventBus` finished the
    // local `turns` row with `StopReason::Error` and set the task back to `Idle`.
    if scanned.ssh_disconnected && scanned.turn_completed.is_none() {
        let reason_code = if cancel_reason_hint.is_some() {
            BotReasonCode::StopUnverified
        } else {
            BotReasonCode::ReconciliationPending
        };
        return Ok(PersistedStepOutcome::MissingTerminal {
            after_seq: scanned.last_seq,
            transport_unverified: true,
            task_never_created: false,
            reason_code,
            error: sanitize_and_truncate_error(
                "SSH 连接在托管回合执行期间断开，远端进程状态无法确认，需人工核实。",
            ),
        });
    }

    // Determine authoritative terminal StopReason from persisted `TurnCompleted` event,
    // `turns` row, or fatal `Error` / `Cancelled` state.
    let managed_turn = turns.iter().find(|t| t.id == turn_id);
    let effective_stop_reason = scanned
        .turn_completed
        .as_ref()
        .map(|tc| tc.stop_reason.clone())
        .or_else(|| managed_turn.and_then(|t| t.stop_reason.clone()))
        .or_else(|| {
            if !scanned.taken_over && !activity.is_active() {
                match task.status {
                    TaskStatus::Failed => Some(StopReason::Error),
                    TaskStatus::Cancelled => Some(StopReason::Cancelled),
                    _ => None,
                }
            } else {
                None
            }
        });

    if let Some(stop_reason) = effective_stop_reason {
        let raw_assistant_text = scanned.final_assistant_text;
        let diff_stats =
            compute_readonly_turn_diff_stats(store, git, &task, managed_turn, scanned.taken_over)
                .await;
        let has_verifiable_diff = diff_stats.as_ref().is_some_and(|stats| stats.files > 0);

        let usage = scanned
            .turn_completed
            .as_ref()
            .and_then(|tc| tc.usage.clone())
            .or_else(|| managed_turn.and_then(|t| t.usage.clone()))
            .or_else(|| {
                // Only record explicit zero usage when the step is provably aborted before
                // dispatching to the model provider (e.g. cancelled while queued/starting).
                if provider_dispatched_hint == Some(false)
                    && matches!(stop_reason, StopReason::Cancelled | StopReason::Error)
                {
                    Some(TokenUsage {
                        input: 0,
                        output: 0,
                        cached: None,
                        reasoning: None,
                    })
                } else {
                    None
                }
            });
        let usage_known = usage.is_some();

        let (status, reason_code, summary, error) = classify_terminal_stop(
            &stop_reason,
            raw_assistant_text.as_deref(),
            diff_stats.as_ref(),
            has_verifiable_diff,
            scanned.last_error.as_deref(),
            cancel_reason_hint,
        );

        return Ok(PersistedStepOutcome::Settled(ExtractedStepOutcome {
            status,
            stop_reason: Some(stop_reason),
            reason_code,
            after_seq: scanned.last_seq,
            raw_assistant_text,
            summary,
            error,
            usage,
            usage_known,
            diff_stats,
            verification_status: BotVerificationStatus::Unverified,
            taken_over: scanned.taken_over,
        }));
    }

    // No terminal outcome yet: classify live vs interrupted vs unverified.
    if activity.is_active() {
        let waiting_request_id = match &activity {
            ManagedTurnActivity::WaitingApproval { request_id }
            | ManagedTurnActivity::WaitingQuestion { request_id } => request_id.clone(),
            _ => scanned.pending_waiting_request_id,
        };
        return Ok(PersistedStepOutcome::StillRunning {
            activity,
            after_seq: scanned.last_seq,
            waiting_request_id,
        });
    }

    if matches!(activity, ManagedTurnActivity::TaskDeleted) {
        return Ok(PersistedStepOutcome::TaskDeleted {
            after_seq: scanned.last_seq,
        });
    }

    let transport_unverified = is_remote || activity.is_unknown();
    let (reason_code, error) = if transport_unverified {
        let code = if cancel_reason_hint.is_some() {
            BotReasonCode::StopUnverified
        } else {
            BotReasonCode::ReconciliationPending
        };
        (
            code,
            sanitize_and_truncate_error(
                "未观察到托管回合终态事件且进程/远端连接状态无法确认，需人工核实。",
            ),
        )
    } else if scanned.interrupted_on_restart || task.status == TaskStatus::Disconnected {
        (
            BotReasonCode::InterruptedOnRestart,
            sanitize_and_truncate_error("应用重启或中断时托管回合尚未完成，已确认本地进程未运行。"),
        )
    } else {
        (
            BotReasonCode::ReconciliationPending,
            sanitize_and_truncate_error("托管回合缺少终态事件且当前无活动会话，需核对结果。"),
        )
    };

    Ok(PersistedStepOutcome::MissingTerminal {
        after_seq: scanned.last_seq,
        transport_unverified,
        task_never_created: false,
        reason_code,
        error,
    })
}

/// Reconciles one persisted `BotStep` from SQLite storage (including checking `launch_claimed`,
/// already-terminal steps, `task_missing`, and pre-Task-insert crashes).
pub async fn reconcile_step_from_store_with_activity(
    store: &Store,
    git: Option<&Git>,
    step_id: &str,
    activity: Option<ManagedTurnActivity>,
) -> BotExecutionResult<PersistedStepOutcome> {
    let step =
        store
            .bots()
            .get_step(step_id)
            .await?
            .ok_or_else(|| BotExecutionError::StepNotFound {
                step_id: step_id.to_owned(),
            })?;

    if step.status.is_terminal() {
        return Ok(PersistedStepOutcome::AlreadySettled { step });
    }

    let meta = store
        .bots()
        .get_step_runtime_meta(step_id)
        .await?
        .ok_or_else(|| BotExecutionError::StepNotFound {
            step_id: step_id.to_owned(),
        })?;

    if !meta.launch_claimed && step.status == BotStepStatus::Reserved {
        return Ok(PersistedStepOutcome::NotLaunched { step });
    }

    let (Some(task_id), Some(turn_id)) = (step.task_id.as_deref(), step.turn_id.as_deref()) else {
        return Ok(PersistedStepOutcome::MissingTerminal {
            after_seq: step.after_seq,
            transport_unverified: false,
            task_never_created: true,
            reason_code: BotReasonCode::InterruptedOnRestart,
            error: sanitize_and_truncate_error("托管步骤缺少预分配的 Task/Turn 标识，未执行完成。"),
        });
    };

    // Distinguish user-deleted Task (`task_missing == true` or Task existed previously) from a
    // crash during `Preparing` before `store.tasks().insert` ever ran.
    let task_exists = store.tasks().get(task_id).await?.is_some();
    if !task_exists {
        if step.task_missing || step.started_at.is_some() || step.after_seq > 0 {
            return Ok(PersistedStepOutcome::TaskDeleted {
                after_seq: step.after_seq,
            });
        }
        let is_remote = provider_host(&step.target.provider).is_some();
        return Ok(PersistedStepOutcome::MissingTerminal {
            after_seq: step.after_seq,
            transport_unverified: is_remote,
            task_never_created: true,
            reason_code: if is_remote {
                BotReasonCode::ReconciliationPending
            } else {
                BotReasonCode::InterruptedOnRestart
            },
            error: sanitize_and_truncate_error("托管步骤在创建 Task 前中断，未产生可执行会话。"),
        });
    }

    let cancel_reason_hint = if meta.cancel_requested_at.is_some() {
        Some(step.reason_code.unwrap_or(BotReasonCode::UserCancelled))
    } else {
        None
    };

    let effective_activity = match activity {
        Some(act) => act,
        None => infer_persisted_activity(store, task_id, turn_id).await?,
    };

    extract_persisted_step_outcome(
        store,
        git,
        task_id,
        turn_id,
        effective_activity,
        cancel_reason_hint,
        None,
    )
    .await
}

async fn infer_persisted_activity(
    store: &Store,
    task_id: &str,
    turn_id: &str,
) -> BotExecutionResult<ManagedTurnActivity> {
    let Some(task) = store.tasks().get(task_id).await? else {
        return Ok(ManagedTurnActivity::TaskDeleted);
    };
    let turns = store.turns().list_by_task(task_id).await?;
    let managed = turns.iter().find(|t| t.id == turn_id);
    if managed.is_some_and(|t| t.ended_at.is_some()) {
        return Ok(ManagedTurnActivity::Inactive);
    }
    if turns
        .iter()
        .any(|t| t.id != turn_id && managed.is_none_or(|m| t.idx > m.idx))
    {
        return Ok(ManagedTurnActivity::Inactive);
    }
    let is_remote = provider_host(&task.provider).is_some();
    match task.status {
        TaskStatus::Disconnected if !is_remote => Ok(ManagedTurnActivity::Inactive),
        TaskStatus::Idle | TaskStatus::Failed | TaskStatus::Cancelled => {
            Ok(ManagedTurnActivity::Inactive)
        }
        TaskStatus::Starting
        | TaskStatus::Running
        | TaskStatus::AwaitingApproval
        | TaskStatus::Disconnected => Ok(ManagedTurnActivity::Unknown),
    }
}

struct TurnCompletedRecord {
    stop_reason: StopReason,
    usage: Option<TokenUsage>,
}

struct ScannedTurnEvents {
    last_seq: u64,
    final_assistant_text: Option<String>,
    turn_completed: Option<TurnCompletedRecord>,
    last_error: Option<String>,
    ssh_disconnected: bool,
    interrupted_on_restart: bool,
    taken_over: bool,
    pending_waiting_request_id: Option<String>,
}

fn scan_managed_turn_events(
    events: &[TaskEventEnvelope],
    turns: &[Turn],
    target_turn_id: &str,
) -> ScannedTurnEvents {
    let managed_turn_idx = turns.iter().find(|t| t.id == target_turn_id).map(|t| t.idx);
    let mut taken_over = turns
        .iter()
        .any(|t| t.id != target_turn_id && managed_turn_idx.is_none_or(|idx| t.idx > idx));

    let mut current_turn_id: Option<&str> = None;
    let mut saw_target_start = false;
    let mut target_completed_seq: Option<u64> = None;
    let mut last_seq = 0u64;

    // Preserve assistant messages per item_id in order of appearance so the last non-empty
    // assistant message is isolated from pre-tool narration and never mixed with tool output.
    let mut message_order: Vec<String> = Vec::new();
    let mut message_buffers: HashMap<String, String> = HashMap::new();
    let mut turn_completed: Option<TurnCompletedRecord> = None;
    let mut last_error: Option<String> = None;
    let mut ssh_disconnected = false;
    let mut interrupted_on_restart = false;
    let mut pending_approvals: Vec<String> = Vec::new();
    let mut pending_questions: Vec<String> = Vec::new();

    for env in events {
        if let TaskEvent::TurnStarted { turn_id, .. } = &env.event {
            current_turn_id = Some(turn_id.as_str());
            if turn_id == target_turn_id {
                saw_target_start = true;
                last_seq = last_seq.max(env.seq);
            } else if saw_target_start || target_completed_seq.is_some() {
                taken_over = true;
            }
            continue;
        }

        let belongs_to_target = match env.turn_id.as_deref() {
            Some(tid) => tid == target_turn_id,
            None => {
                // Turn-less lifecycle events (e.g., startup failure Error, SSH disconnect Notice,
                // restart recovery Notice) apply to the target turn ONLY while it is the active
                // open turn (after its TurnStarted and before any completion or subsequent turn).
                saw_target_start
                    && target_completed_seq.is_none()
                    && current_turn_id == Some(target_turn_id)
                    && matches!(
                        env.event,
                        TaskEvent::Error { .. } | TaskEvent::Notice { .. }
                    )
            }
        };

        if !belongs_to_target {
            continue;
        }

        last_seq = last_seq.max(env.seq);

        match &env.event {
            TaskEvent::MessageDelta { item_id, text } => {
                if let Some(buf) = message_buffers.get_mut(item_id) {
                    buf.push_str(text);
                } else {
                    message_order.push(item_id.clone());
                    message_buffers.insert(item_id.clone(), text.clone());
                }
            }
            TaskEvent::PermissionRequested { request_id, .. } => {
                if !pending_approvals.contains(request_id) {
                    pending_approvals.push(request_id.clone());
                }
            }
            TaskEvent::PermissionResolved { request_id, .. } => {
                pending_approvals.retain(|id| id != request_id);
            }
            TaskEvent::QuestionRequested { request_id, .. } => {
                if !pending_questions.contains(request_id) {
                    pending_questions.push(request_id.clone());
                }
            }
            TaskEvent::QuestionResolved { request_id, .. } => {
                pending_questions.retain(|id| id != request_id);
            }
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason,
                usage,
                ..
            } if turn_id == target_turn_id => {
                if turn_completed.is_none() {
                    turn_completed = Some(TurnCompletedRecord {
                        stop_reason: stop_reason.clone(),
                        usage: usage.clone(),
                    });
                    target_completed_seq = Some(env.seq);
                    current_turn_id = None;
                    pending_approvals.clear();
                    pending_questions.clear();
                }
            }
            TaskEvent::Error { message, .. } => {
                if target_completed_seq.is_none() {
                    last_error = Some(message.clone());
                }
            }
            TaskEvent::Notice { message, .. } if target_completed_seq.is_none() => {
                if message == SSH_DISCONNECT_NOTICE {
                    ssh_disconnected = true;
                } else if message == INTERRUPTED_RECOVERY_NOTICE {
                    interrupted_on_restart = true;
                }
            }
            _ => {}
        }
    }

    let final_assistant_text = message_order.iter().rev().find_map(|item_id| {
        message_buffers
            .get(item_id)
            .filter(|text| !text.trim().is_empty())
            .cloned()
    });

    let pending_waiting_request_id = pending_approvals
        .last()
        .cloned()
        .or_else(|| pending_questions.last().cloned());

    ScannedTurnEvents {
        last_seq,
        final_assistant_text,
        turn_completed,
        last_error,
        ssh_disconnected,
        interrupted_on_restart,
        taken_over,
        pending_waiting_request_id,
    }
}

fn sanitize_and_truncate_summary(raw: Option<&str>) -> Option<String> {
    sanitize_optional_secret_text(raw).map(|text| truncate_summary(&text))
}

fn sanitize_and_truncate_error(text: &str) -> String {
    truncate_error_text(&sanitize_secret_text(text))
}

fn sanitize_and_truncate_optional_error(raw: Option<&str>) -> Option<String> {
    sanitize_optional_secret_text(raw).map(|text| truncate_error_text(&text))
}

fn classify_terminal_stop(
    stop_reason: &StopReason,
    raw_assistant_text: Option<&str>,
    diff_stats: Option<&DiffStats>,
    has_verifiable_diff: bool,
    last_error: Option<&str>,
    cancel_reason_hint: Option<BotReasonCode>,
) -> (
    BotStepStatus,
    Option<BotReasonCode>,
    Option<String>,
    Option<String>,
) {
    // Always sanitize BEFORE truncating so secrets split across byte boundaries cannot leak
    // into `bot_steps.summary` or `bot_steps.error`. `raw_assistant_text` remains in memory
    // only for strict coordinator plan parsing and is never persisted to `bot_steps.summary`.
    let text_summary = sanitize_and_truncate_summary(raw_assistant_text);
    let safe_last_error = sanitize_and_truncate_optional_error(last_error);
    match stop_reason {
        StopReason::EndTurn => {
            if let Some(summary) = text_summary {
                (BotStepStatus::Completed, None, Some(summary), None)
            } else if has_verifiable_diff {
                let stats = diff_stats.expect("diff_stats present when has_verifiable_diff");
                let fallback = truncate_summary(&format!(
                    "工作树包含 {} 个文件改动（+{} / -{}），未输出文字答复。",
                    stats.files, stats.additions, stats.deletions
                ));
                (BotStepStatus::Completed, None, Some(fallback), None)
            } else {
                (
                    BotStepStatus::Incomplete,
                    Some(BotReasonCode::EmptyResponse),
                    None,
                    Some(sanitize_and_truncate_error(
                        "托管回合以 EndTurn 结束，但未产生非空助手答复或可验证的 Diff 改动。",
                    )),
                )
            }
        }
        StopReason::MaxTokens => (
            BotStepStatus::Incomplete,
            Some(BotReasonCode::TurnMaxTokens),
            text_summary,
            Some(sanitize_and_truncate_error(
                "托管回合达到最大输出 Token 上限而截断。",
            )),
        ),
        StopReason::Refusal => (
            BotStepStatus::Incomplete,
            Some(BotReasonCode::TurnRefusal),
            text_summary,
            Some(sanitize_and_truncate_error(
                "模型拒绝执行本次托管回合请求。",
            )),
        ),
        StopReason::Error => (
            BotStepStatus::Failed,
            Some(BotReasonCode::TurnError),
            text_summary,
            Some(
                safe_last_error
                    .unwrap_or_else(|| sanitize_and_truncate_error("托管回合执行发生错误。")),
            ),
        ),
        StopReason::Cancelled => {
            let reason = cancel_reason_hint.unwrap_or(BotReasonCode::UserCancelled);
            let status = if reason == BotReasonCode::StepTimedOut {
                BotStepStatus::Failed
            } else {
                BotStepStatus::Cancelled
            };
            let error = match reason {
                BotReasonCode::StepTimedOut => Some(sanitize_and_truncate_error(
                    "托管步骤执行超时，已确认取消。",
                )),
                BotReasonCode::BotDisabledCancelled => {
                    Some(sanitize_and_truncate_error("Bot 已停用，托管步骤已取消。"))
                }
                _ => None,
            };
            (status, Some(reason), text_summary, error)
        }
    }
}

async fn load_all_task_events(
    store: &Store,
    task_id: &str,
) -> BotExecutionResult<Vec<TaskEventEnvelope>> {
    let mut after_seq = 0u64;
    let mut all = Vec::new();
    loop {
        let page = store
            .events()
            .after(task_id, after_seq, EVENT_PAGE_LIMIT)
            .await?;
        let count = page.len();
        if let Some(last) = page.last() {
            after_seq = last.seq;
        }
        all.extend(page);
        if count < EVENT_PAGE_LIMIT as usize {
            break;
        }
    }
    Ok(all)
}

async fn compute_readonly_turn_diff_stats(
    store: &Store,
    local_git: Option<&Git>,
    task: &Task,
    managed_turn: Option<&Turn>,
    taken_over: bool,
) -> Option<DiffStats> {
    // 1. Prefer exact turn-bounded tree diff (`baseline_tree -> end_tree`), which remains accurate
    //    even after a user takes over the Task and makes subsequent edits.
    let baseline = managed_turn
        .and_then(|t| t.baseline_tree.as_deref())
        .or_else(|| task.worktree.as_ref().map(|wt| wt.base_commit.as_str()));
    let end_tree = managed_turn.and_then(|t| t.end_tree.as_deref());

    let target = if let Some(end) = end_tree {
        Some(DiffTarget::Tree(end.to_owned()))
    } else if !taken_over {
        // Safely captures uncommitted (staged, unstaged, untracked non-ignored) worktree changes
        // via a temporary Git index without ever mutating the user's index.
        Some(DiffTarget::WorkingDir)
    } else {
        None
    };

    if let (Some(base), Some(diff_target)) = (baseline, target) {
        let is_remote = provider_host(&task.provider).is_some();
        let cwd = Path::new(&task.cwd);
        let dir_ready = is_remote || tokio::fs::try_exists(cwd).await.unwrap_or(false);
        if dir_ready
            && let Ok(backend) = WorkspaceBackend::for_task(store, task).await
            && let Ok(git) = backend.git(local_git)
        {
            match git.diff_summary(cwd, &base.to_owned(), diff_target).await {
                Ok(items) => {
                    let mut additions = 0u32;
                    let mut deletions = 0u32;
                    for item in &items {
                        additions = additions.saturating_add(item.additions);
                        deletions = deletions.saturating_add(item.deletions);
                    }
                    return Some(DiffStats {
                        files: items.len() as u32,
                        additions,
                        deletions,
                    });
                }
                Err(err) => {
                    debug!(
                        task_id = %task.id,
                        error = %err,
                        "Read-only Git diff summary unavailable during bot outcome extraction"
                    );
                }
            }
        }
    }

    if !taken_over && task.diff_stats.files > 0 {
        return Some(task.diff_stats.clone());
    }
    None
}
