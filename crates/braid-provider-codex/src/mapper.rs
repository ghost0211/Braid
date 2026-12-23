//! Pure-function event mapper translating Codex `app-server` notifications and
//! server approval requests into Braid [`TaskEvent`]s.
//!
//! Designed to be completely deterministic and free of I/O so both live sessions
//! and offline fixture replay tests exercise the exact same mapping logic.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use braid_protocol::{
    ContentBlock, FileChangeKind, FileLocation, NoticeLevel, PermissionKind, PermissionOption,
    PlanEntry, PlanStatus, QuestionAnswer, QuestionItem, QuestionOption, QuestionReplyMode,
    StopReason, TaskEvent, TokenUsage, ToolKind, ToolOutput, ToolStatus, TurnId,
};
use serde_json::{Value, json};
use ulid::Ulid;

use crate::path::{normalize_codex_path_for, workspace_relative_path_for};
use crate::types::{
    CommandAction, CommandExecutionRequestApprovalParams, ErrorNotification,
    FileChangePatchUpdatedNotification, FileChangeRequestApprovalParams, FileUpdateChange,
    HistoryTurn, ItemCompletedNotification, ItemDeltaNotification, ItemStartedNotification,
    LegacyApplyPatchApprovalParams, LegacyExecCommandApprovalParams,
    McpToolCallProgressNotification, ModelReroutedNotification, PatchChangeKind,
    PermissionsRequestApprovalParams, ReasoningSummaryPartAddedNotification,
    ReasoningSummaryTextDeltaNotification, ReasoningTextDeltaNotification, RequestId,
    ThreadNameUpdatedNotification, ThreadSettingsUpdatedNotification,
    ThreadTokenUsageUpdatedNotification, TokenUsageBreakdown, ToolRequestUserInputAnswer,
    ToolRequestUserInputParams, ToolRequestUserInputResponse, TurnLifecycleNotification,
    TurnPlanUpdatedNotification, TurnStatus, WarningNotification,
};

/// Upper bound on buffered live terminal output per command execution item (256 KiB).
const MAX_COMMAND_OUTPUT_BYTES: usize = 256 * 1024;

/// Metadata stored for each deferred Codex server->client approval request so
/// `respond_permission` can construct the wire-accurate reply payload.
#[derive(Debug, Clone)]
pub struct PendingApprovalMeta {
    pub wire_id: RequestId,
    pub item_id: Option<String>,
    pub kind: ApprovalRequestKind,
}

/// Metadata stored for each deferred Codex `item/tool/requestUserInput` server request.
#[derive(Debug, Clone)]
pub struct PendingQuestionMeta {
    pub wire_id: RequestId,
    pub item_id: Option<String>,
    /// Maps `(question_id, option_id)` -> original wire option label expected by Codex.
    pub option_labels: HashMap<(String, String), String>,
}

impl PendingQuestionMeta {
    /// Builds the `ToolRequestUserInputResponse` JSON payload for `respond_question`.
    pub fn build_reply(&self, answers: &[QuestionAnswer], dismissed: bool) -> Value {
        if dismissed {
            return Self::build_cancel_reply();
        }
        let mut map = HashMap::new();
        for ans in answers {
            let mut values = Vec::new();
            for opt_id in &ans.selected_option_ids {
                if let Some(raw_label) = self
                    .option_labels
                    .get(&(ans.question_id.clone(), opt_id.clone()))
                {
                    values.push(raw_label.clone());
                }
            }
            if values.is_empty() {
                for label in &ans.selected_labels {
                    let trimmed = label.trim();
                    if !trimmed.is_empty() {
                        values.push(trimmed.to_owned());
                    }
                }
            }
            if let Some(custom) = ans
                .custom_text
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                values.push(custom.to_owned());
            }
            map.insert(
                ans.question_id.clone(),
                ToolRequestUserInputAnswer { answers: values },
            );
        }
        serde_json::to_value(ToolRequestUserInputResponse { answers: map })
            .unwrap_or_else(|_| Self::build_cancel_reply())
    }

    /// Builds an empty-answers reply used on dismiss, cancel, or shutdown so the server never hangs.
    pub fn build_cancel_reply() -> Value {
        json!({ "answers": {} })
    }
}

/// Specific Codex server approval request variant.
#[derive(Debug, Clone)]
pub enum ApprovalRequestKind {
    CommandExecution,
    FileChange,
    Permissions { requested: Value },
    LegacyExec,
    LegacyPatch,
}

impl ApprovalRequestKind {
    /// Builds the JSON-RPC `result` object expected by Codex for `option_id`.
    pub fn build_reply(&self, option_id: &str) -> Value {
        match self {
            Self::CommandExecution | Self::FileChange => {
                let decision = match option_id {
                    "accept" | "allow" | "allow_once" => "accept",
                    "acceptForSession" | "allow_always" => "acceptForSession",
                    "cancel" | "reject_always" => "cancel",
                    _ => "decline",
                };
                json!({ "decision": decision })
            }
            Self::Permissions { requested } => match option_id {
                "grant_session" | "allow_always" => json!({
                    "permissions": requested,
                    "scope": "session",
                }),
                "grant_turn" | "allow" | "allow_once" | "accept" => json!({
                    "permissions": requested,
                    "scope": "turn",
                }),
                _ => json!({
                    "permissions": {},
                    "scope": "turn",
                }),
            },
            Self::LegacyExec | Self::LegacyPatch => match option_id {
                "approved" | "accept" | "allow" | "allow_once" => {
                    json!({ "decision": "approved" })
                }
                "approved_for_session" | "acceptForSession" | "allow_always" => {
                    json!({ "decision": "approved_for_session" })
                }
                "abort" | "cancel" | "reject_always" => json!({ "decision": "abort" }),
                _ => json!({
                    "decision": {
                        "denied": { "rejection": "User rejected" }
                    }
                }),
            },
        }
    }

    /// Builds a cancellation/abort reply used during `cancel()` or `shutdown()`.
    pub fn build_cancel_reply(&self) -> Value {
        match self {
            Self::CommandExecution | Self::FileChange => json!({ "decision": "cancel" }),
            Self::Permissions { .. } => json!({ "permissions": {}, "scope": "turn" }),
            Self::LegacyExec | Self::LegacyPatch => json!({ "decision": "abort" }),
        }
    }

    /// Returns `true` when `option_id` represents an allow choice (so tool status resumes).
    pub fn is_allow_option(option_id: &str) -> bool {
        matches!(
            option_id,
            "accept"
                | "acceptForSession"
                | "grant_turn"
                | "grant_session"
                | "approved"
                | "approved_for_session"
                | "allow"
                | "allow_once"
                | "allow_always"
        )
    }
}

/// Pure-function state machine mapping Codex `app-server` events for one thread.
pub struct CodexMapper {
    workspace_cwd: PathBuf,
    remote: bool,
    open_messages: HashSet<String>,
    streamed_messages: HashSet<String>,
    open_reasonings: HashMap<String, Option<i64>>,
    streamed_reasoning_summary: HashSet<String>,
    streamed_reasoning_text: HashSet<String>,
    reasoning_has_content: HashSet<String>,
    reasoning_last_summary_index: HashMap<String, i64>,
    command_outputs: HashMap<String, String>,
    dirty_command_outputs: HashSet<String>,
    file_changes_cache: HashMap<String, Vec<FileUpdateChange>>,
    file_change_outputs: HashMap<String, String>,
    last_plan: Option<Vec<PlanEntry>>,
    last_model: Option<String>,
    last_mode: Option<String>,
    /// Latest cumulative `total` token breakdown observed on this thread.
    latest_total_tokens: Option<TokenUsageBreakdown>,
    /// Cumulative `total` snapshot captured when the active turn began.
    turn_start_total_tokens: Option<TokenUsageBreakdown>,
    /// Whether any `thread/tokenUsage/updated` arrived during the active turn.
    saw_turn_token_update: bool,
    /// Last emitted context window snapshot for deduplicating repeated notifications.
    last_context_event: Option<(u64, u64, Option<TokenUsage>)>,
    /// Last observed error message in the current turn to avoid duplicate Error events.
    emitted_turn_error: bool,
    /// Maps a spawned subagent thread ID (`receiverThreadIds` / `agentThreadId`) to the
    /// parent `ToolCallStarted` item ID so subsequent `subAgentActivity` items nest under it.
    subagent_thread_to_item: HashMap<String, String>,
}

impl CodexMapper {
    /// Creates a mapper bound to a task's workspace working directory.
    pub fn new(workspace_cwd: impl Into<PathBuf>) -> Self {
        Self::with_path_kind(workspace_cwd, false)
    }

    pub(crate) fn with_path_kind(workspace_cwd: impl Into<PathBuf>, remote: bool) -> Self {
        Self {
            remote,
            workspace_cwd: workspace_cwd.into(),
            open_messages: HashSet::new(),
            streamed_messages: HashSet::new(),
            open_reasonings: HashMap::new(),
            streamed_reasoning_summary: HashSet::new(),
            streamed_reasoning_text: HashSet::new(),
            reasoning_has_content: HashSet::new(),
            reasoning_last_summary_index: HashMap::new(),
            command_outputs: HashMap::new(),
            dirty_command_outputs: HashSet::new(),
            file_changes_cache: HashMap::new(),
            file_change_outputs: HashMap::new(),
            last_plan: None,
            last_model: None,
            last_mode: None,
            latest_total_tokens: None,
            turn_start_total_tokens: None,
            saw_turn_token_update: false,
            last_context_event: None,
            emitted_turn_error: false,
            subagent_thread_to_item: HashMap::new(),
        }
    }

    /// Seeds initial model and mode values so redundant startup `thread/settings/updated`
    /// notifications are deduplicated cleanly.
    pub fn seed_initial_settings(&mut self, model: Option<String>, mode: Option<String>) {
        self.last_model = model;
        self.last_mode = mode;
    }

    /// Records the start of a new Braid turn so per-turn token deltas are calculated accurately.
    pub fn begin_turn(&mut self) {
        self.turn_start_total_tokens = self.latest_total_tokens.clone();
        self.saw_turn_token_update = false;
        self.emitted_turn_error = false;
    }

