//! Pure, stateful mapper from ACP v1 protocol payloads to Braid [`TaskEvent`]s.
//!
//! Keeps all translation logic free of I/O so it can be exhaustively unit-tested
//! and replayed directly against recorded JSONL traces (`fixtures/raw/spike-agy-*.jsonl`).

use std::collections::HashMap;
use std::path::PathBuf;

use braid_protocol::{
    FileChangeKind, FileLocation, ModeInfo, ModelInfo, PermissionKind, PermissionOption, PlanEntry,
    PlanStatus, SlashCommand, StopReason, TaskEvent, TokenUsage, ToolKind, ToolOutput, ToolStatus,
};
use serde_json::Value;
use similar::TextDiff;
use ulid::Ulid;

use crate::path::{normalize_acp_path_for, workspace_relative_path_for};
use crate::types::{
    AcpPlanEntry, AcpToolCall, AcpToolCallContent, AcpToolCallLocation, AcpToolCallUpdate,
    AcpTurnUsage, PromptResult, RequestPermissionParams, SessionConfigOption, SessionSetupResult,
    SessionUpdate,
};

/// Translates ACP `session/update` notifications, permission requests, and prompt
/// responses for a single task session into normalized Braid [`TaskEvent`]s.
pub struct AcpMapper {
    workspace_cwd: PathBuf,
    remote: bool,
    active_message_id: Option<String>,
    active_reasoning_id: Option<String>,
    tool_states: HashMap<String, ToolStatus>,
    tool_kinds: HashMap<String, ToolKind>,
    last_commands: Option<Vec<SlashCommand>>,
    last_model: Option<String>,
    last_mode: Option<String>,
    last_title: Option<String>,
    last_context_usage: Option<(u64, u64)>,
    pub(crate) native_context_this_turn: bool,
    pub(crate) provisional_context: bool,
}

impl AcpMapper {
    /// Creates a mapper bound to a task's working directory (`SessionSpec.cwd`).
    pub fn new(workspace_cwd: impl Into<PathBuf>) -> Self {
        Self::with_path_kind(workspace_cwd, false)
    }

    pub(crate) fn with_path_kind(workspace_cwd: impl Into<PathBuf>, remote: bool) -> Self {
        Self {
            remote,
            workspace_cwd: workspace_cwd.into(),
            active_message_id: None,
            active_reasoning_id: None,
            tool_states: HashMap::new(),
            tool_kinds: HashMap::new(),
            last_commands: None,
            last_model: None,
            last_mode: None,
            last_title: None,
            last_context_usage: None,
            native_context_this_turn: false,
            provisional_context: false,
        }
    }

    /// Seeds initial model/mode state from `session/new` / `session/load` / `session/resume`
    /// so subsequent redundant `config_option_update` payloads do not emit spurious change events.
    pub fn seed_from_session_setup(&mut self, setup: &SessionSetupResult) {
        if let Some(model) = extract_config_value(&setup.config_options, "model").or_else(|| {
            setup
                .models
                .as_ref()
                .and_then(|m| m.current_model_id.clone())
        }) {
            self.last_model = Some(model);
        }
        if let Some(mode) = extract_config_value(&setup.config_options, "mode")
            .or_else(|| setup.modes.as_ref().and_then(|m| m.current_mode_id.clone()))
        {
            self.last_mode = Some(mode);
        }
    }

    /// Returns the most recently observed context window `(used, size)` from `usage_update`.
    pub fn last_context_usage(&self) -> Option<(u64, u64)> {
        self.last_context_usage
    }

    /// Maps one raw `session/update` `update` JSON payload to zero or more [`TaskEvent`]s.
    pub fn map_update_value(
        &mut self,
        raw_update: &Value,
    ) -> Result<Vec<TaskEvent>, serde_json::Error> {
        let parsed = SessionUpdate::from_value(raw_update)?;
        Ok(self.map_update(parsed))
    }

