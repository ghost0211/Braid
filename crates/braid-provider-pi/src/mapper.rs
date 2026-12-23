//! Pure-function event mapper translating Pi `--mode rpc` session events and
//! `extension_ui_request` records into Braid [`TaskEvent`]s.
//!
//! Designed with zero I/O so both live sessions and offline unit/replay tests
//! exercise the exact same state machine.

use std::collections::{HashMap, HashSet};

use braid_protocol::{
    ContentBlock, FileLocation, NoticeLevel, PermissionKind, PermissionOption, PlanEntry,
    PlanStatus, QuestionAnswer, QuestionItem, QuestionOption, QuestionReplyMode, StopReason,
    TaskEvent, TokenUsage, ToolKind, ToolOutput, ToolStatus, TurnId,
};
use serde_json::{Value, json};
use ulid::Ulid;

use crate::types::{PiExtensionUiRequest, PiSessionStatsData, PiSessionTokens, PiUsage};

/// Upper bound on displayed live tool output (256 KiB).
const MAX_TOOL_OUTPUT_BYTES: usize = 256 * 1024;

/// Prompt payload formatted for Pi's `prompt` RPC command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PiPromptPayload {
    pub message: String,
    pub images: Vec<Value>,
}

/// Converts Braid [`ContentBlock`]s into Pi's `(message, images)` payload.
///
/// [`ContentBlock::FileRef`] is strictly formatted as a path reference (`@{path}` or
/// `@{path}:{start}-{end}`); file contents are NEVER read from disk.
pub fn content_blocks_to_pi_prompt(content: &[ContentBlock]) -> PiPromptPayload {
    let mut message_parts = Vec::new();
    let mut images = Vec::new();

    for block in content {
        match block {
            ContentBlock::Text { text } => {
                if !text.is_empty() {
                    message_parts.push(text.clone());
                }
            }
            ContentBlock::FileRef { path, range } => {
                let reference = match range {
                    Some((start, end)) => format!("@{path}:{start}-{end}"),
                    None => format!("@{path}"),
                };
                message_parts.push(reference);
            }
            ContentBlock::Image {
                mime_type,
                data_base64,
            } => {
                let mime = if mime_type.trim().is_empty() {
                    "image/png"
                } else {
                    mime_type.trim()
                };
                images.push(json!({
                    "type": "image",
                    "data": data_base64,
                    "mimeType": mime,
                }));
            }
        }
    }

    PiPromptPayload {
        message: message_parts.join("\n"),
        images,
    }
}

/// Classifies a Pi tool name into a Braid [`ToolKind`].
pub fn classify_pi_tool_kind(tool_name: &str) -> ToolKind {
    let lower = tool_name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "read" | "grep" | "find" | "ls" => ToolKind::Read,
        "edit" | "write" => ToolKind::Edit,
        "bash" | "powershell" => ToolKind::Execute,
        "delete" | "remove" => ToolKind::Delete,
        "move" | "rename" => ToolKind::Move,
        "fetch" | "web_fetch" | "webfetch" => ToolKind::Fetch,
        "subagent" | "agent" | "task" | "invoke_subagent" | "spawn_agent" | "delegate" => {
            ToolKind::Subagent
        }
        name if name.starts_with("mcp__") => ToolKind::Mcp,
        _ => ToolKind::Other,
    }
}

/// Deferred Pi extension dialog awaiting user response via `respond_permission`.
#[derive(Debug, Clone)]
pub struct PendingExtensionDialog {
    pub wire_id: String,
    pub kind: ExtensionDialogKind,
}

/// Supported blocking Pi extension UI approval dialog variants.
#[derive(Debug, Clone)]
pub enum ExtensionDialogKind {
    Confirm,
}

impl PendingExtensionDialog {
    /// Builds the `extension_ui_response` JSON frame for `option_id`.
    pub fn build_reply(&self, option_id: &str) -> Value {
        match &self.kind {
            ExtensionDialogKind::Confirm => match option_id {
                "confirm" | "allow" | "allow_once" | "allow_always" | "accept" => json!({
                    "type": "extension_ui_response",
                    "id": self.wire_id,
                    "confirmed": true,
                }),
                _ => json!({
                    "type": "extension_ui_response",
                    "id": self.wire_id,
                    "confirmed": false,
                }),
            },
        }
    }

    /// Builds a cancellation response used during `cancel()` or `shutdown()`.
    pub fn build_cancel_reply(&self) -> Value {
        json!({
            "type": "extension_ui_response",
            "id": self.wire_id,
            "cancelled": true,
        })
    }
}

/// Deferred Pi extension questionnaire awaiting user response via `respond_question`.
#[derive(Debug, Clone)]
pub struct PendingExtensionQuestion {
    pub wire_id: String,
    pub kind: ExtensionQuestionKind,
}

/// Supported blocking Pi extension UI questionnaire variants (`select` / `input` / `editor`).
#[derive(Debug, Clone)]
pub enum ExtensionQuestionKind {
    Select { options: Vec<String> },
    Input,
    Editor,
}

impl PendingExtensionQuestion {
    /// Builds the `extension_ui_response` JSON frame for `respond_question`.
    pub fn build_reply(&self, answers: &[QuestionAnswer], dismissed: bool) -> Value {
        if dismissed {
            return self.build_cancel_reply();
        }
        let Some(ans) = answers.first() else {
            return self.build_cancel_reply();
        };

        match &self.kind {
            ExtensionQuestionKind::Select { options } => {
                if let Some(opt_id) = ans.selected_option_ids.first() {
                    if let Some(idx_str) = opt_id.strip_prefix("opt:")
                        && let Ok(idx) = idx_str.parse::<usize>()
                        && let Some(selected) = options.get(idx)
                    {
                        return json!({
                            "type": "extension_ui_response",
                            "id": self.wire_id,
                            "value": selected,
                        });
                    }
                    if let Some(exact) = options.iter().find(|opt| opt.as_str() == opt_id.as_str())
                    {
                        return json!({
                            "type": "extension_ui_response",
                            "id": self.wire_id,
                            "value": exact,
                        });
                    }
                }
                if let Some(label) = ans.selected_labels.first()
                    && let Some(exact) = options.iter().find(|opt| opt.as_str() == label.as_str())
                {
                    return json!({
                        "type": "extension_ui_response",
                        "id": self.wire_id,
                        "value": exact,
                    });
                }
                if let Some(custom) = ans.custom_text.as_deref()
                    && let Some(exact) = options.iter().find(|opt| opt.as_str() == custom)
                {
                    return json!({
                        "type": "extension_ui_response",
                        "id": self.wire_id,
                        "value": exact,
                    });
                }
                self.build_cancel_reply()
            }
            ExtensionQuestionKind::Input | ExtensionQuestionKind::Editor => {
                let value = ans
                    .custom_text
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        ans.selected_labels
                            .first()
                            .map(String::as_str)
                            .filter(|s| !s.trim().is_empty())
                    })
                    .or_else(|| {
                        ans.selected_option_ids
                            .first()
                            .map(String::as_str)
                            .filter(|s| !s.trim().is_empty())
                    });
                match value {
                    Some(text) => json!({
                        "type": "extension_ui_response",
                        "id": self.wire_id,
                        "value": text,
                    }),
                    None => self.build_cancel_reply(),
                }
            }
        }
    }

    /// Builds a cancellation response used during dismiss, `cancel()`, or `shutdown()`.
    pub fn build_cancel_reply(&self) -> Value {
        json!({
            "type": "extension_ui_response",
            "id": self.wire_id,
            "cancelled": true,
        })
    }
}

/// Outcome of mapping an inbound `extension_ui_request`.
#[derive(Debug)]
pub enum ExtensionUiOutcome {
    /// No wire reply needed; emit these optional Braid events (e.g. `Notice`).
    FireAndForget(Vec<TaskEvent>),
    /// Immediately send `reply` back to Pi (e.g. empty `select` options) and emit `events`.
    ImmediateReply {
        reply: Value,
        events: Vec<TaskEvent>,
    },
    /// Emit `PermissionRequested` and store `pending` until `respond_permission(request_id, ...)`.
    PromptPermission {
        request_id: String,
        pending: PendingExtensionDialog,
        events: Vec<TaskEvent>,
    },
    /// Emit `QuestionRequested` (`BlockingRpc`) and store `pending` until `respond_question(...)`.
    ///
    /// Routes through `QuestionBroker` rather than `ApprovalBroker` so `FullAuto` approval
    /// policies never auto-click extension UI selectors or trigger multi-select loops.
    PromptQuestion {
        request_id: String,
        pending: PendingExtensionQuestion,
        events: Vec<TaskEvent>,
    },
}

/// Pure-function state machine mapping Pi RPC session events for one session.
pub struct PiMapper {
    instance_id: String,
    message_seq: u64,
    open_text_items: HashMap<usize, String>,
    streamed_text_indices: HashSet<usize>,
    closed_text_indices: HashSet<usize>,
    open_thinking_items: HashMap<usize, String>,
    streamed_thinking_indices: HashSet<usize>,
    closed_thinking_indices: HashSet<usize>,
    started_tools: HashSet<String>,
    tool_kinds: HashMap<String, ToolKind>,
    tool_names: HashMap<String, String>,
    tool_args: HashMap<String, Value>,
    /// Cumulative usage from finalized assistant messages during the active Braid turn.
    completed_turn_input: u64,
    completed_turn_output: u64,
    completed_turn_cached: u64,
    completed_turn_reasoning: u64,
    saw_completed_usage: bool,
    /// Latest streaming `message_update.usage` for the in-flight assistant message.
    inflight_usage: Option<PiUsage>,
    /// Latest context window size known from the selected model or `get_session_stats`.
    known_context_window: Option<u64>,
    /// Session cumulative token baseline captured at the start of the active Braid turn.
    turn_start_session_tokens: Option<PiSessionTokens>,
    /// Last assistant message terminal stopReason (`"stop"`, `"length"`, `"error"`, `"aborted"`).
    last_assistant_stop_reason: Option<String>,
    /// Last assistant errorMessage, emitted once on turn failure.
    last_assistant_error: Option<String>,
    emitted_turn_error: bool,
}

impl Default for PiMapper {
    fn default() -> Self {
        Self::new()
    }
}