    /// Closes any still-open streaming message or reasoning items (e.g. on crash or turn end).
    pub fn finish_open_streams(&mut self) -> Vec<TaskEvent> {
        let mut events = Vec::new();
        let mut reasoning_ids: Vec<String> = self.open_reasonings.keys().cloned().collect();
        reasoning_ids.sort();
        for id in reasoning_ids {
            self.open_reasonings.remove(&id);
            if self.reasoning_has_content.remove(&id) {
                events.push(TaskEvent::ReasoningDone {
                    item_id: id,
                    duration_ms: None,
                });
            }
        }
        let mut msg_ids: Vec<String> = self.open_messages.drain().collect();
        msg_ids.sort();
        for id in msg_ids {
            events.push(TaskEvent::MessageDone { item_id: id });
        }
        events
    }

    /// Computes the token usage consumed during the current turn, if reported.
    pub fn current_turn_usage(&self) -> Option<TokenUsage> {
        if !self.saw_turn_token_update {
            return None;
        }
        let latest = self.latest_total_tokens.as_ref()?;
        let base = self
            .turn_start_total_tokens
            .as_ref()
            .cloned()
            .unwrap_or_default();

        let input = (latest.input_tokens - base.input_tokens).max(0) as u64;
        let output = (latest.output_tokens - base.output_tokens).max(0) as u64;
        let cached_raw = (latest.cached_input_tokens - base.cached_input_tokens).max(0) as u64;
        let reasoning_raw =
            (latest.reasoning_output_tokens - base.reasoning_output_tokens).max(0) as u64;

        if input == 0 && output == 0 && cached_raw == 0 && reasoning_raw == 0 {
            return None;
        }

        Some(TokenUsage {
            input,
            output,
            cached: (cached_raw > 0).then_some(cached_raw),
            reasoning: (reasoning_raw > 0).then_some(reasoning_raw),
        })
    }

