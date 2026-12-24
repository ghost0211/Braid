//! Universal dual-track `/btw` side-question execution engine (contract v1.49).
//!
//! Track 1 (`SideQuestionMode::Native`):
//! When the user has not overridden the provider or model and the task has a live
//! provider session handle, attempts `ProviderSession::side_question` (for example
//! MiniMax's native `mcode/session/btw`) without taking the task's turn lock.
//!
//! Track 2 (`SideQuestionMode::Isolated`):
//! When native side questions are unsupported (`NOT_IMPLEMENTED`), the main session is
//! hibernated/disconnected, or the user explicitly chose another provider or model,
//! builds a bounded (`<= 6,000` chars) read-only context snapshot from SQLite and
//! answers via a disposable ephemeral session:
//! - Never acquires the main task's turn lock and never interrupts a running turn.
//! - Never writes to SQLite `tasks`, `turns`, or `events`, and never publishes to `EventBus`.
//! - Always starts with `ApprovalPolicy::Ask` and automatically rejects any permission request
//!   (and dismisses blocking interactive questionnaires).
//! - Enforces a `90s` timeout and unconditionally invokes `session.shutdown()` on every exit path.

use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use braid_protocol::{
    ApprovalPolicy, ContentBlock, PermissionKind, PermissionOption, QuestionReplyMode,
    SideQuestionInput, SideQuestionMode, SideQuestionResult, StopReason, Task, TaskEvent,
    TaskStatus, Workspace,
};
use braid_store::Store;
use tokio::sync::mpsc;
use tracing::{debug, warn};
use ulid::Ulid;

use crate::diff::DiffService;
use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::lifecycle::SessionLifecycle;
use crate::provider::{EventSink, ProviderSession, SessionSpec, SinkMessage};
use crate::registry::ProviderRegistry;
use crate::session::SessionManager;
use crate::support::map_store_error;
use crate::workspace::{ensure_scratch_workspace, is_scratch_workspace_id};

/// Maximum Unicode character length accepted for a side question.
pub const MAX_QUESTION_CHARS: usize = 4096;

/// Hard upper bound on Unicode characters in the read-only task context snapshot.
pub const MAX_CONTEXT_CHARS: usize = 6_000;

/// Default end-to-end timeout for answering a side question.
pub const DEFAULT_SIDE_QUESTION_TIMEOUT: Duration = Duration::from_secs(90);

const RECENT_TURNS_LIMIT: usize = 4;
const MAX_GOAL_CHARS: usize = 900;
const MAX_TURN_USER_CHARS: usize = 320;
const MAX_TURN_STEERED_CHARS: usize = 160;
const MAX_TURN_ASSISTANT_CHARS: usize = 600;
const MAX_CHANGED_FILES: usize = 25;
const MAX_ANSWER_CHARS: usize = 64_000;
const CANCEL_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

/// Read-only core handles required by the dual-track side-question engine.
pub(crate) struct SideQuestionContext<'a> {
    pub store: &'a Store,
    pub registry: &'a Arc<ProviderRegistry>,
    pub event_bus: &'a Arc<EventBus>,
    pub sessions: &'a Arc<SessionManager>,
    pub diffs: &'a Arc<DiffService>,
    pub lifecycle: &'a Arc<SessionLifecycle>,
}

/// Answers a side question using the default `90s` timeout.
pub(crate) async fn ask_side_question(
    ctx: SideQuestionContext<'_>,
    input: SideQuestionInput,
) -> Result<SideQuestionResult> {
    ask_side_question_with_timeout(ctx, input, DEFAULT_SIDE_QUESTION_TIMEOUT).await
}

