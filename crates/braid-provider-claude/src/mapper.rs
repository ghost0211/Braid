//! Pure-function event mapper translating Claude Code bidirectional `stream-json`
//! frames (`system`, `stream_event`, `assistant`, `user`, `result`, and inbound
//! `can_use_tool` control requests) into Braid [`TaskEvent`]s.
//!
//! Designed with zero I/O so both live sessions and offline unit/replay tests
//! drive the exact same state machine.

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use braid_protocol::{
    ContentBlock, FileLocation, McpServerItem, McpServerStatus, NoticeLevel, PermissionKind,
    PermissionOption, PlanEntry, PlanStatus, ProviderUsage, QuestionAnswer, QuestionItem,
    QuestionOption, QuestionReplyMode, SkillItem, StopReason, TaskEvent, TokenUsage, ToolKind,
    ToolOutput, ToolStatus, TurnId, UsageItem,
};
use serde_json::{Value, json};
use ulid::Ulid;

use crate::models::infer_context_window;
use crate::types::{
    ClaudeInboundControlRequest, ClaudeMcpServerEntry, ClaudeResultFrame, ClaudeSystemInit,
    ClaudeSystemSkillEntry, ClaudeUsage,
};

/// Upper bound on displayed live tool output (256 KiB).
const MAX_TOOL_OUTPUT_BYTES: usize = 256 * 1024;

/// Converts Braid [`ContentBlock`]s into a Claude Code `user.message.content` JSON array.
///
/// [`ContentBlock::FileRef`] is formatted strictly as an `@path` reference and NEVER
/// reads file contents from disk.
pub fn content_blocks_to_claude_content(content: &[ContentBlock]) -> Value {
    let mut blocks = Vec::with_capacity(content.len().max(1));

    for block in content {
        match block {
            ContentBlock::Text { text } => {
                if !text.is_empty() {
                    blocks.push(json!({
                        "type": "text",
                        "text": text,
                    }));
                }
            }
            ContentBlock::FileRef { path, range } => {
                let reference = match range {
                    Some((start, end)) => format!("@{path}:{start}-{end}"),
                    None => format!("@{path}"),
                };
                blocks.push(json!({
                    "type": "text",
                    "text": reference,
                }));
            }
            ContentBlock::Image {
                mime_type,
                data_base64,
            } => {
                let media_type = if mime_type.trim().is_empty() {
                    "image/png"
                } else {
                    mime_type.trim()
                };
                blocks.push(json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": media_type,
                        "data": data_base64,
                    }
                }));
            }
        }
    }

    if blocks.is_empty() {
        blocks.push(json!({ "type": "text", "text": "" }));
    }

    Value::Array(blocks)
}

/// Maps Claude Code `system:init` `mcp_servers` entries into read-only [`McpServerItem`]s.
pub fn map_claude_mcp_servers(entries: &[ClaudeMcpServerEntry]) -> Vec<McpServerItem> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(entries.len());

    for entry in entries {
        let name = entry.name.trim();
        if name.is_empty() || !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let raw_error = entry
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, 280));
        let status_lower = entry
            .status
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase());

        let (status, error) = match status_lower.as_deref() {
            Some("connected" | "ready" | "ok") => (McpServerStatus::Connected, raw_error),
            Some("failed" | "error") => (McpServerStatus::Failed, raw_error),
            Some("needs-auth" | "needs_auth" | "auth_required" | "authentication_required") => (
                McpServerStatus::Failed,
                raw_error.or_else(|| Some("Authentication required".to_string())),
            ),
            Some("disconnected" | "disabled" | "closed" | "stopped" | "pending") => {
                (McpServerStatus::Disconnected, raw_error)
            }
            _ => {
                if raw_error.is_some() {
                    (McpServerStatus::Failed, raw_error)
                } else {
                    (McpServerStatus::Unknown, None)
                }
            }
        };

        let tool_count = entry
            .tool_count
            .or_else(|| entry.tools.as_ref().map(|tools| tools.len() as u32));

        out.push(McpServerItem {
            name: name.to_string(),
            status,
            tool_count,
            error,
        });
    }

    out
}

/// Maps Claude Code `system:init` `skills` entries into [`SkillItem`]s.
pub fn map_claude_system_skills(entries: &[ClaudeSystemSkillEntry]) -> Vec<SkillItem> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(entries.len());

    for entry in entries {
        match entry {
            ClaudeSystemSkillEntry::Name(raw_name) => {
                let name = raw_name.trim().trim_start_matches('/');
                if name.is_empty()
                    || name.starts_with("__")
                    || !seen.insert(name.to_ascii_lowercase())
                {
                    continue;
                }
                out.push(SkillItem {
                    name: name.to_string(),
                    description: None,
                    source: Some("skill".to_string()),
                    enabled: true,
                    input_hint: None,
                });
            }
            ClaudeSystemSkillEntry::Detail {
                name,
                description,
                source,
                enabled,
                argument_hint,
            } => {
                let name = name.trim().trim_start_matches('/');
                if name.is_empty()
                    || name.starts_with("__")
                    || !seen.insert(name.to_ascii_lowercase())
                {
                    continue;
                }
                out.push(SkillItem {
                    name: name.to_string(),
                    description: description
                        .as_deref()
                        .and_then(|d| d.lines().map(str::trim).find(|l| !l.is_empty()))
                        .map(|s| truncate_chars(s, 160)),
                    source: source
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .or_else(|| Some("skill".to_string())),
                    enabled: enabled.unwrap_or(true),
                    input_hint: argument_hint
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string),
                });
            }
        }
    }

    out
}

/// Classifies a Claude Code tool name into a Braid [`ToolKind`].
pub fn classify_claude_tool_kind(tool_name: &str) -> ToolKind {
    let lower = tool_name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "read" | "notebookread" | "ls" | "view" => ToolKind::Read,
        "edit" | "multiedit" | "write" | "notebookedit" => ToolKind::Edit,
        "delete" | "remove" => ToolKind::Delete,
        "move" | "rename" => ToolKind::Move,
        "grep" | "glob" | "websearch" | "toolsearch" => ToolKind::Search,
        "bash" | "powershell" | "killbash" | "taskoutput" => ToolKind::Execute,
        "webfetch" | "fetch" => ToolKind::Fetch,
        "agent" | "task" => ToolKind::Subagent,
        "todowrite" | "todoread" | "think" | "enterplanmode" | "exitplanmode" => ToolKind::Think,
        name if name.starts_with("mcp__") => ToolKind::Mcp,
        _ => ToolKind::Other,
    }
}

/// Deferred `can_use_tool` permission request awaiting `respond_permission`.
#[derive(Debug, Clone)]
pub struct PendingPermission {
    pub wire_request_id: String,
    pub tool_name: String,
    pub original_input: Value,
    pub permission_suggestions: Option<Vec<Value>>,
}

impl PendingPermission {
    /// Builds the outbound `control_response` JSON frame for `option_id`.
    pub fn build_reply(&self, option_id: &str) -> Value {
        match option_id {
            "allow" | "allow_once" | "allow_always" | "confirm" | "accept" => {
                let mut inner = serde_json::Map::new();
                inner.insert("behavior".into(), Value::String("allow".into()));
                inner.insert("updatedInput".into(), self.original_input.clone());
                if option_id == "allow_always"
                    && let Some(suggestions) = self.permission_suggestions.as_ref()
                    && !suggestions.is_empty()
                {
                    inner.insert(
                        "updatedPermissions".into(),
                        Value::Array(suggestions.clone()),
                    );
                }
                json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": self.wire_request_id,
                        "response": Value::Object(inner),
                    }
                })
            }
            _ => self.build_deny_reply("用户拒绝了此工具调用权限请求。"),
        }
    }

    /// Builds a denial `control_response` (also used during `cancel()` / `shutdown()`).
    pub fn build_deny_reply(&self, message: &str) -> Value {
        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": self.wire_request_id,
                "response": {
                    "behavior": "deny",
                    "message": message,
                }
            }
        })
    }
}

/// Deferred `can_use_tool(AskUserQuestion)` request awaiting `respond_question`.
#[derive(Debug, Clone)]
pub struct PendingQuestion {
    pub wire_request_id: String,
    pub original_input: Value,
    /// Maps `question_id` -> original `question` text used as key in `updatedInput.answers`.
    pub question_prompts: HashMap<String, String>,
    /// Maps `(question_id, option_id)` -> original wire option label.
    pub option_labels: HashMap<(String, String), String>,
}

impl PendingQuestion {
    /// Builds the outbound `control_response` JSON frame for `respond_question`.
    pub fn build_reply(&self, answers: &[QuestionAnswer], dismissed: bool) -> Value {
        if dismissed {
            return self.build_deny_reply("用户跳过了问卷回答。");
        }

        let mut updated_input = match &self.original_input {
            Value::Object(map) => map.clone(),
            _ => serde_json::Map::new(),
        };
        let mut answer_map = serde_json::Map::new();
        for ans in answers {
            let question_key = self
                .question_prompts
                .get(&ans.question_id)
                .cloned()
                .unwrap_or_else(|| ans.question_id.clone());

            let mut selected: Vec<String> = Vec::new();
            for opt_id in &ans.selected_option_ids {
                if let Some(raw_label) = self
                    .option_labels
                    .get(&(ans.question_id.clone(), opt_id.clone()))
                {
                    selected.push(raw_label.clone());
                }
            }
            if selected.is_empty() {
                for label in &ans.selected_labels {
                    let trimmed = label.trim();
                    if !trimmed.is_empty() {
                        selected.push(trimmed.to_owned());
                    }
                }
            }
            if let Some(custom) = ans
                .custom_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                selected.push(custom.to_owned());
            }
            answer_map.insert(question_key, Value::String(selected.join(", ")));
        }
        updated_input.insert("answers".into(), Value::Object(answer_map));

        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": self.wire_request_id,
                "response": {
                    "behavior": "allow",
                    "updatedInput": Value::Object(updated_input),
                }
            }
        })
    }

    /// Builds a denial `control_response` (used on dismiss, cancel, or shutdown).
    pub fn build_deny_reply(&self, message: &str) -> Value {
        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": self.wire_request_id,
                "response": {
                    "behavior": "deny",
                    "message": message,
                }
            }
        })
    }
}

/// Outcome of mapping an inbound `can_use_tool` control request.
#[derive(Debug, Clone)]
pub enum CanUseToolOutcome {
    /// Standard tool permission approval.
    Permission {
        request_id: String,
        pending: PendingPermission,
        events: Vec<TaskEvent>,
    },
    /// Interactive `AskUserQuestion` questionnaire (`BlockingRpc`).
    Question {
        request_id: String,
        pending: PendingQuestion,
        events: Vec<TaskEvent>,
    },
}

/// Pending `tool_use` content block accumulating `input_json_delta` fragments.
#[derive(Debug, Clone)]
struct PendingToolBlock {
    id: String,
    name: String,
    initial_input: Option<Value>,
    partial_json: String,
    parent_item_id: Option<String>,
}

/// Streaming forwarded subagent text or thinking block (`--forward-subagent-text`).
#[derive(Debug, Clone)]
struct ChildTextStream {
    item_id: String,
    is_thinking: bool,
    text: String,
    started: bool,
}

/// Result returned when processing a `system` (`subtype == "init"`) frame.
#[derive(Debug, Clone)]
pub struct MappedSystemInit {
    pub init: ClaudeSystemInit,
    pub events: Vec<TaskEvent>,
}

/// Pure-function state machine mapping Claude Code JSONL frames for one session.
pub struct ClaudeMapper {
    instance_id: String,
    message_seq: u64,
    current_message_id: Option<String>,
    open_text_items: HashMap<usize, String>,
    streamed_text_indices: HashSet<usize>,
    closed_text_indices: HashSet<usize>,
    open_thinking_items: HashMap<usize, String>,
    streamed_thinking_indices: HashSet<usize>,
    closed_thinking_indices: HashSet<usize>,
    streamed_text_in_current_msg: bool,
    streamed_thinking_in_current_msg: bool,
    emitted_any_text_in_turn: bool,
    pending_tool_blocks: HashMap<usize, PendingToolBlock>,
    child_pending_tool_blocks: HashMap<(String, usize), PendingToolBlock>,
    child_open_streams: HashMap<(String, usize), ChildTextStream>,
    child_message_seq: HashMap<String, u64>,
    child_current_message_id: HashMap<String, String>,
    child_streamed_text_indices: HashMap<String, HashSet<usize>>,
    child_closed_text_indices: HashMap<String, HashSet<usize>>,
    child_streamed_thinking_indices: HashMap<String, HashSet<usize>>,
    child_closed_thinking_indices: HashMap<String, HashSet<usize>>,
    child_streamed_text_in_msg: HashSet<String>,
    child_streamed_thinking_in_msg: HashSet<String>,
    started_tools: HashSet<String>,
    tool_kinds: HashMap<String, ToolKind>,
    tool_names: HashMap<String, String>,
    tool_inputs: HashMap<String, Value>,
    last_plan_entries: Option<Vec<PlanEntry>>,
    /// Per-turn accumulated usage from `assistant` frames (fallback when `result.usage` absent).
    turn_accum_input: u64,
    turn_accum_output: u64,
    turn_accum_cache_read: u64,
    turn_accum_cache_creation: u64,
    /// Usage of the most recent assistant API request in the turn (reflects context fill).
    last_step_usage: Option<ClaudeUsage>,
    known_context_window: Option<u64>,
    last_stop_reason: Option<String>,
    last_error_message: Option<String>,
    last_rate_limit_usage: Option<ProviderUsage>,
}