    /// Maps a thread-scoped Codex notification into zero or more Braid [`TaskEvent`]s.
    ///
    /// Note: `turn/completed` is handled by [`Self::map_turn_completed`] because it
    /// requires the Braid `TurnId` and fallback wall-clock duration.
    pub fn map_notification(&mut self, method: &str, params: &Value) -> Vec<TaskEvent> {
        match method {
            "item/started" => {
                let Ok(notif) = serde_json::from_value::<ItemStartedNotification>(params.clone())
                else {
                    return Vec::new();
                };
                self.map_item_started(notif)
            }
            "item/completed" => {
                let Ok(notif) = serde_json::from_value::<ItemCompletedNotification>(params.clone())
                else {
                    return Vec::new();
                };
                self.map_item_completed(notif)
            }
            "item/agentMessage/delta" | "item/plan/delta" => {
                let Ok(notif) = serde_json::from_value::<ItemDeltaNotification>(params.clone())
                else {
                    return Vec::new();
                };
                if notif.delta.is_empty() {
                    return Vec::new();
                }
                let mut events = self.close_open_reasonings();
                self.open_messages.insert(notif.item_id.clone());
                self.streamed_messages.insert(notif.item_id.clone());
                events.push(TaskEvent::MessageDelta {
                    item_id: notif.item_id,
                    text: notif.delta,
                });
                events
            }
            "item/reasoning/summaryTextDelta" => {
                let Ok(notif) =
                    serde_json::from_value::<ReasoningSummaryTextDeltaNotification>(params.clone())
                else {
                    return Vec::new();
                };
                if notif.delta.is_empty() {
                    return Vec::new();
                }
                let mut text = String::new();
                if let Some(&prev_idx) = self.reasoning_last_summary_index.get(&notif.item_id)
                    && prev_idx != notif.summary_index
                    && self.reasoning_has_content.contains(&notif.item_id)
                {
                    text.push_str("\n\n");
                }
                self.reasoning_last_summary_index
                    .insert(notif.item_id.clone(), notif.summary_index);
                text.push_str(&notif.delta);
                self.open_reasonings
                    .entry(notif.item_id.clone())
                    .or_insert(None);
                self.streamed_reasoning_summary
                    .insert(notif.item_id.clone());
                self.reasoning_has_content.insert(notif.item_id.clone());
                vec![TaskEvent::ReasoningDelta {
                    item_id: notif.item_id,
                    text,
                }]
            }
            "item/reasoning/summaryPartAdded" => {
                if let Ok(notif) =
                    serde_json::from_value::<ReasoningSummaryPartAddedNotification>(params.clone())
                {
                    self.open_reasonings
                        .entry(notif.item_id.clone())
                        .or_insert(None);
                }
                Vec::new()
            }
            "item/reasoning/textDelta" => {
                let Ok(notif) =
                    serde_json::from_value::<ReasoningTextDeltaNotification>(params.clone())
                else {
                    return Vec::new();
                };
                // Skip raw reasoning text when summary deltas are already streaming for the same item.
                if notif.delta.is_empty()
                    || self.streamed_reasoning_summary.contains(&notif.item_id)
                {
                    return Vec::new();
                }
                self.open_reasonings
                    .entry(notif.item_id.clone())
                    .or_insert(None);
                self.streamed_reasoning_text.insert(notif.item_id.clone());
                self.reasoning_has_content.insert(notif.item_id.clone());
                vec![TaskEvent::ReasoningDelta {
                    item_id: notif.item_id,
                    text: notif.delta,
                }]
            }
            "item/commandExecution/outputDelta" => {
                let Ok(notif) = serde_json::from_value::<ItemDeltaNotification>(params.clone())
                else {
                    return Vec::new();
                };
                if notif.delta.is_empty() {
                    return Vec::new();
                }
                let entry = self
                    .command_outputs
                    .entry(notif.item_id.clone())
                    .or_default();
                append_bounded(entry, &notif.delta, MAX_COMMAND_OUTPUT_BYTES);
                self.dirty_command_outputs.insert(notif.item_id);
                Vec::new()
            }
            "item/fileChange/patchUpdated" => {
                if let Ok(notif) =
                    serde_json::from_value::<FileChangePatchUpdatedNotification>(params.clone())
                {
                    self.file_changes_cache.insert(notif.item_id, notif.changes);
                }
                Vec::new()
            }
            "item/fileChange/outputDelta" => {
                if let Ok(notif) = serde_json::from_value::<ItemDeltaNotification>(params.clone()) {
                    let entry = self.file_change_outputs.entry(notif.item_id).or_default();
                    append_bounded(entry, &notif.delta, MAX_COMMAND_OUTPUT_BYTES);
                }
                Vec::new()
            }
            "item/mcpToolCall/progress" => {
                let Ok(notif) =
                    serde_json::from_value::<McpToolCallProgressNotification>(params.clone())
                else {
                    return Vec::new();
                };
                if notif.message.trim().is_empty() {
                    return Vec::new();
                }
                vec![TaskEvent::ToolCallUpdated {
                    item_id: notif.item_id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: Some(ToolOutput::Text {
                        text: notif.message,
                    }),
                    locations: None,
                }]
            }
            "turn/plan/updated" => {
                let Ok(notif) =
                    serde_json::from_value::<TurnPlanUpdatedNotification>(params.clone())
                else {
                    return Vec::new();
                };
                let entries: Vec<PlanEntry> = notif
                    .plan
                    .into_iter()
                    .map(|step| PlanEntry {
                        content: step.step,
                        status: match step.status.as_str() {
                            "inProgress" | "in_progress" => PlanStatus::InProgress,
                            "completed" => PlanStatus::Completed,
                            _ => PlanStatus::Pending,
                        },
                        priority: None,
                    })
                    .collect();
                if self.last_plan.as_ref() == Some(&entries) {
                    return Vec::new();
                }
                self.last_plan = Some(entries.clone());
                vec![TaskEvent::PlanUpdated { entries }]
            }
            "thread/tokenUsage/updated" => {
                if let Ok(notif) =
                    serde_json::from_value::<ThreadTokenUsageUpdatedNotification>(params.clone())
                {
                    let window = notif.token_usage.model_context_window;
                    let last = notif.token_usage.last;
                    self.latest_total_tokens = Some(notif.token_usage.total);
                    self.saw_turn_token_update = true;
                    if let Some(window) = window
                        && window > 0
                    {
                        let context_window = window as u64;
                        let last_input = last.input_tokens.max(0) as u64;
                        let last_output = last.output_tokens.max(0) as u64;
                        let last_cached = (last.cached_input_tokens > 0)
                            .then_some(last.cached_input_tokens as u64);
                        let last_reasoning = (last.reasoning_output_tokens > 0)
                            .then_some(last.reasoning_output_tokens as u64);
                        let used_tokens = if last.total_tokens > 0 {
                            last.total_tokens as u64
                        } else {
                            last_input.saturating_add(last_output)
                        };
                        let last_usage = (last_input > 0
                            || last_output > 0
                            || last_cached.is_some()
                            || last_reasoning.is_some())
                        .then_some(TokenUsage {
                            input: last_input,
                            output: last_output,
                            cached: last_cached,
                            reasoning: last_reasoning,
                        });
                        let key = (used_tokens, context_window, last_usage.clone());
                        if self.last_context_event.as_ref() != Some(&key) {
                            self.last_context_event = Some(key);
                            return vec![TaskEvent::ContextUpdated {
                                used_tokens,
                                context_window,
                                instructions_tokens: None,
                                last_usage,
                            }];
                        }
                    }
                }
                Vec::new()
            }
            "thread/name/updated" => {
                let Ok(notif) =
                    serde_json::from_value::<ThreadNameUpdatedNotification>(params.clone())
                else {
                    return Vec::new();
                };
                let Some(title) = notif
                    .thread_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Vec::new();
                };
                vec![TaskEvent::TitleSuggested {
                    title: title.to_string(),
                }]
            }
            "thread/settings/updated" => {
                let Ok(notif) =
                    serde_json::from_value::<ThreadSettingsUpdatedNotification>(params.clone())
                else {
                    return Vec::new();
                };
                let mut events = Vec::new();
                if let Some(model) = notif
                    .thread_settings
                    .model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && self.last_model.as_deref() != Some(model)
                {
                    self.last_model = Some(model.to_string());
                    events.push(TaskEvent::ModelChanged {
                        model: model.to_string(),
                    });
                }
                if let Some(mode) = notif
                    .thread_settings
                    .collaboration_mode
                    .and_then(|c| c.mode)
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && self.last_mode.as_deref() != Some(mode)
                {
                    self.last_mode = Some(mode.to_string());
                    events.push(TaskEvent::ModeChanged {
                        mode: mode.to_string(),
                    });
                }
                events
            }
            "model/rerouted" => {
                let Ok(notif) = serde_json::from_value::<ModelReroutedNotification>(params.clone())
                else {
                    return Vec::new();
                };
                let mut events = Vec::new();
                if self.last_model.as_deref() != Some(notif.to_model.as_str()) {
                    self.last_model = Some(notif.to_model.clone());
                    events.push(TaskEvent::ModelChanged {
                        model: notif.to_model.clone(),
                    });
                }
                events.push(TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: format!(
                        "模型已从 `{}` 切换至 `{}`（原因：{}）。",
                        notif.from_model, notif.to_model, notif.reason
                    ),
                });
                events
            }
            "error" => {
                let Ok(notif) = serde_json::from_value::<ErrorNotification>(params.clone()) else {
                    return Vec::new();
                };
                if notif.will_retry {
                    vec![TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: format!("{}（正在自动重试）", notif.error.message),
                    }]
                } else {
                    self.emitted_turn_error = true;
                    vec![TaskEvent::Error {
                        message: notif.error.message,
                        recoverable: true,
                        raw: notif.error.additional_details,
                    }]
                }
            }
            "warning" => {
                let Ok(notif) = serde_json::from_value::<WarningNotification>(params.clone())
                else {
                    return Vec::new();
                };
                // Suppress repeated user config.toml unrecognized-key warnings that Codex
                // already emits process-wide via `configWarning`.
                if notif.message.starts_with("Codex is ignoring ") {
                    return Vec::new();
                }
                vec![TaskEvent::Notice {
                    level: NoticeLevel::Warning,
                    message: notif.message,
                }]
            }
            "thread/sample/textDelta" => Vec::new(),
            _ => Vec::new(),
        }
    }

    /// Maps `turn/completed` into closing stream events, optional turn error, and
    /// [`TaskEvent::TurnCompleted`].
    pub fn map_turn_completed(
        &mut self,
        braid_turn_id: TurnId,
        notif: &TurnLifecycleNotification,
        fallback_duration_ms: u64,
    ) -> Vec<TaskEvent> {
        let mut events = self.finish_open_streams();

        let stop_reason = match notif.turn.status {
            TurnStatus::Completed => StopReason::EndTurn,
            TurnStatus::Interrupted => StopReason::Cancelled,
            TurnStatus::Failed => classify_failed_stop_reason(notif.turn.error.as_ref()),
            TurnStatus::InProgress | TurnStatus::Unknown => StopReason::EndTurn,
        };

        if matches!(stop_reason, StopReason::Error | StopReason::Refusal)
            && !self.emitted_turn_error
            && let Some(err) = notif.turn.error.as_ref()
            && !err.message.trim().is_empty()
        {
            self.emitted_turn_error = true;
            events.push(TaskEvent::Error {
                message: err.message.clone(),
                recoverable: true,
                raw: err.additional_details.clone(),
            });
        }

        let duration_ms = notif
            .turn
            .duration_ms
            .and_then(|ms| u64::try_from(ms).ok())
            .unwrap_or(fallback_duration_ms);
        let usage = self.current_turn_usage();

        events.push(TaskEvent::TurnCompleted {
            turn_id: braid_turn_id,
            stop_reason,
            usage,
            duration_ms,
        });

        self.turn_start_total_tokens = self.latest_total_tokens.clone();
        self.saw_turn_token_update = false;
        self.emitted_turn_error = false;
        self.command_outputs.clear();
        self.dirty_command_outputs.clear();
        self.file_change_outputs.clear();
        self.file_changes_cache.clear();
        self.streamed_messages.clear();
        self.streamed_reasoning_summary.clear();
        self.streamed_reasoning_text.clear();
        self.reasoning_last_summary_index.clear();

        events
    }

    /// Emits the latest bounded output for each command changed since the last flush.
    pub(crate) fn flush_command_output(&mut self) -> Vec<TaskEvent> {
        self.dirty_command_outputs
            .drain()
            .filter_map(|item_id| {
                let output = self.command_outputs.get(&item_id)?.clone();
                Some(TaskEvent::ToolCallUpdated {
                    item_id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: Some(ToolOutput::Terminal {
                        output,
                        exit_code: None,
                    }),
                    locations: None,
                })
            })
            .collect()
    }

    /// Maps an inbound Codex approval server request into Braid events and deferred
    /// approval metadata. Returns `None` for non-approval server requests.
    pub fn map_approval_request(
        &self,
        wire_id: RequestId,
        method: &str,
        params: &Value,
    ) -> Option<(String, Vec<TaskEvent>, PendingApprovalMeta)> {
        let request_id = Ulid::generate().to_string();
        match method {
            "item/commandExecution/requestApproval" => {
                let parsed: CommandExecutionRequestApprovalParams =
                    serde_json::from_value(params.clone()).ok()?;
                let display_cmd = concise_command_preview(
                    parsed.command.as_deref().unwrap_or(""),
                    parsed.command_actions.as_deref().unwrap_or(&[]),
                );
                let title = if display_cmd.is_empty() {
                    "执行命令".to_string()
                } else {
                    format!("执行命令：{display_cmd}")
                };
                let mut detail_parts = Vec::new();
                if let Some(cmd) = parsed.command.as_deref().filter(|s| !s.is_empty()) {
                    detail_parts.push(format!("命令：{cmd}"));
                }
                if let Some(cwd) = parsed.cwd.as_deref().filter(|s| !s.is_empty()) {
                    detail_parts.push(format!(
                        "目录：{}",
                        normalize_codex_path_for(cwd, self.remote)
                    ));
                }
                if let Some(net) = &parsed.network_approval_context
                    && !net.host.is_empty()
                {
                    detail_parts.push(format!("网络目标：{} ({})", net.host, net.protocol));
                }
                if let Some(reason) = parsed.reason.as_deref().filter(|s| !s.trim().is_empty()) {
                    detail_parts.push(format!("原因：{}", reason.trim()));
                }
                let detail = (!detail_parts.is_empty()).then(|| detail_parts.join("\n"));

                let options = vec![
                    PermissionOption {
                        id: "accept".into(),
                        label: "允许一次".into(),
                        kind: PermissionKind::AllowOnce,
                    },
                    PermissionOption {
                        id: "acceptForSession".into(),
                        label: "本会话总是允许".into(),
                        kind: PermissionKind::AllowAlways,
                    },
                    PermissionOption {
                        id: "decline".into(),
                        label: "拒绝".into(),
                        kind: PermissionKind::RejectOnce,
                    },
                    PermissionOption {
                        id: "cancel".into(),
                        label: "拒绝并中止本轮".into(),
                        kind: PermissionKind::RejectAlways,
                    },
                ];

                let events = vec![
                    TaskEvent::ToolCallUpdated {
                        item_id: parsed.item_id.clone(),
                        status: ToolStatus::Pending,
                        title: None,
                        output: None,
                        locations: None,
                    },
                    TaskEvent::PermissionRequested {
                        request_id: request_id.clone(),
                        item_id: Some(parsed.item_id.clone()),
                        title,
                        detail,
                        options,
                    },
                ];
                let meta = PendingApprovalMeta {
                    wire_id,
                    item_id: Some(parsed.item_id),
                    kind: ApprovalRequestKind::CommandExecution,
                };
                Some((request_id, events, meta))
            }
            "item/fileChange/requestApproval" => {
                let parsed: FileChangeRequestApprovalParams =
                    serde_json::from_value(params.clone()).ok()?;
                let cached_changes = self
                    .file_changes_cache
                    .get(&parsed.item_id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let title =
                    format_file_change_title(cached_changes, &self.workspace_cwd, self.remote);

                let mut detail_parts = Vec::new();
                if let Some(reason) = parsed.reason.as_deref().filter(|s| !s.trim().is_empty()) {
                    detail_parts.push(format!("原因：{}", reason.trim()));
                }
                if let Some(root) = parsed
                    .grant_root
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                {
                    detail_parts.push(format!(
                        "授权根目录：{}",
                        normalize_codex_path_for(root, self.remote)
                    ));
                }
                if !cached_changes.is_empty() {
                    let summary = cached_changes
                        .iter()
                        .map(|c| {
                            let rel = self.display_path(&c.path);
                            if c.diff.trim().is_empty() {
                                rel
                            } else {
                                format!("{rel}\n{}", truncate_text(&c.diff, 800))
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    detail_parts.push(summary);
                }
                let detail = (!detail_parts.is_empty()).then(|| detail_parts.join("\n"));

                let options = vec![
                    PermissionOption {
                        id: "accept".into(),
                        label: "允许修改".into(),
                        kind: PermissionKind::AllowOnce,
                    },
                    PermissionOption {
                        id: "acceptForSession".into(),
                        label: "本会话总是允许".into(),
                        kind: PermissionKind::AllowAlways,
                    },
                    PermissionOption {
                        id: "decline".into(),
                        label: "拒绝".into(),
                        kind: PermissionKind::RejectOnce,
                    },
                    PermissionOption {
                        id: "cancel".into(),
                        label: "拒绝并中止本轮".into(),
                        kind: PermissionKind::RejectAlways,
                    },
                ];

                let events = vec![
                    TaskEvent::ToolCallUpdated {
                        item_id: parsed.item_id.clone(),
                        status: ToolStatus::Pending,
                        title: None,
                        output: None,
                        locations: None,
                    },
                    TaskEvent::PermissionRequested {
                        request_id: request_id.clone(),
                        item_id: Some(parsed.item_id.clone()),
                        title,
                        detail,
                        options,
                    },
                ];
                let meta = PendingApprovalMeta {
                    wire_id,
                    item_id: Some(parsed.item_id),
                    kind: ApprovalRequestKind::FileChange,
                };
                Some((request_id, events, meta))
            }
            "item/permissions/requestApproval" => {
                let parsed: PermissionsRequestApprovalParams =
                    serde_json::from_value(params.clone()).ok()?;
                let title = match parsed.reason.as_deref().filter(|s| !s.trim().is_empty()) {
                    Some(reason) => format!("申请额外权限：{}", truncate_text(reason.trim(), 80)),
                    None => "申请额外文件系统/网络权限".to_string(),
                };
                let detail = serde_json::to_string_pretty(&parsed.permissions).ok();
                let options = vec![
                    PermissionOption {
                        id: "grant_turn".into(),
                        label: "本轮允许".into(),
                        kind: PermissionKind::AllowOnce,
                    },
                    PermissionOption {
                        id: "grant_session".into(),
                        label: "本会话允许".into(),
                        kind: PermissionKind::AllowAlways,
                    },
                    PermissionOption {
                        id: "deny".into(),
                        label: "拒绝".into(),
                        kind: PermissionKind::RejectOnce,
                    },
                ];
                let events = vec![TaskEvent::PermissionRequested {
                    request_id: request_id.clone(),
                    item_id: Some(parsed.item_id.clone()),
                    title,
                    detail,
                    options,
                }];
                let meta = PendingApprovalMeta {
                    wire_id,
                    item_id: Some(parsed.item_id),
                    kind: ApprovalRequestKind::Permissions {
                        requested: parsed.permissions,
                    },
                };
                Some((request_id, events, meta))
            }
            "execCommandApproval" => {
                let parsed: LegacyExecCommandApprovalParams =
                    serde_json::from_value(params.clone()).ok()?;
                let cmd = parsed.command.join(" ");
                let title = format!("执行命令：{}", truncate_text(&cmd, 80));
                let detail = parsed.reason.or_else(|| Some(format!("命令：{cmd}")));
                let options = legacy_review_options("允许执行");
                let events = vec![TaskEvent::PermissionRequested {
                    request_id: request_id.clone(),
                    item_id: Some(parsed.call_id.clone()),
                    title,
                    detail,
                    options,
                }];
                let meta = PendingApprovalMeta {
                    wire_id,
                    item_id: Some(parsed.call_id),
                    kind: ApprovalRequestKind::LegacyExec,
                };
                Some((request_id, events, meta))
            }
            "applyPatchApproval" => {
                let parsed: LegacyApplyPatchApprovalParams =
                    serde_json::from_value(params.clone()).ok()?;
                let mut paths: Vec<String> = parsed
                    .file_changes
                    .keys()
                    .map(|p| self.display_path(p))
                    .collect();
                paths.sort();
                let title = if paths.len() == 1 {
                    format!("修改文件：{}", paths[0])
                } else {
                    format!("修改 {} 个文件", paths.len())
                };
                let detail = parsed.reason.or_else(|| {
                    (!paths.is_empty()).then(|| format!("涉及文件：\n{}", paths.join("\n")))
                });
                let options = legacy_review_options("允许修改");
                let events = vec![TaskEvent::PermissionRequested {
                    request_id: request_id.clone(),
                    item_id: Some(parsed.call_id.clone()),
                    title,
                    detail,
                    options,
                }];
                let meta = PendingApprovalMeta {
                    wire_id,
                    item_id: Some(parsed.call_id),
                    kind: ApprovalRequestKind::LegacyPatch,
                };
                Some((request_id, events, meta))
            }
            _ => None,
        }
    }

    /// Maps an inbound `item/tool/requestUserInput` server request into
    /// [`TaskEvent::QuestionRequested`] (`BlockingRpc`) and [`PendingQuestionMeta`].
    pub fn map_user_input_request(
        &mut self,
        wire_id: RequestId,
        params: &Value,
    ) -> Option<(String, Vec<TaskEvent>, PendingQuestionMeta)> {
        let parsed: ToolRequestUserInputParams = serde_json::from_value(params.clone()).ok()?;
        let mut option_labels = HashMap::new();
        let mut questions = Vec::with_capacity(parsed.questions.len());

        for (q_idx, q) in parsed.questions.into_iter().enumerate() {
            let prompt = q.question.trim().to_string();
            if prompt.is_empty() {
                continue;
            }
            let q_id = if q.id.trim().is_empty() {
                format!("q{}", q_idx + 1)
            } else {
                q.id.trim().to_string()
            };
            let header = {
                let h = q.header.trim();
                (!h.is_empty()).then(|| h.to_string())
            };
            let raw_options = q.options.unwrap_or_default();
            let mut options = Vec::with_capacity(raw_options.len());
            for (o_idx, opt) in raw_options.into_iter().enumerate() {
                let raw_label = opt.label.trim().to_string();
                if raw_label.is_empty() {
                    continue;
                }
                let opt_id = format!("opt_{}", o_idx + 1);
                option_labels.insert((q_id.clone(), opt_id.clone()), raw_label.clone());
                let (label, recommended) = strip_recommended_tag(&raw_label);
                let description = {
                    let d = opt.description.trim();
                    (!d.is_empty()).then(|| d.to_string())
                };
                options.push(QuestionOption {
                    id: opt_id,
                    label,
                    description,
                    recommended,
                });
            }
            let allow_other = q.is_other || options.is_empty();
            questions.push(QuestionItem {
                id: q_id,
                header,
                prompt,
                options,
                multi_select: false,
                allow_other,
                is_secret: q.is_secret,
            });
        }

        if questions.is_empty() {
            return None;
        }

        let request_id = Ulid::generate().to_string();
        let item_id = (!parsed.item_id.trim().is_empty()).then_some(parsed.item_id);
        let events = vec![TaskEvent::QuestionRequested {
            request_id: request_id.clone(),
            item_id: item_id.clone(),
            title: None,
            mode: QuestionReplyMode::BlockingRpc,
            questions,
        }];
        let meta = PendingQuestionMeta {
            wire_id,
            item_id,
            option_labels,
        };
        Some((request_id, events, meta))
    }

    fn close_open_reasonings(&mut self) -> Vec<TaskEvent> {
        let mut events = Vec::new();
        let mut ids: Vec<String> = self.open_reasonings.keys().cloned().collect();
        ids.sort();
        for id in ids {
            self.open_reasonings.remove(&id);
            if self.reasoning_has_content.remove(&id) {
                events.push(TaskEvent::ReasoningDone {
                    item_id: id,
                    duration_ms: None,
                });
            }
        }
        events
    }

    fn map_item_started(&mut self, notif: ItemStartedNotification) -> Vec<TaskEvent> {
        let item = &notif.item;
        let Some(item_type) = item.get("type").and_then(Value::as_str) else {
            return Vec::new();
        };
        let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_string) else {
            return Vec::new();
        };

        match item_type {
            "agentMessage" | "plan" => {
                let mut events = self.close_open_reasonings();
                self.open_messages.insert(id.clone());
                if let Some(text) = item.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    self.streamed_messages.insert(id.clone());
                    events.push(TaskEvent::MessageDelta {
                        item_id: id,
                        text: text.to_string(),
                    });
                }
                events
            }
            "reasoning" => {
                self.open_reasonings.insert(id, notif.started_at_ms);
                Vec::new()
            }
            "commandExecution" => {
                let mut events = self.close_open_reasonings();
                let command = item
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cwd = item
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(|path| normalize_codex_path_for(path, self.remote))
                    .unwrap_or_default();
                let actions: Vec<CommandAction> = item
                    .get("commandActions")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();

                let kind = infer_command_tool_kind(&actions);
                let title =
                    format_command_title(&command, &actions, &self.workspace_cwd, self.remote);
                let locations =
                    extract_command_locations(&actions, &self.workspace_cwd, self.remote);

                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind,
                    title,
                    input: Some(json!({ "command": command, "cwd": cwd })),
                    locations,
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "fileChange" => {
                let mut events = self.close_open_reasonings();
                let changes: Vec<FileUpdateChange> = item
                    .get("changes")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let kind = infer_file_change_tool_kind(&changes);
                let title = format_file_change_title(&changes, &self.workspace_cwd, self.remote);
                let locations = changes
                    .iter()
                    .map(|c| FileLocation {
                        path: self.display_path(&c.path),
                        line: None,
                    })
                    .collect();
                let input_paths: Vec<String> =
                    changes.iter().map(|c| self.display_path(&c.path)).collect();
                self.file_changes_cache.insert(id.clone(), changes);

                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind,
                    title,
                    input: Some(json!({ "files": input_paths })),
                    locations,
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "mcpToolCall" => {
                let mut events = self.close_open_reasonings();
                let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
                let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
                let arguments = item.get("arguments").cloned();
                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind: ToolKind::Mcp,
                    title: format!("{server}/{tool}"),
                    input: arguments,
                    locations: Vec::new(),
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "dynamicToolCall" => {
                let mut events = self.close_open_reasonings();
                let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
                let arguments = item.get("arguments").cloned();
                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind: ToolKind::Other,
                    title: tool.to_string(),
                    input: arguments,
                    locations: Vec::new(),
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "collabAgentToolCall" => {
                let mut events = self.close_open_reasonings();
                let tool = item
                    .get("tool")
                    .and_then(Value::as_str)
                    .unwrap_or("subagent");
                let prompt = item.get("prompt").and_then(Value::as_str);
                let model = item.get("model").and_then(Value::as_str);
                let reasoning_effort = item.get("reasoningEffort").and_then(Value::as_str);
                let receiver_thread_ids = extract_receiver_thread_ids(item);
                self.record_subagent_threads(tool, &id, &receiver_thread_ids);

                let title = format_collab_agent_title(tool, prompt, model);
                let input = build_collab_agent_input(
                    tool,
                    prompt,
                    model,
                    reasoning_effort,
                    &receiver_thread_ids,
                );
                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind: ToolKind::Subagent,
                    title,
                    input: Some(input),
                    locations: Vec::new(),
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "subAgentActivity" => {
                let mut events = self.close_open_reasonings();
                let agent_path = item
                    .get("agentPath")
                    .and_then(Value::as_str)
                    .unwrap_or("subagent");
                let agent_thread_id = item
                    .get("agentThreadId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let activity_kind = item
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("started");
                let model = item.get("model").and_then(Value::as_str);
                let reasoning_effort = item.get("reasoningEffort").and_then(Value::as_str);

                let parent_item_id = agent_thread_id
                    .and_then(|tid| self.subagent_thread_to_item.get(tid).cloned())
                    .filter(|parent_id| parent_id != &id);
                if parent_item_id.is_none()
                    && let Some(tid) = agent_thread_id
                {
                    self.subagent_thread_to_item
                        .insert(tid.to_string(), id.clone());
                }

                let title = format_subagent_activity_title(agent_path, activity_kind, model);
                let input = build_subagent_activity_input(
                    agent_path,
                    agent_thread_id,
                    activity_kind,
                    model,
                    reasoning_effort,
                );
                let status = map_subagent_activity_status(activity_kind, false);
                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind: ToolKind::Subagent,
                    title,
                    input: Some(input),
                    locations: Vec::new(),
                    parent_item_id,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "webSearch" => {
                let mut events = self.close_open_reasonings();
                let query = item.get("query").and_then(Value::as_str).unwrap_or("");
                let action_type = item
                    .pointer("/action/type")
                    .and_then(Value::as_str)
                    .unwrap_or("search");
                let kind = if action_type == "openPage" {
                    ToolKind::Fetch
                } else {
                    ToolKind::Search
                };
                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind,
                    title: format!("网络搜索：{}", truncate_text(query, 80)),
                    input: Some(json!({ "query": query })),
                    locations: Vec::new(),
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            "imageView" => {
                let mut events = self.close_open_reasonings();
                let raw_path = item.get("path").and_then(Value::as_str).unwrap_or("");
                let display = self.display_path(raw_path);
                events.push(TaskEvent::ToolCallStarted {
                    item_id: id.clone(),
                    kind: ToolKind::Read,
                    title: format!("查看图片：{display}"),
                    input: Some(json!({ "path": display })),
                    locations: vec![FileLocation {
                        path: display,
                        line: None,
                    }],
                    parent_item_id: None,
                });
                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::InProgress,
                    title: None,
                    output: None,
                    locations: None,
                });
                events
            }
            _ => Vec::new(),
        }
    }

    fn map_item_completed(&mut self, notif: ItemCompletedNotification) -> Vec<TaskEvent> {
        let item = &notif.item;
        let Some(item_type) = item.get("type").and_then(Value::as_str) else {
            return Vec::new();
        };
        let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_string) else {
            return Vec::new();
        };

        match item_type {
            "agentMessage" | "plan" => {
                let mut events = Vec::new();
                let was_streamed = self.streamed_messages.remove(&id);
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                if !was_streamed && !text.is_empty() {
                    events.push(TaskEvent::MessageDelta {
                        item_id: id.clone(),
                        text: text.to_string(),
                    });
                }
                let was_open = self.open_messages.remove(&id);
                if was_streamed || was_open || !text.is_empty() {
                    events.push(TaskEvent::MessageDone { item_id: id });
                }
                events
            }
            "reasoning" => {
                let mut events = Vec::new();
                let started_ms = self.open_reasonings.remove(&id).flatten();
                let streamed = self.streamed_reasoning_summary.remove(&id)
                    | self.streamed_reasoning_text.remove(&id);
                self.reasoning_last_summary_index.remove(&id);
                let mut has_content = self.reasoning_has_content.remove(&id);

                if !streamed {
                    let fallback = extract_string_array(item.get("summary"))
                        .filter(|s| !s.is_empty())
                        .or_else(|| extract_string_array(item.get("content")));
                    if let Some(text) = fallback
                        && !text.is_empty()
                    {
                        has_content = true;
                        events.push(TaskEvent::ReasoningDelta {
                            item_id: id.clone(),
                            text,
                        });
                    }
                }
                if has_content {
                    let duration_ms = match (started_ms, notif.completed_at_ms) {
                        (Some(start), Some(end)) if end >= start => Some((end - start) as u64),
                        _ => None,
                    };
                    events.push(TaskEvent::ReasoningDone {
                        item_id: id,
                        duration_ms,
                    });
                }
                events
            }
            "commandExecution" => {
                self.dirty_command_outputs.remove(&id);
                let buffered = self.command_outputs.remove(&id).unwrap_or_default();
                let status_str = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let status = map_exec_or_patch_status(status_str);
                let exit_code = item
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .and_then(|c| i32::try_from(c).ok());
                let output = item
                    .get("aggregatedOutput")
                    .and_then(Value::as_str)
                    .filter(|output| !output.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or(buffered);

                vec![TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status,
                    title: None,
                    output: Some(ToolOutput::Terminal { output, exit_code }),
                    locations: None,
                }]
            }
            "fileChange" => {
                let mut events = Vec::new();
                let cached = self.file_changes_cache.remove(&id).unwrap_or_default();
                let patch_output = self.file_change_outputs.remove(&id).unwrap_or_default();
                let changes: Vec<FileUpdateChange> = item
                    .get("changes")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .filter(|v: &Vec<FileUpdateChange>| !v.is_empty())
                    .unwrap_or(cached);
                let status_str = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let status = map_exec_or_patch_status(status_str);

                let tool_output = if changes.len() == 1 && !changes[0].diff.trim().is_empty() {
                    Some(ToolOutput::Diff {
                        path: self.display_path(&changes[0].path),
                        unified_diff: changes[0].diff.clone(),
                    })
                } else if !changes.is_empty() {
                    let combined = changes
                        .iter()
                        .map(|c| {
                            let rel = self.display_path(&c.path);
                            if c.diff.trim().is_empty() {
                                rel
                            } else {
                                format!("--- {rel}\n{}", c.diff)
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    Some(ToolOutput::Text { text: combined })
                } else if !patch_output.is_empty() {
                    Some(ToolOutput::Text { text: patch_output })
                } else {
                    None
                };

                let locations = (!changes.is_empty()).then(|| {
                    changes
                        .iter()
                        .map(|c| FileLocation {
                            path: self.display_path(&c.path),
                            line: None,
                        })
                        .collect()
                });

                events.push(TaskEvent::ToolCallUpdated {
                    item_id: id.clone(),
                    status: status.clone(),
                    title: None,
                    output: tool_output,
                    locations,
                });

                if status == ToolStatus::Completed {
                    let multi = changes.len() > 1;
                    for (idx, change) in changes.iter().enumerate() {
                        let Some(rel_path) = workspace_relative_path_for(
                            &change.path,
                            &self.workspace_cwd,
                            self.remote,
                        ) else {
                            continue;
                        };
                        let (final_path, file_change_kind) = match &change.kind {
                            PatchChangeKind::Add => (rel_path, FileChangeKind::Added),
                            PatchChangeKind::Delete => (rel_path, FileChangeKind::Deleted),
                            PatchChangeKind::Update {
                                move_path: Some(dest),
                            } => match workspace_relative_path_for(
                                dest,
                                &self.workspace_cwd,
                                self.remote,
                            ) {
                                Some(dest_rel) if dest_rel != rel_path => {
                                    (dest_rel, FileChangeKind::Renamed { from: rel_path })
                                }
                                _ => (rel_path, FileChangeKind::Modified),
                            },
                            PatchChangeKind::Update { move_path: None }
                            | PatchChangeKind::Other => (rel_path, FileChangeKind::Modified),
                        };
                        let file_item_id = if multi {
                            format!("{id}:{idx}")
                        } else {
                            id.clone()
                        };
                        let unified_diff =
                            (!change.diff.trim().is_empty()).then(|| change.diff.clone());
                        events.push(TaskEvent::FileChanged {
                            item_id: file_item_id,
                            path: final_path,
                            change: file_change_kind,
                            unified_diff,
                        });
                    }
                }
                events
            }
            "mcpToolCall" => {
                let status_str = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let status = map_exec_or_patch_status(status_str);
                let text = extract_mcp_output_text(item);
                vec![TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status,
                    title: None,
                    output: text.map(|t| ToolOutput::Text { text: t }),
                    locations: None,
                }]
            }
            "dynamicToolCall" => {
                let status_str = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let status = map_exec_or_patch_status(status_str);
                let text = item
                    .get("contentItems")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|c| c.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .filter(|s| !s.is_empty());
                vec![TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status,
                    title: None,
                    output: text.map(|t| ToolOutput::Text { text: t }),
                    locations: None,
                }]
            }
            "collabAgentToolCall" => {
                let tool = item
                    .get("tool")
                    .and_then(Value::as_str)
                    .unwrap_or("subagent");
                let receiver_thread_ids = extract_receiver_thread_ids(item);
                self.record_subagent_threads(tool, &id, &receiver_thread_ids);
                let status_str = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let status = map_collab_agent_status(status_str);
                let output = format_collab_agents_states(item.get("agentsStates"))
                    .map(|text| ToolOutput::Text { text });
                vec![TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status,
                    title: None,
                    output,
                    locations: None,
                }]
            }
            "subAgentActivity" => {
                let agent_path = item
                    .get("agentPath")
                    .and_then(Value::as_str)
                    .unwrap_or("subagent");
                let activity_kind = item
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                let model = item.get("model").and_then(Value::as_str);
                vec![TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: map_subagent_activity_status(activity_kind, true),
                    title: Some(format_subagent_activity_title(
                        agent_path,
                        activity_kind,
                        model,
                    )),
                    output: None,
                    locations: None,
                }]
            }
            "webSearch" | "imageView" => {
                vec![TaskEvent::ToolCallUpdated {
                    item_id: id,
                    status: ToolStatus::Completed,
                    title: None,
                    output: None,
                    locations: None,
                }]
            }
            "contextCompaction" => {
                vec![TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: "会话上下文已自动压缩。".into(),
                }]
            }
            "enteredReviewMode" => {
                let review = item.get("review").and_then(Value::as_str).unwrap_or("");
                let msg = if review.is_empty() {
                    "已进入代码审查模式。".to_string()
                } else {
                    format!("已进入代码审查模式：{review}")
                };
                vec![TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: msg,
                }]
            }
            "exitedReviewMode" => {
                vec![TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: "已退出代码审查模式。".into(),
                }]
            }
            _ => Vec::new(),
        }
    }

    fn display_path(&self, raw: &str) -> String {
        workspace_relative_path_for(raw, &self.workspace_cwd, self.remote)
            .unwrap_or_else(|| normalize_codex_path_for(raw, self.remote))
    }

    fn record_subagent_threads(&mut self, tool: &str, item_id: &str, thread_ids: &[String]) {
        for tid in thread_ids {
            if tool == "spawnAgent" {
                self.subagent_thread_to_item
                    .insert(tid.clone(), item_id.to_string());
            } else {
                self.subagent_thread_to_item
                    .entry(tid.clone())
                    .or_insert_with(|| item_id.to_string());
            }
        }
    }
}

fn map_collab_agent_status(status: &str) -> ToolStatus {
    match status {
        "completed" => ToolStatus::Completed,
        "failed" | "declined" | "interrupted" => ToolStatus::Failed,
        "pending" => ToolStatus::Pending,
        _ => ToolStatus::InProgress,
    }
}

fn map_subagent_activity_status(kind: &str, completed_event: bool) -> ToolStatus {
    match kind {
        "interrupted" => ToolStatus::Failed,
        "completed" => ToolStatus::Completed,
        _ if completed_event => ToolStatus::Completed,
        _ => ToolStatus::InProgress,
    }
}

fn extract_receiver_thread_ids(item: &Value) -> Vec<String> {
    item.get("receiverThreadIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn first_non_empty_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|line| !line.is_empty())
}

fn format_collab_agent_title(tool: &str, prompt: Option<&str>, model: Option<&str>) -> String {
    let action_label = match tool {
        "spawnAgent" => "启动子代理",
        "wait" => "等待子代理",
        "sendInput" | "sendMessage" => "向子代理发消息",
        "followupTask" => "追加子代理任务",
        "resumeAgent" => "恢复子代理",
        "closeAgent" => "关闭子代理",
        "interruptAgent" => "中断子代理",
        "listAgents" => "查看子代理列表",
        other => other,
    };

    if let Some(summary) = prompt.and_then(first_non_empty_line) {
        return format!("{action_label}：{}", truncate_text(summary, 72));
    }
    if let Some(model_name) = model.map(str::trim).filter(|s| !s.is_empty()) {
        return format!("{action_label} · {model_name}");
    }
    action_label.to_string()
}

fn build_collab_agent_input(
    tool: &str,
    prompt: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    receiver_thread_ids: &[String],
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("action".into(), json!(tool));
    if let Some(p) = prompt.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("prompt".into(), json!(p));
    }
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("model".into(), json!(m));
    }
    if let Some(effort) = reasoning_effort.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("reasoningEffort".into(), json!(effort));
    }
    if !receiver_thread_ids.is_empty() {
        map.insert("receiverThreadIds".into(), json!(receiver_thread_ids));
    }
    Value::Object(map)
}