impl PiMapper {
    /// Creates a fresh [`PiMapper`].
    pub fn new() -> Self {
        Self {
            instance_id: Ulid::generate().to_string(),
            message_seq: 0,
            open_text_items: HashMap::new(),
            streamed_text_indices: HashSet::new(),
            closed_text_indices: HashSet::new(),
            open_thinking_items: HashMap::new(),
            streamed_thinking_indices: HashSet::new(),
            closed_thinking_indices: HashSet::new(),
            started_tools: HashSet::new(),
            tool_kinds: HashMap::new(),
            tool_names: HashMap::new(),
            tool_args: HashMap::new(),
            completed_turn_input: 0,
            completed_turn_output: 0,
            completed_turn_cached: 0,
            completed_turn_reasoning: 0,
            saw_completed_usage: false,
            inflight_usage: None,
            known_context_window: None,
            turn_start_session_tokens: None,
            last_assistant_stop_reason: None,
            last_assistant_error: None,
            emitted_turn_error: false,
        }
    }

    /// Updates the known model context window (e.g. from `get_state.model.contextWindow`).
    pub fn set_context_window(&mut self, context_window: Option<u64>) {
        if let Some(w) = context_window.filter(|&w| w > 0) {
            self.known_context_window = Some(w);
        }
    }

    /// Resets per-turn accumulators at the start of a new Braid turn.
    pub fn begin_turn(&mut self, session_tokens_baseline: Option<PiSessionTokens>) {
        self.completed_turn_input = 0;
        self.completed_turn_output = 0;
        self.completed_turn_cached = 0;
        self.completed_turn_reasoning = 0;
        self.saw_completed_usage = false;
        self.inflight_usage = None;
        self.last_assistant_stop_reason = None;
        self.last_assistant_error = None;
        self.emitted_turn_error = false;
        self.tool_args.clear();
        if let Some(baseline) = session_tokens_baseline {
            self.turn_start_session_tokens = Some(baseline);
        }
    }

    /// Closes any still-open streaming text or thinking blocks in deterministic order.
    pub fn finish_open_streams(&mut self) -> Vec<TaskEvent> {
        let mut events = Vec::new();

        let mut think_keys: Vec<usize> = self.open_thinking_items.keys().copied().collect();
        think_keys.sort_unstable();
        for idx in think_keys {
            if let Some(item_id) = self.open_thinking_items.remove(&idx) {
                self.closed_thinking_indices.insert(idx);
                if self.streamed_thinking_indices.contains(&idx) {
                    events.push(TaskEvent::ReasoningDone {
                        item_id,
                        duration_ms: None,
                    });
                }
            }
        }

        let mut text_keys: Vec<usize> = self.open_text_items.keys().copied().collect();
        text_keys.sort_unstable();
        for idx in text_keys {
            if let Some(item_id) = self.open_text_items.remove(&idx) {
                self.closed_text_indices.insert(idx);
                if self.streamed_text_indices.contains(&idx) {
                    events.push(TaskEvent::MessageDone { item_id });
                }
            }
        }

        events
    }

    /// Maps an inbound Pi session event (excluding `agent_settled`, which is finalized
    /// via [`Self::finalize_turn`]).
    pub fn map_event(&mut self, event_type: &str, raw: &Value) -> Vec<TaskEvent> {
        match event_type {
            "message_start" => self.map_message_start(raw),
            "message_update" => self.map_message_update(raw),
            "message_end" => self.map_message_end(raw),
            "tool_execution_start" => self.map_tool_execution_start(raw),
            "tool_execution_update" => self.map_tool_execution_update(raw),
            "tool_execution_end" => self.map_tool_execution_end(raw),
            "auto_retry_start" => self.map_auto_retry_start(raw),
            "auto_retry_end" => self.map_auto_retry_end(raw),
            "compaction_start" | "auto_compaction_start" => self.map_compaction_start(raw),
            "compaction_end" | "auto_compaction_end" => self.map_compaction_end(raw),
            "extension_error" => self.map_extension_error(raw),
            "session_info_changed" => self.map_session_info_changed(raw),
            _ => Vec::new(),
        }
    }