    /// Maps a parsed [`SessionUpdate`] into normalized Braid [`TaskEvent`]s.
    pub fn map_update(&mut self, update: SessionUpdate) -> Vec<TaskEvent> {
        let mut events = Vec::new();
        match update {
            SessionUpdate::UserMessageChunk(_) => {
                // Only emitted during `session/load` history replay; do not duplicate into transcript.
            }
            SessionUpdate::AgentMessageChunk(chunk) => {
                if let Some(text) = chunk.content.as_text()
                    && !text.is_empty()
                {
                    self.flush_reasoning(&mut events);
                    let item_id = self
                        .active_message_id
                        .get_or_insert_with(|| format!("msg-{}", Ulid::generate()))
                        .clone();
                    events.push(TaskEvent::MessageDelta {
                        item_id,
                        text: text.to_string(),
                    });
                }
            }
            SessionUpdate::AgentThoughtChunk(chunk) => {
                if let Some(text) = chunk.content.as_text()
                    && !text.is_empty()
                {
                    self.flush_message(&mut events);
                    let item_id = self
                        .active_reasoning_id
                        .get_or_insert_with(|| format!("reason-{}", Ulid::generate()))
                        .clone();
                    events.push(TaskEvent::ReasoningDelta {
                        item_id,
                        text: text.to_string(),
                    });
                }
            }
            SessionUpdate::ToolCall(tc) => {
                self.flush_streams(&mut events);
                self.map_tool_call(tc, &mut events);
            }
            SessionUpdate::ToolCallUpdate(update) => {
                self.map_tool_call_update(update, &mut events);
            }
            SessionUpdate::Plan(plan) => {
                events.push(TaskEvent::PlanUpdated {
                    entries: map_plan_entries(&plan.entries),
                });
            }
            SessionUpdate::PlanUpdate(plan_update) => {
                if plan_update.plan.get("type").and_then(Value::as_str) == Some("items")
                    && let Some(entries_val) = plan_update.plan.get("entries")
                    && let Ok(entries) =
                        serde_json::from_value::<Vec<AcpPlanEntry>>(entries_val.clone())
                {
                    events.push(TaskEvent::PlanUpdated {
                        entries: map_plan_entries(&entries),
                    });
                }
            }
            SessionUpdate::AvailableCommandsUpdate(update) => {
                let commands: Vec<SlashCommand> = update
                    .available_commands
                    .into_iter()
                    .map(|cmd| SlashCommand {
                        name: cmd.name,
                        description: cmd.description,
                        input_hint: cmd.input_hint.or_else(|| cmd.input.and_then(|i| i.hint)),
                    })
                    .collect();
                if self.last_commands.as_ref() != Some(&commands) {
                    self.last_commands = Some(commands.clone());
                    events.push(TaskEvent::CommandsAvailable { commands });
                }
            }
            SessionUpdate::CurrentModeUpdate(update) => {
                if self.last_mode.as_deref() != Some(update.current_mode_id.as_str()) {
                    self.last_mode = Some(update.current_mode_id.clone());
                    events.push(TaskEvent::ModeChanged {
                        mode: update.current_mode_id,
                    });
                }
            }
            SessionUpdate::ConfigOptionUpdate(update) => {
                if let Some(model) = extract_config_value(&update.config_options, "model")
                    && self.last_model.as_deref() != Some(model.as_str())
                {
                    self.last_model = Some(model.clone());
                    events.push(TaskEvent::ModelChanged { model });
                }
                if let Some(mode) = extract_config_value(&update.config_options, "mode")
                    && self.last_mode.as_deref() != Some(mode.as_str())
                {
                    self.last_mode = Some(mode.clone());
                    events.push(TaskEvent::ModeChanged { mode });
                }
            }
            SessionUpdate::SessionInfoUpdate(info) => {
                if let Some(title) = info.title
                    && !title.trim().is_empty()
                    && self.last_title.as_deref() != Some(title.as_str())
                {
                    self.last_title = Some(title.clone());
                    events.push(TaskEvent::TitleSuggested { title });
                }
            }
            SessionUpdate::UsageUpdate(usage) => {
                let next = (usage.used, usage.size);
                let changed = self.last_context_usage != Some(next) || self.provisional_context;
                self.last_context_usage = Some(next);
                self.native_context_this_turn = true;
                self.provisional_context = false;
                if changed && usage.size > 0 {
                    events.push(TaskEvent::ContextUpdated {
                        used_tokens: usage.used,
                        context_window: usage.size,
                        instructions_tokens: None,
                        last_usage: None,
                    });
                }
            }
            SessionUpdate::Unknown { .. } => {
                // Forward-compatible: unknown future sessionUpdate variants do not error.
            }
        }
        events
    }