fn format_subagent_activity_title(
    agent_path: &str,
    activity_kind: &str,
    model: Option<&str>,
) -> String {
    let leaf = agent_path
        .trim()
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("subagent");
    let phase = match activity_kind {
        "started" => "已启动",
        "interacted" => "交互中",
        "interrupted" => "已中断",
        "completed" => "已完成",
        other => other,
    };
    match model.map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => format!("{leaf} · {phase} ({m})"),
        None => format!("{leaf} · {phase}"),
    }
}

fn build_subagent_activity_input(
    agent_path: &str,
    agent_thread_id: Option<&str>,
    activity_kind: &str,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("agentPath".into(), json!(agent_path));
    map.insert("kind".into(), json!(activity_kind));
    if let Some(tid) = agent_thread_id {
        map.insert("agentThreadId".into(), json!(tid));
    }
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("model".into(), json!(m));
    }
    if let Some(effort) = reasoning_effort.map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("reasoningEffort".into(), json!(effort));
    }
    Value::Object(map)
}

fn format_collab_agents_states(states_val: Option<&Value>) -> Option<String> {
    let states = states_val?.as_object()?;
    if states.is_empty() {
        return None;
    }
    let mut keys: Vec<&String> = states.keys().collect();
    keys.sort();
    let multi = keys.len() > 1;
    let mut sections = Vec::with_capacity(keys.len());

    for thread_id in keys {
        let Some(entry) = states.get(thread_id).and_then(Value::as_object) else {
            continue;
        };
        let status = entry
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("completed");
        let status_label = match status {
            "pendingInit" => "初始化中",
            "running" => "运行中",
            "completed" => "已完成",
            "errored" => "出错",
            "interrupted" => "已中断",
            "shutdown" => "已关闭",
            "notFound" => "未找到",
            other => other,
        };
        let message = entry
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let short_id = if thread_id.len() > 8 {
            &thread_id[thread_id.len() - 8..]
        } else {
            thread_id.as_str()
        };
        match (multi, message) {
            (true, Some(msg)) => {
                sections.push(format!("### 子代理 `{short_id}`（{status_label}）\n{msg}"))
            }
            (true, None) => sections.push(format!("- 子代理 `{short_id}`：{status_label}")),
            (false, Some(msg)) => sections.push(msg.to_string()),
            (false, None) => sections.push(format!("状态：{status_label}")),
        }
    }

    (!sections.is_empty()).then(|| sections.join("\n\n"))
}