impl Default for ClaudeMapper {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaudeMapper {
    /// Creates a fresh [`ClaudeMapper`].
    pub fn new() -> Self {
        Self {
            instance_id: Ulid::generate().to_string(),
            message_seq: 0,
            current_message_id: None,
            open_text_items: HashMap::new(),
            streamed_text_indices: HashSet::new(),
            closed_text_indices: HashSet::new(),
            open_thinking_items: HashMap::new(),
            streamed_thinking_indices: HashSet::new(),
            closed_thinking_indices: HashSet::new(),
            streamed_text_in_current_msg: false,
            streamed_thinking_in_current_msg: false,
            emitted_any_text_in_turn: false,
            pending_tool_blocks: HashMap::new(),
            child_pending_tool_blocks: HashMap::new(),
            child_open_streams: HashMap::new(),
            child_message_seq: HashMap::new(),
            child_current_message_id: HashMap::new(),
            child_streamed_text_indices: HashMap::new(),
            child_closed_text_indices: HashMap::new(),
            child_streamed_thinking_indices: HashMap::new(),
            child_closed_thinking_indices: HashMap::new(),
            child_streamed_text_in_msg: HashSet::new(),
            child_streamed_thinking_in_msg: HashSet::new(),
            started_tools: HashSet::new(),
            tool_kinds: HashMap::new(),
            tool_names: HashMap::new(),
            tool_inputs: HashMap::new(),
            last_plan_entries: None,
            turn_accum_input: 0,
            turn_accum_output: 0,
            turn_accum_cache_read: 0,
            turn_accum_cache_creation: 0,
            last_step_usage: None,
            known_context_window: None,
            last_stop_reason: None,
            last_error_message: None,
            last_rate_limit_usage: None,
        }
    }

    /// Sets the known context window size (from model metadata or `get_context_usage`).
    pub fn set_context_window(&mut self, context_window: Option<u64>) {
        if let Some(w) = context_window.filter(|&w| w > 0) {
            self.known_context_window = Some(w);
        }
    }

    /// Updates the fallback context window heuristic from an active model ID.
    pub fn set_active_model(&mut self, model: Option<&str>) {
        if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
            self.known_context_window = Some(infer_context_window(m));
        }
    }

    /// Resets per-turn accumulators at the start of a new Braid turn.
    pub fn begin_turn(&mut self) {
        self.reset_message_stream_state();
        self.child_pending_tool_blocks.clear();
        self.child_open_streams.clear();
        self.child_message_seq.clear();
        self.child_current_message_id.clear();
        self.child_streamed_text_indices.clear();
        self.child_closed_text_indices.clear();
        self.child_streamed_thinking_indices.clear();
        self.child_closed_thinking_indices.clear();
        self.child_streamed_text_in_msg.clear();
        self.child_streamed_thinking_in_msg.clear();
        self.emitted_any_text_in_turn = false;
        self.started_tools.clear();
        self.tool_kinds.clear();
        self.tool_names.clear();
        self.tool_inputs.clear();
        self.turn_accum_input = 0;
        self.turn_accum_output = 0;
        self.turn_accum_cache_read = 0;
        self.turn_accum_cache_creation = 0;
        self.last_step_usage = None;
        self.last_stop_reason = None;
        self.last_error_message = None;
    }