    /// Maps an inbound `extension_ui_request` frame into fire-and-forget events,
    /// a Braid approval prompt (`confirm`), or a blocking interactive questionnaire
    /// (`select` / `input` / `editor`).
    pub fn map_extension_ui_request(&self, req: &PiExtensionUiRequest) -> ExtensionUiOutcome {
        match req.method.as_str() {
            "notify" => {
                let message = req
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("");
                if message.is_empty() {
                    return ExtensionUiOutcome::FireAndForget(Vec::new());
                }
                let level = match req.notify_type.as_deref() {
                    Some("error") => NoticeLevel::Error,
                    Some("warning") => NoticeLevel::Warning,
                    _ => NoticeLevel::Info,
                };
                ExtensionUiOutcome::FireAndForget(vec![TaskEvent::Notice {
                    level,
                    message: message.to_string(),
                }])
            }
            "setStatus" | "setWidget" | "setTitle" | "set_editor_text" => {
                ExtensionUiOutcome::FireAndForget(Vec::new())
            }
            "confirm" => {
                let request_id = Ulid::generate().to_string();
                let ext_source = req.effective_extension_source();
                let prefix = match ext_source {
                    Some(ext) => format!("[Pi 扩展确认 · {ext}]"),
                    None => "[Pi 扩展确认]".to_string(),
                };
                let raw_title = req
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let title = match raw_title {
                    Some(t) if t.starts_with("[Pi 扩展确认") || t.starts_with("Pi 扩展确认") => {
                        t.to_string()
                    }
                    Some(t) => format!("{prefix} {t}"),
                    None => match ext_source {
                        Some(ext) => format!("Pi 扩展确认 · {ext}"),
                        None => "Pi 扩展确认".to_string(),
                    },
                };
                let source_line = match ext_source {
                    Some(ext) => format!("来源：Pi 扩展（{ext}）确认请求，非工具调用审批"),
                    None => "来源：Pi 扩展确认请求，非工具调用审批".to_string(),
                };
                let detail = match req
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(msg) => Some(format!("{source_line}\n{msg}")),
                    None => Some(source_line),
                };
                let options = vec![
                    PermissionOption {
                        id: "confirm".into(),
                        label: "确认".into(),
                        kind: PermissionKind::AllowOnce,
                    },
                    PermissionOption {
                        id: "cancel".into(),
                        label: "取消".into(),
                        kind: PermissionKind::RejectOnce,
                    },
                ];
                ExtensionUiOutcome::PromptPermission {
                    request_id: request_id.clone(),
                    pending: PendingExtensionDialog {
                        wire_id: req.id.clone(),
                        kind: ExtensionDialogKind::Confirm,
                    },
                    events: vec![TaskEvent::PermissionRequested {
                        request_id,
                        item_id: None,
                        title,
                        detail,
                        options,
                    }],
                }
            }
            "select" => {
                let raw_options = req.options.clone().unwrap_or_default();
                if raw_options.is_empty() {
                    return ExtensionUiOutcome::ImmediateReply {
                        reply: json!({
                            "type": "extension_ui_response",
                            "id": req.id,
                            "cancelled": true,
                        }),
                        events: Vec::new(),
                    };
                }
                let request_id = Ulid::generate().to_string();
                let title_str = req
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let msg_str = req
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let prompt = msg_str.or(title_str).unwrap_or("请选择一项").to_string();
                let header = title_str.filter(|&t| t != prompt).map(ToString::to_string);
                let card_title = title_str
                    .map(ToString::to_string)
                    .or_else(|| Some("Pi 扩展选择".to_string()));

                let options: Vec<QuestionOption> = raw_options
                    .iter()
                    .enumerate()
                    .map(|(idx, label)| QuestionOption {
                        id: format!("opt:{idx}"),
                        label: label.clone(),
                        description: None,
                        recommended: false,
                    })
                    .collect();

                let item = QuestionItem {
                    id: "select".to_string(),
                    header,
                    prompt,
                    options,
                    multi_select: false,
                    allow_other: false,
                    is_secret: false,
                };

                ExtensionUiOutcome::PromptQuestion {
                    request_id: request_id.clone(),
                    pending: PendingExtensionQuestion {
                        wire_id: req.id.clone(),
                        kind: ExtensionQuestionKind::Select {
                            options: raw_options,
                        },
                    },
                    events: vec![TaskEvent::QuestionRequested {
                        request_id,
                        item_id: None,
                        title: card_title,
                        mode: QuestionReplyMode::BlockingRpc,
                        questions: vec![item],
                    }],
                }
            }
            "input" | "editor" => {
                let request_id = Ulid::generate().to_string();
                let is_editor = req.method == "editor";
                let title_str = req
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let msg_str = req
                    .message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let placeholder_str = req
                    .placeholder
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let prefill_str = req
                    .prefill
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let base_prompt =
                    msg_str
                        .or(title_str)
                        .or(placeholder_str)
                        .unwrap_or(if is_editor {
                            "请编辑内容"
                        } else {
                            "请输入内容"
                        });
                let mut prompt = base_prompt.to_string();
                if let Some(ph) = placeholder_str
                    && ph != base_prompt
                {
                    prompt.push_str(&format!("（{ph}）"));
                }
                if let Some(pf) = prefill_str
                    && pf != base_prompt
                {
                    prompt.push_str(&format!(" [默认：{pf}]"));
                }
                let header = title_str.filter(|&t| t != prompt).map(ToString::to_string);
                let card_title = title_str.map(ToString::to_string).or_else(|| {
                    Some(if is_editor {
                        "Pi 扩展编辑".to_string()
                    } else {
                        "Pi 扩展输入".to_string()
                    })
                });
                let is_secret = looks_like_secret_prompt(title_str, msg_str, placeholder_str);

                let item = QuestionItem {
                    id: req.method.clone(),
                    header,
                    prompt,
                    options: Vec::new(),
                    multi_select: false,
                    allow_other: true,
                    is_secret,
                };

                ExtensionUiOutcome::PromptQuestion {
                    request_id: request_id.clone(),
                    pending: PendingExtensionQuestion {
                        wire_id: req.id.clone(),
                        kind: if is_editor {
                            ExtensionQuestionKind::Editor
                        } else {
                            ExtensionQuestionKind::Input
                        },
                    },
                    events: vec![TaskEvent::QuestionRequested {
                        request_id,
                        item_id: None,
                        title: card_title,
                        mode: QuestionReplyMode::BlockingRpc,
                        questions: vec![item],
                    }],
                }
            }
            _ => ExtensionUiOutcome::FireAndForget(Vec::new()),
        }
    }

    /// Computes final closing events, optional [`TaskEvent::Error`], optional
    /// [`TaskEvent::ContextUpdated`], and [`TaskEvent::TurnCompleted`] on `agent_settled`.
    pub fn finalize_turn(
        &mut self,
        turn_id: TurnId,
        aborted: bool,
        cancel_requested: bool,
        duration_ms: u64,
        session_stats: Option<&PiSessionStatsData>,
    ) -> Vec<TaskEvent> {
        let mut events = self.finish_open_streams();

        let stop_reason = if aborted || cancel_requested {
            StopReason::Cancelled
        } else {
            match self.last_assistant_stop_reason.as_deref() {
                Some("aborted") => StopReason::Cancelled,
                Some("length") => StopReason::MaxTokens,
                Some("error") => StopReason::Error,
                _ => StopReason::EndTurn,
            }
        };

        if stop_reason == StopReason::Error
            && !self.emitted_turn_error
            && let Some(err_msg) = self
                .last_assistant_error
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            self.emitted_turn_error = true;
            events.push(TaskEvent::Error {
                message: err_msg.to_string(),
                recoverable: true,
                raw: None,
            });
        }

        let usage = self.compute_turn_usage(session_stats);

        if let Some(ctx_event) = self.build_context_updated(session_stats, usage.as_ref()) {
            events.push(ctx_event);
        }

        // Advance cumulative baseline for the next turn.
        if let Some(tokens) = session_stats.and_then(|s| s.tokens.clone()) {
            self.turn_start_session_tokens = Some(tokens);
        }

        events.push(TaskEvent::TurnCompleted {
            turn_id,
            stop_reason,
            usage,
            duration_ms,
        });

        self.reset_turn_ephemeral();
        events
    }

    fn compute_turn_usage(&self, stats: Option<&PiSessionStatsData>) -> Option<TokenUsage> {
        // 1. Prefer accumulated assistant message usage (`message_end` + any trailing `message_update`).
        let mut input = self.completed_turn_input;
        let mut output = self.completed_turn_output;
        let mut cached = self.completed_turn_cached;
        let mut reasoning = self.completed_turn_reasoning;
        let mut have_usage = self.saw_completed_usage;

        if let Some(inflight) = &self.inflight_usage {
            let inflight_input = inflight
                .input
                .saturating_add(inflight.cache_read)
                .saturating_add(inflight.cache_write);
            if inflight_input > 0
                || inflight.output > 0
                || inflight.cache_read > 0
                || inflight.reasoning.unwrap_or(0) > 0
            {
                input = input.saturating_add(inflight_input);
                output = output.saturating_add(inflight.output);
                cached = cached.saturating_add(inflight.cache_read);
                reasoning = reasoning.saturating_add(inflight.reasoning.unwrap_or(0));
                have_usage = true;
            }
        }

        if have_usage && (input > 0 || output > 0 || cached > 0 || reasoning > 0) {
            return Some(TokenUsage {
                input,
                output,
                cached: (cached > 0).then_some(cached),
                reasoning: (reasoning > 0).then_some(reasoning),
            });
        }

        // 2. Fallback: delta from `get_session_stats.tokens` against the turn-start baseline.
        let latest = stats?.tokens.as_ref()?;
        let base = self
            .turn_start_session_tokens
            .as_ref()
            .cloned()
            .unwrap_or_default();

        let delta_raw_in = latest.input.saturating_sub(base.input);
        let delta_cache_read = latest.cache_read.saturating_sub(base.cache_read);
        let delta_cache_write = latest.cache_write.saturating_sub(base.cache_write);
        let delta_input = delta_raw_in
            .saturating_add(delta_cache_read)
            .saturating_add(delta_cache_write);
        let delta_output = latest.output.saturating_sub(base.output);

        if delta_input == 0 && delta_output == 0 && delta_cache_read == 0 {
            return None;
        }

        Some(TokenUsage {
            input: delta_input,
            output: delta_output,
            cached: (delta_cache_read > 0).then_some(delta_cache_read),
            reasoning: None,
        })
    }

    fn build_context_updated(
        &mut self,
        stats: Option<&PiSessionStatsData>,
        last_usage: Option<&TokenUsage>,
    ) -> Option<TaskEvent> {
        if let Some(ctx) = stats.and_then(|s| s.context_usage.as_ref())
            && let Some(window) = ctx.context_window.filter(|&w| w > 0)
        {
            self.known_context_window = Some(window);
            if let Some(used_tokens) = ctx.tokens {
                return Some(TaskEvent::ContextUpdated {
                    used_tokens,
                    context_window: window,
                    instructions_tokens: None,
                    last_usage: last_usage.cloned(),
                });
            }
        }

        let window = self.known_context_window?;
        let usage = last_usage?;
        let used_tokens = usage.input.saturating_add(usage.output);
        if used_tokens == 0 {
            return None;
        }
        Some(TaskEvent::ContextUpdated {
            used_tokens,
            context_window: window,
            instructions_tokens: None,
            last_usage: Some(usage.clone()),
        })
    }

    fn reset_turn_ephemeral(&mut self) {
        self.completed_turn_input = 0;
        self.completed_turn_output = 0;
        self.completed_turn_cached = 0;
        self.completed_turn_reasoning = 0;
        self.saw_completed_usage = false;
        self.inflight_usage = None;
        self.last_assistant_stop_reason = None;
        self.last_assistant_error = None;
        self.emitted_turn_error = false;
        self.started_tools.clear();
        self.tool_kinds.clear();
        self.tool_names.clear();
        self.tool_args.clear();
    }

    fn next_text_item_id(&mut self, content_index: usize) -> String {
        let seq = self.message_seq;
        let instance_id = &self.instance_id;
        self.open_text_items
            .entry(content_index)
            .or_insert_with(|| format!("pi-msg-{instance_id}-{seq}-{content_index}"))
            .clone()
    }

    fn next_thinking_item_id(&mut self, content_index: usize) -> String {
        let seq = self.message_seq;
        let instance_id = &self.instance_id;
        self.open_thinking_items
            .entry(content_index)
            .or_insert_with(|| format!("pi-think-{instance_id}-{seq}-{content_index}"))
            .clone()
    }

    fn map_message_start(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let role = raw
            .pointer("/message/role")
            .and_then(Value::as_str)
            .unwrap_or("");
        if role == "assistant" {
            let events = self.finish_open_streams();
            self.message_seq += 1;
            self.streamed_text_indices.clear();
            self.closed_text_indices.clear();
            self.streamed_thinking_indices.clear();
            self.closed_thinking_indices.clear();
            self.inflight_usage = None;
            return events;
        }
        Vec::new()
    }

    fn map_message_update(&mut self, raw: &Value) -> Vec<TaskEvent> {
        if let Some(usage_val) = raw.get("usage")
            && let Ok(usage) = serde_json::from_value::<PiUsage>(usage_val.clone())
        {
            self.inflight_usage = Some(usage);
        }

        let Some(evt) = raw.get("assistantMessageEvent") else {
            return Vec::new();
        };
        let Some(evt_type) = evt.get("type").and_then(Value::as_str) else {
            return Vec::new();
        };
        let content_index = evt.get("contentIndex").and_then(Value::as_u64).unwrap_or(0) as usize;

        match evt_type {
            "text_start" => {
                if self.message_seq == 0 {
                    self.message_seq = 1;
                }
                let _ = self.next_text_item_id(content_index);
                Vec::new()
            }
            "text_delta" => {
                let delta = evt.get("delta").and_then(Value::as_str).unwrap_or("");
                if delta.is_empty() {
                    return Vec::new();
                }
                if self.message_seq == 0 {
                    self.message_seq = 1;
                }
                let mut events = self.close_open_thinking();
                let item_id = self.next_text_item_id(content_index);
                self.streamed_text_indices.insert(content_index);
                events.push(TaskEvent::MessageDelta {
                    item_id,
                    text: delta.to_string(),
                });
                events
            }
            "text_end" => {
                let content = evt.get("content").and_then(Value::as_str).unwrap_or("");
                let mut events = Vec::new();
                let item_id = self
                    .open_text_items
                    .remove(&content_index)
                    .unwrap_or_else(|| {
                        format!(
                            "pi-msg-{}-{}-{content_index}",
                            self.instance_id, self.message_seq
                        )
                    });
                let already_streamed = self.streamed_text_indices.contains(&content_index);
                if !already_streamed && !content.is_empty() {
                    events.push(TaskEvent::MessageDelta {
                        item_id: item_id.clone(),
                        text: content.to_string(),
                    });
                    self.streamed_text_indices.insert(content_index);
                }
                if self.streamed_text_indices.contains(&content_index) {
                    events.push(TaskEvent::MessageDone { item_id });
                }
                self.closed_text_indices.insert(content_index);
                events
            }
            "thinking_start" => {
                if self.message_seq == 0 {
                    self.message_seq = 1;
                }
                let _ = self.next_thinking_item_id(content_index);
                Vec::new()
            }
            "thinking_delta" => {
                let delta = evt.get("delta").and_then(Value::as_str).unwrap_or("");
                if delta.is_empty() {
                    return Vec::new();
                }
                if self.message_seq == 0 {
                    self.message_seq = 1;
                }
                let item_id = self.next_thinking_item_id(content_index);
                self.streamed_thinking_indices.insert(content_index);
                vec![TaskEvent::ReasoningDelta {
                    item_id,
                    text: delta.to_string(),
                }]
            }
            "thinking_end" => {
                let content = evt.get("content").and_then(Value::as_str).unwrap_or("");
                let mut events = Vec::new();
                let item_id = self
                    .open_thinking_items
                    .remove(&content_index)
                    .unwrap_or_else(|| {
                        format!(
                            "pi-think-{}-{}-{content_index}",
                            self.instance_id, self.message_seq
                        )
                    });
                let already_streamed = self.streamed_thinking_indices.contains(&content_index);
                if !already_streamed && !content.is_empty() {
                    events.push(TaskEvent::ReasoningDelta {
                        item_id: item_id.clone(),
                        text: content.to_string(),
                    });
                    self.streamed_thinking_indices.insert(content_index);
                }
                if self.streamed_thinking_indices.contains(&content_index) {
                    events.push(TaskEvent::ReasoningDone {
                        item_id,
                        duration_ms: None,
                    });
                }
                self.closed_thinking_indices.insert(content_index);
                events
            }
            "toolcall_start" => {
                let tool_id = evt
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let tool_name = evt
                    .get("toolName")
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                let Some(id) = tool_id else {
                    return Vec::new();
                };

                let mut events = self.finish_open_streams();
                let kind = classify_pi_tool_kind(tool_name);
                self.tool_kinds.insert(id.to_string(), kind.clone());
                self.tool_names
                    .insert(id.to_string(), tool_name.to_string());
                if self.started_tools.insert(id.to_string()) {
                    events.push(TaskEvent::ToolCallStarted {
                        item_id: id.to_string(),
                        kind,
                        title: format_tool_title(tool_name, None),
                        input: None,
                        locations: Vec::new(),
                        parent_item_id: extract_parent_tool_id(evt),
                    });
                }
                events
            }
            "toolcall_end" => {
                let Some(tc) = evt.get("toolCall") else {
                    return Vec::new();
                };
                let tool_id = tc
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let Some(id) = tool_id else {
                    return Vec::new();
                };
                let tool_name = tc
                    .get("name")
                    .and_then(Value::as_str)
                    .or_else(|| self.tool_names.get(id).map(String::as_str))
                    .unwrap_or("tool");
                let args = tc.get("arguments").cloned();
                let kind = classify_pi_tool_kind(tool_name);
                let title = format_tool_title(tool_name, args.as_ref());
                let locations = extract_tool_locations(args.as_ref());

                self.tool_kinds.insert(id.to_string(), kind.clone());
                self.tool_names
                    .insert(id.to_string(), tool_name.to_string());
                if let Some(arg_val) = args.as_ref() {
                    self.tool_args.insert(id.to_string(), arg_val.clone());
                }

                if self.started_tools.insert(id.to_string()) {
                    let mut events = self.finish_open_streams();
                    events.push(TaskEvent::ToolCallStarted {
                        item_id: id.to_string(),
                        kind,
                        title,
                        input: args,
                        locations,
                        parent_item_id: extract_parent_tool_id(tc)
                            .or_else(|| extract_parent_tool_id(evt)),
                    });
                    events
                } else {
                    vec![TaskEvent::ToolCallUpdated {
                        item_id: id.to_string(),
                        status: ToolStatus::InProgress,
                        title: Some(title),
                        output: None,
                        locations: (!locations.is_empty()).then_some(locations),
                    }]
                }
            }
            "error" => {
                if let Some(err_msg) = evt
                    .pointer("/error/errorMessage")
                    .and_then(Value::as_str)
                    .or_else(|| evt.get("error").and_then(Value::as_str))
                    .filter(|s| !s.trim().is_empty())
                {
                    self.last_assistant_stop_reason = Some("error".to_string());
                    self.last_assistant_error = Some(err_msg.to_string());
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn map_message_end(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(message) = raw.get("message") else {
            return Vec::new();
        };
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "assistant" {
            return Vec::new();
        }

        let mut events = Vec::new();

        // Emit any content blocks that were not delivered via streaming deltas.
        if let Some(blocks) = message.get("content").and_then(Value::as_array) {
            if self.message_seq == 0 {
                self.message_seq = 1;
            }
            for (idx, block) in blocks.iter().enumerate() {
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        if !self.streamed_thinking_indices.contains(&idx)
                            && !self.closed_thinking_indices.contains(&idx)
                            && let Some(text) = block
                                .get("thinking")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        {
                            let item_id = self.next_thinking_item_id(idx);
                            self.streamed_thinking_indices.insert(idx);
                            events.push(TaskEvent::ReasoningDelta {
                                item_id: item_id.clone(),
                                text: text.to_string(),
                            });
                            self.open_thinking_items.remove(&idx);
                            self.closed_thinking_indices.insert(idx);
                            events.push(TaskEvent::ReasoningDone {
                                item_id,
                                duration_ms: None,
                            });
                        }
                    }
                    Some("text") => {
                        if !self.streamed_text_indices.contains(&idx)
                            && !self.closed_text_indices.contains(&idx)
                            && let Some(text) = block
                                .get("text")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        {
                            let item_id = self.next_text_item_id(idx);
                            self.streamed_text_indices.insert(idx);
                            events.push(TaskEvent::MessageDelta {
                                item_id: item_id.clone(),
                                text: text.to_string(),
                            });
                            self.open_text_items.remove(&idx);
                            self.closed_text_indices.insert(idx);
                            events.push(TaskEvent::MessageDone { item_id });
                        }
                    }
                    _ => {}
                }
            }
        }

        events.extend(self.finish_open_streams());

        // Accumulate authoritative assistant message usage into this turn's totals.
        if let Some(usage_val) = message.get("usage")
            && let Ok(usage) = serde_json::from_value::<PiUsage>(usage_val.clone())
        {
            let msg_input = usage
                .input
                .saturating_add(usage.cache_read)
                .saturating_add(usage.cache_write);
            if msg_input > 0
                || usage.output > 0
                || usage.cache_read > 0
                || usage.reasoning.unwrap_or(0) > 0
            {
                self.completed_turn_input = self.completed_turn_input.saturating_add(msg_input);
                self.completed_turn_output =
                    self.completed_turn_output.saturating_add(usage.output);
                self.completed_turn_cached =
                    self.completed_turn_cached.saturating_add(usage.cache_read);
                self.completed_turn_reasoning = self
                    .completed_turn_reasoning
                    .saturating_add(usage.reasoning.unwrap_or(0));
                self.saw_completed_usage = true;
            }
            self.inflight_usage = None;
        }

        if let Some(stop_reason) = message.get("stopReason").and_then(Value::as_str) {
            self.last_assistant_stop_reason = Some(stop_reason.to_string());
        }
        if let Some(err_msg) = message
            .get("errorMessage")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            self.last_assistant_error = Some(err_msg.to_string());
        }

        events
    }

    fn map_tool_execution_start(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(tool_id) = raw
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Vec::new();
        };
        let tool_name = raw
            .get("toolName")
            .and_then(Value::as_str)
            .or_else(|| self.tool_names.get(tool_id).map(String::as_str))
            .unwrap_or("tool");
        let args = raw.get("args").cloned();
        let kind = classify_pi_tool_kind(tool_name);
        let title = format_tool_title(tool_name, args.as_ref());
        let locations = extract_tool_locations(args.as_ref());

        self.tool_kinds.insert(tool_id.to_string(), kind.clone());
        self.tool_names
            .insert(tool_id.to_string(), tool_name.to_string());
        if let Some(arg_val) = args.as_ref() {
            self.tool_args.insert(tool_id.to_string(), arg_val.clone());
        }

        if self.started_tools.insert(tool_id.to_string()) {
            let mut events = self.finish_open_streams();
            events.push(TaskEvent::ToolCallStarted {
                item_id: tool_id.to_string(),
                kind,
                title,
                input: args,
                locations,
                parent_item_id: extract_parent_tool_id(raw),
            });
            events
        } else {
            vec![TaskEvent::ToolCallUpdated {
                item_id: tool_id.to_string(),
                status: ToolStatus::InProgress,
                title: Some(title),
                output: None,
                locations: (!locations.is_empty()).then_some(locations),
            }]
        }
    }

    fn map_tool_execution_update(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(tool_id) = raw
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Vec::new();
        };
        let tool_name = raw
            .get("toolName")
            .and_then(Value::as_str)
            .or_else(|| self.tool_names.get(tool_id).map(String::as_str))
            .unwrap_or("tool");
        let kind = self
            .tool_kinds
            .entry(tool_id.to_string())
            .or_insert_with(|| classify_pi_tool_kind(tool_name))
            .clone();

        let partial = raw.get("partialResult");
        let text = partial.and_then(extract_tool_result_text);
        let output = text.map(|s| build_tool_output(&kind, s, None));

        if output.is_none() {
            return Vec::new();
        }

        vec![TaskEvent::ToolCallUpdated {
            item_id: tool_id.to_string(),
            status: ToolStatus::InProgress,
            title: None,
            output,
            locations: None,
        }]
    }

    fn map_tool_execution_end(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(tool_id) = raw
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Vec::new();
        };
        let tool_name = raw
            .get("toolName")
            .and_then(Value::as_str)
            .or_else(|| self.tool_names.get(tool_id).map(String::as_str))
            .unwrap_or("tool");
        let kind = self
            .tool_kinds
            .entry(tool_id.to_string())
            .or_insert_with(|| classify_pi_tool_kind(tool_name))
            .clone();
        let is_error = raw.get("isError").and_then(Value::as_bool).unwrap_or(false);
        let cached_args = self.tool_args.remove(tool_id);

        let result_val = raw.get("result");
        let exit_code = result_val
            .and_then(|r| {
                r.pointer("/details/exitCode")
                    .or_else(|| r.get("exitCode"))
                    .and_then(Value::as_i64)
            })
            .and_then(|c| i32::try_from(c).ok());
        let output = result_val
            .and_then(extract_tool_result_text)
            .map(|s| build_tool_output(&kind, s, exit_code));
        let exclude_from_context = extract_exclude_from_context(result_val, raw);
        let title = exclude_from_context.then(|| {
            let base =
                format_tool_title(tool_name, cached_args.as_ref().or_else(|| raw.get("args")));
            format!("{base} [不进入上下文]")
        });

        let mut events = vec![TaskEvent::ToolCallUpdated {
            item_id: tool_id.to_string(),
            status: if is_error {
                ToolStatus::Failed
            } else {
                ToolStatus::Completed
            },
            title,
            output,
            locations: None,
        }];

        if !is_error
            && let Some(entries) = extract_plan_entries_from_tool(
                tool_name,
                result_val,
                cached_args.as_ref().or_else(|| raw.get("args")),
            )
        {
            events.push(TaskEvent::PlanUpdated { entries });
        }

        events
    }

    fn map_auto_retry_start(&self, raw: &Value) -> Vec<TaskEvent> {
        let attempt = raw
            .get("attempt")
            .or_else(|| raw.get("attemptNumber"))
            .and_then(Value::as_u64)
            .unwrap_or(1);
        let max_attempts = raw
            .get("maxAttempts")
            .or_else(|| raw.get("max_attempts"))
            .and_then(Value::as_u64)
            .filter(|&n| n > 0);
        let delay_ms = extract_retry_delay_ms(raw);
        let err_msg = raw
            .get("errorMessage")
            .or_else(|| raw.get("error_message"))
            .or_else(|| raw.get("reason"))
            .or_else(|| raw.get("error"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("临时错误");

        let attempt_text = match max_attempts {
            Some(max) => format!("第 {attempt}/{max} 次"),
            None => format!("第 {attempt} 次"),
        };
        let delay_text = delay_ms
            .filter(|&ms| ms > 0)
            .map(|ms| format!("（{} 后重试）", format_retry_delay(ms)))
            .unwrap_or_default();

        vec![TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message: format!("Pi 遇到临时错误，{attempt_text}自动重试{delay_text}：{err_msg}"),
        }]
    }

    fn map_auto_retry_end(&self, raw: &Value) -> Vec<TaskEvent> {
        let success = raw.get("success").and_then(Value::as_bool).unwrap_or(true);
        let attempt = raw
            .get("attempt")
            .or_else(|| raw.get("attemptNumber"))
            .and_then(Value::as_u64)
            .filter(|&n| n > 0);
        let max_attempts = raw
            .get("maxAttempts")
            .or_else(|| raw.get("max_attempts"))
            .and_then(Value::as_u64)
            .filter(|&n| n > 0);

        if success {
            let message = match attempt {
                Some(n) => format!("Pi 自动重试成功（第 {n} 次尝试恢复）。"),
                None => "Pi 自动重试已恢复。".to_string(),
            };
            return vec![TaskEvent::Notice {
                level: NoticeLevel::Info,
                message,
            }];
        }

        let final_error = raw
            .get("finalError")
            .or_else(|| raw.get("final_error"))
            .or_else(|| raw.get("errorMessage"))
            .or_else(|| raw.get("error"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("重试次数已耗尽");
        let attempt_suffix = match (attempt, max_attempts) {
            (Some(n), Some(max)) => format!("（第 {n}/{max} 次）"),
            (Some(n), None) => format!("（已尝试 {n} 次）"),
            _ => String::new(),
        };
        vec![TaskEvent::Notice {
            level: NoticeLevel::Error,
            message: format!("Pi 自动重试失败{attempt_suffix}：{final_error}"),
        }]
    }

    fn map_compaction_start(&self, raw: &Value) -> Vec<TaskEvent> {
        let reason_raw = raw
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let base = match reason_raw.map(str::to_ascii_lowercase).as_deref() {
            Some("overflow") => "上下文超限，正在自动压缩…".to_string(),
            Some("threshold") => "上下文达到阈值，正在自动压缩…".to_string(),
            Some("manual") => "正在手动压缩会话上下文…".to_string(),
            Some("auto") => "正在自动压缩会话上下文…".to_string(),
            Some(_) => format!(
                "正在压缩会话上下文（原因：{}）…",
                reason_raw.unwrap_or_default()
            ),
            None => "正在自动压缩会话上下文…".to_string(),
        };
        let tokens_hint = raw
            .get("tokensBefore")
            .or_else(|| raw.get("tokens"))
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)
            .map(|n| format!("（当前约 {n} tokens）"))
            .unwrap_or_default();
        vec![TaskEvent::Notice {
            level: NoticeLevel::Info,
            message: format!("Pi {base}{tokens_hint}"),
        }]
    }

    fn map_compaction_end(&self, raw: &Value) -> Vec<TaskEvent> {
        let will_retry = raw
            .get("willRetry")
            .or_else(|| raw.get("will_retry"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let retry_hint = if will_retry {
            "（将自动重试）"
        } else {
            ""
        };

        let aborted = raw.get("aborted").and_then(Value::as_bool).unwrap_or(false);
        if aborted {
            return vec![TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: format!("Pi 上下文压缩已取消{retry_hint}。"),
            }];
        }
        if let Some(err_msg) = raw
            .get("errorMessage")
            .or_else(|| raw.get("error_message"))
            .or_else(|| raw.get("error"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return vec![TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message: format!("Pi 上下文压缩失败{retry_hint}：{err_msg}"),
            }];
        }
        let tokens_before = raw
            .pointer("/result/tokensBefore")
            .or_else(|| raw.get("tokensBefore"))
            .and_then(Value::as_u64);
        let tokens_after = raw
            .pointer("/result/tokensAfter")
            .or_else(|| raw.get("tokensAfter"))
            .and_then(Value::as_u64);
        let summary = raw
            .pointer("/result/summary")
            .or_else(|| raw.get("summary"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 120));

        let token_detail = match (tokens_before, tokens_after) {
            (Some(before), Some(after)) => format!("（压缩前 {before} → 压缩后 {after} tokens）"),
            (Some(before), None) => format!("（压缩前 {before} tokens）"),
            (None, Some(after)) => format!("（压缩后 {after} tokens）"),
            (None, None) => String::new(),
        };
        let message = match summary {
            Some(excerpt) => format!("Pi 上下文压缩完成{token_detail}：{excerpt}"),
            None => format!("Pi 上下文压缩完成{token_detail}。"),
        };
        vec![TaskEvent::Notice {
            level: NoticeLevel::Info,
            message,
        }]
    }

    fn map_extension_error(&self, raw: &Value) -> Vec<TaskEvent> {
        let event = raw
            .get("event")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let error = raw
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown error");
        vec![TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message: format!("Pi 扩展异常（{event}）：{error}"),
        }]
    }

    fn map_session_info_changed(&self, raw: &Value) -> Vec<TaskEvent> {
        let Some(name) = raw
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Vec::new();
        };
        vec![TaskEvent::TitleSuggested {
            title: name.to_string(),
        }]
    }

    fn close_open_thinking(&mut self) -> Vec<TaskEvent> {
        let mut events = Vec::new();
        let mut keys: Vec<usize> = self.open_thinking_items.keys().copied().collect();
        keys.sort_unstable();
        for idx in keys {
            if let Some(item_id) = self.open_thinking_items.remove(&idx) {
                self.closed_thinking_indices.insert(idx);
                if self.streamed_thinking_indices.contains(&idx) {
                    events.push(TaskEvent::ReasoningDone {
                        item_id,
                        duration_ms: None,
                    });
                }
            }
        }
        events
    }
}