/// Converts stored items through the live item mapper with fresh Braid turn IDs.
pub(crate) fn map_external_history(
    thread_id: &str,
    cwd: &Path,
    turns: Vec<HistoryTurn>,
    preview: &str,
) -> Vec<(Option<TurnId>, TaskEvent)> {
    const MAX_TURNS: usize = 4_000;
    const MAX_ITEMS: usize = 20_000;
    let mut retained_items = 0usize;
    let retained_turns = turns
        .iter()
        .rev()
        .take(MAX_TURNS)
        .take_while(|turn| {
            retained_items = retained_items.saturating_add(turn.items.len());
            retained_items <= MAX_ITEMS
        })
        .count();
    let skipped = turns.len() - retained_turns;
    let mut events = Vec::new();
    if skipped != 0 {
        events.push((
            None,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message: format!("历史记录超出导入上限，已省略 {skipped} 个较早轮次。"),
            },
        ));
    }
    let mut mapper = CodexMapper::new(cwd);
    for HistoryTurn { info, items } in turns
        .into_iter()
        .skip(skipped)
        .filter(|turn| !turn.items.is_empty())
    {
        let mut turn_id = None;
        for item in items {
            let is_user = item.get("type").and_then(Value::as_str) == Some("userMessage");
            if is_user && let Some(previous) = turn_id.take() {
                append_history_completion(
                    &mut events,
                    &mut mapper,
                    previous,
                    thread_id,
                    Default::default(),
                );
            }
            let braid_id = turn_id.get_or_insert_with(|| {
                mapper.begin_turn();
                let id = Ulid::generate().to_string();
                events.push((
                    Some(id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: id.clone(),
                        content: if is_user {
                            history_user_blocks(&item)
                        } else {
                            Vec::new()
                        },
                    },
                ));
                id
            });
            if is_user {
                continue;
            }
            let started = mapper.map_item_started(ItemStartedNotification {
                thread_id: thread_id.to_owned(),
                turn_id: info.id.clone(),
                item: item.clone(),
                started_at_ms: None,
            });
            let completed = mapper.map_item_completed(ItemCompletedNotification {
                thread_id: thread_id.to_owned(),
                turn_id: info.id.clone(),
                item,
                completed_at_ms: None,
            });
            events.extend(
                started
                    .into_iter()
                    .chain(completed)
                    .map(|event| (Some(braid_id.clone()), event)),
            );
        }
        if let Some(turn_id) = turn_id {
            append_history_completion(&mut events, &mut mapper, turn_id, thread_id, info);
        }
    }
    if !events
        .iter()
        .any(|(_, event)| matches!(event, TaskEvent::TurnStarted { .. }))
    {
        let message = if preview.trim().is_empty() {
            "Codex 未返回可导入的历史消息。".into()
        } else {
            format!("Codex 未返回完整历史。会话预览：{preview}")
        };
        events.push((
            None,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message,
            },
        ));
    }
    events
}