    /// Closes any still-open streaming thinking / text blocks in deterministic order.
    pub fn finish_open_streams(&mut self) -> Vec<TaskEvent> {
        let mut events = self.close_open_thinking();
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

    /// Parses a `system` (`subtype == "init"`) frame.
    pub fn map_system_init(&mut self, raw: &Value) -> MappedSystemInit {
        let init: ClaudeSystemInit = serde_json::from_value(raw.clone()).unwrap_or_default();
        if let Some(model) = init.model.as_deref() {
            self.set_active_model(Some(model));
        }
        MappedSystemInit {
            init,
            events: Vec::new(),
        }
    }

    /// Maps non-terminal Claude Code frames (`system`, `stream_event`, `assistant`, `user`,
    /// `rate_limit_event`).
    pub fn map_frame(&mut self, frame_type: &str, raw: &Value) -> Vec<TaskEvent> {
        match frame_type {
            "system" => self.map_system_non_init(raw),
            "stream_event" => self.map_stream_event(raw),
            "assistant" => self.map_assistant_message(raw),
            "user" => self.map_user_message(raw),
            "rate_limit_event" | "rate_limits" | "rate_limit" => self.map_rate_limit_event(raw),
            _ => Vec::new(),
        }
    }

    fn map_rate_limit_event(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(incoming) = parse_rate_limit_event(raw, now_epoch_ms()) else {
            return Vec::new();
        };
        let merged = merge_provider_usage(self.last_rate_limit_usage.as_ref(), &incoming);
        if self
            .last_rate_limit_usage
            .as_ref()
            .is_some_and(|prev| prev.items == merged.items)
        {
            self.last_rate_limit_usage = Some(merged);
            return Vec::new();
        }
        self.last_rate_limit_usage = Some(merged.clone());
        vec![TaskEvent::UsageUpdated { usage: merged }]
    }

    /// Maps an inbound `can_use_tool` control request into either a [`PendingQuestion`]
    /// (for `AskUserQuestion` with a valid `input.questions` array) or a standard
    /// [`PendingPermission`] and corresponding Braid events.
    pub fn map_can_use_tool(&mut self, req: &ClaudeInboundControlRequest) -> CanUseToolOutcome {
        let tool_name = req
            .request
            .tool_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Tool")
            .to_string();
        let input = req
            .request
            .input
            .clone()
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
        let item_id = req
            .request
            .tool_use_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let parent_item_id = req
            .parent_tool_use_id
            .as_deref()
            .or(req.request.parent_tool_use_id.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let mut events = Vec::new();
        if let Some(tid) = item_id.as_deref() {
            // If this tool call was still buffered in pending_tool_blocks or child_pending_tool_blocks, flush it now.
            if let Some(idx) = self
                .pending_tool_blocks
                .iter()
                .find_map(|(&idx, b)| (b.id == tid).then_some(idx))
            {
                self.pending_tool_blocks.remove(&idx);
            }
            let buffered_child_parent =
                self.child_pending_tool_blocks.iter().find_map(|(key, b)| {
                    (b.id == tid).then(|| (key.clone(), b.parent_item_id.clone()))
                });
            let effective_parent = if let Some((key, buffered_parent)) = buffered_child_parent {
                self.child_pending_tool_blocks.remove(&key);
                parent_item_id.or(buffered_parent)
            } else {
                parent_item_id
            };
            if self.started_tools.insert(tid.to_string()) {
                if effective_parent.is_none() {
                    events.extend(self.finish_open_streams());
                }
                let kind = classify_claude_tool_kind(&tool_name);
                self.tool_kinds.insert(tid.to_string(), kind.clone());
                self.tool_names.insert(tid.to_string(), tool_name.clone());
                self.tool_inputs.insert(tid.to_string(), input.clone());
                events.push(TaskEvent::ToolCallStarted {
                    item_id: tid.to_string(),
                    kind,
                    title: format_tool_title(&tool_name, Some(&input)),
                    input: Some(input.clone()),
                    locations: extract_tool_locations(Some(&input)),
                    parent_item_id: effective_parent,
                });
            }
        }

        if tool_name == "AskUserQuestion"
            && let Some((questions, question_prompts, option_labels)) =
                parse_claude_ask_user_questions(&input)
        {
            let request_id = Ulid::generate().to_string();
            let title = input
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            events.push(TaskEvent::QuestionRequested {
                request_id: request_id.clone(),
                item_id,
                title,
                mode: QuestionReplyMode::BlockingRpc,
                questions,
            });
            let pending = PendingQuestion {
                wire_request_id: req.request_id.clone(),
                original_input: input,
                question_prompts,
                option_labels,
            };
            return CanUseToolOutcome::Question {
                request_id,
                pending,
                events,
            };
        }

        let request_id = Ulid::generate().to_string();
        let title = format!("允许执行 {}", format_tool_title(&tool_name, Some(&input)));
        let detail = build_permission_detail(
            req.request.decision_reason.as_deref(),
            req.request.blocked_path.as_deref(),
            &input,
        );

        let options = vec![
            PermissionOption {
                id: "allow".into(),
                label: "允许一次".into(),
                kind: PermissionKind::AllowOnce,
            },
            PermissionOption {
                id: "allow_always".into(),
                label: "本任务总是允许".into(),
                kind: PermissionKind::AllowAlways,
            },
            PermissionOption {
                id: "deny".into(),
                label: "拒绝".into(),
                kind: PermissionKind::RejectOnce,
            },
        ];

        events.push(TaskEvent::PermissionRequested {
            request_id: request_id.clone(),
            item_id,
            title,
            detail,
            options,
        });

        let pending = PendingPermission {
            wire_request_id: req.request_id.clone(),
            tool_name,
            original_input: input,
            permission_suggestions: req.request.permission_suggestions.clone(),
        };

        CanUseToolOutcome::Permission {
            request_id,
            pending,
            events,
        }
    }

    /// Finalizes the active turn when a `type: "result"` frame arrives.
    pub fn finalize_result(
        &mut self,
        turn_id: TurnId,
        raw: &Value,
        cancel_requested: bool,
        elapsed_ms: u64,
    ) -> Vec<TaskEvent> {
        let parsed: ClaudeResultFrame = serde_json::from_value(raw.clone()).unwrap_or_default();
        let mut events = self.finish_open_streams();
        events.extend(self.close_all_child_open_streams());
        events.extend(self.flush_pending_tool_blocks());
        events.extend(self.flush_all_child_pending_tool_blocks());

        // Non-streaming fallback: emit `result.result` text only if nothing was streamed.
        if !parsed.is_error
            && !self.emitted_any_text_in_turn
            && let Some(text) = parsed.result.as_deref().filter(|s| !s.is_empty())
        {
            self.message_seq += 1;
            let item_id = format!("claude-msg-{}-{}-0", self.instance_id, self.message_seq);
            self.emitted_any_text_in_turn = true;
            events.push(TaskEvent::MessageDelta {
                item_id: item_id.clone(),
                text: text.to_string(),
            });
            events.push(TaskEvent::MessageDone { item_id });
        }

        // Update known context window from authoritative `result.modelUsage.*.contextWindow`.
        if let Some(window) = parsed
            .model_usage
            .values()
            .filter_map(|m| m.context_window)
            .filter(|&w| w > 0)
            .max()
        {
            self.known_context_window = Some(window);
        }

        let usage = self.compute_turn_usage(&parsed);

        if let Some(ctx_event) = self.build_context_updated(usage.as_ref()) {
            events.push(ctx_event);
        }

        let effective_stop = parsed
            .stop_reason
            .as_deref()
            .or(self.last_stop_reason.as_deref());

        let is_error_subtype = parsed.subtype.starts_with("error");
        let stop_reason = if cancel_requested
            || matches!(
                effective_stop,
                Some("cancelled" | "aborted" | "interrupted")
            ) {
            StopReason::Cancelled
        } else if matches!(effective_stop, Some("max_tokens")) {
            StopReason::MaxTokens
        } else if matches!(effective_stop, Some("refusal")) {
            StopReason::Refusal
        } else if parsed.is_error || is_error_subtype {
            StopReason::Error
        } else {
            StopReason::EndTurn
        };

        if stop_reason == StopReason::Error {
            let err_message = extract_result_error_message(&parsed)
                .or_else(|| self.last_error_message.clone())
                .unwrap_or_else(|| "Claude Code 执行失败。".to_string());
            events.push(TaskEvent::Error {
                message: err_message,
                recoverable: true,
                raw: None,
            });
        }

        let duration_ms = parsed.duration_ms.filter(|&d| d > 0).unwrap_or(elapsed_ms);
        events.push(TaskEvent::TurnCompleted {
            turn_id,
            stop_reason,
            usage,
            duration_ms,
        });

        self.begin_turn();
        events
    }

    fn map_system_non_init(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let subtype = raw.get("subtype").and_then(Value::as_str).unwrap_or("");
        match subtype {
            "status" => {
                if raw.get("status").and_then(Value::as_str) == Some("compacting") {
                    return vec![TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: "Claude Code 正在压缩会话上下文…".into(),
                    }];
                }
                Vec::new()
            }
            "compact_boundary" => vec![TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: "Claude Code 会话上下文压缩完成。".into(),
            }],
            "task_notification" => {
                let Some(tool_id) = raw
                    .get("tool_use_id")
                    .or_else(|| raw.get("toolUseId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Vec::new();
                };
                if !self.started_tools.contains(tool_id) {
                    return Vec::new();
                }
                let status = match raw
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed")
                {
                    "failed" | "stopped" | "error" | "cancelled" => ToolStatus::Failed,
                    "running" | "in_progress" => ToolStatus::InProgress,
                    _ => ToolStatus::Completed,
                };
                let summary = raw
                    .get("summary")
                    .or_else(|| raw.get("result"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|text| ToolOutput::Text {
                        text: text.to_string(),
                    });
                vec![TaskEvent::ToolCallUpdated {
                    item_id: tool_id.to_string(),
                    status,
                    title: None,
                    output: summary,
                    locations: None,
                }]
            }
            _ => Vec::new(),
        }
    }

    fn map_stream_event(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(evt) = raw.get("event") else {
            return Vec::new();
        };
        let Some(evt_type) = evt.get("type").and_then(Value::as_str) else {
            return Vec::new();
        };

        // Subagent stream frames carry top-level `parent_tool_use_id`. Keep them isolated
        // from the main assistant's text/thinking/usage streams and nest their child tools.
        if let Some(parent_id) = extract_parent_tool_use_id(raw) {
            return self.map_child_stream_event(&parent_id, evt_type, evt);
        }

        match evt_type {
            "message_start" => {
                let mut events = self.finish_open_streams();
                events.extend(self.flush_pending_tool_blocks());
                self.message_seq += 1;
                self.reset_message_stream_state();
                self.current_message_id = evt
                    .pointer("/message/id")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                if let Some(model) = evt.pointer("/message/model").and_then(Value::as_str)
                    && self.known_context_window.is_none()
                {
                    self.set_active_model(Some(model));
                }
                if let Some(usage_val) = evt.pointer("/message/usage")
                    && let Ok(u) = serde_json::from_value::<ClaudeUsage>(usage_val.clone())
                {
                    self.last_step_usage = Some(u);
                }
                events
            }
            "content_block_start" => {
                if self.message_seq == 0 {
                    self.message_seq = 1;
                }
                let index = evt.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let Some(block) = evt.get("content_block") else {
                    return Vec::new();
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        let _ = self.next_thinking_item_id(index);
                        Vec::new()
                    }
                    Some("text") => {
                        let events = self.close_open_thinking();
                        let _ = self.next_text_item_id(index);
                        events
                    }
                    Some("tool_use") => {
                        let events = self.finish_open_streams();
                        let id = block
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| {
                                format!(
                                    "claude-tool-{}-{}-{index}",
                                    self.instance_id, self.message_seq
                                )
                            });
                        let name = block
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let initial_input = block
                            .get("input")
                            .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                            .cloned();
                        self.pending_tool_blocks.insert(
                            index,
                            PendingToolBlock {
                                id,
                                name,
                                initial_input,
                                partial_json: String::new(),
                                parent_item_id: None,
                            },
                        );
                        events
                    }
                    _ => Vec::new(),
                }
            }
            "content_block_delta" => {
                if self.message_seq == 0 {
                    self.message_seq = 1;
                }
                let index = evt.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let Some(delta) = evt.get("delta") else {
                    return Vec::new();
                };
                match delta.get("type").and_then(Value::as_str) {
                    Some("thinking_delta") => {
                        let text = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                        if text.is_empty() {
                            return Vec::new();
                        }
                        let item_id = self.next_thinking_item_id(index);
                        self.streamed_thinking_indices.insert(index);
                        self.streamed_thinking_in_current_msg = true;
                        vec![TaskEvent::ReasoningDelta {
                            item_id,
                            text: text.to_string(),
                        }]
                    }
                    Some("text_delta") => {
                        let text = delta.get("text").and_then(Value::as_str).unwrap_or("");
                        if text.is_empty() {
                            return Vec::new();
                        }
                        let mut events = self.close_open_thinking();
                        let item_id = self.next_text_item_id(index);
                        self.streamed_text_indices.insert(index);
                        self.streamed_text_in_current_msg = true;
                        self.emitted_any_text_in_turn = true;
                        events.push(TaskEvent::MessageDelta {
                            item_id,
                            text: text.to_string(),
                        });
                        events
                    }
                    Some("input_json_delta") => {
                        if let Some(partial) = delta.get("partial_json").and_then(Value::as_str)
                            && let Some(pending) = self.pending_tool_blocks.get_mut(&index)
                        {
                            pending.partial_json.push_str(partial);
                        }
                        Vec::new()
                    }
                    _ => Vec::new(),
                }
            }
            "content_block_stop" => {
                let index = evt.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let mut events = Vec::new();

                if let Some(item_id) = self.open_thinking_items.remove(&index) {
                    self.closed_thinking_indices.insert(index);
                    if self.streamed_thinking_indices.contains(&index) {
                        events.push(TaskEvent::ReasoningDone {
                            item_id,
                            duration_ms: None,
                        });
                    }
                }
                if let Some(item_id) = self.open_text_items.remove(&index) {
                    self.closed_text_indices.insert(index);
                    if self.streamed_text_indices.contains(&index) {
                        events.push(TaskEvent::MessageDone { item_id });
                    }
                }
                if let Some(pending) = self.pending_tool_blocks.remove(&index) {
                    events.extend(self.emit_tool_use_started(pending));
                }
                events
            }
            "message_delta" => {
                if let Some(stop) = evt.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.last_stop_reason = Some(stop.to_string());
                }
                if let Some(out_tokens) =
                    evt.pointer("/usage/output_tokens").and_then(Value::as_u64)
                {
                    let step = self
                        .last_step_usage
                        .get_or_insert_with(ClaudeUsage::default);
                    step.output_tokens = out_tokens;
                }
                Vec::new()
            }
            "message_stop" => {
                let mut events = self.finish_open_streams();
                events.extend(self.flush_pending_tool_blocks());
                events
            }
            _ => Vec::new(),
        }
    }

    fn map_child_stream_event(
        &mut self,
        parent_id: &str,
        evt_type: &str,
        evt: &Value,
    ) -> Vec<TaskEvent> {
        match evt_type {
            "message_start" => {
                let mut events = self.close_child_open_streams_for(parent_id, None);
                events.extend(self.flush_child_pending_tool_blocks_for(parent_id));
                let seq = self
                    .child_message_seq
                    .entry(parent_id.to_string())
                    .or_insert(0);
                *seq += 1;
                self.reset_child_message_stream_state(parent_id);
                if let Some(msg_id) = evt.pointer("/message/id").and_then(Value::as_str) {
                    self.child_current_message_id
                        .insert(parent_id.to_string(), msg_id.to_string());
                }
                events
            }
            "content_block_start" => {
                let index = evt.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let Some(block) = evt.get("content_block") else {
                    return Vec::new();
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        self.ensure_child_stream(parent_id, index, true);
                        Vec::new()
                    }
                    Some("text") => {
                        let events = self.close_child_open_streams_for(parent_id, Some(true));
                        self.ensure_child_stream(parent_id, index, false);
                        events
                    }
                    Some("tool_use") => {
                        let id = block
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| {
                                format!("claude-subtool-{}-{parent_id}-{index}", self.instance_id)
                            });
                        let name = block
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let initial_input = block
                            .get("input")
                            .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                            .cloned();
                        self.child_pending_tool_blocks.insert(
                            (parent_id.to_string(), index),
                            PendingToolBlock {
                                id,
                                name,
                                initial_input,
                                partial_json: String::new(),
                                parent_item_id: Some(parent_id.to_string()),
                            },
                        );
                        Vec::new()
                    }
                    _ => Vec::new(),
                }
            }
            "content_block_delta" => {
                let index = evt.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let Some(delta) = evt.get("delta") else {
                    return Vec::new();
                };
                match delta.get("type").and_then(Value::as_str) {
                    Some("thinking_delta") => {
                        let text = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                        if text.is_empty() {
                            return Vec::new();
                        }
                        self.push_child_stream_delta(parent_id, index, true, text)
                    }
                    Some("text_delta") => {
                        let text = delta.get("text").and_then(Value::as_str).unwrap_or("");
                        if text.is_empty() {
                            return Vec::new();
                        }
                        let mut events = self.close_child_open_streams_for(parent_id, Some(true));
                        events.extend(self.push_child_stream_delta(parent_id, index, false, text));
                        events
                    }
                    Some("input_json_delta") => {
                        if let Some(partial) = delta.get("partial_json").and_then(Value::as_str)
                            && let Some(pending) = self
                                .child_pending_tool_blocks
                                .get_mut(&(parent_id.to_string(), index))
                        {
                            pending.partial_json.push_str(partial);
                        }
                        Vec::new()
                    }
                    _ => Vec::new(),
                }
            }
            "content_block_stop" => {
                let index = evt.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let mut events = self.close_child_stream(parent_id, index);
                if let Some(pending) = self
                    .child_pending_tool_blocks
                    .remove(&(parent_id.to_string(), index))
                {
                    events.extend(self.emit_tool_use_started(pending));
                }
                events
            }
            "message_stop" => {
                let mut events = self.close_child_open_streams_for(parent_id, None);
                events.extend(self.flush_child_pending_tool_blocks_for(parent_id));
                events
            }
            _ => Vec::new(),
        }
    }

    fn map_assistant_message(&mut self, raw: &Value) -> Vec<TaskEvent> {
        // Subagent assistant frames belong to a nested `Agent`/`Task` call: never leak
        // their text/thinking into the top-level reply or overwrite main context usage.
        // Forwarded blocks (`--forward-subagent-text`) map to nested subagent activity items.
        if let Some(parent_id) = extract_parent_tool_use_id(raw) {
            let mut events = self.close_child_open_streams_for(&parent_id, None);
            events.extend(self.flush_child_pending_tool_blocks_for(&parent_id));
            let msg_id = raw.pointer("/message/id").and_then(Value::as_str);
            let same_streamed_msg = msg_id.is_some_and(|id| {
                self.child_current_message_id
                    .get(&parent_id)
                    .map(String::as_str)
                    == Some(id)
            }) || self.child_streamed_text_in_msg.contains(&parent_id)
                || self.child_streamed_thinking_in_msg.contains(&parent_id);

            let seq = *self.child_message_seq.entry(parent_id.clone()).or_insert(1);
            if let Some(blocks) = raw.pointer("/message/content").and_then(Value::as_array) {
                for (idx, block) in blocks.iter().enumerate() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("thinking") => {
                            let already_streamed = self
                                .child_streamed_thinking_indices
                                .get(&parent_id)
                                .is_some_and(|set| set.contains(&idx))
                                || self
                                    .child_closed_thinking_indices
                                    .get(&parent_id)
                                    .is_some_and(|set| set.contains(&idx))
                                || self.child_streamed_thinking_in_msg.contains(&parent_id);
                            let should_emit = !same_streamed_msg || !already_streamed;
                            if should_emit
                                && let Some(text) = block
                                    .get("thinking")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                            {
                                let item_id = format!(
                                    "claude-sub-{}-{parent_id}-think-{seq}-{idx}",
                                    self.instance_id
                                );
                                self.child_streamed_thinking_indices
                                    .entry(parent_id.clone())
                                    .or_default()
                                    .insert(idx);
                                self.child_closed_thinking_indices
                                    .entry(parent_id.clone())
                                    .or_default()
                                    .insert(idx);
                                events.push(TaskEvent::ToolCallStarted {
                                    item_id: item_id.clone(),
                                    kind: ToolKind::Think,
                                    title: "子代理思考".to_string(),
                                    input: None,
                                    locations: Vec::new(),
                                    parent_item_id: Some(parent_id.clone()),
                                });
                                events.push(TaskEvent::ToolCallUpdated {
                                    item_id,
                                    status: ToolStatus::Completed,
                                    title: None,
                                    output: Some(ToolOutput::Text {
                                        text: truncate_bytes(text, MAX_TOOL_OUTPUT_BYTES),
                                    }),
                                    locations: None,
                                });
                            }
                        }
                        Some("text") => {
                            let already_streamed = self
                                .child_streamed_text_indices
                                .get(&parent_id)
                                .is_some_and(|set| set.contains(&idx))
                                || self
                                    .child_closed_text_indices
                                    .get(&parent_id)
                                    .is_some_and(|set| set.contains(&idx))
                                || self.child_streamed_text_in_msg.contains(&parent_id);
                            let should_emit = !same_streamed_msg || !already_streamed;
                            if should_emit
                                && let Some(text) = block
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                            {
                                let item_id = format!(
                                    "claude-sub-{}-{parent_id}-text-{seq}-{idx}",
                                    self.instance_id
                                );
                                self.child_streamed_text_indices
                                    .entry(parent_id.clone())
                                    .or_default()
                                    .insert(idx);
                                self.child_closed_text_indices
                                    .entry(parent_id.clone())
                                    .or_default()
                                    .insert(idx);
                                events.push(TaskEvent::ToolCallStarted {
                                    item_id: item_id.clone(),
                                    kind: ToolKind::Subagent,
                                    title: "子代理输出".to_string(),
                                    input: None,
                                    locations: Vec::new(),
                                    parent_item_id: Some(parent_id.clone()),
                                });
                                events.push(TaskEvent::ToolCallUpdated {
                                    item_id,
                                    status: ToolStatus::Completed,
                                    title: None,
                                    output: Some(ToolOutput::Text {
                                        text: truncate_bytes(text, MAX_TOOL_OUTPUT_BYTES),
                                    }),
                                    locations: None,
                                });
                            }
                        }
                        Some("tool_use") => {
                            let Some(tool_id) = block
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            else {
                                continue;
                            };
                            let tool_name =
                                block.get("name").and_then(Value::as_str).unwrap_or("tool");
                            let input = block.get("input").cloned();
                            if !self.started_tools.contains(tool_id) {
                                events.extend(self.emit_tool_use_started(PendingToolBlock {
                                    id: tool_id.to_string(),
                                    name: tool_name.to_string(),
                                    initial_input: input,
                                    partial_json: String::new(),
                                    parent_item_id: Some(parent_id.clone()),
                                }));
                            } else if let Some(val) = input {
                                self.tool_inputs.insert(tool_id.to_string(), val);
                            }
                        }
                        _ => {}
                    }
                }
            }
            self.reset_child_message_stream_state(&parent_id);
            return events;
        }

        let mut events = self.finish_open_streams();
        events.extend(self.flush_pending_tool_blocks());

        if let Some(top_err) = raw
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.last_error_message = Some(top_err.to_string());
        }

        let Some(message) = raw.get("message") else {
            return events;
        };

        if let Some(stop) = message.get("stop_reason").and_then(Value::as_str) {
            self.last_stop_reason = Some(stop.to_string());
        }
        if let Some(model) = message.get("model").and_then(Value::as_str)
            && self.known_context_window.is_none()
        {
            self.set_active_model(Some(model));
        }

        // Accumulate assistant step usage.
        if let Some(usage_val) = message.get("usage")
            && let Ok(usage) = serde_json::from_value::<ClaudeUsage>(usage_val.clone())
        {
            self.turn_accum_input = self.turn_accum_input.saturating_add(usage.input_tokens);
            self.turn_accum_output = self.turn_accum_output.saturating_add(usage.output_tokens);
            self.turn_accum_cache_read = self
                .turn_accum_cache_read
                .saturating_add(usage.cache_read_input_tokens);
            self.turn_accum_cache_creation = self
                .turn_accum_cache_creation
                .saturating_add(usage.cache_creation_input_tokens);
            self.last_step_usage = Some(usage);
        }

        let msg_id = message.get("id").and_then(Value::as_str);
        let same_streamed_msg = msg_id
            .is_some_and(|id| self.current_message_id.as_deref() == Some(id))
            || self.streamed_text_in_current_msg
            || self.streamed_thinking_in_current_msg;

        if let Some(blocks) = message.get("content").and_then(Value::as_array) {
            if self.message_seq == 0 {
                self.message_seq = 1;
            }
            for (idx, block) in blocks.iter().enumerate() {
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        // Deduplicate: skip if thinking was already streamed for this message.
                        let should_emit = !same_streamed_msg
                            || (!self.streamed_thinking_in_current_msg
                                && !self.streamed_thinking_indices.contains(&idx)
                                && !self.closed_thinking_indices.contains(&idx));
                        if should_emit
                            && let Some(text) = block
                                .get("thinking")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        {
                            let item_id = format!(
                                "claude-think-{}-{}-{idx}",
                                self.instance_id, self.message_seq
                            );
                            self.streamed_thinking_indices.insert(idx);
                            self.closed_thinking_indices.insert(idx);
                            events.push(TaskEvent::ReasoningDelta {
                                item_id: item_id.clone(),
                                text: text.to_string(),
                            });
                            events.push(TaskEvent::ReasoningDone {
                                item_id,
                                duration_ms: None,
                            });
                        }
                    }
                    Some("text") => {
                        // Deduplicate: skip if text was already streamed via `stream_event`!
                        let should_emit = !same_streamed_msg
                            || (!self.streamed_text_in_current_msg
                                && !self.streamed_text_indices.contains(&idx)
                                && !self.closed_text_indices.contains(&idx));
                        if should_emit
                            && let Some(text) = block
                                .get("text")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        {
                            let item_id = format!(
                                "claude-msg-{}-{}-{idx}",
                                self.instance_id, self.message_seq
                            );
                            self.streamed_text_indices.insert(idx);
                            self.closed_text_indices.insert(idx);
                            self.emitted_any_text_in_turn = true;
                            events.push(TaskEvent::MessageDelta {
                                item_id: item_id.clone(),
                                text: text.to_string(),
                            });
                            events.push(TaskEvent::MessageDone { item_id });
                        }
                    }
                    Some("tool_use") => {
                        let Some(tool_id) = block
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let tool_name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                        let input = block.get("input").cloned();
                        if !self.started_tools.contains(tool_id) {
                            events.extend(self.emit_tool_use_started(PendingToolBlock {
                                id: tool_id.to_string(),
                                name: tool_name.to_string(),
                                initial_input: input,
                                partial_json: String::new(),
                                parent_item_id: None,
                            }));
                        } else if let Some(val) = input {
                            self.tool_inputs.insert(tool_id.to_string(), val.clone());
                            if let Some(plan) =
                                extract_plan_entries_from_tool(tool_name, None, Some(&val))
                                && self.should_emit_plan(&plan)
                            {
                                self.last_plan_entries = Some(plan.clone());
                                events.push(TaskEvent::PlanUpdated { entries: plan });
                            }
                        }
                    }
                    _ => {}
                }
            }
        }

        // Reset per-message streaming dedup flags so subsequent assistant steps in a
        // multi-tool loop are handled cleanly.
        self.reset_message_stream_state();
        events
    }

    fn map_user_message(&mut self, raw: &Value) -> Vec<TaskEvent> {
        let Some(blocks) = raw.pointer("/message/content").and_then(Value::as_array) else {
            return Vec::new();
        };

        let mut events = Vec::new();
        let top_tool_use_result = raw.get("tool_use_result");
        let is_child_frame = extract_parent_tool_use_id(raw).is_some();

        for block in blocks {
            if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            let Some(tool_id) = block
                .get("tool_use_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let is_error = block
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let tool_name = self
                .tool_names
                .get(tool_id)
                .cloned()
                .unwrap_or_else(|| "tool".to_string());
            let kind = self
                .tool_kinds
                .get(tool_id)
                .cloned()
                .unwrap_or_else(|| classify_claude_tool_kind(&tool_name));
            let cached_input = self.tool_inputs.remove(tool_id);

            let output_text = extract_tool_result_text(block.get("content"))
                .or_else(|| extract_tool_result_text(top_tool_use_result));
            let exit_code = top_tool_use_result
                .and_then(|v| {
                    v.get("exitCode")
                        .or_else(|| v.get("exit_code"))
                        .and_then(Value::as_i64)
                })
                .and_then(|c| i32::try_from(c).ok());
            let output = output_text.map(|text| build_tool_output(&kind, text, exit_code));

            events.push(TaskEvent::ToolCallUpdated {
                item_id: tool_id.to_string(),
                status: if is_error {
                    ToolStatus::Failed
                } else {
                    ToolStatus::Completed
                },
                title: None,
                output,
                locations: None,
            });

            if !is_error
                && !is_child_frame
                && let Some(entries) = extract_plan_entries_from_tool(
                    &tool_name,
                    top_tool_use_result,
                    cached_input.as_ref(),
                )
                && self.should_emit_plan(&entries)
            {
                self.last_plan_entries = Some(entries.clone());
                events.push(TaskEvent::PlanUpdated { entries });
            }
        }

        events
    }

    fn flush_pending_tool_blocks(&mut self) -> Vec<TaskEvent> {
        let mut keys: Vec<usize> = self.pending_tool_blocks.keys().copied().collect();
        keys.sort_unstable();
        let mut events = Vec::new();
        for idx in keys {
            if let Some(pending) = self.pending_tool_blocks.remove(&idx) {
                events.extend(self.emit_tool_use_started(pending));
            }
        }
        events
    }

    fn flush_child_pending_tool_blocks_for(&mut self, parent_id: &str) -> Vec<TaskEvent> {
        let mut keys: Vec<(String, usize)> = self
            .child_pending_tool_blocks
            .keys()
            .filter(|(pid, _)| pid == parent_id)
            .cloned()
            .collect();
        keys.sort_by_key(|(_, idx)| *idx);
        let mut events = Vec::new();
        for key in keys {
            if let Some(pending) = self.child_pending_tool_blocks.remove(&key) {
                events.extend(self.emit_tool_use_started(pending));
            }
        }
        events
    }

    fn flush_all_child_pending_tool_blocks(&mut self) -> Vec<TaskEvent> {
        let mut keys: Vec<(String, usize)> =
            self.child_pending_tool_blocks.keys().cloned().collect();
        keys.sort();
        let mut events = Vec::new();
        for key in keys {
            if let Some(pending) = self.child_pending_tool_blocks.remove(&key) {
                events.extend(self.emit_tool_use_started(pending));
            }
        }
        events
    }

    fn ensure_child_stream(
        &mut self,
        parent_id: &str,
        index: usize,
        is_thinking: bool,
    ) -> (String, bool) {
        let seq = *self
            .child_message_seq
            .entry(parent_id.to_string())
            .or_insert(1);
        let key = (parent_id.to_string(), index);
        if let Some(existing) = self.child_open_streams.get(&key) {
            return (existing.item_id.clone(), existing.started);
        }
        let kind_tag = if is_thinking { "think" } else { "text" };
        let item_id = format!(
            "claude-sub-{}-{parent_id}-{kind_tag}-{seq}-{index}",
            self.instance_id
        );
        self.child_open_streams.insert(
            key,
            ChildTextStream {
                item_id: item_id.clone(),
                is_thinking,
                text: String::new(),
                started: false,
            },
        );
        (item_id, false)
    }

    fn push_child_stream_delta(
        &mut self,
        parent_id: &str,
        index: usize,
        is_thinking: bool,
        delta: &str,
    ) -> Vec<TaskEvent> {
        let _ = self.ensure_child_stream(parent_id, index, is_thinking);
        let key = (parent_id.to_string(), index);
        let Some(stream) = self.child_open_streams.get_mut(&key) else {
            return Vec::new();
        };
        if stream.text.len() < MAX_TOOL_OUTPUT_BYTES {
            let remaining = MAX_TOOL_OUTPUT_BYTES - stream.text.len();
            if delta.len() <= remaining {
                stream.text.push_str(delta);
            } else {
                stream.text.push_str(&truncate_bytes(delta, remaining));
            }
        }
        let mut events = Vec::new();
        if !stream.started {
            stream.started = true;
            events.push(TaskEvent::ToolCallStarted {
                item_id: stream.item_id.clone(),
                kind: if is_thinking {
                    ToolKind::Think
                } else {
                    ToolKind::Subagent
                },
                title: if is_thinking {
                    "子代理思考".to_string()
                } else {
                    "子代理输出".to_string()
                },
                input: None,
                locations: Vec::new(),
                parent_item_id: Some(parent_id.to_string()),
            });
        }
        events.push(TaskEvent::ToolCallUpdated {
            item_id: stream.item_id.clone(),
            status: ToolStatus::InProgress,
            title: None,
            output: Some(ToolOutput::Text {
                text: stream.text.clone(),
            }),
            locations: None,
        });
        if is_thinking {
            self.child_streamed_thinking_indices
                .entry(parent_id.to_string())
                .or_default()
                .insert(index);
            self.child_streamed_thinking_in_msg
                .insert(parent_id.to_string());
        } else {
            self.child_streamed_text_indices
                .entry(parent_id.to_string())
                .or_default()
                .insert(index);
            self.child_streamed_text_in_msg
                .insert(parent_id.to_string());
        }
        events
    }

    fn close_child_stream(&mut self, parent_id: &str, index: usize) -> Vec<TaskEvent> {
        let Some(stream) = self
            .child_open_streams
            .remove(&(parent_id.to_string(), index))
        else {
            return Vec::new();
        };
        if stream.is_thinking {
            self.child_closed_thinking_indices
                .entry(parent_id.to_string())
                .or_default()
                .insert(index);
        } else {
            self.child_closed_text_indices
                .entry(parent_id.to_string())
                .or_default()
                .insert(index);
        }
        if !stream.started {
            return Vec::new();
        }
        vec![TaskEvent::ToolCallUpdated {
            item_id: stream.item_id,
            status: ToolStatus::Completed,
            title: None,
            output: Some(ToolOutput::Text { text: stream.text }),
            locations: None,
        }]
    }

    fn close_child_open_streams_for(
        &mut self,
        parent_id: &str,
        only_thinking: Option<bool>,
    ) -> Vec<TaskEvent> {
        let mut indices: Vec<usize> = self
            .child_open_streams
            .iter()
            .filter(|((pid, _), stream)| {
                pid == parent_id && only_thinking.is_none_or(|flag| stream.is_thinking == flag)
            })
            .map(|((_, idx), _)| *idx)
            .collect();
        indices.sort_unstable();
        let mut events = Vec::new();
        for idx in indices {
            events.extend(self.close_child_stream(parent_id, idx));
        }
        events
    }

    fn close_all_child_open_streams(&mut self) -> Vec<TaskEvent> {
        let mut keys: Vec<(String, usize)> = self.child_open_streams.keys().cloned().collect();
        keys.sort();
        let mut events = Vec::new();
        for (parent_id, idx) in keys {
            events.extend(self.close_child_stream(&parent_id, idx));
        }
        events
    }

    fn reset_child_message_stream_state(&mut self, parent_id: &str) {
        self.child_current_message_id.remove(parent_id);
        self.child_streamed_text_indices.remove(parent_id);
        self.child_closed_text_indices.remove(parent_id);
        self.child_streamed_thinking_indices.remove(parent_id);
        self.child_closed_thinking_indices.remove(parent_id);
        self.child_streamed_text_in_msg.remove(parent_id);
        self.child_streamed_thinking_in_msg.remove(parent_id);
    }

    fn emit_tool_use_started(&mut self, pending: PendingToolBlock) -> Vec<TaskEvent> {
        let parsed_input = if !pending.partial_json.trim().is_empty() {
            serde_json::from_str::<Value>(&pending.partial_json)
                .ok()
                .or(pending.initial_input)
        } else {
            pending.initial_input
        };

        let kind = classify_claude_tool_kind(&pending.name);
        let title = format_tool_title(&pending.name, parsed_input.as_ref());
        let locations = extract_tool_locations(parsed_input.as_ref());
        let is_child = pending.parent_item_id.is_some();

        self.tool_kinds.insert(pending.id.clone(), kind.clone());
        self.tool_names
            .insert(pending.id.clone(), pending.name.clone());
        if let Some(val) = parsed_input.as_ref() {
            self.tool_inputs.insert(pending.id.clone(), val.clone());
        }

        let mut events = Vec::new();
        if self.started_tools.insert(pending.id.clone()) {
            events.push(TaskEvent::ToolCallStarted {
                item_id: pending.id,
                kind,
                title,
                input: parsed_input.clone(),
                locations,
                parent_item_id: pending.parent_item_id,
            });
        }

        if !is_child
            && let Some(entries) =
                extract_plan_entries_from_tool(&pending.name, None, parsed_input.as_ref())
            && self.should_emit_plan(&entries)
        {
            self.last_plan_entries = Some(entries.clone());
            events.push(TaskEvent::PlanUpdated { entries });
        }

        events
    }

    fn compute_turn_usage(&self, parsed: &ClaudeResultFrame) -> Option<TokenUsage> {
        // 1. Prefer authoritative `result.usage`.
        if let Some(usage) = parsed
            .usage
            .as_ref()
            .and_then(ClaudeUsage::to_braid_token_usage)
        {
            return Some(usage);
        }

        // 2. Fallback to summed `result.modelUsage`.
        if !parsed.model_usage.is_empty() {
            let mut input = 0u64;
            let mut output = 0u64;
            let mut cache_read = 0u64;
            let mut cache_creation = 0u64;
            for entry in parsed.model_usage.values() {
                input = input.saturating_add(entry.input_tokens);
                output = output.saturating_add(entry.output_tokens);
                cache_read = cache_read.saturating_add(entry.cache_read_input_tokens);
                cache_creation = cache_creation.saturating_add(entry.cache_creation_input_tokens);
            }
            let total_in = input
                .saturating_add(cache_read)
                .saturating_add(cache_creation);
            if total_in > 0 || output > 0 {
                return Some(TokenUsage {
                    input: total_in,
                    output,
                    cached: (cache_read > 0).then_some(cache_read),
                    reasoning: None,
                });
            }
        }

        // 3. Fallback to accumulated assistant message usage.
        let total_in = self
            .turn_accum_input
            .saturating_add(self.turn_accum_cache_read)
            .saturating_add(self.turn_accum_cache_creation);
        if total_in > 0 || self.turn_accum_output > 0 {
            return Some(TokenUsage {
                input: total_in,
                output: self.turn_accum_output,
                cached: (self.turn_accum_cache_read > 0).then_some(self.turn_accum_cache_read),
                reasoning: None,
            });
        }

        None
    }

    fn build_context_updated(&self, turn_usage: Option<&TokenUsage>) -> Option<TaskEvent> {
        let context_window = self.known_context_window.filter(|&w| w > 0)?;

        // For context window fill, prefer the last single API request's input + output
        // (avoids overcounting across multi-tool turns), falling back to total turn usage.
        let used_tokens = self
            .last_step_usage
            .as_ref()
            .and_then(ClaudeUsage::to_braid_token_usage)
            .map(|u| u.input.saturating_add(u.output))
            .filter(|&t| t > 0)
            .or_else(|| turn_usage.map(|u| u.input.saturating_add(u.output)))?;

        if used_tokens == 0 {
            return None;
        }

        Some(TaskEvent::ContextUpdated {
            used_tokens,
            context_window,
            instructions_tokens: None,
            last_usage: turn_usage.cloned(),
        })
    }

    fn should_emit_plan(&self, next: &[PlanEntry]) -> bool {
        self.last_plan_entries.as_deref() != Some(next)
    }

    fn reset_message_stream_state(&mut self) {
        self.current_message_id = None;
        self.open_text_items.clear();
        self.streamed_text_indices.clear();
        self.closed_text_indices.clear();
        self.open_thinking_items.clear();
        self.streamed_thinking_indices.clear();
        self.closed_thinking_indices.clear();
        self.streamed_text_in_current_msg = false;
        self.streamed_thinking_in_current_msg = false;
        self.pending_tool_blocks.clear();
    }

    fn next_text_item_id(&mut self, index: usize) -> String {
        let seq = self.message_seq;
        let instance_id = &self.instance_id;
        self.open_text_items
            .entry(index)
            .or_insert_with(|| format!("claude-msg-{instance_id}-{seq}-{index}"))
            .clone()
    }

    fn next_thinking_item_id(&mut self, index: usize) -> String {
        let seq = self.message_seq;
        let instance_id = &self.instance_id;
        self.open_thinking_items
            .entry(index)
            .or_insert_with(|| format!("claude-think-{instance_id}-{seq}-{index}"))
            .clone()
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

/// Extracts structured [`PlanEntry`] items from Claude Code's `TodoWrite` (or equivalent)
/// tool inputs / results.
pub fn extract_plan_entries_from_tool(
    tool_name: &str,
    result: Option<&Value>,
    input: Option<&Value>,
) -> Option<Vec<PlanEntry>> {
    let lower = tool_name.trim().to_ascii_lowercase();
    if !matches!(
        lower.as_str(),
        "todowrite" | "todo_write" | "todolist" | "todo_list" | "update_plan" | "write_todos"
    ) {
        return None;
    }

    const POINTERS: &[&str] = &[
        "/newTodos",
        "/todos",
        "/items",
        "/entries",
        "/plan",
        "/steps",
    ];

    let raw_items = result
        .and_then(|val| find_non_empty_array(val, POINTERS))
        .or_else(|| input.and_then(|val| find_non_empty_array(val, POINTERS)))?;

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
        let content = ["content", "title", "activeForm", "text", "task", "step"]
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
            Some("completed" | "done" | "complete" | "finished") => PlanStatus::Completed,
            Some("in_progress" | "in-progress" | "inprogress" | "running" | "active") => {
                PlanStatus::InProgress
            }
            _ => PlanStatus::Pending,
        };
        let priority = obj
            .get("priority")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        entries.push(PlanEntry {
            content: content.to_string(),
            status,
            priority,
        });
    }

    (!entries.is_empty()).then_some(entries)
}