    /// Finalizes any in-progress streaming message or reasoning item at turn end.
    pub fn finish_turn(&mut self) -> Vec<TaskEvent> {
        let mut events = Vec::new();
        self.flush_streams(&mut events);
        events
    }

    fn flush_streams(&mut self, events: &mut Vec<TaskEvent>) {
        self.flush_reasoning(events);
        self.flush_message(events);
    }

    fn flush_reasoning(&mut self, events: &mut Vec<TaskEvent>) {
        if let Some(item_id) = self.active_reasoning_id.take() {
            events.push(TaskEvent::ReasoningDone {
                item_id,
                duration_ms: None,
            });
        }
    }

    fn flush_message(&mut self, events: &mut Vec<TaskEvent>) {
        if let Some(item_id) = self.active_message_id.take() {
            events.push(TaskEvent::MessageDone { item_id });
        }
    }

    fn map_tool_call(&mut self, tc: AcpToolCall, events: &mut Vec<TaskEvent>) {
        let kind = map_tool_kind(tc.kind.as_deref());
        let title = tc
            .title
            .clone()
            .filter(|t| !t.trim().is_empty())
            .or_else(|| tc.name.clone())
            .unwrap_or_else(|| tc.tool_call_id.clone());
        let input = tc.raw_input.or(tc.args);
        let locations = map_locations(&tc.locations, self.remote);
        let status = tc
            .status
            .as_deref()
            .and_then(parse_tool_status)
            .unwrap_or(ToolStatus::InProgress);

        self.tool_kinds
            .insert(tc.tool_call_id.clone(), kind.clone());
        self.tool_states
            .insert(tc.tool_call_id.clone(), status.clone());

        events.push(TaskEvent::ToolCallStarted {
            item_id: tc.tool_call_id.clone(),
            kind: kind.clone(),
            title,
            input,
            locations,
        });

        let (output, file_changes) = self.extract_tool_output_and_changes(
            &tc.tool_call_id,
            &kind,
            &tc.content,
            tc.raw_output.as_ref(),
        );

        // Real ACP agents (such as agy) emit `tool_call` already in `in_progress` and later
        // transition to `pending` right before `session/request_permission`. Emit the initial
        // status update when explicit non-pending status or output is already present.
        if status != ToolStatus::Pending || output.is_some() {
            events.push(TaskEvent::ToolCallUpdated {
                item_id: tc.tool_call_id,
                status,
                title: None,
                output,
                locations: None,
            });
        }
        events.extend(file_changes);
    }

    fn map_tool_call_update(&mut self, update: AcpToolCallUpdate, events: &mut Vec<TaskEvent>) {
        let kind = match update.kind.as_deref() {
            Some(raw_kind) => {
                let parsed = map_tool_kind(Some(raw_kind));
                self.tool_kinds
                    .insert(update.tool_call_id.clone(), parsed.clone());
                parsed
            }
            None => self
                .tool_kinds
                .get(&update.tool_call_id)
                .cloned()
                .unwrap_or(ToolKind::Other),
        };

        let status = match update.status.as_deref().and_then(parse_tool_status) {
            Some(next) => {
                self.tool_states
                    .insert(update.tool_call_id.clone(), next.clone());
                next
            }
            None => self
                .tool_states
                .get(&update.tool_call_id)
                .cloned()
                .unwrap_or(ToolStatus::InProgress),
        };

        let locations = update
            .locations
            .as_deref()
            .map(|locations| map_locations(locations, self.remote));
        let content_slice = update.content.as_deref().unwrap_or(&[]);
        let (output, file_changes) = self.extract_tool_output_and_changes(
            &update.tool_call_id,
            &kind,
            content_slice,
            update.raw_output.as_ref(),
        );

        events.push(TaskEvent::ToolCallUpdated {
            item_id: update.tool_call_id,
            status,
            title: update.title,
            output,
            locations,
        });
        events.extend(file_changes);
    }