fn append_history_completion(
    events: &mut Vec<(Option<TurnId>, TaskEvent)>,
    mapper: &mut CodexMapper,
    turn_id: TurnId,
    thread_id: &str,
    turn: crate::types::TurnInfo,
) {
    let notification = TurnLifecycleNotification {
        thread_id: thread_id.to_owned(),
        turn,
    };
    events.extend(
        mapper
            .map_turn_completed(turn_id.clone(), &notification, 0)
            .into_iter()
            .map(|event| (Some(turn_id.clone()), event)),
    );
}

fn history_user_blocks(item: &Value) -> Vec<ContentBlock> {
    item.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|block| match block.get("type")?.as_str()? {
            "text" => Some(ContentBlock::Text {
                text: block.get("text")?.as_str()?.to_owned(),
            }),
            "image" => {
                let url = block.get("url").and_then(Value::as_str);
                if let Some((mime_type, data)) = url
                    .and_then(|url| url.strip_prefix("data:"))
                    .and_then(|url| url.split_once(";base64,"))
                {
                    Some(ContentBlock::Image {
                        mime_type: mime_type.to_owned(),
                        data_base64: data.to_owned(),
                    })
                } else {
                    Some(ContentBlock::Text {
                        text: "[图片附件]".into(),
                    })
                }
            }
            "localImage" | "localAudio" | "skill" | "mention" => Some(ContentBlock::FileRef {
                path: block.get("path")?.as_str()?.to_owned(),
                range: None,
            }),
            "audio" => Some(ContentBlock::Text {
                text: "[音频附件]".into(),
            }),
            _ => None,
        })
        .collect()
}

fn map_exec_or_patch_status(status: &str) -> ToolStatus {
    match status {
        "completed" => ToolStatus::Completed,
        "failed" | "declined" => ToolStatus::Failed,
        "pending" => ToolStatus::Pending,
        _ => ToolStatus::InProgress,
    }
}

fn classify_failed_stop_reason(err: Option<&crate::types::TurnError>) -> StopReason {
    let Some(info) = err.and_then(|e| e.codex_error_info.as_ref()) else {
        return StopReason::Error;
    };
    match info.as_str() {
        Some("contextWindowExceeded") => StopReason::MaxTokens,
        Some("cyberPolicy")
        | Some("bioPolicy")
        | Some("misalignmentPolicyViolation")
        | Some("inferenceHookDenied") => StopReason::Refusal,
        _ => StopReason::Error,
    }
}

fn infer_command_tool_kind(actions: &[CommandAction]) -> ToolKind {
    if actions.is_empty() {
        return ToolKind::Execute;
    }
    if actions
        .iter()
        .all(|a| matches!(a, CommandAction::Read { .. }))
    {
        return ToolKind::Read;
    }
    if actions.iter().all(|a| {
        matches!(
            a,
            CommandAction::Search { .. } | CommandAction::ListFiles { .. }
        )
    }) {
        return ToolKind::Search;
    }
    ToolKind::Execute
}