/// Answers a side question with an explicit timeout (used by tests to verify timeout cleanup).
pub(crate) async fn ask_side_question_with_timeout(
    ctx: SideQuestionContext<'_>,
    input: SideQuestionInput,
    timeout: Duration,
) -> Result<SideQuestionResult> {
    let started = Instant::now();

    let question = input.question.trim();
    let question_len = question.chars().count();
    if question_len == 0 || question_len > MAX_QUESTION_CHARS {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "Expected a question of 1–4096 characters",
        ));
    }

    // Flush coalesced deltas so the read-only snapshot reflects latest in-memory activity.
    ctx.event_bus.flush().await;

    let task = ctx
        .store
        .tasks()
        .get(&input.task_id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Task '{}' not found", input.task_id),
            )
        })?;

    if task.archived {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "已归档任务不支持旁路提问，请先取消归档。",
        ));
    }

    if task.status == TaskStatus::Starting {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "会话正在启动中，请稍后再试。",
        ));
    }

    let requested_provider = input
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let requested_model = input
        .model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let switching_provider = requested_provider.is_some_and(|p| p != task.provider);
    let switching_model = requested_model.is_some_and(|m| task.model.as_deref() != Some(m));

    let is_scratch = is_scratch_workspace_id(&task.workspace_id);
    let workspace = if is_scratch {
        None
    } else {
        ctx.store
            .workspaces()
            .get(&task.workspace_id)
            .await
            .map_err(map_store_error)?
    };

    let target_provider_id = requested_provider
        .unwrap_or(task.provider.as_str())
        .to_owned();
    let target_model = if let Some(model) = requested_model {
        Some(model.to_owned())
    } else if target_provider_id == task.provider {
        task.model.clone()
    } else {
        None
    };

    // Enforce local vs SSH host isolation up front for both tracks.
    if is_scratch {
        if target_provider_id.starts_with("ssh:")
            && crate::ssh::provider_host(&target_provider_id).is_none()
        {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "请选择有效的本地或 SSH 远程 Agent。",
            ));
        }
    } else {
        let workspace_host = workspace
            .as_ref()
            .and_then(|ws| ws.ssh_host_id.as_deref())
            .or_else(|| crate::ssh::provider_host(&task.provider));
        crate::ssh::ensure_provider_target(&target_provider_id, workspace_host)?;
    }

    // Track 1: prefer native side_question when staying on the live session's provider & model.
    if !switching_provider
        && !switching_model
        && matches!(
            task.status,
            TaskStatus::Idle | TaskStatus::Running | TaskStatus::AwaitingApproval
        )
        && let Some(session) = ctx.sessions.active_session_for_side_question(&task)
    {
        ctx.lifecycle.touch_activity(&task.id);
        match tokio::time::timeout(timeout, session.side_question(question)).await {
            Ok(Ok(answer)) => {
                return Ok(SideQuestionResult {
                    answer,
                    mode: SideQuestionMode::Native,
                    provider: task.provider.clone(),
                    model: task.model.clone(),
                    duration_ms: elapsed_ms(started),
                });
            }
            Ok(Err(err)) if err.code == BraidError::NOT_IMPLEMENTED => {
                debug!(
                    task_id = %task.id,
                    provider = %task.provider,
                    "Native side_question not implemented; switching to isolated read-only session"
                );
            }
            Ok(Err(err)) => return Err(err),
            Err(_) => {
                return Err(timeout_error(timeout));
            }
        }
    }

    // Track 2: disposable, read-only isolated ephemeral session.
    ctx.registry.ensure_enabled(&target_provider_id)?;
    let _activity = ctx.registry.try_activity(&target_provider_id)?;
    let provider = ctx.registry.get(&target_provider_id)?;
    let info = ctx
        .registry
        .cached_or_probe_under_guard(&target_provider_id)
        .await?;
    if info.status != braid_protocol::ProviderStatus::Ready {
        let detail = info
            .status_detail
            .as_deref()
            .filter(|d| !d.trim().is_empty())
            .map(|d| format!("（{d}）"))
            .unwrap_or_default();
        return Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("答疑 Agent「{}」当前不可用{detail}。", info.display_name),
        ));
    }

    let cwd = resolve_ephemeral_cwd(ctx.store, &task, is_scratch, &target_provider_id).await?;
    let snapshot =
        build_context_snapshot(ctx.store, ctx.diffs, &task, workspace.as_ref(), is_scratch).await?;
    debug_assert!(snapshot.chars().count() <= MAX_CONTEXT_CHARS);
    let prompt_text = build_isolated_btw_prompt(&snapshot, question);

    let ephemeral_id = format!("btw-{}", Ulid::generate());
    let raw_logs_dir = ctx.store.paths().raw_logs();
    tokio::fs::create_dir_all(&raw_logs_dir)
        .await
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!(
                    "Failed to create raw logs directory '{}': {err}",
                    raw_logs_dir.display()
                ),
            )
        })?;

    let additional_dirs = if is_scratch {
        Vec::new()
    } else {
        workspace
            .as_ref()
            .map(|ws| ws.additional_paths.iter().map(PathBuf::from).collect())
            .unwrap_or_default()
    };
    let spec = SessionSpec {
        task_id: ephemeral_id.clone(),
        cwd,
        additional_dirs,
        model: target_model.clone(),
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: Vec::new(),
        env: Vec::new(),
        raw_log_path: raw_logs_dir.join(format!("{ephemeral_id}.jsonl")),
    };

    let (tx, mut rx) = mpsc::unbounded_channel::<SinkMessage>();
    let ephemeral_sink = EventSink::new(ephemeral_id.clone(), tx);

    let start_budget = remaining_budget(started, timeout)?;
    let session =
        match tokio::time::timeout(start_budget, provider.start(spec, ephemeral_sink)).await {
            Ok(Ok(session)) => session,
            Ok(Err(err)) => return Err(err),
            Err(_) => return Err(timeout_error(timeout)),
        };

    let turn_id = Ulid::generate().to_string();
    let run_result = run_ephemeral_turn(
        session.as_ref(),
        &mut rx,
        turn_id,
        prompt_text,
        started,
        timeout,
    )
    .await;

    // Unconditionally tear down the disposable session on success, error, or timeout.
    match tokio::time::timeout(SHUTDOWN_TIMEOUT, session.shutdown()).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            warn!(
                task_id = %task.id,
                ephemeral_id = %ephemeral_id,
                provider = %target_provider_id,
                error = %err,
                "Ephemeral side-question session shutdown returned an error"
            );
        }
        Err(_) => {
            warn!(
                task_id = %task.id,
                ephemeral_id = %ephemeral_id,
                provider = %target_provider_id,
                "Timed out shutting down ephemeral side-question session"
            );
        }
    }

    let (answer, observed_model) = run_result?;
    ctx.lifecycle.touch_activity(&task.id);

    Ok(SideQuestionResult {
        answer,
        mode: SideQuestionMode::Isolated,
        provider: target_provider_id,
        model: target_model.or(observed_model),
        duration_ms: elapsed_ms(started),
    })
}

async fn resolve_ephemeral_cwd(
    store: &Store,
    task: &Task,
    is_scratch: bool,
    target_provider_id: &str,
) -> Result<PathBuf> {
    if !is_scratch {
        return Ok(PathBuf::from(&task.cwd));
    }

    let task_host = crate::ssh::provider_host(&task.provider);
    let target_host = crate::ssh::provider_host(target_provider_id);
    if task_host == target_host {
        return Ok(PathBuf::from(&task.cwd));
    }

    if let Some(host_id) = target_host {
        let host = store
            .ssh_hosts()
            .get(host_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    "SSH 主机已删除或不存在，请在设置中检查远程主机。",
                )
            })?;
        if !host.enabled {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "该 SSH 远程主机已在设置中停用，请先启用后再使用。",
            ));
        }
        let ssh = crate::ssh::Ssh::new(host).map_err(crate::ssh::map_ssh_error)?;
        let remote_dir = ssh
            .ensure_scratch_dir()
            .await
            .map_err(crate::ssh::map_ssh_error)?;
        return Ok(PathBuf::from(remote_dir));
    }

    let scratch = ensure_scratch_workspace(store).await?;
    Ok(PathBuf::from(scratch.path))
}

async fn run_ephemeral_turn(
    session: &dyn ProviderSession,
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    turn_id: String,
    prompt_text: String,
    started: Instant,
    timeout: Duration,
) -> Result<(String, Option<String>)> {
    let prompt_budget = remaining_budget(started, timeout)?;
    match tokio::time::timeout(
        prompt_budget,
        session.prompt(turn_id, vec![ContentBlock::Text { text: prompt_text }]),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => return Err(err),
        Err(_) => {
            let _ = tokio::time::timeout(CANCEL_TIMEOUT, session.cancel()).await;
            return Err(timeout_error(timeout));
        }
    }

    let collect_budget = remaining_budget(started, timeout)?;
    match tokio::time::timeout(collect_budget, collect_ephemeral_answer(session, rx)).await {
        Ok(result) => result,
        Err(_) => {
            let _ = tokio::time::timeout(CANCEL_TIMEOUT, session.cancel()).await;
            Err(timeout_error(timeout))
        }
    }
}