/// Extracts structured [`PlanEntry`] items from a Pi plan/todolist extension tool call.
///
/// Matches known plan tool names case-insensitively and searches `result` before `args`
/// across common array fields (`details.todos`, `details.items`, `details.entries`,
/// `details.plan`, `details.steps`, `todos`, etc.).
pub fn extract_plan_entries_from_tool(
    tool_name: &str,
    result: Option<&Value>,
    args: Option<&Value>,
) -> Option<Vec<PlanEntry>> {
    let lower = tool_name.trim().to_ascii_lowercase();
    if !matches!(
        lower.as_str(),
        "todolist"
            | "todo_list"
            | "todowrite"
            | "todo_write"
            | "update_plan"
            | "write_todos"
            | "set_todos"
            | "manage_todos"
            | "update_steps"
    ) {
        return None;
    }

    const RESULT_POINTERS: &[&str] = &[
        "/details/todos",
        "/details/items",
        "/details/entries",
        "/details/plan",
        "/details/steps",
        "/todos",
        "/items",
        "/entries",
        "/plan",
        "/steps",
    ];
    const ARGS_POINTERS: &[&str] = &[
        "/todos",
        "/items",
        "/entries",
        "/plan",
        "/steps",
        "/details/todos",
        "/details/items",
        "/details/entries",
        "/details/plan",
        "/details/steps",
    ];

    let raw_items = result
        .and_then(|val| find_non_empty_array(val, RESULT_POINTERS))
        .or_else(|| args.and_then(|val| find_non_empty_array(val, ARGS_POINTERS)))?;

    let mut entries = Vec::with_capacity(raw_items.len());
    for item in raw_items {
        if let Some(text) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            entries.push(PlanEntry {
                content: text.to_owned(),
                status: PlanStatus::Pending,
                priority: None,
            });
            continue;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        let content = ["title", "content", "text", "task", "step", "description"]
            .into_iter()
            .find_map(|key| {
                obj.get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        let Some(content) = content else {
            continue;
        };
        let status = match obj
            .get("status")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("done" | "completed" | "complete" | "finished" | "checked") => {
                PlanStatus::Completed
            }
            Some("in_progress" | "in-progress" | "inprogress" | "running" | "active" | "doing") => {
                PlanStatus::InProgress
            }
            _ => PlanStatus::Pending,
        };
        let priority = obj
            .get("priority")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        entries.push(PlanEntry {
            content: content.to_owned(),
            status,
            priority,
        });
    }

    (!entries.is_empty()).then_some(entries)
}

fn find_non_empty_array<'a>(root: &'a Value, pointers: &[&str]) -> Option<&'a Vec<Value>> {
    for ptr in pointers {
        if let Some(arr) = root.pointer(ptr).and_then(Value::as_array)
            && !arr.is_empty()
        {
            return Some(arr);
        }
    }
    None
}