fn concise_command_preview(raw_command: &str, actions: &[CommandAction]) -> String {
    if let Some(first) = actions.first() {
        let inner = match first {
            CommandAction::Read { command, .. }
            | CommandAction::ListFiles { command, .. }
            | CommandAction::Search { command, .. }
            | CommandAction::Unknown { command } => command.trim(),
            CommandAction::Other => "",
        };
        if !inner.is_empty() {
            return truncate_text(inner, 90);
        }
    }
    truncate_text(raw_command.trim(), 90)
}

fn format_command_title(
    raw_command: &str,
    actions: &[CommandAction],
    cwd: &Path,
    remote: bool,
) -> String {
    if actions.len() == 1 {
        match &actions[0] {
            CommandAction::Read { path, name, .. } => {
                let target = if !path.is_empty() {
                    workspace_relative_path_for(path, cwd, remote)
                        .unwrap_or_else(|| normalize_codex_path_for(path, remote))
                } else {
                    name.clone()
                };
                if !target.is_empty() {
                    return format!("读取 {target}");
                }
            }
            CommandAction::Search { query, .. } => {
                if let Some(q) = query.as_deref().filter(|s| !s.is_empty()) {
                    return format!("搜索 {}", truncate_text(q, 60));
                }
            }
            CommandAction::ListFiles { path, .. } => {
                if let Some(p) = path.as_deref().filter(|s| !s.is_empty()) {
                    let target = workspace_relative_path_for(p, cwd, remote)
                        .unwrap_or_else(|| normalize_codex_path_for(p, remote));
                    return format!("列出文件 {target}");
                }
            }
            _ => {}
        }
    }
    let preview = concise_command_preview(raw_command, actions);
    if preview.is_empty() {
        "执行命令".to_string()
    } else {
        format!("执行：{preview}")
    }
}

fn extract_command_locations(
    actions: &[CommandAction],
    cwd: &Path,
    remote: bool,
) -> Vec<FileLocation> {
    let mut out = Vec::new();
    for action in actions {
        let raw_path = match action {
            CommandAction::Read { path, .. } if !path.is_empty() => Some(path.as_str()),
            CommandAction::ListFiles { path, .. } | CommandAction::Search { path, .. } => {
                path.as_deref().filter(|s| !s.is_empty())
            }
            _ => None,
        };
        if let Some(p) = raw_path {
            let display = workspace_relative_path_for(p, cwd, remote)
                .unwrap_or_else(|| normalize_codex_path_for(p, remote));
            if !out.iter().any(|l: &FileLocation| l.path == display) {
                out.push(FileLocation {
                    path: display,
                    line: None,
                });
            }
        }
    }
    out
}

fn infer_file_change_tool_kind(changes: &[FileUpdateChange]) -> ToolKind {
    if changes.is_empty() {
        return ToolKind::Edit;
    }
    if changes
        .iter()
        .all(|c| matches!(c.kind, PatchChangeKind::Delete))
    {
        return ToolKind::Delete;
    }
    if changes
        .iter()
        .all(|c| matches!(c.kind, PatchChangeKind::Update { move_path: Some(_) }))
    {
        return ToolKind::Move;
    }
    ToolKind::Edit
}

fn format_file_change_title(changes: &[FileUpdateChange], cwd: &Path, remote: bool) -> String {
    if changes.is_empty() {
        return "修改文件".to_string();
    }
    if changes.len() == 1 {
        let rel = workspace_relative_path_for(&changes[0].path, cwd, remote)
            .unwrap_or_else(|| normalize_codex_path_for(&changes[0].path, remote));
        return match &changes[0].kind {
            PatchChangeKind::Add => format!("新建文件：{rel}"),
            PatchChangeKind::Delete => format!("删除文件：{rel}"),
            PatchChangeKind::Update {
                move_path: Some(dest),
            } => {
                let dest_rel = workspace_relative_path_for(dest, cwd, remote)
                    .unwrap_or_else(|| normalize_codex_path_for(dest, remote));
                format!("移动文件：{rel} -> {dest_rel}")
            }
            _ => format!("修改文件：{rel}"),
        };
    }
    format!("修改 {} 个文件", changes.len())
}

fn extract_string_array(value: Option<&Value>) -> Option<String> {
    let arr = value?.as_array()?;
    let joined = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    (!joined.is_empty()).then_some(joined)
}