async fn collect_ephemeral_answer(
    session: &dyn ProviderSession,
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
) -> Result<(String, Option<String>)> {
    let mut item_order: Vec<String> = Vec::new();
    let mut item_buffers: HashMap<String, String> = HashMap::new();
    let mut total_chars: usize = 0;
    let mut observed_model: Option<String> = None;
    let mut last_error: Option<String> = None;

    while let Some(msg) = rx.recv().await {
        match msg.event {
            TaskEvent::SessionStarted { current_model, .. } => {
                if let Some(model) = current_model.filter(|m| !m.trim().is_empty()) {
                    observed_model = Some(model);
                }
            }
            TaskEvent::ModelChanged { model } => {
                if !model.trim().is_empty() {
                    observed_model = Some(model);
                }
            }
            TaskEvent::MessageDelta { item_id, text } => {
                if total_chars < MAX_ANSWER_CHARS {
                    let remaining = MAX_ANSWER_CHARS - total_chars;
                    let entry = item_buffers.entry(item_id.clone()).or_insert_with(|| {
                        item_order.push(item_id);
                        String::new()
                    });
                    for ch in text.chars().take(remaining) {
                        entry.push(ch);
                        total_chars += 1;
                    }
                }
            }
            TaskEvent::PermissionRequested {
                request_id,
                options,
                ..
            } => {
                // Read-only red line: unconditionally reject every approval request.
                let reject_id = pick_reject_option_id(&options);
                if let Err(err) = session.respond_permission(&request_id, &reject_id).await {
                    debug!(
                        request_id = %request_id,
                        error = %err,
                        "Failed to send auto-reject permission response to ephemeral session"
                    );
                }
            }
            TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::BlockingRpc,
                ..
            } => {
                // Prevent deadlocks if an agent attempts a blocking questionnaire during /btw.
                let _ = session
                    .respond_question(&request_id, Vec::new(), true)
                    .await;
            }
            TaskEvent::Error {
                message,
                recoverable,
                ..
            } => {
                let trimmed = message.trim().to_owned();
                if !trimmed.is_empty() {
                    last_error = Some(trimmed.clone());
                }
                if !recoverable {
                    return Err(BraidError::new(
                        BraidError::INTERNAL,
                        if trimmed.is_empty() {
                            "临时旁路会话执行出错。".to_owned()
                        } else {
                            trimmed
                        },
                    ));
                }
            }
            TaskEvent::TurnCompleted { stop_reason, .. } => {
                let answer = assemble_answer(&item_order, &item_buffers);
                if !answer.is_empty() {
                    return Ok((answer, observed_model));
                }
                if let Some(err) = last_error {
                    return Err(BraidError::new(BraidError::INTERNAL, err));
                }
                return Err(BraidError::new(
                    BraidError::INTERNAL,
                    match stop_reason {
                        StopReason::Cancelled => "旁路提问已取消。".to_owned(),
                        StopReason::Refusal => "Agent 拒绝回答该旁路问题。".to_owned(),
                        StopReason::Error => "旁路提问执行失败。".to_owned(),
                        StopReason::EndTurn | StopReason::MaxTokens => {
                            "旁路提问未收到有效答复。".to_owned()
                        }
                    },
                ));
            }
            _ => {}
        }
    }

    let answer = assemble_answer(&item_order, &item_buffers);
    if !answer.is_empty() {
        return Ok((answer, observed_model));
    }
    if let Some(err) = last_error {
        return Err(BraidError::new(BraidError::INTERNAL, err));
    }
    Err(BraidError::new(
        BraidError::PROVIDER_UNAVAILABLE,
        "临时旁路会话在返回答复前已断开。",
    ))
}