    fn extract_tool_output_and_changes(
        &self,
        item_id: &str,
        kind: &ToolKind,
        content: &[AcpToolCallContent],
        raw_output: Option<&Value>,
    ) -> (Option<ToolOutput>, Vec<TaskEvent>) {
        let mut first_diff_output: Option<ToolOutput> = None;
        let mut file_changes = Vec::new();
        let mut text_parts = Vec::new();

        for item in content {
            match item {
                AcpToolCallContent::Diff {
                    path,
                    old_text,
                    new_text,
                } => {
                    let normalized = normalize_acp_path_for(path, self.remote);
                    let rel_path =
                        workspace_relative_path_for(path, &self.workspace_cwd, self.remote);
                    let header_path = rel_path.as_deref().unwrap_or(&normalized);
                    let unified_diff =
                        generate_unified_diff(header_path, old_text.as_deref(), new_text);

                    if first_diff_output.is_none() {
                        first_diff_output = Some(ToolOutput::Diff {
                            path: normalized.clone(),
                            unified_diff: unified_diff.clone(),
                        });
                    }

                    // Filter writes outside the task workspace (e.g. agent Artifact directories).
                    if let Some(workspace_rel) = rel_path {
                        let change = if old_text.is_none() {
                            FileChangeKind::Added
                        } else {
                            FileChangeKind::Modified
                        };
                        file_changes.push(TaskEvent::FileChanged {
                            item_id: item_id.to_string(),
                            path: workspace_rel,
                            change,
                            unified_diff: Some(unified_diff),
                        });
                    }
                }
                AcpToolCallContent::Content { content } => {
                    if let Some(text) = content.as_text() {
                        text_parts.push(text.to_string());
                    }
                }
                AcpToolCallContent::Terminal { .. } | AcpToolCallContent::Other => {}
            }
        }

        if let Some(diff_out) = first_diff_output {
            return (Some(diff_out), file_changes);
        }

        // For command execution tools, prefer structured Terminal output with exit code.
        if let Some(raw) = raw_output
            && let Some(obj) = raw.as_object()
            && let Some(output) = obj.get("output").and_then(Value::as_str)
        {
            let exit_code = obj
                .get("exit_code")
                .or_else(|| obj.get("exitCode"))
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok());
            return (
                Some(ToolOutput::Terminal {
                    output: output.to_string(),
                    exit_code,
                }),
                file_changes,
            );
        }

        if !text_parts.is_empty() {
            let joined = text_parts.join("\n");
            let output = if *kind == ToolKind::Execute {
                ToolOutput::Terminal {
                    output: joined,
                    exit_code: None,
                }
            } else {
                ToolOutput::Text { text: joined }
            };
            return (Some(output), file_changes);
        }

        if let Some(raw) = raw_output
            && let Some(text) = raw.as_str()
            && !text.is_empty()
        {
            let output = if *kind == ToolKind::Execute {
                ToolOutput::Terminal {
                    output: text.to_string(),
                    exit_code: None,
                }
            } else {
                ToolOutput::Text {
                    text: text.to_string(),
                }
            };
            return (Some(output), file_changes);
        }

        (None, file_changes)
    }
}

/// Builds a [`TaskEvent::SessionStarted`] event from an ACP `session/new` / restore response.
pub fn build_session_started_event(
    provider_session_id: String,
    setup: &SessionSetupResult,
    override_models: Option<Vec<ModelInfo>>,
    effective_model: Option<String>,
    effective_mode: Option<String>,
) -> TaskEvent {
    let models = override_models.unwrap_or_else(|| extract_models_from_setup(setup));
    let modes = extract_modes_from_setup(setup);
    let current_model = effective_model
        .or_else(|| extract_config_value(&setup.config_options, "model"))
        .or_else(|| {
            setup
                .models
                .as_ref()
                .and_then(|m| m.current_model_id.clone())
        });
    let current_mode = effective_mode
        .or_else(|| extract_config_value(&setup.config_options, "mode"))
        .or_else(|| setup.modes.as_ref().and_then(|m| m.current_mode_id.clone()));

    TaskEvent::SessionStarted {
        provider_session_id,
        models,
        modes,
        current_model,
        current_mode,
    }
}