fn extract_mcp_output_text(item: &Value) -> Option<String> {
    if let Some(err_msg) = item.pointer("/error/message").and_then(Value::as_str)
        && !err_msg.is_empty()
    {
        return Some(err_msg.to_string());
    }
    let content = item.pointer("/result/content").and_then(Value::as_array)?;
    let parts: Vec<String> = content
        .iter()
        .filter_map(|c| {
            if let Some(text) = c.get("text").and_then(Value::as_str) {
                Some(text.to_string())
            } else {
                serde_json::to_string(c).ok()
            }
        })
        .filter(|s| !s.is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

fn legacy_review_options(allow_label: &str) -> Vec<PermissionOption> {
    vec![
        PermissionOption {
            id: "approved".into(),
            label: allow_label.into(),
            kind: PermissionKind::AllowOnce,
        },
        PermissionOption {
            id: "approved_for_session".into(),
            label: "本会话总是允许".into(),
            kind: PermissionKind::AllowAlways,
        },
        PermissionOption {
            id: "denied".into(),
            label: "拒绝".into(),
            kind: PermissionKind::RejectOnce,
        },
        PermissionOption {
            id: "abort".into(),
            label: "拒绝并中止本轮".into(),
            kind: PermissionKind::RejectAlways,
        },
    ]
}

fn append_bounded(buf: &mut String, chunk: &str, max_bytes: usize) {
    if buf.len() >= max_bytes {
        return;
    }
    let remaining = max_bytes - buf.len();
    if chunk.len() <= remaining {
        buf.push_str(chunk);
    } else {
        let mut end = remaining;
        while end > 0 && !chunk.is_char_boundary(end) {
            end -= 1;
        }
        buf.push_str(&chunk[..end]);
    }
}

fn strip_recommended_tag(raw: &str) -> (String, bool) {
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

fn truncate_text(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{TurnError, TurnInfo};

    #[test]
    fn maps_reasoning_message_command_file_change_plan_and_token_delta() {
        let mut mapper = CodexMapper::new(r"C:\repo");
        mapper.begin_turn();

        // Reasoning summary streaming
        assert!(
            mapper
                .map_notification(
                    "item/started",
                    &json!({
                        "threadId": "t1", "turnId": "c1", "startedAtMs": 1000,
                        "item": {"type": "reasoning", "id": "r1"}
                    })
                )
                .is_empty()
        );
        let evs = mapper.map_notification(
            "item/reasoning/summaryTextDelta",
            &json!({"threadId": "t1", "turnId": "c1", "itemId": "r1", "delta": "Checking file", "summaryIndex": 0}),
        );
        assert_eq!(
            evs,
            vec![TaskEvent::ReasoningDelta {
                item_id: "r1".into(),
                text: "Checking file".into()
            }]
        );
        let evs = mapper.map_notification(
            "item/completed",
            &json!({
                "threadId": "t1", "turnId": "c1", "completedAtMs": 1450,
                "item": {"type": "reasoning", "id": "r1", "summary": ["Checking file"]}
            }),
        );
        assert_eq!(
            evs,
            vec![TaskEvent::ReasoningDone {
                item_id: "r1".into(),
                duration_ms: Some(450)
            }]
        );

        // Command execution + approval + output delta + completion
        let evs = mapper.map_notification(
            "item/started",
            &json!({
                "threadId": "t1", "turnId": "c1", "startedAtMs": 1500,
                "item": {
                    "type": "commandExecution",
                    "id": "cmd1",
                    "command": "pwsh -Command \"node -e ...\"",
                    "cwd": r"C:\repo",
                    "status": "inProgress",
                    "commandActions": [{"type": "unknown", "command": "node -e \"console.log('OK')\""}]
                }
            }),
        );
        assert!(matches!(
            &evs[0],
            TaskEvent::ToolCallStarted {
                kind: ToolKind::Execute,
                ..
            }
        ));
        assert!(matches!(
            &evs[1],
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::InProgress,
                ..
            }
        ));

        let (_req_id, perm_evs, meta) = mapper
            .map_approval_request(
                RequestId::Int(0),
                "item/commandExecution/requestApproval",
                &json!({
                    "threadId": "t1", "turnId": "c1", "itemId": "cmd1",
                    "command": "node -e \"console.log('OK')\"", "cwd": r"C:\repo"
                }),
            )
            .expect("approval mapped");
        assert_eq!(meta.wire_id, RequestId::Int(0));
        assert_eq!(
            meta.kind.build_reply("accept"),
            json!({"decision": "accept"})
        );
        assert!(matches!(
            &perm_evs[0],
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Pending,
                ..
            }
        ));
        assert!(matches!(
            &perm_evs[1],
            TaskEvent::PermissionRequested { options, .. } if options.len() == 4
        ));

        // File change with 2 files produces distinct item_ids and ignores outside-workspace path
        let _ = mapper.map_notification(
            "item/started",
            &json!({
                "threadId": "t1", "turnId": "c1",
                "item": {
                    "type": "fileChange",
                    "id": "fc1",
                    "status": "inProgress",
                    "changes": [
                        {"path": r"C:\repo\src\a.js", "kind": {"type": "update", "move_path": null}, "diff": "@@ -1 +1 @@\n+a\n"},
                        {"path": r"C:\repo\src\b.js", "kind": {"type": "add"}, "diff": "+b\n"},
                        {"path": r"C:\outside\secret.txt", "kind": {"type": "add"}, "diff": "+x\n"}
                    ]
                }
            }),
        );
        let evs = mapper.map_notification(
            "item/completed",
            &json!({
                "threadId": "t1", "turnId": "c1",
                "item": {
                    "type": "fileChange",
                    "id": "fc1",
                    "status": "completed",
                    "changes": [
                        {"path": r"C:\repo\src\a.js", "kind": {"type": "update", "move_path": null}, "diff": "@@ -1 +1 @@\n+a\n"},
                        {"path": r"C:\repo\src\b.js", "kind": {"type": "add"}, "diff": "+b\n"},
                        {"path": r"C:\outside\secret.txt", "kind": {"type": "add"}, "diff": "+x\n"}
                    ]
                }
            }),
        );
        let file_events: Vec<_> = evs
            .iter()
            .filter(|e| matches!(e, TaskEvent::FileChanged { .. }))
            .collect();
        assert_eq!(file_events.len(), 2);
        assert!(matches!(
            file_events[0],
            TaskEvent::FileChanged { item_id, path, change: FileChangeKind::Modified, .. }
                if item_id == "fc1:0" && path == "src/a.js"
        ));
        assert!(matches!(
            file_events[1],
            TaskEvent::FileChanged { item_id, path, change: FileChangeKind::Added, .. }
                if item_id == "fc1:1" && path == "src/b.js"
        ));

        // Plan deduplication
        let plan_payload = json!({
            "threadId": "t1", "turnId": "c1",
            "plan": [{"step": "Edit math.js", "status": "completed"}]
        });
        assert_eq!(
            mapper
                .map_notification("turn/plan/updated", &plan_payload)
                .len(),
            1
        );
        assert!(
            mapper
                .map_notification("turn/plan/updated", &plan_payload)
                .is_empty()
        );

        // Multi-step token usage delta
        mapper.map_notification(
            "thread/tokenUsage/updated",
            &json!({
                "threadId": "t1", "turnId": "c1",
                "tokenUsage": {
                    "total": {"totalTokens": 500, "inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "reasoningOutputTokens": 40},
                    "last": {"totalTokens": 500, "inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "reasoningOutputTokens": 40}
                }
            }),
        );
        mapper.map_notification(
            "thread/tokenUsage/updated",
            &json!({
                "threadId": "t1", "turnId": "c1",
                "tokenUsage": {
                    "total": {"totalTokens": 900, "inputTokens": 750, "cachedInputTokens": 250, "outputTokens": 150, "reasoningOutputTokens": 60},
                    "last": {"totalTokens": 400, "inputTokens": 350, "cachedInputTokens": 150, "outputTokens": 50, "reasoningOutputTokens": 20}
                }
            }),
        );

        let done_evs = mapper.map_turn_completed(
            "braid-turn-1".into(),
            &TurnLifecycleNotification {
                thread_id: "t1".into(),
                turn: TurnInfo {
                    id: "c1".into(),
                    status: TurnStatus::Completed,
                    error: None,
                    duration_ms: Some(1234),
                },
            },
            999,
        );
        assert_eq!(
            done_evs,
            vec![TaskEvent::TurnCompleted {
                turn_id: "braid-turn-1".into(),
                stop_reason: StopReason::EndTurn,
                usage: Some(TokenUsage {
                    input: 750,
                    output: 150,
                    cached: Some(250),
                    reasoning: Some(60),
                }),
                duration_ms: 1234,
            }]
        );

        // Turn 2 delta subtracts Turn 1 total
        mapper.begin_turn();
        mapper.map_notification(
            "thread/tokenUsage/updated",
            &json!({
                "threadId": "t1", "turnId": "c2",
                "tokenUsage": {
                    "total": {"totalTokens": 1100, "inputTokens": 900, "cachedInputTokens": 350, "outputTokens": 200, "reasoningOutputTokens": 70},
                    "last": {"totalTokens": 200, "inputTokens": 150, "cachedInputTokens": 100, "outputTokens": 50, "reasoningOutputTokens": 10}
                }
            }),
        );
        let done_2 = mapper.map_turn_completed(
            "braid-turn-2".into(),
            &TurnLifecycleNotification {
                thread_id: "t1".into(),
                turn: TurnInfo {
                    id: "c2".into(),
                    status: TurnStatus::Failed,
                    error: Some(TurnError {
                        message: "context exceeded".into(),
                        codex_error_info: Some(json!("contextWindowExceeded")),
                        additional_details: None,
                    }),
                    duration_ms: None,
                },
            },
            500,
        );
        assert_eq!(
            done_2,
            vec![TaskEvent::TurnCompleted {
                turn_id: "braid-turn-2".into(),
                stop_reason: StopReason::MaxTokens,
                usage: Some(TokenUsage {
                    input: 150,
                    output: 50,
                    cached: Some(100),
                    reasoning: Some(10),
                }),
                duration_ms: 500,
            }]
        );
    }

    #[test]
    fn emits_context_updated_when_model_context_window_is_positive_and_deduplicates() {
        let mut mapper = CodexMapper::new(r"C:\work\demo");
        let payload = json!({
            "threadId": "t1",
            "turnId": "c1",
            "tokenUsage": {
                "modelContextWindow": 475000,
                "total": {"totalTokens": 13736, "inputTokens": 13619, "cachedInputTokens": 9600, "outputTokens": 117, "reasoningOutputTokens": 40},
                "last": {"totalTokens": 13736, "inputTokens": 13619, "cachedInputTokens": 9600, "outputTokens": 117, "reasoningOutputTokens": 40}
            }
        });
        let evs = mapper.map_notification("thread/tokenUsage/updated", &payload);
        assert_eq!(
            evs,
            vec![TaskEvent::ContextUpdated {
                used_tokens: 13736,
                context_window: 475000,
                instructions_tokens: None,
                last_usage: Some(TokenUsage {
                    input: 13619,
                    output: 117,
                    cached: Some(9600),
                    reasoning: Some(40),
                }),
            }]
        );
        // Consecutive identical update is deduplicated.
        assert!(
            mapper
                .map_notification("thread/tokenUsage/updated", &payload)
                .is_empty()
        );

        // Fallback to input + output when totalTokens is 0.
        let fallback_payload = json!({
            "threadId": "t1",
            "turnId": "c2",
            "tokenUsage": {
                "modelContextWindow": 200000,
                "total": {"totalTokens": 0, "inputTokens": 5000, "cachedInputTokens": 3000, "outputTokens": 200},
                "last": {"totalTokens": 0, "inputTokens": 5000, "cachedInputTokens": 3000, "outputTokens": 200}
            }
        });
        let fallback_evs = mapper.map_notification("thread/tokenUsage/updated", &fallback_payload);
        assert_eq!(
            fallback_evs,
            vec![TaskEvent::ContextUpdated {
                used_tokens: 5200,
                context_window: 200000,
                instructions_tokens: None,
                last_usage: Some(TokenUsage {
                    input: 5000,
                    output: 200,
                    cached: Some(3000),
                    reasoning: None,
                }),
            }]
        );
    }

    #[test]
    fn strip_recommended_tag_handles_multibyte_chinese_options_without_panicking() {
        assert_eq!(
            strip_recommended_tag("历史周期（已结束 / 已归档）"),
            ("历史周期（已结束 / 已归档）".to_string(), false)
        );
        assert_eq!(
            strip_recommended_tag("全自动运行模式（推荐）"),
            ("全自动运行模式".to_string(), true)
        );
        assert_eq!(
            strip_recommended_tag("（推荐）直接写入数据库"),
            ("直接写入数据库".to_string(), true)
        );
        assert_eq!(
            strip_recommended_tag("(Recommended) 优先方案"),
            ("优先方案".to_string(), true)
        );
        assert_eq!(
            strip_recommended_tag("本地构建 (Recommended)"),
            ("本地构建".to_string(), true)
        );
    }

    #[test]
    fn maps_collab_agent_tool_call_and_nests_subagent_activity_under_spawn_card() {
        let mut mapper = CodexMapper::new("/repo");

        let spawn_started = mapper.map_notification(
            "item/started",
            &json!({
                "threadId": "t-main",
                "turnId": "turn-1",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": "collab-1",
                    "tool": "spawnAgent",
                    "status": "inProgress",
                    "prompt": "Audit authentication middleware for token expiry bugs",
                    "model": "gpt-5.4-mini",
                    "reasoningEffort": "high",
                    "senderThreadId": "t-main",
                    "receiverThreadIds": [],
                    "agentsStates": {}
                }
            }),
        );
        assert!(matches!(
            &spawn_started[0],
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Subagent,
                title,
                parent_item_id: None,
                ..
            } if item_id == "collab-1" && title.contains("Audit authentication middleware")
        ));

        let spawn_done = mapper.map_notification(
            "item/completed",
            &json!({
                "threadId": "t-main",
                "turnId": "turn-1",
                "item": {
                    "type": "collabAgentToolCall",
                    "id": "collab-1",
                    "tool": "spawnAgent",
                    "status": "completed",
                    "prompt": "Audit authentication middleware for token expiry bugs",
                    "model": "gpt-5.4-mini",
                    "senderThreadId": "t-main",
                    "receiverThreadIds": ["t-sub-01"],
                    "agentsStates": {
                        "t-sub-01": {
                            "status": "completed",
                            "message": "Found 1 missing expiry check in auth.rs."
                        }
                    }
                }
            }),
        );
        assert!(matches!(
            &spawn_done[0],
            TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Text { text }),
                ..
            } if item_id == "collab-1" && text.contains("missing expiry check")
        ));

        // Subsequent subAgentActivity referencing receiverThreadId nests under collab-1.
        let activity_started = mapper.map_notification(
            "item/started",
            &json!({
                "threadId": "t-main",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "id": "act-1",
                    "agentPath": "/root/security-auditor",
                    "agentThreadId": "t-sub-01",
                    "kind": "interacted",
                    "model": "gpt-5.4-mini",
                    "reasoningEffort": "high"
                }
            }),
        );
        assert!(matches!(
            &activity_started[0],
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Subagent,
                title,
                parent_item_id: Some(parent),
                ..
            } if item_id == "act-1" && parent == "collab-1" && title.contains("security-auditor")
        ));

        let activity_done = mapper.map_notification(
            "item/completed",
            &json!({
                "threadId": "t-main",
                "turnId": "turn-1",
                "item": {
                    "type": "subAgentActivity",
                    "id": "act-1",
                    "agentPath": "/root/security-auditor",
                    "agentThreadId": "t-sub-01",
                    "kind": "completed",
                    "model": "gpt-5.4-mini"
                }
            }),
        );
        assert!(matches!(
            &activity_done[0],
            TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                ..
            } if item_id == "act-1"
        ));
    }

    #[test]
    fn ignores_thread_sample_text_delta_safely() {
        let mut mapper = CodexMapper::new(".");
        let events = mapper.map_notification(
            "thread/sample/textDelta",
            &json!({ "requestId": 7, "delta": "draft output" }),
        );
        assert!(events.is_empty());
    }
}