fn looks_like_secret_prompt(
    title: Option<&str>,
    message: Option<&str>,
    placeholder: Option<&str>,
) -> bool {
    let matches_secret = |raw: &str| {
        let lower = raw.trim().to_ascii_lowercase();
        const KEYWORDS: &[&str] = &[
            "password",
            "passwd",
            "passphrase",
            "secret",
            "api key",
            "api_key",
            "apikey",
            "api-key",
            "api token",
            "access token",
            "auth token",
            "bearer token",
            "private key",
            "密码",
            "密钥",
            "口令",
            "令牌",
        ];
        KEYWORDS.iter().any(|kw| lower.contains(kw))
            || lower == "token"
            || lower.ends_with(" token")
            || lower.ends_with("_token")
            || lower.ends_with("-token")
    };
    title.is_some_and(matches_secret)
        || message.is_some_and(matches_secret)
        || placeholder.is_some_and(matches_secret)
}

fn extract_parent_tool_id(val: &Value) -> Option<String> {
    val.get("parentToolCallId")
        .or_else(|| val.get("parent_tool_call_id"))
        .or_else(|| val.get("parentToolUseId"))
        .or_else(|| val.get("parent_tool_use_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn format_tool_title(tool_name: &str, args: Option<&Value>) -> String {
    let Some(obj) = args.and_then(Value::as_object) else {
        return tool_name.to_string();
    };
    if classify_pi_tool_kind(tool_name) == ToolKind::Subagent {
        let role = ["role", "Role", "subagent_type", "agent", "type"]
            .into_iter()
            .find_map(|key| {
                obj.get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        let summary = ["description", "task", "prompt"]
            .into_iter()
            .find_map(|key| obj.get(key).and_then(Value::as_str))
            .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()));
        return match (role, summary) {
            (Some(r), Some(s)) => format!("{r}: {}", truncate_chars(s, 72)),
            (Some(r), None) => r.to_string(),
            (None, Some(s)) => truncate_chars(s, 80),
            (None, None) => tool_name.to_string(),
        };
    }
    let preview = match tool_name.to_ascii_lowercase().as_str() {
        "bash" | "powershell" => obj.get("command").and_then(Value::as_str),
        "read" | "edit" | "write" | "ls" => obj
            .get("path")
            .or_else(|| obj.get("file_path"))
            .or_else(|| obj.get("filePath"))
            .and_then(Value::as_str),
        "grep" | "find" => obj
            .get("pattern")
            .or_else(|| obj.get("query"))
            .or_else(|| obj.get("path"))
            .and_then(Value::as_str),
        _ => obj
            .get("path")
            .or_else(|| obj.get("command"))
            .and_then(Value::as_str),
    };
    match preview.map(str::trim).filter(|s| !s.is_empty()) {
        Some(detail) => format!("{tool_name} {}", truncate_chars(detail, 120)),
        None => tool_name.to_string(),
    }
}

fn extract_tool_locations(args: Option<&Value>) -> Vec<FileLocation> {
    let Some(obj) = args.and_then(Value::as_object) else {
        return Vec::new();
    };
    let path = obj
        .get("path")
        .or_else(|| obj.get("file_path"))
        .or_else(|| obj.get("filePath"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(path) = path else {
        return Vec::new();
    };
    let line = obj
        .get("offset")
        .or_else(|| obj.get("line"))
        .or_else(|| obj.get("start_line"))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    vec![FileLocation {
        path: path.to_string(),
        line,
    }]
}

fn extract_tool_result_text(result: &Value) -> Option<String> {
    if let Some(s) = result.as_str() {
        return (!s.is_empty()).then(|| bound_utf8(s, MAX_TOOL_OUTPUT_BYTES));
    }
    let blocks = result.get("content").and_then(Value::as_array)?;
    let mut parts = Vec::new();
    for block in blocks {
        if let Some(text) = block.get("text").and_then(Value::as_str) {
            parts.push(text);
        }
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("\n");
    (!joined.is_empty()).then(|| bound_utf8(&joined, MAX_TOOL_OUTPUT_BYTES))
}

fn extract_exclude_from_context(result: Option<&Value>, raw: &Value) -> bool {
    let flag_in = |val: &Value| {
        val.get("excludeFromContext")
            .or_else(|| val.get("exclude_from_context"))
            .and_then(Value::as_bool)
    };
    if let Some(res) = result
        && (flag_in(res) == Some(true) || res.get("details").and_then(flag_in) == Some(true))
    {
        return true;
    }
    flag_in(raw) == Some(true)
}

fn build_tool_output(kind: &ToolKind, text: String, exit_code: Option<i32>) -> ToolOutput {
    if *kind == ToolKind::Execute {
        ToolOutput::Terminal {
            output: text,
            exit_code,
        }
    } else {
        ToolOutput::Text { text }
    }
}

fn extract_retry_delay_ms(raw: &Value) -> Option<u64> {
    for key in [
        "delayMs",
        "delay_ms",
        "retryAfterMs",
        "retry_after_ms",
        "waitMs",
    ] {
        if let Some(val) = raw.get(key) {
            if let Some(ms) = val.as_u64() {
                return Some(ms);
            }
            if let Some(ms) = val.as_f64()
                && ms.is_finite()
                && ms > 0.0
            {
                return Some(ms.round() as u64);
            }
        }
    }
    for key in ["delaySeconds", "delay_seconds", "retryAfterSeconds"] {
        if let Some(val) = raw.get(key)
            && let Some(secs) = val.as_f64()
            && secs.is_finite()
            && secs > 0.0
        {
            return Some((secs * 1000.0).round() as u64);
        }
    }
    None
}

fn format_retry_delay(delay_ms: u64) -> String {
    if delay_ms < 1000 {
        if delay_ms.is_multiple_of(100) {
            return format!("{:.1}s", delay_ms as f64 / 1000.0);
        }
        return format!("{delay_ms}ms");
    }
    let tenths = (delay_ms + 50) / 100;
    if tenths.is_multiple_of(10) {
        format!("{}s", tenths / 10)
    } else {
        format!("{}.{}s", tenths / 10, tenths % 10)
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let single_line = s.replace(['\r', '\n'], " ");
    let mut out = String::new();
    for (idx, ch) in single_line.chars().enumerate() {
        if idx >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

fn bound_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = s[..end].to_string();
    out.push_str("\n...[truncated]");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::PiContextUsage;

    #[test]
    fn formats_prompt_blocks_without_reading_file_refs() {
        let payload = content_blocks_to_pi_prompt(&[
            ContentBlock::Text {
                text: "Check this file".into(),
            },
            ContentBlock::FileRef {
                path: "/nonexistent/secret/file.rs".into(),
                range: Some((10, 25)),
            },
            ContentBlock::FileRef {
                path: "README.md".into(),
                range: None,
            },
            ContentBlock::Image {
                mime_type: "image/png".into(),
                data_base64: "AQID".into(),
            },
        ]);

        assert_eq!(
            payload.message,
            "Check this file\n@/nonexistent/secret/file.rs:10-25\n@README.md"
        );
        assert_eq!(
            payload.images,
            vec![json!({
                "type": "image",
                "data": "AQID",
                "mimeType": "image/png",
            })]
        );
    }

    #[test]
    fn classifies_pi_tools_accurately() {
        assert_eq!(classify_pi_tool_kind("read"), ToolKind::Read);
        assert_eq!(classify_pi_tool_kind("grep"), ToolKind::Read);
        assert_eq!(classify_pi_tool_kind("find"), ToolKind::Read);
        assert_eq!(classify_pi_tool_kind("ls"), ToolKind::Read);
        assert_eq!(classify_pi_tool_kind("edit"), ToolKind::Edit);
        assert_eq!(classify_pi_tool_kind("write"), ToolKind::Edit);
        assert_eq!(classify_pi_tool_kind("bash"), ToolKind::Execute);
        assert_eq!(classify_pi_tool_kind("powershell"), ToolKind::Execute);
        assert_eq!(classify_pi_tool_kind("mcp__db__query"), ToolKind::Mcp);
        assert_eq!(classify_pi_tool_kind("subagent"), ToolKind::Subagent);
        assert_eq!(classify_pi_tool_kind("task"), ToolKind::Subagent);
        assert_eq!(classify_pi_tool_kind("custom_tool"), ToolKind::Other);
    }

    #[test]
    fn replays_thinking_text_streaming_tool_output_and_usage_stats() {
        let mut mapper = PiMapper::new();
        mapper.set_context_window(Some(200_000));
        mapper.begin_turn(None);

        assert!(
            mapper
                .map_event("message_start", &json!({"message": {"role": "assistant"}}))
                .is_empty()
        );

        let r1 = mapper.map_event(
            "message_update",
            &json!({
                "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": "Step 1"}
            }),
        );
        assert!(matches!(
            &r1[..],
            [TaskEvent::ReasoningDelta { text, .. }] if text == "Step 1"
        ));

        let r2 = mapper.map_event(
            "message_update",
            &json!({
                "assistantMessageEvent": {"type": "thinking_end", "contentIndex": 0, "content": "Step 1"}
            }),
        );
        assert!(matches!(&r2[..], [TaskEvent::ReasoningDone { .. }]));

        let t1 = mapper.map_event(
            "message_update",
            &json!({
                "assistantMessageEvent": {"type": "toolcall_start", "contentIndex": 1, "id": "call_1", "toolName": "bash"}
            }),
        );
        assert!(matches!(
            &t1[..],
            [TaskEvent::ToolCallStarted { item_id, kind: ToolKind::Execute, .. }] if item_id == "call_1"
        ));

        let t2 = mapper.map_event(
            "tool_execution_start",
            &json!({
                "toolCallId": "call_1",
                "toolName": "bash",
                "args": {"command": "cargo test"}
            }),
        );
        assert!(matches!(
            &t2[..],
            [TaskEvent::ToolCallUpdated { item_id, status: ToolStatus::InProgress, title: Some(title), .. }]
                if item_id == "call_1" && title.contains("cargo test")
        ));

        let t3 = mapper.map_event(
            "tool_execution_update",
            &json!({
                "toolCallId": "call_1",
                "toolName": "bash",
                "partialResult": {"content": [{"type": "text", "text": "running 1/3\n"}]}
            }),
        );
        assert!(matches!(
            &t3[..],
            [TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::InProgress,
                output: Some(ToolOutput::Terminal { output, exit_code: None }),
                ..
            }] if item_id == "call_1" && output == "running 1/3\n"
        ));

        let t4 = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "call_1",
                "toolName": "bash",
                "isError": true,
                "result": {"content": [{"type": "text", "text": "failed"}], "details": {"exitCode": 1}}
            }),
        );
        assert!(matches!(
            &t4[..],
            [TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Failed,
                output: Some(ToolOutput::Terminal { output, exit_code: Some(1) }),
                ..
            }] if item_id == "call_1" && output == "failed"
        ));

        let m1 = mapper.map_event(
            "message_update",
            &json!({
                "usage": {"input": 1000, "output": 50, "cacheRead": 500, "cacheWrite": 100, "totalTokens": 1650},
                "assistantMessageEvent": {"type": "text_delta", "contentIndex": 2, "delta": "All done."}
            }),
        );
        assert!(matches!(
            &m1[..],
            [TaskEvent::MessageDelta { text, .. }] if text == "All done."
        ));

        let stats = PiSessionStatsData {
            session_file: Some("/tmp/s.jsonl".into()),
            session_id: Some("s1".into()),
            tokens: Some(PiSessionTokens {
                input: 1000,
                output: 50,
                cache_read: 500,
                cache_write: 100,
                total: 1650,
            }),
            context_usage: Some(PiContextUsage {
                tokens: Some(1650),
                context_window: Some(200_000),
                percent: Some(0.825),
            }),
        };

        // Leave text stream unclosed so finalize_turn proves it flushes open streams first!
        let done = mapper.finalize_turn("turn-1".into(), false, false, 320, Some(&stats));
        assert!(matches!(&done[0], TaskEvent::MessageDone { .. }));
        assert!(matches!(
            &done[1],
            TaskEvent::ContextUpdated {
                used_tokens: 1650,
                context_window: 200_000,
                ..
            }
        ));
        assert!(matches!(
            &done[2],
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::EndTurn,
                usage: Some(TokenUsage {
                    input: 1600,
                    output: 50,
                    cached: Some(500),
                    reasoning: None,
                }),
                duration_ms: 320,
            } if turn_id == "turn-1"
        ));
    }

    #[test]
    fn maps_extension_ui_confirm_select_input_editor_and_notify() {
        let mapper = PiMapper::new();

        // confirm -> PermissionRequested with distinct extension confirm prefix + detail source
        let confirm_req = PiExtensionUiRequest {
            id: "ui-1".into(),
            method: "confirm".into(),
            title: Some("Clear session?".into()),
            message: Some("All messages will be lost.".into()),
            extension_name: Some("session-guard".into()),
            ..Default::default()
        };
        match mapper.map_extension_ui_request(&confirm_req) {
            ExtensionUiOutcome::PromptPermission {
                pending, events, ..
            } => {
                assert!(matches!(
                    &events[..],
                    [TaskEvent::PermissionRequested { title, detail: Some(detail), options, .. }]
                        if title == "[Pi 扩展确认 · session-guard] Clear session?"
                            && detail.contains("来源：Pi 扩展（session-guard）确认请求")
                            && detail.contains("All messages will be lost.")
                            && options.len() == 2
                ));
                assert_eq!(
                    pending.build_reply("confirm"),
                    json!({"type": "extension_ui_response", "id": "ui-1", "confirmed": true})
                );
                assert_eq!(
                    pending.build_reply("cancel"),
                    json!({"type": "extension_ui_response", "id": "ui-1", "confirmed": false})
                );
            }
            other => panic!("unexpected confirm outcome: {other:?}"),
        }

        // confirm without extensionName still distinguishes itself from tool approvals
        let plain_confirm = PiExtensionUiRequest {
            id: "ui-1b".into(),
            method: "confirm".into(),
            title: Some("Proceed?".into()),
            ..Default::default()
        };
        match mapper.map_extension_ui_request(&plain_confirm) {
            ExtensionUiOutcome::PromptPermission { events, .. } => {
                assert!(matches!(
                    &events[..],
                    [TaskEvent::PermissionRequested { title, detail: Some(detail), .. }]
                        if title == "[Pi 扩展确认] Proceed?"
                            && detail.contains("来源：Pi 扩展确认请求")
                ));
            }
            other => panic!("unexpected plain confirm outcome: {other:?}"),
        }

        // select -> QuestionRequested (BlockingRpc) + exact option value reply (never auto-clicked by FullAuto)
        let select_req = PiExtensionUiRequest {
            id: "ui-2".into(),
            method: "select".into(),
            title: Some("Pick features".into()),
            message: Some("Toggle items then confirm".into()),
            options: Some(vec![
                "□ Feature A".into(),
                "☑ Feature B".into(),
                "✓ Done".into(),
            ]),
            ..Default::default()
        };
        match mapper.map_extension_ui_request(&select_req) {
            ExtensionUiOutcome::PromptQuestion {
                pending, events, ..
            } => {
                assert!(matches!(
                    &events[..],
                    [TaskEvent::QuestionRequested {
                        title: Some(title),
                        mode: QuestionReplyMode::BlockingRpc,
                        questions,
                        ..
                    }] if title == "Pick features"
                        && questions.len() == 1
                        && !questions[0].multi_select
                        && !questions[0].allow_other
                        && questions[0].options.len() == 3
                        && questions[0].options[0].id == "opt:0"
                        && questions[0].options[0].label == "□ Feature A"
                ));
                assert_eq!(
                    pending.build_reply(
                        &[QuestionAnswer {
                            question_id: "select".into(),
                            selected_option_ids: vec!["opt:2".into()],
                            selected_labels: vec![],
                            custom_text: None,
                        }],
                        false,
                    ),
                    json!({"type": "extension_ui_response", "id": "ui-2", "value": "✓ Done"})
                );
                assert_eq!(
                    pending.build_reply(&[], true),
                    json!({"type": "extension_ui_response", "id": "ui-2", "cancelled": true})
                );
            }
            other => panic!("unexpected select outcome: {other:?}"),
        }

        // empty select -> immediate cancelled: true
        let empty_select = PiExtensionUiRequest {
            id: "ui-empty".into(),
            method: "select".into(),
            options: Some(vec![]),
            ..Default::default()
        };
        assert!(matches!(
            mapper.map_extension_ui_request(&empty_select),
            ExtensionUiOutcome::ImmediateReply { reply, events }
                if reply == json!({"type": "extension_ui_response", "id": "ui-empty", "cancelled": true})
                    && events.is_empty()
        ));

        // input -> QuestionRequested (BlockingRpc, free text, secret detected) + value/cancel reply
        let input_req = PiExtensionUiRequest {
            id: "ui-input".into(),
            method: "input".into(),
            title: Some("Enter API token".into()),
            placeholder: Some("sk-...".into()),
            ..Default::default()
        };
        match mapper.map_extension_ui_request(&input_req) {
            ExtensionUiOutcome::PromptQuestion {
                pending, events, ..
            } => {
                assert!(matches!(
                    &events[..],
                    [TaskEvent::QuestionRequested {
                        title: Some(title),
                        mode: QuestionReplyMode::BlockingRpc,
                        questions,
                        ..
                    }] if title == "Enter API token"
                        && questions.len() == 1
                        && questions[0].options.is_empty()
                        && questions[0].allow_other
                        && questions[0].is_secret
                ));
                assert_eq!(
                    pending.build_reply(
                        &[QuestionAnswer {
                            question_id: "input".into(),
                            selected_option_ids: vec![],
                            selected_labels: vec![],
                            custom_text: Some("sk-secret-123".into()),
                        }],
                        false,
                    ),
                    json!({"type": "extension_ui_response", "id": "ui-input", "value": "sk-secret-123"})
                );
                assert_eq!(
                    pending.build_reply(&[], true),
                    json!({"type": "extension_ui_response", "id": "ui-input", "cancelled": true})
                );
            }
            other => panic!("unexpected input outcome: {other:?}"),
        }

        // editor -> QuestionRequested (BlockingRpc, free text, non-secret) + value/cancel reply
        let editor_req = PiExtensionUiRequest {
            id: "ui-editor".into(),
            method: "editor".into(),
            title: Some("Release notes".into()),
            prefill: Some("v0.4.0".into()),
            ..Default::default()
        };
        match mapper.map_extension_ui_request(&editor_req) {
            ExtensionUiOutcome::PromptQuestion {
                pending, events, ..
            } => {
                assert!(matches!(
                    &events[..],
                    [TaskEvent::QuestionRequested {
                        mode: QuestionReplyMode::BlockingRpc,
                        questions,
                        ..
                    }] if questions.len() == 1
                        && questions[0].options.is_empty()
                        && questions[0].allow_other
                        && !questions[0].is_secret
                        && questions[0].prompt.contains("v0.4.0")
                ));
                assert_eq!(
                    pending.build_reply(
                        &[QuestionAnswer {
                            question_id: "editor".into(),
                            selected_option_ids: vec![],
                            selected_labels: vec![],
                            custom_text: Some("line 1\nline 2".into()),
                        }],
                        false,
                    ),
                    json!({"type": "extension_ui_response", "id": "ui-editor", "value": "line 1\nline 2"})
                );
            }
            other => panic!("unexpected editor outcome: {other:?}"),
        }

        // notify -> Notice, setStatus -> empty fire-and-forget
        let notify = PiExtensionUiRequest {
            id: "ui-n".into(),
            method: "notify".into(),
            message: Some("Blocked".into()),
            notify_type: Some("warning".into()),
            ..Default::default()
        };
        assert!(matches!(
            mapper.map_extension_ui_request(&notify),
            ExtensionUiOutcome::FireAndForget(events)
                if matches!(&events[..], [TaskEvent::Notice { level: NoticeLevel::Warning, message }] if message == "Blocked")
        ));

        let status = PiExtensionUiRequest {
            id: "ui-s".into(),
            method: "setStatus".into(),
            status_key: Some("ext".into()),
            status_text: Some("Ready".into()),
            ..Default::default()
        };
        assert!(matches!(
            mapper.map_extension_ui_request(&status),
            ExtensionUiOutcome::FireAndForget(events) if events.is_empty()
        ));
    }

    #[test]
    fn maps_aborted_turn_and_retry_compaction_extension_error_notices() {
        let mut mapper = PiMapper::new();
        mapper.begin_turn(None);

        let retry = mapper.map_event(
            "auto_retry_start",
            &json!({
                "attempt": 2,
                "maxAttempts": 3,
                "delayMs": 3000,
                "errorMessage": "529 overloaded"
            }),
        );
        assert!(matches!(
            &retry[..],
            [TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message
            }] if message.contains("第 2/3 次")
                && message.contains("3s 后重试")
                && message.contains("529 overloaded")
        ));

        let retry_ok = mapper.map_event("auto_retry_end", &json!({"success": true, "attempt": 2}));
        assert!(matches!(
            &retry_ok[..],
            [TaskEvent::Notice {
                level: NoticeLevel::Info,
                message
            }] if message.contains("自动重试成功") && message.contains("第 2 次")
        ));

        let retry_fail = mapper.map_event(
            "auto_retry_end",
            &json!({
                "success": false,
                "attempt": 3,
                "maxAttempts": 3,
                "finalError": "529 persistent overload"
            }),
        );
        assert!(matches!(
            &retry_fail[..],
            [TaskEvent::Notice {
                level: NoticeLevel::Error,
                message
            }] if message.contains("第 3/3 次") && message.contains("529 persistent overload")
        ));

        let compact_s = mapper.map_event(
            "auto_compaction_start",
            &json!({"reason": "threshold", "tokensBefore": 150000}),
        );
        assert!(matches!(
            &compact_s[..],
            [TaskEvent::Notice {
                level: NoticeLevel::Info,
                message
            }] if message.contains("达到阈值") && message.contains("150000")
        ));

        let compact_e = mapper.map_event(
            "auto_compaction_end",
            &json!({
                "aborted": false,
                "result": {
                    "tokensBefore": 120000,
                    "tokensAfter": 34000,
                    "summary": "Kept API contract & error handling decisions"
                }
            }),
        );
        assert!(matches!(
            &compact_e[..],
            [TaskEvent::Notice { level: NoticeLevel::Info, message }]
                if message.contains("120000")
                    && message.contains("34000")
                    && message.contains("Kept API contract")
        ));

        let compact_aborted = mapper.map_event(
            "compaction_end",
            &json!({"aborted": true, "willRetry": true}),
        );
        assert!(matches!(
            &compact_aborted[..],
            [TaskEvent::Notice { level: NoticeLevel::Info, message }]
                if message.contains("已取消") && message.contains("将自动重试")
        ));

        let ext_err = mapper.map_event(
            "extension_error",
            &json!({"event": "tool_call", "error": "boom"}),
        );
        assert!(matches!(
            &ext_err[..],
            [TaskEvent::Notice { level: NoticeLevel::Warning, message }] if message.contains("boom")
        ));

        let done = mapper.finalize_turn("t-cancel".into(), true, false, 42, None);
        assert!(matches!(
            &done[..],
            [TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::Cancelled,
                ..
            }] if turn_id == "t-cancel"
        ));
    }

    #[test]
    fn maps_pi_todolist_result_details_into_plan_updated() {
        let mut mapper = PiMapper::new();
        mapper.begin_turn(None);

        let started = mapper.map_event(
            "tool_execution_start",
            &json!({
                "toolCallId": "call_todo_1",
                "toolName": "todolist",
                "args": {
                    "todos": [
                        {"title": "初始化契约", "status": "done"},
                        {"title": "实现后端解析", "status": "in_progress"},
                        {"title": "补充前端单测", "status": "queued"}
                    ]
                }
            }),
        );
        assert!(matches!(
            &started[..],
            [TaskEvent::ToolCallStarted { item_id, .. }] if item_id == "call_todo_1"
        ));

        let ended = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "call_todo_1",
                "toolName": "todolist",
                "isError": false,
                "result": {
                    "content": [{"type": "text", "text": "TodoList updated (1/3 completed)"}],
                    "details": {
                        "todos": [
                            {"title": "初始化契约", "status": "done", "priority": "high"},
                            {"title": "实现后端解析", "status": "in_progress"},
                            {"title": "补充前端单测", "status": "queued"}
                        ]
                    }
                }
            }),
        );
        assert_eq!(ended.len(), 2);
        assert!(matches!(
            &ended[0],
            TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                ..
            } if item_id == "call_todo_1"
        ));
        assert_eq!(
            ended[1],
            TaskEvent::PlanUpdated {
                entries: vec![
                    PlanEntry {
                        content: "初始化契约".into(),
                        status: PlanStatus::Completed,
                        priority: Some("high".into()),
                    },
                    PlanEntry {
                        content: "实现后端解析".into(),
                        status: PlanStatus::InProgress,
                        priority: None,
                    },
                    PlanEntry {
                        content: "补充前端单测".into(),
                        status: PlanStatus::Pending,
                        priority: None,
                    },
                ]
            }
        );
    }

    #[test]
    fn todolist_falls_back_to_cached_args_and_ignores_errors_and_other_tools() {
        let mut mapper = PiMapper::new();
        mapper.begin_turn(None);

        // 1. Only args.todos populated; result contains plain text without details.
        mapper.map_event(
            "tool_execution_start",
            &json!({
                "toolCallId": "call_tw_1",
                "toolName": "TodoWrite",
                "args": {
                    "todos": [
                        {"content": "Step A", "status": "completed"},
                        {"content": "Step B", "status": "running"},
                        {"content": "Step C", "status": "pending"}
                    ]
                }
            }),
        );
        let ended = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "call_tw_1",
                "toolName": "TodoWrite",
                "isError": false,
                "result": {"content": [{"type": "text", "text": "ok"}]}
            }),
        );
        assert_eq!(ended.len(), 2);
        assert_eq!(
            ended[1],
            TaskEvent::PlanUpdated {
                entries: vec![
                    PlanEntry {
                        content: "Step A".into(),
                        status: PlanStatus::Completed,
                        priority: None,
                    },
                    PlanEntry {
                        content: "Step B".into(),
                        status: PlanStatus::InProgress,
                        priority: None,
                    },
                    PlanEntry {
                        content: "Step C".into(),
                        status: PlanStatus::Pending,
                        priority: None,
                    },
                ]
            }
        );

        // 2. isError: true must NOT emit PlanUpdated.
        mapper.map_event(
            "tool_execution_start",
            &json!({
                "toolCallId": "call_err_1",
                "toolName": "update_plan",
                "args": {"steps": [{"step": "Broken step", "status": "in_progress"}]}
            }),
        );
        let errored = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "call_err_1",
                "toolName": "update_plan",
                "isError": true,
                "result": {
                    "content": [{"type": "text", "text": "validation error"}],
                    "details": {"todos": [{"title": "Should not emit", "status": "done"}]}
                }
            }),
        );
        assert_eq!(errored.len(), 1);
        assert!(matches!(
            &errored[0],
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Failed,
                ..
            }
        ));

        // 3. Non-plan tool must NOT trigger PlanUpdated even if payload has todos.
        mapper.map_event(
            "tool_execution_start",
            &json!({
                "toolCallId": "call_read_1",
                "toolName": "read",
                "args": {"path": "todos.json", "todos": [{"title": "Ignore", "status": "done"}]}
            }),
        );
        let non_plan = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "call_read_1",
                "toolName": "read",
                "isError": false,
                "result": {
                    "content": [{"type": "text", "text": "{}"}],
                    "details": {"todos": [{"title": "Ignore", "status": "done"}]}
                }
            }),
        );
        assert_eq!(non_plan.len(), 1);
        assert!(matches!(
            &non_plan[0],
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                ..
            }
        ));
    }

    #[test]
    fn fresh_mapper_instances_generate_distinct_item_ids_across_session_resume() {
        let mut first = PiMapper::new();
        let mut second = PiMapper::new();

        let thinking_frame = json!({
            "assistantMessageEvent": {
                "type": "thinking_delta",
                "contentIndex": 0,
                "delta": "checking git status"
            }
        });
        let text_frame = json!({
            "assistantMessageEvent": {
                "type": "text_delta",
                "contentIndex": 1,
                "delta": "done"
            }
        });

        let first_think = first.map_event("message_update", &thinking_frame);
        let second_think = second.map_event("message_update", &thinking_frame);
        let first_think_id = match &first_think[0] {
            TaskEvent::ReasoningDelta { item_id, .. } => item_id.clone(),
            other => panic!("expected ReasoningDelta, got {other:?}"),
        };
        let second_think_id = match &second_think[0] {
            TaskEvent::ReasoningDelta { item_id, .. } => item_id.clone(),
            other => panic!("expected ReasoningDelta, got {other:?}"),
        };
        assert_ne!(first_think_id, second_think_id);

        let first_text = first.map_event("message_update", &text_frame);
        let second_text = second.map_event("message_update", &text_frame);
        let first_msg_id = first_text.iter().find_map(|ev| match ev {
            TaskEvent::MessageDelta { item_id, .. } => Some(item_id.clone()),
            _ => None,
        });
        let second_msg_id = second_text.iter().find_map(|ev| match ev {
            TaskEvent::MessageDelta { item_id, .. } => Some(item_id.clone()),
            _ => None,
        });
        assert!(first_msg_id.is_some());
        assert_ne!(first_msg_id, second_msg_id);
    }

    #[test]
    fn handles_exclude_from_context_in_tool_results_without_breaking_output() {
        let mut mapper = PiMapper::new();
        let _ = mapper.map_event(
            "tool_execution_start",
            &json!({
                "toolCallId": "tc-ctx-1",
                "toolName": "bash",
                "args": { "command": "ls -la" }
            }),
        );

        let excluded = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "tc-ctx-1",
                "toolName": "bash",
                "isError": false,
                "result": {
                    "content": [{ "type": "text", "text": "README.md\nsrc/" }],
                    "details": { "exitCode": 0, "extraUnknownField": 123 },
                    "excludeFromContext": true
                }
            }),
        );
        assert!(matches!(
            excluded.as_slice(),
            [TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                title: Some(title),
                output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
                ..
            }] if item_id == "tc-ctx-1"
                && title.contains("[不进入上下文]")
                && output == "README.md\nsrc/"
        ));

        // Nested under result.details with excludeFromContext: true also works.
        let nested = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "tc-ctx-2",
                "toolName": "read",
                "isError": false,
                "result": {
                    "content": [{ "type": "text", "text": "ok" }],
                    "details": { "excludeFromContext": true }
                }
            }),
        );
        assert!(matches!(
            nested.as_slice(),
            [TaskEvent::ToolCallUpdated {
                item_id,
                title: Some(title),
                output: Some(ToolOutput::Text { text }),
                ..
            }] if item_id == "tc-ctx-2" && title.contains("[不进入上下文]") && text == "ok"
        ));

        // Omitted or false keeps title as None (unchanged legacy behavior).
        let included = mapper.map_event(
            "tool_execution_end",
            &json!({
                "toolCallId": "tc-ctx-3",
                "toolName": "read",
                "isError": false,
                "result": {
                    "content": [{ "type": "text", "text": "visible" }],
                    "excludeFromContext": false
                }
            }),
        );
        assert!(matches!(
            included.as_slice(),
            [TaskEvent::ToolCallUpdated {
                item_id,
                title: None,
                output: Some(ToolOutput::Text { text }),
                ..
            }] if item_id == "tc-ctx-3" && text == "visible"
        ));
    }
}