fn assemble_answer(item_order: &[String], item_buffers: &HashMap<String, String>) -> String {
    item_order
        .iter()
        .filter_map(|id| item_buffers.get(id))
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn pick_reject_option_id(options: &[PermissionOption]) -> String {
    options
        .iter()
        .find(|opt| opt.kind == PermissionKind::RejectOnce)
        .or_else(|| {
            options
                .iter()
                .find(|opt| opt.kind == PermissionKind::RejectAlways)
        })
        .map(|opt| opt.id.clone())
        .unwrap_or_else(|| "reject_once".to_owned())
}

#[derive(Debug, Default)]
struct TurnExcerpt {
    index: usize,
    user: String,
    steered: Vec<String>,
    assistant: String,
}

async fn build_context_snapshot(
    store: &Store,
    diffs: &DiffService,
    task: &Task,
    workspace: Option<&Workspace>,
    is_scratch: bool,
) -> Result<String> {
    let mut initial_goal: Option<String> = None;
    let mut turns: Vec<TurnExcerpt> = Vec::new();
    let mut pending_messages: HashMap<String, String> = HashMap::new();
    let mut changed_files: BTreeSet<String> = BTreeSet::new();

    let mut cursor = 0u64;
    while cursor < task.last_event_seq {
        let page = store
            .events()
            .after(&task.id, cursor, 500)
            .await
            .map_err(map_store_error)?;
        let Some(last) = page.last() else {
            break;
        };
        cursor = last.seq;

        for envelope in page
            .into_iter()
            .take_while(|env| env.seq <= task.last_event_seq)
        {
            match envelope.event {
                TaskEvent::TurnStarted { content, .. } => {
                    let text = render_content_blocks(&content, MAX_GOAL_CHARS);
                    let trimmed = text.trim();
                    if initial_goal.is_none() && !trimmed.is_empty() {
                        initial_goal = Some(truncate_chars(trimmed, MAX_GOAL_CHARS));
                    }
                    let index = turns.len() + 1;
                    turns.push(TurnExcerpt {
                        index,
                        user: compact_single_line(trimmed, MAX_TURN_USER_CHARS),
                        steered: Vec::new(),
                        assistant: String::new(),
                    });
                }
                TaskEvent::TurnSteered { text } => {
                    let cleaned = compact_single_line(&text, MAX_TURN_STEERED_CHARS);
                    if !cleaned.is_empty()
                        && let Some(turn) = turns.last_mut()
                    {
                        turn.steered.push(cleaned);
                    }
                }
                TaskEvent::MessageDelta { item_id, text } => {
                    let buf = pending_messages.entry(item_id).or_default();
                    append_bounded(buf, &text, MAX_TURN_ASSISTANT_CHARS);
                    if let Some(turn) = turns.last_mut() {
                        turn.assistant = compact_single_line(buf, MAX_TURN_ASSISTANT_CHARS);
                    }
                }
                TaskEvent::MessageDone { item_id } => {
                    if let Some(text) = pending_messages.remove(&item_id) {
                        let cleaned = compact_single_line(&text, MAX_TURN_ASSISTANT_CHARS);
                        if !cleaned.is_empty()
                            && let Some(turn) = turns.last_mut()
                        {
                            turn.assistant = cleaned;
                        }
                    }
                }
                TaskEvent::TurnCompleted { .. } => {
                    pending_messages.clear();
                }
                TaskEvent::FileChanged { path, .. } => {
                    let safe = path.replace(['\r', '\n'], " ");
                    if !safe.trim().is_empty() {
                        changed_files.insert(safe);
                    }
                }
                _ => {}
            }
        }
    }

    if !is_scratch && let Ok(diff_list) = diffs.diff_task(&task.id).await {
        for item in diff_list {
            let safe = item.path.replace(['\r', '\n'], " ");
            if !safe.trim().is_empty() {
                changed_files.insert(safe);
            }
        }
    }

    let mut out = String::new();
    let _ = writeln!(out, "任务标题：{}", compact_single_line(&task.title, 200));
    if is_scratch {
        let _ = writeln!(out, "工作区：自由聊天（无项目目录）");
    } else if let Some(ws) = workspace {
        let _ = writeln!(out, "工作区：{}", compact_single_line(&ws.name, 160));
    }
    if let Some(wt) = &task.worktree {
        let _ = writeln!(
            out,
            "Worktree 分支：{}（基线：{}）",
            wt.branch, wt.base_branch
        );
    }
    let _ = writeln!(out, "主任务 Agent：{}", task.provider);
    let _ = writeln!(out, "主任务状态：{:?}", task.status);

    if let Some(goal) = initial_goal {
        let _ = writeln!(out, "\n### 初始目标\n{goal}");
    }

    let recent_start = turns.len().saturating_sub(RECENT_TURNS_LIMIT);
    let recent = &turns[recent_start..];
    if !recent.is_empty() {
        let _ = writeln!(out, "\n### 最近 {} 轮对话摘录", recent.len());
        for turn in recent {
            let _ = write!(
                out,
                "- 第 {} 轮 用户：{}",
                turn.index,
                if turn.user.is_empty() {
                    "（无文本）"
                } else {
                    turn.user.as_str()
                }
            );
            if !turn.steered.is_empty() {
                let _ = write!(out, "（追加：{}）", turn.steered.join("；"));
            }
            let _ = writeln!(out);
            if !turn.assistant.is_empty() {
                let _ = writeln!(out, "  助手：{}", turn.assistant);
            }
        }
    }

    if !changed_files.is_empty() {
        let _ = writeln!(out, "\n### 当前改动文件（共 {} 个）", changed_files.len());
        for path in changed_files.iter().take(MAX_CHANGED_FILES) {
            let _ = writeln!(out, "- `{path}`");
        }
        if changed_files.len() > MAX_CHANGED_FILES {
            let _ = writeln!(
                out,
                "- 另有 {} 个改动文件已省略。",
                changed_files.len() - MAX_CHANGED_FILES
            );
        }
    }

    Ok(truncate_chars(out.trim(), MAX_CONTEXT_CHARS))
}

fn build_isolated_btw_prompt(snapshot: &str, question: &str) -> String {
    format!(
        "这是主任务之外的一次性只读旁路提问（/btw）。\n\
         严格遵守以下红线：\n\
         1. 禁止修改、创建、删除、格式化或提交任何文件。\n\
         2. 禁止执行任何会改变文件、Git 状态或系统状态的命令。\n\
         3. 请结合下方主任务只读上下文快照，简洁、直接、准确地回答用户问题；支持 Markdown 排版。\n\n\
         <main_task_context>\n\
         {snapshot}\n\
         </main_task_context>\n\n\
         <side_question>\n\
         {question}\n\
         </side_question>"
    )
}

fn render_content_blocks(blocks: &[ContentBlock], max_chars: usize) -> String {
    let mut out = String::new();
    for block in blocks {
        if !out.is_empty() {
            append_bounded(&mut out, "\n", max_chars);
        }
        match block {
            ContentBlock::Text { text } => append_bounded(&mut out, text, max_chars),
            ContentBlock::FileRef { path, .. } => {
                append_bounded(&mut out, "附件：", max_chars);
                append_bounded(&mut out, path, max_chars);
            }
            ContentBlock::Image { .. } => append_bounded(&mut out, "〔图片附件〕", max_chars),
        }
    }
    out
}

fn append_bounded(target: &mut String, chunk: &str, max_chars: usize) {
    let current = target.chars().count();
    if current >= max_chars {
        return;
    }
    let remaining = max_chars - current;
    for ch in chunk.chars().take(remaining) {
        target.push(ch);
    }
}

fn compact_single_line(text: &str, max_chars: usize) -> String {
    let compact = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&compact, max_chars)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_none() {
        return prefix;
    }
    let mut clipped: String = prefix.chars().take(max_chars.saturating_sub(1)).collect();
    clipped.push('…');
    clipped
}

fn remaining_budget(started: Instant, timeout: Duration) -> Result<Duration> {
    timeout
        .checked_sub(started.elapsed())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| timeout_error(timeout))
}