fn find_non_empty_array<'a>(val: &'a Value, pointers: &[&str]) -> Option<&'a Vec<Value>> {
    for ptr in pointers {
        if let Some(arr) = val.pointer(ptr).and_then(Value::as_array)
            && !arr.is_empty()
        {
            return Some(arr);
        }
    }
    None
}

fn extract_parent_tool_use_id(raw: &Value) -> Option<String> {
    raw.get("parent_tool_use_id")
        .or_else(|| raw.get("parentToolUseId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

pub(crate) fn format_tool_title(tool_name: &str, input: Option<&Value>) -> String {
    let Some(obj) = input.and_then(Value::as_object) else {
        return tool_name.to_string();
    };

    if classify_claude_tool_kind(tool_name) == ToolKind::Subagent {
        let role = ["subagent_type", "subagent_name", "type", "role"]
            .into_iter()
            .find_map(|key| {
                obj.get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        let summary = obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                obj.get("prompt")
                    .and_then(Value::as_str)
                    .and_then(|p| p.lines().map(str::trim).find(|l| !l.is_empty()))
            });
        return match (role, summary) {
            (Some(r), Some(s)) => format!("{r}: {}", truncate_chars(s, 72)),
            (Some(r), None) => r.to_string(),
            (None, Some(s)) => truncate_chars(s, 80),
            (None, None) => tool_name.to_string(),
        };
    }

    if let Some(cmd) = obj
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("{tool_name}: {}", truncate_chars(cmd, 80));
    }
    for key in [
        "file_path",
        "path",
        "notebook_path",
        "pattern",
        "url",
        "description",
    ] {
        if let Some(val) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return format!("{tool_name}: {}", truncate_chars(val, 80));
        }
    }
    tool_name.to_string()
}

pub(crate) fn extract_tool_locations(input: Option<&Value>) -> Vec<FileLocation> {
    let Some(obj) = input.and_then(Value::as_object) else {
        return Vec::new();
    };
    let path = ["file_path", "path", "notebook_path"]
        .into_iter()
        .find_map(|key| {
            obj.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let Some(path) = path else {
        return Vec::new();
    };
    let line = obj
        .get("offset")
        .or_else(|| obj.get("line"))
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok());
    vec![FileLocation {
        path: path.to_string(),
        line,
    }]
}

#[allow(clippy::type_complexity)]
fn parse_claude_ask_user_questions(
    input: &Value,
) -> Option<(
    Vec<QuestionItem>,
    HashMap<String, String>,
    HashMap<(String, String), String>,
)> {
    let raw_questions = input.get("questions").and_then(Value::as_array)?;
    if raw_questions.is_empty() {
        return None;
    }

    let mut items = Vec::with_capacity(raw_questions.len());
    let mut question_prompts = HashMap::new();
    let mut option_labels = HashMap::new();

    for (q_idx, q) in raw_questions.iter().enumerate() {
        let Some(raw_prompt) = q
            .get("question")
            .or_else(|| q.get("prompt"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let q_id = q
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("q{}", q_idx + 1));
        question_prompts.insert(q_id.clone(), raw_prompt.to_string());

        let header = q
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let multi_select = q
            .get("multiSelect")
            .or_else(|| q.get("multi_select"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let allow_other = q
            .get("allowOther")
            .or_else(|| q.get("allow_other"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let is_secret = q
            .get("isSecret")
            .or_else(|| q.get("is_secret"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut options = Vec::new();
        if let Some(raw_opts) = q.get("options").and_then(Value::as_array) {
            for (o_idx, opt) in raw_opts.iter().enumerate() {
                let (raw_label, description, explicit_rec) = if let Some(s) = opt.as_str() {
                    (s.trim().to_string(), None, false)
                } else if let Some(obj) = opt.as_object() {
                    let Some(lbl) = obj
                        .get("label")
                        .or_else(|| obj.get("title"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let desc = obj
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    let rec = obj
                        .get("recommended")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    (lbl.to_string(), desc, rec)
                } else {
                    continue;
                };
                if raw_label.is_empty() {
                    continue;
                }
                let opt_id = format!("opt_{}", o_idx + 1);
                option_labels.insert((q_id.clone(), opt_id.clone()), raw_label.clone());
                let (label, tag_rec) = strip_claude_recommended_tag(&raw_label);
                options.push(QuestionOption {
                    id: opt_id,
                    label,
                    description,
                    recommended: explicit_rec || tag_rec,
                });
            }
        }

        items.push(QuestionItem {
            id: q_id,
            header,
            prompt: raw_prompt.to_string(),
            options,
            multi_select,
            allow_other,
            is_secret,
        });
    }

    if items.is_empty() {
        return None;
    }

    Some((items, question_prompts, option_labels))
}

fn strip_claude_recommended_tag(raw: &str) -> (String, bool) {
    const RECOMMENDED_EN: &str = "(recommended)";
    let mut current = raw.trim();
    let mut recommended = false;
    loop {
        let before = current;
        if current
            .get(..RECOMMENDED_EN.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(RECOMMENDED_EN))
        {
            recommended = true;
            current = current[RECOMMENDED_EN.len()..]
                .trim_start_matches([' ', '\t', '-', ':', '：'])
                .trim();
        } else if let Some(rest) = current.strip_prefix("（推荐）") {
            recommended = true;
            current = rest.trim_start_matches([' ', '\t', '-', ':', '：']).trim();
        }
        if let Some(cut) = current.len().checked_sub(RECOMMENDED_EN.len())
            && current
                .get(cut..)
                .is_some_and(|suffix| suffix.eq_ignore_ascii_case(RECOMMENDED_EN))
        {
            recommended = true;
            current = current[..cut].trim();
        } else if let Some(rest) = current.strip_suffix("（推荐）") {
            recommended = true;
            current = rest.trim();
        }
        if current == before {
            break;
        }
    }
    let label = if current.is_empty() {
        raw.trim().to_string()
    } else {
        current.to_string()
    };
    (label, recommended)
}

fn build_permission_detail(
    decision_reason: Option<&str>,
    blocked_path: Option<&str>,
    input: &Value,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(reason) = decision_reason.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(reason.to_string());
    }
    if let Some(path) = blocked_path.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("目标路径：{path}"));
    }
    if let Some(cmd) = input
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push(format!("命令：{}", truncate_chars(cmd, 300)));
    } else if input.as_object().is_some_and(|m| !m.is_empty()) {
        let preview = serde_json::to_string_pretty(input).unwrap_or_default();
        if !preview.is_empty() {
            parts.push(truncate_chars(&preview, 400));
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n"))
}

pub(crate) fn extract_tool_result_text(content: Option<&Value>) -> Option<String> {
    let val = content?;
    if let Some(s) = val.as_str() {
        return (!s.is_empty()).then(|| truncate_bytes(s, MAX_TOOL_OUTPUT_BYTES));
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                if !s.is_empty() {
                    parts.push(s.to_string());
                }
            } else if let Some(text) = item.get("text").and_then(Value::as_str)
                && !text.is_empty()
            {
                parts.push(text.to_string());
            }
        }
        if !parts.is_empty() {
            return Some(truncate_bytes(&parts.join("\n"), MAX_TOOL_OUTPUT_BYTES));
        }
    }
    if let Some(obj) = val.as_object() {
        let stdout = obj.get("stdout").and_then(Value::as_str).unwrap_or("");
        let stderr = obj.get("stderr").and_then(Value::as_str).unwrap_or("");
        if !stdout.is_empty() || !stderr.is_empty() {
            let combined = match (stdout.is_empty(), stderr.is_empty()) {
                (false, true) => stdout.to_string(),
                (true, false) => stderr.to_string(),
                (false, false) => format!("{stdout}\n{stderr}"),
                (true, true) => String::new(),
            };
            return Some(truncate_bytes(&combined, MAX_TOOL_OUTPUT_BYTES));
        }
    }
    None
}

pub(crate) fn build_tool_output(
    kind: &ToolKind,
    text: String,
    exit_code: Option<i32>,
) -> ToolOutput {
    if matches!(kind, ToolKind::Execute) {
        ToolOutput::Terminal {
            output: text,
            exit_code,
        }
    } else {
        ToolOutput::Text { text }
    }
}

fn extract_result_error_message(parsed: &ClaudeResultFrame) -> Option<String> {
    let joined_errors: Vec<&str> = parsed
        .errors
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if !joined_errors.is_empty() {
        return Some(joined_errors.join("；"));
    }
    parsed
        .result
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn truncate_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_string();
    out.push_str("\n… [truncated]");
    out
}

/// Threshold below which a positive Unix timestamp is treated as seconds and scaled to ms.
const UNIX_SECONDS_THRESHOLD: i64 = 10_000_000_000;

/// Returns the current wall-clock timestamp in Unix epoch milliseconds.
pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parses an RFC-3339 timestamp string (e.g. `2026-12-22T15:30:45.123Z` or `+08:00`)
/// into Unix epoch milliseconds without external date/time crates.
pub(crate) fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: u32 = s.get(11..13)?.parse().ok()?;
    let minute: u32 = s.get(14..16)?.parse().ok()?;
    let second_raw: u32 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month) || hour > 23 || minute > 59 || second_raw > 60 {
        return None;
    }
    let max_day = days_in_month(year, month);
    if day == 0 || day > max_day {
        return None;
    }
    let second = second_raw.min(59);

    let mut rest = &s[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if frac_len == 0 {
            return None;
        }
        let frac = &after_dot[..frac_len];
        let mut digits = [0u8; 3];
        for (idx, dst) in digits.iter_mut().enumerate() {
            if let Some(&b) = frac.as_bytes().get(idx) {
                *dst = b - b'0';
            }
        }
        millis = (digits[0] as i64) * 100 + (digits[1] as i64) * 10 + (digits[2] as i64);
        rest = &after_dot[frac_len..];
    }

    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6
        && matches!(rest.as_bytes()[0], b'+' | b'-')
        && rest.as_bytes()[3] == b':'
    {
        let sign = if rest.as_bytes()[0] == b'+' { 1 } else { -1 };
        let off_h: i64 = rest.get(1..3)?.parse().ok()?;
        let off_m: i64 = rest.get(4..6)?.parse().ok()?;
        if off_h > 23 || off_m > 59 {
            return None;
        }
        sign * (off_h * 3600 + off_m * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days
        .checked_mul(86_400)?
        .checked_add((hour as i64) * 3600 + (minute as i64) * 60 + (second as i64))?
        .checked_sub(offset_secs)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400) as u64;
    let m_adj = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Normalizes a Unix timestamp (seconds or milliseconds) or RFC-3339 string into epoch ms.
pub(crate) fn normalize_epoch_ms(val: &Value) -> Option<i64> {
    if let Some(n) = val.as_i64() {
        return normalize_numeric_epoch_ms(n);
    }
    if let Some(f) = val.as_f64().filter(|f| f.is_finite() && *f > 0.0) {
        return normalize_numeric_epoch_ms(f.round() as i64);
    }
    if let Some(s) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(n) = s.parse::<i64>() {
            return normalize_numeric_epoch_ms(n);
        }
        return parse_rfc3339_ms(s);
    }
    None
}

fn normalize_numeric_epoch_ms(ts: i64) -> Option<i64> {
    if ts <= 0 {
        return None;
    }
    if ts < UNIX_SECONDS_THRESHOLD {
        ts.checked_mul(1000)
    } else {
        Some(ts)
    }
}

/// Parses a Claude Code `rate_limit_event` (or compatible `rate_limits` / `rateLimitInfo`
/// payload) into a normalized [`ProviderUsage`] snapshot.
///
/// Returns `None` when the frame carries no populated quota fields so empty placeholder
/// frames never emit noisy updates.
pub fn parse_rate_limit_event(raw: &Value, fetched_at: i64) -> Option<ProviderUsage> {
    let mut items = Vec::new();

    if let Some(info) = raw
        .get("rate_limit_info")
        .or_else(|| raw.get("rateLimitInfo"))
        .and_then(Value::as_object)
    {
        append_rate_limit_window_obj(info, None, &mut items);
        append_overage_item_from_info(info, &mut items);
    }

    if let Some(limits) = raw.get("rate_limits").or_else(|| raw.get("rateLimits")) {
        match limits {
            Value::Object(map) => {
                // Distinguish a map of named windows (`{ "five_hour": { ... }, "seven_day": { ... } }`)
                // from a single flat window object (`{ "rateLimitType": "five_hour", ... }`).
                let has_nested_windows = map.values().any(Value::is_object);
                if has_nested_windows {
                    for (key, val) in map {
                        if let Some(window_obj) = val.as_object() {
                            append_rate_limit_window_obj(
                                window_obj,
                                Some(key.as_str()),
                                &mut items,
                            );
                        }
                    }
                } else {
                    append_rate_limit_window_obj(map, None, &mut items);
                }
            }
            Value::Array(arr) => {
                for entry in arr {
                    if let Some(window_obj) = entry.as_object() {
                        append_rate_limit_window_obj(window_obj, None, &mut items);
                    }
                }
            }
            _ => {}
        }
    }

    if items.is_empty()
        && let Some(top_obj) = raw.as_object()
    {
        append_rate_limit_window_obj(top_obj, None, &mut items);
    }

    if items.is_empty() {
        return None;
    }

    let items = dedup_and_sort_usage_items(items);
    Some(ProviderUsage { items, fetched_at })
}

/// Merges newly observed [`ProviderUsage`] windows into an optional previous snapshot,
/// preserving distinct windows (e.g. `5h 限额` + `7d 限额`) reported across separate
/// `rate_limit_event` frames.
pub fn merge_provider_usage(
    existing: Option<&ProviderUsage>,
    incoming: &ProviderUsage,
) -> ProviderUsage {
    let mut combined = Vec::new();
    if let Some(prev) = existing {
        combined.extend(prev.items.iter().cloned());
    }
    combined.extend(incoming.items.iter().cloned());
    let items = dedup_and_sort_usage_items(combined);
    ProviderUsage {
        items,
        fetched_at: incoming.fetched_at,
    }
}

fn append_rate_limit_window_obj(
    obj: &serde_json::Map<String, Value>,
    key_hint: Option<&str>,
    items: &mut Vec<UsageItem>,
) {
    let raw_type = [
        "rateLimitType",
        "rate_limit_type",
        "windowType",
        "window_type",
        "limitType",
        "limit_type",
        "window",
        "label",
        "name",
    ]
    .into_iter()
    .find_map(|k| {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
    .or(key_hint);

    let window_mins = [
        "window_minutes",
        "windowMinutes",
        "window_duration_mins",
        "windowDurationMins",
    ]
    .into_iter()
    .find_map(|k| obj.get(k).and_then(Value::as_i64))
    .or_else(|| {
        ["window_hours", "windowHours"]
            .into_iter()
            .find_map(|k| obj.get(k).and_then(Value::as_i64))
            .and_then(|h| h.checked_mul(60))
    });

    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let explicit_used_percent = extract_percent_100(obj, &["used_percent", "usedPercent"])
        .or_else(|| extract_utilization_percent(obj, &["utilization", "usageRatio", "usage_ratio"]))
        .or_else(|| {
            extract_percent_100(obj, &["remaining_percent", "remainingPercent"])
                .map(|rem| round_one_decimal((100.0 - rem).clamp(0.0, 100.0)))
        });

    let is_rejected = status.is_some_and(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "rejected" | "limit_reached" | "rate_limited" | "exhausted"
        )
    });
    let is_warning = status.is_some_and(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "allowed_warning" | "warning" | "approaching_limit"
        )
    });

    let used_percent = explicit_used_percent.or_else(|| is_rejected.then_some(100.0));

    let resets_at = ["resetsAt", "resets_at", "resetAt", "reset_at"]
        .into_iter()
        .find_map(|k| obj.get(k).and_then(normalize_epoch_ms));

    let extra_detail = ["detail", "message", "reason"].into_iter().find_map(|k| {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    });

    // Skip empty placeholder objects with no quota percentage, reset time, warning/rejection, or detail.
    if used_percent.is_none()
        && resets_at.is_none()
        && !is_warning
        && !is_rejected
        && extra_detail.is_none()
    {
        return;
    }

    let label = format_claude_rate_limit_label(raw_type, window_mins);
    let detail = format_rate_limit_detail(used_percent, status, extra_detail);

    items.push(UsageItem {
        label,
        used_percent,
        resets_at,
        detail,
    });
}

fn append_overage_item_from_info(obj: &serde_json::Map<String, Value>, items: &mut Vec<UsageItem>) {
    let is_using_overage = obj
        .get("isUsingOverage")
        .or_else(|| obj.get("is_using_overage"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let overage_status = obj
        .get("overageStatus")
        .or_else(|| obj.get("overage_status"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let overage_used = extract_percent_100(obj, &["overageUsedPercent", "overage_used_percent"])
        .or_else(|| {
            extract_utilization_percent(obj, &["overageUtilization", "overage_utilization"])
        });
    let overage_resets = obj
        .get("overageResetsAt")
        .or_else(|| obj.get("overage_resets_at"))
        .and_then(normalize_epoch_ms);
    let overage_reason = obj
        .get("overageDisabledReason")
        .or_else(|| obj.get("overage_disabled_reason"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if !is_using_overage && overage_used.is_none() && overage_resets.is_none() {
        return;
    }

    let status_rejected = overage_status.is_some_and(|s| s.eq_ignore_ascii_case("rejected"));
    let used_percent = overage_used.or_else(|| status_rejected.then_some(100.0));
    let detail = format_rate_limit_detail(used_percent, overage_status, overage_reason);

    items.push(UsageItem {
        label: "超额配额".to_string(),
        used_percent,
        resets_at: overage_resets,
        detail,
    });
}

fn extract_percent_100(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<f32> {
    for key in keys {
        if let Some(v) = obj.get(*key).and_then(Value::as_f64)
            && v.is_finite()
        {
            return Some(round_one_decimal((v as f32).clamp(0.0, 100.0)));
        }
    }
    None
}

fn extract_utilization_percent(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<f32> {
    for key in keys {
        if let Some(v) = obj.get(*key).and_then(Value::as_f64)
            && v.is_finite()
            && v >= 0.0
        {
            let pct = if v <= 1.0 { v * 100.0 } else { v };
            return Some(round_one_decimal((pct as f32).clamp(0.0, 100.0)));
        }
    }
    None
}

fn round_one_decimal(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

fn format_claude_rate_limit_label(raw_type: Option<&str>, window_mins: Option<i64>) -> String {
    if let Some(raw) = raw_type {
        let lower = raw.trim().to_ascii_lowercase().replace('-', "_");
        match lower.as_str() {
            "five_hour" | "5h" | "5_hour" | "5_hours" | "5hour" => return "5h 限额".to_string(),
            "seven_day" | "7d" | "7_day" | "7_days" | "7day" | "weekly" => {
                return "7d 限额".to_string();
            }
            "seven_day_sonnet" | "7d_sonnet" | "sonnet_7d" | "sonnet" => {
                return "Sonnet · 7d".to_string();
            }
            "seven_day_opus" | "7d_opus" | "opus_7d" | "opus" => return "Opus · 7d".to_string(),
            "seven_day_haiku" | "7d_haiku" | "haiku_7d" | "haiku" => {
                return "Haiku · 7d".to_string();
            }
            "seven_day_oauth_apps" | "oauth_apps" => return "OAuth · 7d".to_string(),
            "overage" | "extra_usage" | "extra" => return "超额配额".to_string(),
            "daily" | "1d" | "24h" => return "24h 限额".to_string(),
            "primary" => {
                return format_duration_mins(window_mins)
                    .map(|d| format!("{d} 限额"))
                    .unwrap_or_else(|| "5h 限额".to_string());
            }
            "secondary" => {
                return format_duration_mins(window_mins)
                    .map(|d| format!("{d} 限额"))
                    .unwrap_or_else(|| "7d 限额".to_string());
            }
            _ => {
                if let Some(dur) = format_duration_mins(window_mins) {
                    return format!("{} · {dur}", raw.trim());
                }
                return raw.trim().to_string();
            }
        }
    }

    format_duration_mins(window_mins)
        .map(|d| format!("{d} 限额"))
        .unwrap_or_else(|| "订阅限额".to_string())
}

fn format_duration_mins(mins: Option<i64>) -> Option<String> {
    match mins {
        Some(m) if m <= 0 => None,
        Some(m) if m % 1440 == 0 => Some(format!("{}d", m / 1440)),
        Some(m) if m % 60 == 0 => Some(format!("{}h", m / 60)),
        Some(m) => Some(format!("{m}m")),
        None => None,
    }
}

fn format_rate_limit_detail(
    used_percent: Option<f32>,
    status: Option<&str>,
    extra: Option<&str>,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(pct) = used_percent {
        if (pct - pct.round()).abs() < 0.05 {
            parts.push(format!("已用 {}%", pct.round() as u32));
        } else {
            parts.push(format!("已用 {pct:.1}%"));
        }
    }
    if let Some(st) = status {
        match st.to_ascii_lowercase().as_str() {
            "allowed_warning" | "warning" | "approaching_limit" => {
                parts.push("接近限额".to_string());
            }
            "rejected" | "limit_reached" | "rate_limited" | "exhausted" => {
                parts.push("已触发限额".to_string());
            }
            "allowed" | "ok" => {}
            other => parts.push(other.to_string()),
        }
    }
    if let Some(text) = extra {
        parts.push(text.to_string());
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

fn dedup_and_sort_usage_items(items: Vec<UsageItem>) -> Vec<UsageItem> {
    let mut by_label: HashMap<String, UsageItem> = HashMap::new();
    for item in items {
        by_label.insert(item.label.clone(), item);
    }
    let mut out: Vec<UsageItem> = by_label.into_values().collect();
    out.sort_by(|a, b| {
        usage_item_sort_rank(&a.label)
            .cmp(&usage_item_sort_rank(&b.label))
            .then_with(|| a.label.cmp(&b.label))
    });
    out
}

fn usage_item_sort_rank(label: &str) -> u8 {
    match label {
        "5h 限额" => 0,
        "7d 限额" => 1,
        "Sonnet · 7d" => 2,
        "Opus · 7d" => 3,
        "Haiku · 7d" => 4,
        "OAuth · 7d" => 5,
        "超额配额" => 90,
        _ => 50,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ClaudeInboundControlBody;

    #[test]
    fn maps_streaming_thinking_and_text_without_assistant_frame_ghosting() {
        let mut mapper = ClaudeMapper::new();
        mapper.begin_turn();

        // 1. system/init
        let sys = mapper.map_system_init(&json!({
            "type": "system",
            "subtype": "init",
            "session_id": "sess-1",
            "model": "deepseek-chat",
            "slash_commands": ["review", "compact"]
        }));
        assert_eq!(sys.init.session_id.as_deref(), Some("sess-1"));
        assert_eq!(sys.init.model.as_deref(), Some("deepseek-chat"));

        // 2. stream_event: message_start + thinking_delta + text_delta
        let mut events = Vec::new();
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "message_start",
                    "message": { "id": "msg_1", "model": "deepseek-chat" }
                }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "thinking" }
                }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "thinking_delta", "thinking": "思考中…" }
                }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_stop", "index": 0 }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 1,
                    "content_block": { "type": "text" }
                }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 1,
                    "delta": { "type": "text_delta", "text": "你好，" }
                }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 1,
                    "delta": { "type": "text_delta", "text": "世界！" }
                }
            }),
        ));
        events.extend(mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_stop", "index": 1 }
            }),
        ));

        // 3. Full `assistant` summary frame MUST NOT duplicate thinking or text!
        let assistant_events = mapper.map_frame(
            "assistant",
            &json!({
                "type": "assistant",
                "message": {
                    "id": "msg_1",
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "思考中…" },
                        { "type": "text", "text": "你好，世界！" }
                    ],
                    "stop_reason": "end_turn",
                    "usage": {
                        "input_tokens": 100,
                        "cache_read_input_tokens": 500,
                        "cache_creation_input_tokens": 50,
                        "output_tokens": 25
                    }
                }
            }),
        );
        assert!(
            assistant_events.is_empty(),
            "assistant summary must not duplicate already-streamed thinking/text: {assistant_events:?}"
        );

        let think_text: String = events
            .iter()
            .filter_map(|e| match e {
                TaskEvent::ReasoningDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(think_text, "思考中…");
        assert!(
            events
                .iter()
                .any(|e| matches!(e, TaskEvent::ReasoningDone { .. }))
        );

        let msg_text: String = events
            .iter()
            .filter_map(|e| match e {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(msg_text, "你好，世界！");
        assert!(
            events
                .iter()
                .any(|e| matches!(e, TaskEvent::MessageDone { .. }))
        );

        // 4. `result` frame normalizes cached token usage and emits ContextUpdated + TurnCompleted.
        let done_events = mapper.finalize_result(
            "turn-1".into(),
            &json!({
                "type": "result",
                "subtype": "success",
                "is_error": false,
                "duration_ms": 420,
                "result": "你好，世界！",
                "usage": {
                    "input_tokens": 100,
                    "cache_read_input_tokens": 500,
                    "cache_creation_input_tokens": 50,
                    "output_tokens": 25
                },
                "modelUsage": {
                    "deepseek-chat": {
                        "inputTokens": 100,
                        "outputTokens": 25,
                        "cacheReadInputTokens": 500,
                        "cacheCreationInputTokens": 50,
                        "contextWindow": 128000
                    }
                }
            }),
            false,
            999,
        );
        // Must not duplicate result text when text was already streamed.
        assert!(
            !done_events
                .iter()
                .any(|e| matches!(e, TaskEvent::MessageDelta { .. }))
        );
        assert!(done_events.iter().any(|e| matches!(
            e,
            TaskEvent::ContextUpdated {
                used_tokens: 675,
                context_window: 128_000,
                ..
            }
        )));
        assert!(done_events.iter().any(|e| matches!(
            e,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::EndTurn,
                duration_ms: 420,
                usage: Some(TokenUsage {
                    input: 650,
                    output: 25,
                    cached: Some(500),
                    reasoning: None,
                }),
                ..
            }
        )));
    }

    #[test]
    fn maps_tool_calls_todowrite_plan_and_can_use_tool_roundtrip() {
        let mut mapper = ClaudeMapper::new();
        mapper.begin_turn();

        // Streamed tool_use (`Bash`) + `can_use_tool` + `tool_result`
        let _ = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "tool_use", "id": "toolu_bash", "name": "Bash", "input": {} }
                }
            }),
        );
        let _ = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "input_json_delta", "partial_json": "{\"command\":\"git status\"}" }
                }
            }),
        );
        let started = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_stop", "index": 0 }
            }),
        );
        assert!(matches!(
            started.as_slice(),
            [TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Execute,
                title,
                ..
            }] if item_id == "toolu_bash" && title == "Bash: git status"
        ));

        let CanUseToolOutcome::Permission {
            pending,
            events: perm_events,
            ..
        } = mapper.map_can_use_tool(&ClaudeInboundControlRequest {
            request_id: "wire-perm-1".into(),
            parent_tool_use_id: None,
            request: ClaudeInboundControlBody {
                subtype: "can_use_tool".into(),
                tool_name: Some("Bash".into()),
                input: Some(json!({ "command": "git status" })),
                tool_use_id: Some("toolu_bash".into()),
                decision_reason: Some("Run shell command".into()),
                ..Default::default()
            },
        })
        else {
            panic!("expected Permission outcome");
        };
        assert_eq!(perm_events.len(), 1);
        assert!(matches!(
            &perm_events[0],
            TaskEvent::PermissionRequested {
                item_id: Some(id),
                options,
                ..
            } if id == "toolu_bash" && options.len() == 3
        ));

        let allow_reply = pending.build_reply("allow");
        assert_eq!(allow_reply["type"], "control_response");
        assert_eq!(allow_reply["response"]["request_id"], "wire-perm-1");
        assert_eq!(allow_reply["response"]["response"]["behavior"], "allow");
        assert_eq!(
            allow_reply["response"]["response"]["updatedInput"]["command"],
            "git status"
        );

        let deny_reply = pending.build_reply("deny");
        assert_eq!(deny_reply["response"]["response"]["behavior"], "deny");
        assert!(deny_reply["response"]["response"]["message"].is_string());

        let tool_done = mapper.map_frame(
            "user",
            &json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "toolu_bash",
                        "content": "On branch wp/86",
                        "is_error": false
                    }]
                }
            }),
        );
        assert!(matches!(
            tool_done.as_slice(),
            [TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Terminal { output, .. }),
                ..
            }] if item_id == "toolu_bash" && output == "On branch wp/86"
        ));

        // TodoWrite -> ToolCallStarted + PlanUpdated
        let todo_events = mapper.map_frame(
            "assistant",
            &json!({
                "type": "assistant",
                "message": {
                    "id": "msg_todo",
                    "role": "assistant",
                    "content": [{
                        "type": "tool_use",
                        "id": "toolu_todo",
                        "name": "TodoWrite",
                        "input": {
                            "todos": [
                                { "content": "实现 transport.rs", "status": "completed", "priority": "high" },
                                { "content": "补充测试", "status": "in_progress" }
                            ]
                        }
                    }]
                }
            }),
        );
        assert!(todo_events.iter().any(|e| matches!(
            e,
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Think,
                ..
            } if item_id == "toolu_todo"
        )));
        assert!(todo_events.iter().any(|e| matches!(
            e,
            TaskEvent::PlanUpdated { entries }
            if entries.len() == 2
                && entries[0].status == PlanStatus::Completed
                && entries[0].priority.as_deref() == Some("high")
                && entries[1].status == PlanStatus::InProgress
        )));
    }

    #[test]
    fn maps_result_error_and_cancellation() {
        let mut mapper = ClaudeMapper::new();
        mapper.begin_turn();
        let err_events = mapper.finalize_result(
            "t-err".into(),
            &json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "errors": ["API rate limited"]
            }),
            false,
            100,
        );
        assert!(err_events.iter().any(|e| matches!(
            e,
            TaskEvent::Error { message, recoverable: true, .. } if message.contains("API rate limited")
        )));
        assert!(err_events.iter().any(|e| matches!(
            e,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::Error,
                ..
            }
        )));

        mapper.begin_turn();
        let cancel_events = mapper.finalize_result(
            "t-cancel".into(),
            &json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "result": "Interrupted"
            }),
            true,
            50,
        );
        assert!(
            !cancel_events
                .iter()
                .any(|e| matches!(e, TaskEvent::Error { .. }))
        );
        assert!(cancel_events.iter().any(|e| matches!(
            e,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::Cancelled,
                ..
            }
        )));
    }

    #[test]
    fn formats_content_blocks_without_reading_disk() {
        let content = content_blocks_to_claude_content(&[
            ContentBlock::Text {
                text: "请检查代码".into(),
            },
            ContentBlock::FileRef {
                path: "nonexistent/file.rs".into(),
                range: Some((10, 20)),
            },
            ContentBlock::Image {
                mime_type: "image/png".into(),
                data_base64: "AAAA".into(),
            },
        ]);
        let arr = content.as_array().unwrap();
        assert_eq!(arr.len(), 3);
        assert_eq!(arr[0]["text"], "请检查代码");
        assert_eq!(arr[1]["text"], "@nonexistent/file.rs:10-20");
        assert_eq!(arr[2]["type"], "image");
        assert_eq!(arr[2]["source"]["media_type"], "image/png");
        assert_eq!(arr[2]["source"]["data"], "AAAA");
    }

    #[test]
    fn strip_claude_recommended_tag_handles_multibyte_chinese_options_without_panicking() {
        assert_eq!(
            strip_claude_recommended_tag("历史周期（已结束 / 已归档）"),
            ("历史周期（已结束 / 已归档）".to_string(), false)
        );
        assert_eq!(
            strip_claude_recommended_tag("全自动运行模式（推荐）"),
            ("全自动运行模式".to_string(), true)
        );
        assert_eq!(
            strip_claude_recommended_tag("（推荐）直接写入数据库"),
            ("直接写入数据库".to_string(), true)
        );
        assert_eq!(
            strip_claude_recommended_tag("(Recommended) 优先方案"),
            ("优先方案".to_string(), true)
        );
        assert_eq!(
            strip_claude_recommended_tag("本地构建 (Recommended)"),
            ("本地构建".to_string(), true)
        );
    }

    #[test]
    fn fresh_claude_mappers_generate_distinct_item_ids_across_session_resume() {
        let mut first = ClaudeMapper::new();
        let mut second = ClaudeMapper::new();

        let thinking = json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "index": 0,
                "delta": { "type": "thinking_delta", "thinking": "plan" }
            }
        });
        let text = json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "index": 1,
                "delta": { "type": "text_delta", "text": "hello" }
            }
        });

        let first_think = first.map_frame("stream_event", &thinking);
        let second_think = second.map_frame("stream_event", &thinking);
        let first_think_id = match &first_think[0] {
            TaskEvent::ReasoningDelta { item_id, .. } => item_id.clone(),
            other => panic!("expected ReasoningDelta, got {other:?}"),
        };
        let second_think_id = match &second_think[0] {
            TaskEvent::ReasoningDelta { item_id, .. } => item_id.clone(),
            other => panic!("expected ReasoningDelta, got {other:?}"),
        };
        assert_ne!(first_think_id, second_think_id);

        let first_text = first.map_frame("stream_event", &text);
        let second_text = second.map_frame("stream_event", &text);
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
    fn maps_agent_subagent_and_nests_parent_tool_use_id_events_without_leaking_text() {
        let mut mapper = ClaudeMapper::new();

        // Main assistant launches an Agent subagent.
        let parent_events = mapper.map_frame(
            "assistant",
            &json!({
                "type": "assistant",
                "message": {
                    "id": "msg_main_1",
                    "role": "assistant",
                    "content": [{
                        "type": "tool_use",
                        "id": "toolu_agent_1",
                        "name": "Agent",
                        "input": {
                            "subagent_type": "Explore",
                            "description": "Find authentication middleware",
                            "prompt": "Search the repository for auth middleware",
                            "model": "haiku"
                        }
                    }]
                }
            }),
        );
        assert!(matches!(
            parent_events.as_slice(),
            [TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Subagent,
                title,
                parent_item_id: None,
                ..
            }] if item_id == "toolu_agent_1" && title == "Explore: Find authentication middleware"
        ));

        // Subagent streams internal text (must NOT leak as top-level MessageDelta),
        // mapped cleanly into nested subagent activity under `toolu_agent_1`.
        let child_text_stream = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "parent_tool_use_id": "toolu_agent_1",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "text_delta", "text": "Internal subagent chatter" }
                }
            }),
        );
        assert!(
            !child_text_stream.iter().any(|e| matches!(
                e,
                TaskEvent::MessageDelta { .. } | TaskEvent::ReasoningDelta { .. }
            )),
            "subagent text must never leak to top-level transcript: {child_text_stream:?}"
        );
        assert!(matches!(
            child_text_stream.as_slice(),
            [
                TaskEvent::ToolCallStarted {
                    kind: ToolKind::Subagent,
                    parent_item_id: Some(parent_id),
                    ..
                },
                TaskEvent::ToolCallUpdated {
                    status: ToolStatus::InProgress,
                    output: Some(ToolOutput::Text { text }),
                    ..
                }
            ] if parent_id == "toolu_agent_1" && text == "Internal subagent chatter"
        ));

        let child_assistant = mapper.map_frame(
            "assistant",
            &json!({
                "type": "assistant",
                "parent_tool_use_id": "toolu_agent_1",
                "message": {
                    "id": "msg_sub_1",
                    "role": "assistant",
                    "content": [
                        { "type": "text", "text": "Internal subagent chatter" },
                        {
                            "type": "tool_use",
                            "id": "toolu_child_grep",
                            "name": "Grep",
                            "input": { "pattern": "verify_jwt" }
                        }
                    ]
                }
            }),
        );
        // Streamed subagent text block finalizes as Completed (deduplicated against assistant summary),
        // followed by the nested child Grep tool call.
        assert!(matches!(
            child_assistant.as_slice(),
            [
                TaskEvent::ToolCallUpdated {
                    status: ToolStatus::Completed,
                    output: Some(ToolOutput::Text { text }),
                    ..
                },
                TaskEvent::ToolCallStarted {
                    item_id,
                    kind: ToolKind::Search,
                    title,
                    parent_item_id: Some(parent_id),
                    ..
                }
            ] if text == "Internal subagent chatter"
                && item_id == "toolu_child_grep"
                && parent_id == "toolu_agent_1"
                && title == "Grep: verify_jwt"
        ));

        // Child tool result updates the nested tool.
        let child_result = mapper.map_frame(
            "user",
            &json!({
                "type": "user",
                "parent_tool_use_id": "toolu_agent_1",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "toolu_child_grep",
                        "content": "src/auth.rs:42: fn verify_jwt()",
                        "is_error": false
                    }]
                }
            }),
        );
        assert!(matches!(
            child_result.as_slice(),
            [TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Text { text }),
                ..
            }] if item_id == "toolu_child_grep" && text.contains("src/auth.rs:42")
        ));

        // Parent Agent completes with summary result.
        let parent_done = mapper.map_frame(
            "user",
            &json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": "toolu_agent_1",
                        "content": "Auth middleware is implemented in src/auth.rs.",
                        "is_error": false
                    }]
                }
            }),
        );
        assert!(matches!(
            parent_done.as_slice(),
            [TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Text { text }),
                ..
            }] if item_id == "toolu_agent_1" && text.contains("src/auth.rs")
        ));
    }

    #[test]
    fn parses_rate_limit_event_variants_merges_windows_and_skips_empty_frames() {
        // 1. Official Claude Code SDK `rate_limit_info` (utilization 0..=1, seconds resetsAt)
        let mut mapper = ClaudeMapper::new();
        let ev1 = mapper.map_frame(
            "rate_limit_event",
            &json!({
                "type": "rate_limit_event",
                "rate_limit_info": {
                    "status": "allowed",
                    "rateLimitType": "five_hour",
                    "utilization": 0.425,
                    "resetsAt": 1_796_400_000
                }
            }),
        );
        assert_eq!(ev1.len(), 1);
        let TaskEvent::UsageUpdated { usage: u1 } = &ev1[0] else {
            panic!("expected UsageUpdated, got {ev1:?}");
        };
        assert_eq!(u1.items.len(), 1);
        assert_eq!(u1.items[0].label, "5h 限额");
        assert_eq!(u1.items[0].used_percent, Some(42.5));
        assert_eq!(u1.items[0].resets_at, Some(1_796_400_000_000));
        assert_eq!(u1.items[0].detail.as_deref(), Some("已用 42.5%"));

        // Identical consecutive event is deduplicated.
        let dup = mapper.map_frame(
            "rate_limit_event",
            &json!({
                "type": "rate_limit_event",
                "rate_limit_info": {
                    "status": "allowed",
                    "rateLimitType": "five_hour",
                    "utilization": 0.425,
                    "resetsAt": 1_796_400_000
                }
            }),
        );
        assert!(dup.is_empty());

        // 2. Second window (`seven_day`) merges with `five_hour`, preserving both windows in order.
        let ev2 = mapper.map_frame(
            "rate_limit_event",
            &json!({
                "type": "rate_limit_event",
                "rateLimitInfo": {
                    "status": "allowed_warning",
                    "rate_limit_type": "seven_day",
                    "used_percent": 78,
                    "resets_at": "2026-12-29T00:00:00Z"
                }
            }),
        );
        assert_eq!(ev2.len(), 1);
        let TaskEvent::UsageUpdated { usage: u2 } = &ev2[0] else {
            panic!("expected UsageUpdated, got {ev2:?}");
        };
        assert_eq!(u2.items.len(), 2);
        assert_eq!(u2.items[0].label, "5h 限额");
        assert_eq!(u2.items[1].label, "7d 限额");
        assert_eq!(u2.items[1].used_percent, Some(78.0));
        assert_eq!(
            u2.items[1].resets_at,
            parse_rfc3339_ms("2026-12-29T00:00:00Z")
        );
        assert_eq!(u2.items[1].detail.as_deref(), Some("已用 78% · 接近限额"));

        // 3. `rate_limits` map format + rejected status fallback to 100%
        let multi = parse_rate_limit_event(
            &json!({
                "type": "rate_limit_event",
                "rate_limits": {
                    "seven_day_sonnet": {
                        "status": "rejected",
                        "resets_at": 1_796_900_000_000_i64
                    },
                    "five_hour": {
                        "usedPercent": 91.2,
                        "resetsAt": 1_796_410_000
                    }
                }
            }),
            1_796_386_000_000,
        )
        .expect("multi-window usage");
        assert_eq!(multi.items.len(), 2);
        assert_eq!(multi.items[0].label, "5h 限额");
        assert_eq!(multi.items[0].used_percent, Some(91.2));
        assert_eq!(multi.items[1].label, "Sonnet · 7d");
        assert_eq!(multi.items[1].used_percent, Some(100.0));
        assert_eq!(
            multi.items[1].detail.as_deref(),
            Some("已用 100% · 已触发限额")
        );

        // 4. Empty placeholder frames produce None and no events.
        assert!(parse_rate_limit_event(&json!({ "type": "rate_limit_event" }), 0).is_none());
        assert!(
            parse_rate_limit_event(
                &json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "allowed" } }),
                0
            )
            .is_none()
        );
    }

    #[test]
    fn rfc3339_parser_handles_utc_fractional_and_offsets() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00.25Z"), Some(250));
        assert_eq!(
            parse_rfc3339_ms("2026-12-22T23:30:45+08:00"),
            parse_rfc3339_ms("2026-12-22T15:30:45Z")
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-22T10:30:45-05:00"),
            parse_rfc3339_ms("2026-12-22T15:30:45Z")
        );
        assert_eq!(parse_rfc3339_ms("not-a-timestamp"), None);
        assert_eq!(parse_rfc3339_ms("2026-02-30T00:00:00Z"), None);
    }

    #[test]
    fn maps_forwarded_subagent_thinking_and_text_streams_and_summary_blocks() {
        let mut mapper = ClaudeMapper::new();

        // Streamed subagent thinking deltas accumulate into a nested Think activity item.
        let t1 = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "parent_tool_use_id": "toolu_agent_2",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "thinking_delta", "thinking": "Step 1: " }
                }
            }),
        );
        let t2 = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "parent_tool_use_id": "toolu_agent_2",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "thinking_delta", "thinking": "inspect routes." }
                }
            }),
        );
        assert_eq!(t1.len(), 2);
        assert!(matches!(
            &t1[0],
            TaskEvent::ToolCallStarted {
                kind: ToolKind::Think,
                title,
                parent_item_id: Some(parent_id),
                ..
            } if parent_id == "toolu_agent_2" && title == "子代理思考"
        ));
        assert!(matches!(
            t2.as_slice(),
            [TaskEvent::ToolCallUpdated {
                status: ToolStatus::InProgress,
                output: Some(ToolOutput::Text { text }),
                ..
            }] if text == "Step 1: inspect routes."
        ));

        // Transitioning to text closes thinking as Completed and streams nested Subagent output.
        let txt = mapper.map_frame(
            "stream_event",
            &json!({
                "type": "stream_event",
                "parent_tool_use_id": "toolu_agent_2",
                "event": {
                    "type": "content_block_delta",
                    "index": 1,
                    "delta": { "type": "text_delta", "text": "Found 3 endpoints." }
                }
            }),
        );
        assert!(matches!(
            txt.as_slice(),
            [
                TaskEvent::ToolCallUpdated {
                    status: ToolStatus::Completed,
                    output: Some(ToolOutput::Text { text: think_text }),
                    ..
                },
                TaskEvent::ToolCallStarted {
                    kind: ToolKind::Subagent,
                    title,
                    parent_item_id: Some(parent_id),
                    ..
                },
                TaskEvent::ToolCallUpdated {
                    status: ToolStatus::InProgress,
                    output: Some(ToolOutput::Text { text: body_text }),
                    ..
                }
            ] if think_text == "Step 1: inspect routes."
                && title == "子代理输出"
                && parent_id == "toolu_agent_2"
                && body_text == "Found 3 endpoints."
        ));

        // Matching assistant summary closes text block without duplicating content.
        let summary = mapper.map_frame(
            "assistant",
            &json!({
                "type": "assistant",
                "parent_tool_use_id": "toolu_agent_2",
                "message": {
                    "id": "msg_sub_2",
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "Step 1: inspect routes." },
                        { "type": "text", "text": "Found 3 endpoints." }
                    ]
                }
            }),
        );
        assert!(matches!(
            summary.as_slice(),
            [TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Text { text }),
                ..
            }] if text == "Found 3 endpoints."
        ));

        // Non-streamed forwarded assistant block (no prior stream_event) emits Started + Completed.
        let direct = mapper.map_frame(
            "assistant",
            &json!({
                "type": "assistant",
                "parent_tool_use_id": "toolu_agent_2",
                "message": {
                    "id": "msg_sub_3",
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "Double check." },
                        { "type": "text", "text": "All clear." }
                    ]
                }
            }),
        );
        assert_eq!(direct.len(), 4);
        assert!(matches!(
            direct.as_slice(),
            [
                TaskEvent::ToolCallStarted { kind: ToolKind::Think, parent_item_id: Some(p1), .. },
                TaskEvent::ToolCallUpdated { status: ToolStatus::Completed, output: Some(ToolOutput::Text { text: t1 }), .. },
                TaskEvent::ToolCallStarted { kind: ToolKind::Subagent, parent_item_id: Some(p2), .. },
                TaskEvent::ToolCallUpdated { status: ToolStatus::Completed, output: Some(ToolOutput::Text { text: t2 }), .. },
            ] if p1 == "toolu_agent_2" && t1 == "Double check." && p2 == "toolu_agent_2" && t2 == "All clear."
        ));
    }
}