/// Extracts [`ModelInfo`] entries from `session/new` `configOptions` or legacy `models`.
pub fn extract_models_from_setup(setup: &SessionSetupResult) -> Vec<ModelInfo> {
    if let Some(model_opt) = setup
        .config_options
        .iter()
        .find(|opt| opt.effective_category() == "model")
    {
        let current = model_opt.current_value_str();
        let efforts = setup
            .config_options
            .iter()
            .find(|opt| opt.effective_category() == "thought_level")
            .map(|opt| {
                opt.flat_options()
                    .into_iter()
                    .filter_map(|choice| parse_effort(&choice.value))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        return model_opt
            .flat_options()
            .into_iter()
            .map(|choice| ModelInfo {
                id: choice.value.clone(),
                display_name: if choice.name.is_empty() {
                    choice.value.clone()
                } else {
                    choice.name.clone()
                },
                efforts: efforts.clone(),
                is_default: current == Some(choice.value.as_str()),
            })
            .collect();
    }

    if let Some(models) = &setup.models {
        let current = models.current_model_id.as_deref();
        return models
            .available_models
            .iter()
            .map(|m| ModelInfo {
                id: m.model_id.clone(),
                display_name: if m.name.is_empty() {
                    m.model_id.clone()
                } else {
                    m.name.clone()
                },
                efforts: Vec::new(),
                is_default: current == Some(m.model_id.as_str()),
            })
            .collect();
    }

    Vec::new()
}

/// Extracts [`ModeInfo`] entries from `session/new` `modes` or `configOptions`.
pub fn extract_modes_from_setup(setup: &SessionSetupResult) -> Vec<ModeInfo> {
    if let Some(modes) = &setup.modes
        && !modes.available_modes.is_empty()
    {
        return modes
            .available_modes
            .iter()
            .map(|m| ModeInfo {
                id: m.id.clone(),
                display_name: if m.name.is_empty() {
                    m.id.clone()
                } else {
                    m.name.clone()
                },
                description: m.description.clone(),
            })
            .collect();
    }

    if let Some(mode_opt) = setup
        .config_options
        .iter()
        .find(|opt| opt.effective_category() == "mode")
    {
        return mode_opt
            .flat_options()
            .into_iter()
            .map(|choice| ModeInfo {
                id: choice.value.clone(),
                display_name: if choice.name.is_empty() {
                    choice.value.clone()
                } else {
                    choice.name.clone()
                },
                description: choice.description.clone(),
            })
            .collect();
    }

    Vec::new()
}

/// Maps an inbound `session/request_permission` payload into [`TaskEvent::PermissionRequested`].
pub fn map_permission_request(request_id: String, params: &RequestPermissionParams) -> TaskEvent {
    let item_id = params.tool_call.as_ref().map(|tc| tc.tool_call_id.clone());
    let title = params
        .tool_call
        .as_ref()
        .and_then(|tc| tc.title.clone().filter(|t| !t.trim().is_empty()))
        .or_else(|| params.tool_call.as_ref().and_then(|tc| tc.name.clone()))
        .unwrap_or_else(|| "Permission requested".to_string());

    let detail = params.tool_call.as_ref().and_then(|tc| {
        if let Some(raw) = tc.raw_input.as_ref().or(tc.args.as_ref()) {
            serde_json::to_string_pretty(raw).ok()
        } else {
            None
        }
    });

    let options = params
        .options
        .iter()
        .map(|opt| PermissionOption {
            id: opt.option_id.clone(),
            label: opt.name.clone(),
            kind: map_permission_kind(&opt.kind),
        })
        .collect();

    TaskEvent::PermissionRequested {
        request_id,
        item_id,
        title,
        detail,
        options,
    }
}

/// Maps an ACP `session/prompt` response into [`TaskEvent::TurnCompleted`].
pub fn map_prompt_result(turn_id: String, result: &PromptResult, duration_ms: u64) -> TaskEvent {
    TaskEvent::TurnCompleted {
        turn_id,
        stop_reason: map_stop_reason(result.stop_reason.as_deref()),
        usage: result.usage.as_ref().map(map_turn_usage),
        duration_ms,
    }
}

/// Maps ACP `PromptResult.usage` into Braid [`TokenUsage`].
///
/// Normalizes `TokenUsage.input` to represent **total input tokens (including cached)**
/// across vendors. Real `agy` captures report `inputTokens` as uncached input only
/// (`inputTokens + cachedReadTokens + outputTokens == totalTokens`), whereas other ACP
/// agents may already include cached tokens in `inputTokens`.
pub fn map_turn_usage(usage: &AcpTurnUsage) -> TokenUsage {
    let input = match usage.cached_read_tokens {
        Some(cached) if cached > 0 => {
            let combined = usage
                .input_tokens
                .saturating_add(cached)
                .saturating_add(usage.output_tokens);
            let non_inclusive = match usage.total_tokens {
                Some(total) => combined <= total,
                None => cached > usage.input_tokens,
            };
            if non_inclusive {
                usage.input_tokens.saturating_add(cached)
            } else {
                usage.input_tokens
            }
        }
        _ => usage.input_tokens,
    };
    TokenUsage {
        input,
        output: usage.output_tokens,
        cached: usage.cached_read_tokens,
        reasoning: usage.thought_tokens,
    }
}

/// Maps ACP stop reason strings to Braid [`StopReason`].
pub fn map_stop_reason(raw: Option<&str>) -> StopReason {
    match raw {
        Some("end_turn") => StopReason::EndTurn,
        Some("cancelled") => StopReason::Cancelled,
        Some("max_tokens") => StopReason::MaxTokens,
        Some("refusal") => StopReason::Refusal,
        Some("max_turn_requests" | "error") | None => StopReason::Error,
        Some(_) => StopReason::EndTurn,
    }
}

/// Generates a standard unified diff from optional old text and new text.
pub fn generate_unified_diff(path: &str, old_text: Option<&str>, new_text: &str) -> String {
    let old = old_text.unwrap_or("");
    let old_header = if old_text.is_none() {
        "/dev/null".to_string()
    } else {
        format!("a/{path}")
    };
    let new_header = format!("b/{path}");
    TextDiff::from_lines(old, new_text)
        .unified_diff()
        .context_radius(3)
        .header(&old_header, &new_header)
        .to_string()
}

fn extract_config_value(options: &[SessionConfigOption], category: &str) -> Option<String> {
    options
        .iter()
        .find(|opt| opt.effective_category() == category)
        .and_then(|opt| opt.current_value_str().map(ToString::to_string))
}

fn map_locations(locations: &[AcpToolCallLocation], remote: bool) -> Vec<FileLocation> {
    locations
        .iter()
        .map(|loc| FileLocation {
            path: normalize_acp_path_for(&loc.path, remote),
            line: loc.line,
        })
        .collect()
}

fn map_tool_kind(kind: Option<&str>) -> ToolKind {
    match kind {
        Some("read") => ToolKind::Read,
        Some("edit") => ToolKind::Edit,
        Some("delete") => ToolKind::Delete,
        Some("move") => ToolKind::Move,
        Some("search") => ToolKind::Search,
        Some("execute") => ToolKind::Execute,
        Some("fetch") => ToolKind::Fetch,
        Some("think") => ToolKind::Think,
        Some("mcp") => ToolKind::Mcp,
        _ => ToolKind::Other,
    }
}

fn parse_tool_status(status: &str) -> Option<ToolStatus> {
    match status {
        "pending" => Some(ToolStatus::Pending),
        "in_progress" => Some(ToolStatus::InProgress),
        "completed" => Some(ToolStatus::Completed),
        "failed" => Some(ToolStatus::Failed),
        _ => None,
    }
}

fn map_plan_entries(entries: &[AcpPlanEntry]) -> Vec<PlanEntry> {
    entries
        .iter()
        .map(|e| PlanEntry {
            content: e.content.clone(),
            status: match e.status.as_str() {
                "in_progress" => PlanStatus::InProgress,
                "completed" => PlanStatus::Completed,
                _ => PlanStatus::Pending,
            },
            priority: e.priority.clone(),
        })
        .collect()
}

fn map_permission_kind(kind: &str) -> PermissionKind {
    match kind {
        "allow_once" => PermissionKind::AllowOnce,
        "allow_always" => PermissionKind::AllowAlways,
        "reject_always" => PermissionKind::RejectAlways,
        _ => PermissionKind::RejectOnce,
    }
}

fn parse_effort(value: &str) -> Option<braid_protocol::Effort> {
    match value {
        "low" => Some(braid_protocol::Effort::Low),
        "medium" => Some(braid_protocol::Effort::Medium),
        "high" => Some(braid_protocol::Effort::High),
        "xhigh" => Some(braid_protocol::Effort::XHigh),
        "max" => Some(braid_protocol::Effort::Max),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_every_session_update_variant_and_deduplicates_commands() {
        let mut mapper = AcpMapper::new(r"C:\work\demo");

        // 1. agent_thought_chunk -> ReasoningDelta
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": {"type": "text", "text": "thinking..."}
            }))
            .unwrap();
        assert!(
            matches!(evs.as_slice(), [TaskEvent::ReasoningDelta { text, .. }] if text == "thinking...")
        );

        // 2. agent_message_chunk closes reasoning and emits MessageDelta
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "hello"}
            }))
            .unwrap();
        assert!(matches!(
            evs.as_slice(),
            [TaskEvent::ReasoningDone { .. }, TaskEvent::MessageDelta { text, .. }] if text == "hello"
        ));

        // 3. user_message_chunk ignored
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "user_message_chunk",
                "content": {"type": "text", "text": "replayed user text"}
            }))
            .unwrap();
        assert!(evs.is_empty());

        // 4. tool_call starts in_progress, then transitions to pending before approval
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_1",
                "name": "run_command",
                "args": {"CommandLine": "echo hi"},
                "status": "in_progress",
                "kind": "execute",
                "title": "echo hi",
                "locations": [{"path": "/C:/work/demo/src/a.rs", "line": 10}]
            }))
            .unwrap();
        assert!(matches!(
            evs.as_slice(),
            [
                TaskEvent::MessageDone { .. },
                TaskEvent::ToolCallStarted { item_id, kind: ToolKind::Execute, locations, .. },
                TaskEvent::ToolCallUpdated { status: ToolStatus::InProgress, .. }
            ] if item_id == "call_1" && locations[0].path == r"C:\work\demo\src\a.rs" && locations[0].line == Some(10)
        ));

        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_1",
                "status": "pending",
                "kind": "execute"
            }))
            .unwrap();
        assert!(matches!(
            evs.as_slice(),
            [TaskEvent::ToolCallUpdated {
                status: ToolStatus::Pending,
                ..
            }]
        ));

        // 5. tool_call_update with in-workspace diff vs external artifact diff
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_edit",
                "status": "completed",
                "kind": "edit",
                "content": [
                    {
                        "type": "diff",
                        "path": "/C:/work/demo/src/new.rs",
                        "newText": "fn main() {}\n"
                    },
                    {
                        "type": "diff",
                        "path": "/C:/Users/me/.gemini/brain/plan.md",
                        "newText": "# plan\n"
                    }
                ]
            }))
            .unwrap();
        assert_eq!(evs.len(), 2);
        assert!(matches!(
            &evs[0],
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Diff { unified_diff, .. }),
                ..
            } if unified_diff.contains("+fn main() {}")
        ));
        assert!(matches!(
            &evs[1],
            TaskEvent::FileChanged {
                path,
                change: FileChangeKind::Added,
                unified_diff: Some(diff),
                ..
            } if path == "src/new.rs" && diff.contains("+fn main() {}")
        ));

        // 6. plan
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "plan",
                "entries": [
                    {"content": "Step 1", "status": "completed", "priority": "high"},
                    {"content": "Step 2", "status": "in_progress"}
                ]
            }))
            .unwrap();
        assert!(matches!(
            evs.as_slice(),
            [TaskEvent::PlanUpdated { entries }] if entries.len() == 2 && entries[0].status == PlanStatus::Completed && entries[1].status == PlanStatus::InProgress
        ));

        // 7. available_commands_update deduplicated on identical payload
        let cmds_payload = json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{"name": "plan", "description": "Plan carefully"}]
        });
        assert_eq!(mapper.map_update_value(&cmds_payload).unwrap().len(), 1);
        assert!(mapper.map_update_value(&cmds_payload).unwrap().is_empty());

        // 8. current_mode_update + matching config_option_update emits ModeChanged once & ModelChanged once
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "current_mode_update",
                "currentModeId": "accept-edits"
            }))
            .unwrap();
        assert_eq!(
            evs,
            vec![TaskEvent::ModeChanged {
                mode: "accept-edits".into()
            }]
        );
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "config_option_update",
                "configOptions": [
                    {"id": "model", "category": "model", "currentValue": "gemini-4-hydrogen", "options": []},
                    {"id": "mode", "category": "mode", "currentValue": "accept-edits", "options": []}
                ]
            }))
            .unwrap();
        assert_eq!(
            evs,
            vec![TaskEvent::ModelChanged {
                model: "gemini-4-hydrogen".into()
            }]
        );

        // 9. session_info_update -> TitleSuggested
        let evs = mapper
            .map_update_value(&json!({
                "sessionUpdate": "session_info_update",
                "title": "Fix build"
            }))
            .unwrap();
        assert_eq!(
            evs,
            vec![TaskEvent::TitleSuggested {
                title: "Fix build".into()
            }]
        );

        // 10. usage_update -> ContextUpdated (deduplicated) & unknown future variant recognized without error
        let evs = mapper
            .map_update_value(&json!({"sessionUpdate": "usage_update", "used": 100, "size": 1000}))
            .unwrap();
        assert_eq!(
            evs,
            vec![TaskEvent::ContextUpdated {
                used_tokens: 100,
                context_window: 1000,
                instructions_tokens: None,
                last_usage: None,
            }]
        );
        assert!(
            mapper
                .map_update_value(
                    &json!({"sessionUpdate": "usage_update", "used": 100, "size": 1000})
                )
                .unwrap()
                .is_empty(),
            "consecutive identical usage_update should be deduplicated"
        );
        assert_eq!(mapper.last_context_usage(), Some((100, 1000)));
        assert!(
            mapper
                .map_update_value(&json!({"sessionUpdate": "future_vendor_update", "foo": 1}))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn calibrates_turn_usage_input_for_non_inclusive_and_inclusive_agents() {
        // Real agy capture (`agy-file-edit`): inputTokens is uncached input only.
        let agy_usage = AcpTurnUsage {
            input_tokens: 14504,
            output_tokens: 302,
            cached_read_tokens: Some(16167),
            cached_write_tokens: Some(0),
            thought_tokens: Some(91),
            total_tokens: Some(30973),
        };
        assert_eq!(
            map_turn_usage(&agy_usage),
            TokenUsage {
                input: 30671,
                output: 302,
                cached: Some(16167),
                reasoning: Some(91),
            }
        );

        // Inclusive agent (inputTokens already includes cachedReadTokens).
        let inclusive = AcpTurnUsage {
            input_tokens: 120,
            output_tokens: 60,
            cached_read_tokens: Some(20),
            cached_write_tokens: None,
            thought_tokens: Some(12),
            total_tokens: Some(180),
        };
        assert_eq!(
            map_turn_usage(&inclusive),
            TokenUsage {
                input: 120,
                output: 60,
                cached: Some(20),
                reasoning: Some(12),
            }
        );

        // Missing total_tokens: calibrate when cached > input, preserve otherwise.
        let missing_total_non_inc = AcpTurnUsage {
            input_tokens: 4000,
            output_tokens: 200,
            cached_read_tokens: Some(12000),
            cached_write_tokens: None,
            thought_tokens: None,
            total_tokens: None,
        };
        assert_eq!(map_turn_usage(&missing_total_non_inc).input, 16000);

        let missing_total_inc = AcpTurnUsage {
            input_tokens: 12000,
            output_tokens: 200,
            cached_read_tokens: Some(4000),
            cached_write_tokens: None,
            thought_tokens: None,
            total_tokens: None,
        };
        assert_eq!(map_turn_usage(&missing_total_inc).input, 12000);
    }
}