fn timeout_error(timeout: Duration) -> BraidError {
    BraidError::new(
        BraidError::PROVIDER_UNAVAILABLE,
        format!("旁路提问超时（超过 {} 秒）。", timeout.as_secs().max(1)),
    )
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    use async_trait::async_trait;
    use braid_protocol::{
        ApprovalPolicy, ContentBlock, CreateTaskInput, ModelInfo, PermissionKind, PermissionOption,
        ProviderCapabilities, ProviderInfo, ProviderStatus, ProviderUsage, SideQuestionInput,
        SideQuestionMode, SshHostConfig, StopReason, TaskEvent, TaskPatch, TaskStatus, TurnId,
        Workspace,
    };
    use braid_store::Store;
    use parking_lot::Mutex;

    use super::*;
    use crate::BraidCore;
    use crate::provider::Provider;
    use crate::workspace::SCRATCH_WORKSPACE_ID;

    #[derive(Clone, Default)]
    struct RecordedEphemeralCall {
        task_id: String,
        cwd: String,
        model: Option<String>,
        approval_policy: Option<ApprovalPolicy>,
        prompt: String,
    }

    struct SideQuestionStubProvider {
        id: String,
        status: ProviderStatus,
        native_answer: Mutex<Option<Result<String>>>,
        hold_main_turn: AtomicBool,
        emit_permission_on_ephemeral: AtomicBool,
        hang_ephemeral: AtomicBool,
        fail_ephemeral_prompt: AtomicBool,
        emit_fatal_error_on_ephemeral: AtomicBool,
        ephemeral_reply: Mutex<String>,
        main_prompts: Arc<Mutex<Vec<String>>>,
        ephemeral_calls: Arc<Mutex<Vec<RecordedEphemeralCall>>>,
        permission_responses: Arc<Mutex<Vec<(String, String)>>>,
        ephemeral_shutdowns: Arc<AtomicUsize>,
        ephemeral_cancels: Arc<AtomicUsize>,
        native_calls: Arc<Mutex<Vec<String>>>,
    }

    impl SideQuestionStubProvider {
        fn new(id: &str) -> Self {
            Self {
                id: id.into(),
                status: ProviderStatus::Ready,
                native_answer: Mutex::new(None),
                hold_main_turn: AtomicBool::new(false),
                emit_permission_on_ephemeral: AtomicBool::new(false),
                hang_ephemeral: AtomicBool::new(false),
                fail_ephemeral_prompt: AtomicBool::new(false),
                emit_fatal_error_on_ephemeral: AtomicBool::new(false),
                ephemeral_reply: Mutex::new("隔离只读回答：选用方案 A 因为延迟更低。".into()),
                main_prompts: Arc::new(Mutex::new(Vec::new())),
                ephemeral_calls: Arc::new(Mutex::new(Vec::new())),
                permission_responses: Arc::new(Mutex::new(Vec::new())),
                ephemeral_shutdowns: Arc::new(AtomicUsize::new(0)),
                ephemeral_cancels: Arc::new(AtomicUsize::new(0)),
                native_calls: Arc::new(Mutex::new(Vec::new())),
            }
        }
    }

    struct SideQuestionStubSession {
        provider: Arc<SideQuestionStubProvider>,
        spec_task_id: String,
        spec_cwd: String,
        spec_model: Option<String>,
        spec_policy: ApprovalPolicy,
        session_id: String,
        sink: EventSink,
        is_ephemeral: bool,
    }

    #[async_trait]
    impl Provider for SideQuestionStubProvider {
        fn id(&self) -> String {
            self.id.clone()
        }

        fn display_name(&self) -> &str {
            &self.id
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id.clone(),
                display_name: self.id.clone(),
                status: self.status.clone(),
                version: Some("1.0.0".into()),
                executable: Some("stub".into()),
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: true,
                    images: false,
                    slash_commands: true,
                    plan: false,
                    usage: false,
                },
                status_detail: (self.status != ProviderStatus::Ready).then(|| "not ready".into()),
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            _spec: SessionSpec,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            panic!("use Arc wrapper for SideQuestionStubProvider");
        }

        async fn resume(
            &self,
            _spec: SessionSpec,
            _provider_session_id: &str,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            panic!("use Arc wrapper for SideQuestionStubProvider");
        }
    }

    /// Wrapper so `start` can share `Arc<SideQuestionStubProvider>` cleanly with sessions.
    struct ArcStubProvider(Arc<SideQuestionStubProvider>);

    #[async_trait]
    impl Provider for ArcStubProvider {
        fn id(&self) -> String {
            self.0.id()
        }

        fn display_name(&self) -> &str {
            self.0.display_name()
        }

        async fn probe(&self) -> ProviderInfo {
            self.0.probe().await
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            self.0.list_models().await
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            self.0.usage().await
        }

        async fn start(
            &self,
            spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            let is_ephemeral = spec.task_id.starts_with("btw-");
            let session_id = format!("sess-{}-{}", self.0.id, spec.task_id);
            sink.emit(
                None,
                TaskEvent::SessionStarted {
                    provider_session_id: session_id.clone(),
                    models: Vec::new(),
                    modes: Vec::new(),
                    current_model: spec.model.clone().or_else(|| Some("stub-default".into())),
                    current_mode: None,
                },
            );
            Ok(Box::new(SideQuestionStubSession {
                provider: Arc::clone(&self.0),
                spec_task_id: spec.task_id,
                spec_cwd: spec.cwd.to_string_lossy().into_owned(),
                spec_model: spec.model,
                spec_policy: spec.approval_policy,
                session_id,
                sink,
                is_ephemeral,
            }))
        }

        async fn resume(
            &self,
            spec: SessionSpec,
            _provider_session_id: &str,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            self.start(spec, sink).await
        }
    }

    #[async_trait]
    impl ProviderSession for SideQuestionStubSession {
        fn provider_session_id(&self) -> &str {
            &self.session_id
        }

        async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
            let text = content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");

            if !self.is_ephemeral {
                self.provider.main_prompts.lock().push(text);
                if self.provider.hold_main_turn.load(Ordering::SeqCst) {
                    return Ok(());
                }
                let sink = self.sink.clone();
                tokio::spawn(async move {
                    let item_id = format!("msg-{turn_id}");
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDelta {
                            item_id: item_id.clone(),
                            text: "主任务已完成方案 A 的核心实现。".into(),
                        },
                    );
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::FileChanged {
                            item_id: format!("fc-{turn_id}"),
                            path: "src/engine.rs".into(),
                            change: braid_protocol::FileChangeKind::Modified,
                            unified_diff: None,
                        },
                    );
                    sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage: None,
                            duration_ms: 8,
                        },
                    );
                });
                return Ok(());
            }

            self.provider
                .ephemeral_calls
                .lock()
                .push(RecordedEphemeralCall {
                    task_id: self.spec_task_id.clone(),
                    cwd: self.spec_cwd.clone(),
                    model: self.spec_model.clone(),
                    approval_policy: Some(self.spec_policy.clone()),
                    prompt: text,
                });

            if self.provider.hang_ephemeral.load(Ordering::SeqCst) {
                return Ok(());
            }

            if self.provider.fail_ephemeral_prompt.load(Ordering::SeqCst) {
                return Err(BraidError::new(
                    BraidError::INTERNAL,
                    "ephemeral prompt rejected",
                ));
            }

            if self
                .provider
                .emit_fatal_error_on_ephemeral
                .load(Ordering::SeqCst)
            {
                let sink = self.sink.clone();
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id),
                        TaskEvent::Error {
                            message: "upstream rate limit exceeded".into(),
                            recoverable: false,
                            raw: None,
                        },
                    );
                });
                return Ok(());
            }

            let sink = self.sink.clone();
            let emit_perm = self
                .provider
                .emit_permission_on_ephemeral
                .load(Ordering::SeqCst);
            let reply = self.provider.ephemeral_reply.lock().clone();
            let perm_log = Arc::clone(&self.provider.permission_responses);
            tokio::spawn(async move {
                if emit_perm {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::PermissionRequested {
                            request_id: "perm-write-1".into(),
                            item_id: Some("tool-1".into()),
                            title: "Run rm -rf /tmp/demo".into(),
                            detail: None,
                            options: vec![
                                PermissionOption {
                                    id: "allow_once".into(),
                                    label: "Allow".into(),
                                    kind: PermissionKind::AllowOnce,
                                },
                                PermissionOption {
                                    id: "reject_once".into(),
                                    label: "Reject".into(),
                                    kind: PermissionKind::RejectOnce,
                                },
                            ],
                        },
                    );
                    // Wait briefly until auto-reject arrives before replying.
                    for _ in 0..50 {
                        if !perm_log.lock().is_empty() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
                let item_id = format!("btw-msg-{turn_id}");
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: item_id.clone(),
                        text: reply,
                    },
                );
                sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id,
                        stop_reason: StopReason::EndTurn,
                        usage: None,
                        duration_ms: 12,
                    },
                );
            });
            Ok(())
        }

        async fn cancel(&self) -> Result<()> {
            if self.is_ephemeral {
                self.provider
                    .ephemeral_cancels
                    .fetch_add(1, Ordering::SeqCst);
            }
            Ok(())
        }

        async fn set_model(&self, _model: &str) -> Result<()> {
            Ok(())
        }

        async fn set_mode(&self, _mode: &str) -> Result<()> {
            Ok(())
        }

        async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
            self.provider
                .permission_responses
                .lock()
                .push((request_id.to_owned(), option_id.to_owned()));
            Ok(())
        }

        async fn side_question(&self, question: &str) -> Result<String> {
            self.provider.native_calls.lock().push(question.to_owned());
            match self.provider.native_answer.lock().clone() {
                Some(res) => res,
                None => Err(BraidError::not_implemented("side question")),
            }
        }

        async fn shutdown(&self) -> Result<()> {
            if self.is_ephemeral {
                self.provider
                    .ephemeral_shutdowns
                    .fetch_add(1, Ordering::SeqCst);
            }
            Ok(())
        }
    }

    async fn wait_status(core: &BraidCore, task_id: &str, expected: TaskStatus) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if core.task_get(task_id).await.unwrap().status == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("timed out waiting for status");
    }

    #[tokio::test]
    async fn native_track_succeeds_without_spawning_ephemeral_session() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let project = dir.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let core = BraidCore::with_git(store, None);

        let minimax = Arc::new(SideQuestionStubProvider::new("minimax"));
        *minimax.native_answer.lock() = Some(Ok("原生旁路答复：复用共享连接池。".into()));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&minimax))));

        let ws = core.workspace_add(project.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id,
                provider: "minimax".into(),
                model: Some("MiniMax-M1".into()),
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("原生旁路任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "请设计连接池".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &task.id, TaskStatus::Idle).await;

        let res = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "  为什么用共享池？  ".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap();

        assert_eq!(res.mode, SideQuestionMode::Native);
        assert_eq!(res.answer, "原生旁路答复：复用共享连接池。");
        assert_eq!(res.provider, "minimax");
        assert_eq!(res.model.as_deref(), Some("MiniMax-M1"));
        assert_eq!(*minimax.native_calls.lock(), vec!["为什么用共享池？"]);
        assert!(minimax.ephemeral_calls.lock().is_empty());

        core.shutdown().await;
    }

    #[tokio::test]
    async fn isolated_fallback_preserves_running_turn_rejects_approvals_and_shuts_down() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let project = dir.path().join("中文 项目");
        std::fs::create_dir_all(&project).unwrap();
        let core = BraidCore::with_git(store, None);

        let codex = Arc::new(SideQuestionStubProvider::new("codex"));
        codex
            .emit_permission_on_ephemeral
            .store(true, Ordering::SeqCst);
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&codex))));

        let ws = core.workspace_add(project.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id,
                provider: "codex".into(),
                model: Some("gpt-5.3-codex".into()),
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::FullAuto,
                use_worktree: false,
                base_branch: None,
                title: Some("实现缓存层".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "初始目标：用方案 A 实现高并发缓存层".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &task.id, TaskStatus::Idle).await;

        // Start a second turn that stays Running so we prove /btw never blocks or interrupts it.
        codex.hold_main_turn.store(true, Ordering::SeqCst);
        core.task_prompt(
            &task.id,
            vec![ContentBlock::Text {
                text: "继续优化内存淘汰策略".into(),
            }],
        )
        .await
        .unwrap();
        wait_status(&core, &task.id, TaskStatus::Running).await;
        core.event_bus().flush().await;

        let tasks_before = core.task_list(None).await.unwrap().len();
        let turns_before = core.store().turns().list_by_task(&task.id).await.unwrap();
        let events_before = core.task_events(&task.id, 0, 500).await.unwrap();
        let main_prompts_before = codex.main_prompts.lock().len();

        let res = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "为什么刚才选方案 A？".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap();

        assert_eq!(res.mode, SideQuestionMode::Isolated);
        assert_eq!(res.provider, "codex");
        assert_eq!(res.model.as_deref(), Some("gpt-5.3-codex"));
        assert!(res.answer.contains("方案 A"));

        // 1. Ephemeral session used ApprovalPolicy::Ask (even though main task is FullAuto!)
        //    and received goal, recent turn excerpt, changed file, and user question.
        let calls = codex.ephemeral_calls.lock().clone();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].task_id.starts_with("btw-"));
        assert_eq!(calls[0].cwd, task.cwd);
        assert_eq!(calls[0].model.as_deref(), Some("gpt-5.3-codex"));
        assert_eq!(calls[0].approval_policy, Some(ApprovalPolicy::Ask));
        assert!(calls[0].prompt.contains("实现缓存层"));
        assert!(calls[0].prompt.contains("用方案 A 实现高并发缓存层"));
        assert!(calls[0].prompt.contains("主任务已完成方案 A 的核心实现"));
        assert!(calls[0].prompt.contains("src/engine.rs"));
        assert!(calls[0].prompt.contains("为什么刚才选方案 A？"));

        // 2. Permission request during ephemeral session was automatically rejected.
        assert_eq!(
            *codex.permission_responses.lock(),
            vec![("perm-write-1".to_owned(), "reject_once".to_owned())]
        );

        // 3. Disposable session was unconditionally shut down.
        assert_eq!(codex.ephemeral_shutdowns.load(Ordering::SeqCst), 1);

        // 4. Main task remained Running; zero SQLite writes to tasks, turns, or events!
        core.event_bus().flush().await;
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );
        assert_eq!(core.task_list(None).await.unwrap().len(), tasks_before);
        assert_eq!(
            core.store()
                .turns()
                .list_by_task(&task.id)
                .await
                .unwrap()
                .len(),
            turns_before.len()
        );
        assert_eq!(
            core.task_events(&task.id, 0, 500).await.unwrap().len(),
            events_before.len()
        );
        assert_eq!(codex.main_prompts.lock().len(), main_prompts_before);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn disconnected_session_and_provider_switch_use_isolated_track() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let project = dir.path().join("repo");
        std::fs::create_dir_all(&project).unwrap();
        let core = BraidCore::with_git(store, None);

        let minimax = Arc::new(SideQuestionStubProvider::new("minimax"));
        *minimax.native_answer.lock() = Some(Ok("native".into()));
        let claude = Arc::new(SideQuestionStubProvider::new("claude"));
        *claude.ephemeral_reply.lock() = "Claude 隔离答疑结果".into();
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&minimax))));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&claude))));

        let ws = core.workspace_add(project.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id,
                provider: "minimax".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("休眠与切 Agent 测试".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "帮我重构配置模块".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &task.id, TaskStatus::Idle).await;

        // Switching provider forces Isolated track even when main MiniMax session is live.
        let switched = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "Claude 怎么看这个设计？".into(),
                provider: Some("claude".into()),
                model: Some("claude-sonnet-4".into()),
            })
            .await
            .unwrap();
        assert_eq!(switched.mode, SideQuestionMode::Isolated);
        assert_eq!(switched.provider, "claude");
        assert_eq!(switched.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(switched.answer, "Claude 隔离答疑结果");
        assert!(minimax.native_calls.lock().is_empty());
        assert_eq!(claude.ephemeral_shutdowns.load(Ordering::SeqCst), 1);

        // Hibernating MiniMax -> Disconnected status -> falls back to Isolated seamlessly.
        let hibernated = core
            .hibernate_idle_provider_sessions("minimax")
            .await
            .unwrap();
        assert_eq!(hibernated, 1);
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Disconnected
        );

        let offline_res = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "休眠后还能问吗？".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(offline_res.mode, SideQuestionMode::Isolated);
        assert_eq!(offline_res.provider, "minimax");
        assert_eq!(minimax.ephemeral_shutdowns.load(Ordering::SeqCst), 1);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn timeout_cancels_and_shuts_down_ephemeral_session_without_leak() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let project = dir.path().join("repo");
        std::fs::create_dir_all(&project).unwrap();
        let core = BraidCore::with_git(store, None);

        let agy = Arc::new(SideQuestionStubProvider::new("agy"));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&agy))));

        let ws = core.workspace_add(project.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id,
                provider: "agy".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("超时清理测试".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "开始".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &task.id, TaskStatus::Idle).await;

        agy.hang_ephemeral.store(true, Ordering::SeqCst);

        let err = core
            .task_side_question_v2_with_timeout(
                SideQuestionInput {
                    task_id: task.id.clone(),
                    question: "会超时吗？".into(),
                    provider: None,
                    model: None,
                },
                Duration::from_millis(80),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::PROVIDER_UNAVAILABLE);
        assert!(err.message.contains("超时"));
        assert_eq!(agy.ephemeral_cancels.load(Ordering::SeqCst), 1);
        assert_eq!(agy.ephemeral_shutdowns.load(Ordering::SeqCst), 1);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn validates_question_bounds_archived_state_and_ssh_host_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let project = dir.path().join("local-repo");
        std::fs::create_dir_all(&project).unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let local_codex = Arc::new(SideQuestionStubProvider::new("codex"));
        let remote_a = Arc::new(SideQuestionStubProvider::new("ssh:host-a:codex"));
        let remote_b = Arc::new(SideQuestionStubProvider::new("ssh:host-b:claude"));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&local_codex))));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&remote_a))));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&remote_b))));

        let ws = core.workspace_add(project.to_str().unwrap()).await.unwrap();
        let local_task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("校验测试".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "hello".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &local_task.id, TaskStatus::Idle).await;

        // 1. Empty & > 4096 chars rejected with CONFLICT.
        for bad in ["   ", &"问".repeat(4097)] {
            let err = core
                .task_side_question_v2(SideQuestionInput {
                    task_id: local_task.id.clone(),
                    question: bad.into(),
                    provider: None,
                    model: None,
                })
                .await
                .unwrap_err();
            assert_eq!(err.code, BraidError::CONFLICT);
        }

        // 2. Local workspace rejects SSH provider override.
        let cross_err = core
            .task_side_question_v2(SideQuestionInput {
                task_id: local_task.id.clone(),
                question: "能跨主机吗？".into(),
                provider: Some("ssh:host-a:codex".into()),
                model: None,
            })
            .await
            .unwrap_err();
        assert_eq!(cross_err.code, BraidError::CONFLICT);

        // 3. SSH workspace accepts same-host provider and rejects local / other-host providers.
        let host_a = SshHostConfig {
            id: "host-a".into(),
            name: "Host A".into(),
            host: "10.0.0.1".into(),
            port: None,
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: Vec::new(),
            default_remote_root: Some("/srv".into()),
            agy_command: None,
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            claude_command: None,
            enabled: true,
        };
        store.ssh_hosts().save(&host_a).await.unwrap();
        let remote_ws = Workspace {
            id: "ws-remote-a".into(),
            name: "Remote A".into(),
            path: "/srv/app".into(),
            is_git: false,
            default_provider: None,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
            ssh_host_id: Some("host-a".into()),
            pinned: false,
            archived: false,
            created_at: 1,
        };
        store.workspaces().insert(&remote_ws).await.unwrap();
        let remote_task = core
            .task_create(CreateTaskInput {
                workspace_id: remote_ws.id,
                provider: "ssh:host-a:codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("远端任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "检查远端服务".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &remote_task.id, TaskStatus::Idle).await;

        // Same-host succeeds.
        let ok = core
            .task_side_question_v2(SideQuestionInput {
                task_id: remote_task.id.clone(),
                question: "远端状态如何？".into(),
                provider: Some("ssh:host-a:codex".into()),
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(ok.mode, SideQuestionMode::Isolated);
        assert_eq!(ok.provider, "ssh:host-a:codex");

        // Local provider on SSH workspace -> rejected.
        assert_eq!(
            core.task_side_question_v2(SideQuestionInput {
                task_id: remote_task.id.clone(),
                question: "跨到本机？".into(),
                provider: Some("codex".into()),
                model: None,
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        // Different SSH host -> rejected.
        assert_eq!(
            core.task_side_question_v2(SideQuestionInput {
                task_id: remote_task.id.clone(),
                question: "跨到 host-b？".into(),
                provider: Some("ssh:host-b:claude".into()),
                model: None,
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        // 4. Archived task rejected.
        core.task_update(
            &local_task.id,
            TaskPatch {
                title: None,
                pinned: None,
                archived: Some(true),
                unread: None,
                approval_policy: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            core.task_side_question_v2(SideQuestionInput {
                task_id: local_task.id.clone(),
                question: "归档后提问".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        // 5. Scratch session accepts any ready local provider.
        let scratch_task = core
            .task_create(CreateTaskInput {
                workspace_id: SCRATCH_WORKSPACE_ID.into(),
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("自由聊".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "随便聊聊".into(),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &scratch_task.id, TaskStatus::Idle).await;
        let scratch_res = core
            .task_side_question_v2(SideQuestionInput {
                task_id: scratch_task.id,
                question: "自由聊旁路提问".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(scratch_res.mode, SideQuestionMode::Isolated);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn ephemeral_error_paths_still_shut_down_and_snapshot_bounds_6000_chars() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let project = dir.path().join("bounded-repo");
        std::fs::create_dir_all(&project).unwrap();
        let core = BraidCore::with_git(store, None);

        let claude = Arc::new(SideQuestionStubProvider::new("claude"));
        core.register_provider(Arc::new(ArcStubProvider(Arc::clone(&claude))));

        let ws = core.workspace_add(project.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id,
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("多轮上下文裁剪测试".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: format!("初始目标-1 {}", "目标详情".repeat(400)),
                }],
            })
            .await
            .unwrap();
        wait_status(&core, &task.id, TaskStatus::Idle).await;

        // Add 5 more turns (total 6 turns) so only turns 3..=6 appear in the recent 4-turn excerpt.
        for idx in 2..=6 {
            core.task_prompt(
                &task.id,
                vec![ContentBlock::Text {
                    text: format!("第{idx}轮问题-MARKER-{idx} {}", "补充上下文".repeat(300)),
                }],
            )
            .await
            .unwrap();
            wait_status(&core, &task.id, TaskStatus::Idle).await;
        }

        // 1. Prompt error still shuts down the disposable session.
        claude.fail_ephemeral_prompt.store(true, Ordering::SeqCst);
        let prompt_err = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "prompt 失败能回收吗？".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap_err();
        assert_eq!(prompt_err.code, BraidError::INTERNAL);
        assert_eq!(claude.ephemeral_shutdowns.load(Ordering::SeqCst), 1);
        claude.fail_ephemeral_prompt.store(false, Ordering::SeqCst);

        // 2. Non-recoverable TaskEvent::Error still shuts down the disposable session.
        claude
            .emit_fatal_error_on_ephemeral
            .store(true, Ordering::SeqCst);
        let event_err = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "事件报错能回收吗？".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap_err();
        assert!(event_err.message.contains("rate limit"));
        assert_eq!(claude.ephemeral_shutdowns.load(Ordering::SeqCst), 2);
        claude
            .emit_fatal_error_on_ephemeral
            .store(false, Ordering::SeqCst);

        // 3. Verify snapshot includes initial goal + recent 4 turns (turns 3..=6, omitting turn 2)
        //    and stays strictly within MAX_CONTEXT_CHARS (6,000 chars).
        let ok = core
            .task_side_question_v2(SideQuestionInput {
                task_id: task.id.clone(),
                question: "检查快照裁剪".into(),
                provider: None,
                model: None,
            })
            .await
            .unwrap();
        assert_eq!(ok.mode, SideQuestionMode::Isolated);
        assert_eq!(claude.ephemeral_shutdowns.load(Ordering::SeqCst), 3);

        let last_prompt = claude.ephemeral_calls.lock().last().unwrap().prompt.clone();
        let start =
            last_prompt.find("<main_task_context>\n").unwrap() + "<main_task_context>\n".len();
        let end = last_prompt.find("\n</main_task_context>").unwrap();
        let snapshot = &last_prompt[start..end];
        assert!(snapshot.chars().count() <= MAX_CONTEXT_CHARS);
        assert!(snapshot.contains("初始目标-1"));
        assert!(!snapshot.contains("MARKER-2"));
        assert!(snapshot.contains("MARKER-3"));
        assert!(snapshot.contains("MARKER-6"));

        core.shutdown().await;
    }

    #[test]
    fn context_snapshot_truncation_never_exceeds_6000_chars() {
        let huge = "中".repeat(12_000);
        let clipped = truncate_chars(&huge, MAX_CONTEXT_CHARS);
        assert_eq!(clipped.chars().count(), MAX_CONTEXT_CHARS);
        assert!(clipped.ends_with('…'));
    }
}
