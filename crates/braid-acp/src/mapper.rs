//! Pure, stateful mapper from ACP v1 protocol payloads to Braid [`TaskEvent`]s.
//!
//! Keeps all translation logic free of I/O so it can be exhaustively unit-tested
//! and replayed directly against recorded JSONL traces (`fixtures/raw/spike-agy-*.jsonl`).

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use braid_protocol::{
    FileChangeKind, FileLocation, ModeInfo, ModelInfo, PermissionKind, PermissionOption, PlanEntry,
    PlanStatus, QuestionAnswer, QuestionItem, QuestionOption, QuestionReplyMode, SlashCommand,
    StopReason, TaskEvent, TokenUsage, ToolKind, ToolOutput, ToolStatus,
};
use serde_json::{Map, Value, json};
use similar::TextDiff;
use ulid::Ulid;

use crate::path::{normalize_acp_path_for, workspace_relative_path_for};
use crate::types::{
    AcpPlanEntry, AcpToolCall, AcpToolCallContent, AcpToolCallLocation, AcpToolCallUpdate,
    AcpTurnUsage, ElicitationCreateParams, PromptResult, RequestPermissionParams,
    SessionConfigOption, SessionSetupResult, SessionUpdate,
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
        let input = tc.raw_input.or(tc.args);
        let kind = classify_acp_tool_kind(
            tc.kind.as_deref(),
            tc.name.as_deref(),
            tc.title.as_deref(),
            input.as_ref(),
        );
        let raw_title = tc
            .title
            .clone()
            .filter(|t| !t.trim().is_empty())
            .or_else(|| tc.name.clone())
            .unwrap_or_else(|| tc.tool_call_id.clone());
        let title = if kind == ToolKind::Subagent {
            format_acp_subagent_title(&raw_title, tc.name.as_deref(), input.as_ref())
        } else {
            raw_title
        };
        let parent_item_id =
            extract_acp_parent_item_id(tc.parent_tool_call_id.as_deref(), tc.meta.as_ref());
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
            parent_item_id,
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
        let existing_kind = self.tool_kinds.get(&update.tool_call_id).cloned();
        let kind = if existing_kind == Some(ToolKind::Subagent) {
            ToolKind::Subagent
        } else {
            let inferred = classify_acp_tool_kind(
                update.kind.as_deref(),
                update.name.as_deref(),
                update.title.as_deref(),
                update.raw_input.as_ref().or(update.args.as_ref()),
            );
            if inferred == ToolKind::Subagent {
                self.tool_kinds
                    .insert(update.tool_call_id.clone(), ToolKind::Subagent);
                ToolKind::Subagent
            } else if let Some(raw_kind) = update.kind.as_deref() {
                let parsed = map_tool_kind(Some(raw_kind));
                self.tool_kinds
                    .insert(update.tool_call_id.clone(), parsed.clone());
                parsed
            } else {
                existing_kind.unwrap_or(ToolKind::Other)
            }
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

        if *kind == ToolKind::Subagent
            && let Some(raw) = raw_output
            && let Some(obj) = raw.as_object()
        {
            for key in ["result", "summary", "response", "message", "text"] {
                if let Some(text) = obj
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return (
                        Some(ToolOutput::Text {
                            text: text.to_string(),
                        }),
                        file_changes,
                    );
                }
            }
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

/// Wire value encoding strategy for one field of an ACP `elicitation/create` form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ElicitationFieldKind {
    SingleSelect,
    MultiSelect,
    Boolean,
    Integer,
    Number,
    Text,
}

/// Metadata preserved per mapped [`QuestionItem`] so `respond_question` can
/// reconstruct the exact `content` map expected by the ACP agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElicitationFieldMeta {
    /// Primary property key in `requestedSchema.properties` (also [`QuestionItem::id`]).
    pub key: String,
    /// Optional companion custom-input property key (e.g. OpenCode `<key>_custom`, Antigravity `<key>_other`).
    pub custom_key: Option<String>,
    /// Wire value encoding kind.
    pub kind: ElicitationFieldKind,
}

/// Deferred metadata stored for one pending `elicitation/create` request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElicitationMeta {
    pub fields: Vec<ElicitationFieldMeta>,
}

/// Maps an inbound ACP `elicitation/create` request into [`TaskEvent::QuestionRequested`]
/// (`QuestionReplyMode::BlockingRpc`) plus [`ElicitationMeta`] for response reconstruction.
///
/// Returns `None` when `mode` is non-form (e.g. `"url"`) or `requestedSchema` yields no
/// valid question fields, signaling the caller to reply `{ "action": "decline" }`.
pub fn map_elicitation_request(
    request_id: String,
    params: &ElicitationCreateParams,
) -> Option<(TaskEvent, ElicitationMeta)> {
    match params.mode.as_deref().map(str::trim) {
        None | Some("") | Some("form") => {}
        Some(_) => return None,
    }

    let properties = params
        .requested_schema
        .as_ref()?
        .get("properties")?
        .as_object()?;
    if properties.is_empty() {
        return None;
    }

    // Identify companion free-text properties attached to choice fields:
    // OpenCode uses `<key>_custom`, while Antigravity (`agy`) uses `<key>_other`.
    const COMPANION_CUSTOM_SUFFIXES: &[&str] = &["_custom", "_other"];
    let mut custom_key_by_base: HashMap<String, String> = HashMap::new();
    let mut consumed_custom_keys: HashSet<String> = HashSet::new();
    for (key, prop) in properties {
        if is_choice_schema(prop) {
            for suffix in COMPANION_CUSTOM_SUFFIXES {
                let candidate = format!("{key}{suffix}");
                if let Some(custom_prop) = properties.get(&candidate)
                    && is_plain_string_schema(custom_prop)
                {
                    custom_key_by_base.insert(key.clone(), candidate.clone());
                    consumed_custom_keys.insert(candidate);
                    break;
                }
            }
        }
    }

    let mut ordered_keys: Vec<&String> = properties
        .keys()
        .filter(|k| !consumed_custom_keys.contains(*k))
        .collect();
    ordered_keys.sort_by(|a, b| natural_key_cmp(a, b));

    let mut questions = Vec::new();
    let mut fields = Vec::new();

    for key in ordered_keys {
        let prop = &properties[key];
        let custom_key = custom_key_by_base.get(key).cloned();
        if let Some((item, field_meta)) = map_schema_property(key, prop, custom_key) {
            questions.push(item);
            fields.push(field_meta);
        }
    }

    if questions.is_empty() {
        return None;
    }

    let item_id = params
        .tool_call_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let title = params
        .message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let event = TaskEvent::QuestionRequested {
        request_id,
        item_id,
        title,
        mode: QuestionReplyMode::BlockingRpc,
        questions,
    };
    Some((event, ElicitationMeta { fields }))
}

/// Builds the JSON-RPC `result` object for an ACP `elicitation/create` response.
pub fn build_elicitation_response(
    meta: &ElicitationMeta,
    answers: &[QuestionAnswer],
    dismissed: bool,
) -> Value {
    if dismissed {
        return json!({ "action": "cancel" });
    }

    let mut content = Map::new();
    for field in &meta.fields {
        let answer = answers
            .iter()
            .find(|a| a.question_id == field.key)
            .or_else(|| {
                if meta.fields.len() == 1 && answers.len() == 1 {
                    answers.first()
                } else {
                    None
                }
            });
        let Some(ans) = answer else {
            continue;
        };

        let custom = ans
            .custom_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        match field.kind {
            ElicitationFieldKind::SingleSelect => {
                if let Some(custom_text) = custom {
                    if let Some(custom_key) = &field.custom_key {
                        content.insert(custom_key.clone(), Value::String(custom_text.to_string()));
                    } else {
                        content.insert(field.key.clone(), Value::String(custom_text.to_string()));
                    }
                } else if let Some(selected) = ans
                    .selected_option_ids
                    .first()
                    .or_else(|| ans.selected_labels.first())
                {
                    content.insert(field.key.clone(), Value::String(selected.clone()));
                }
            }
            ElicitationFieldKind::MultiSelect => {
                let mut values: Vec<Value> = if !ans.selected_option_ids.is_empty() {
                    ans.selected_option_ids
                        .iter()
                        .map(|id| Value::String(id.clone()))
                        .collect()
                } else {
                    ans.selected_labels
                        .iter()
                        .map(|label| Value::String(label.clone()))
                        .collect()
                };

                if values.is_empty() && custom.is_none() {
                    continue;
                }

                if let Some(custom_text) = custom {
                    if let Some(custom_key) = &field.custom_key {
                        if !values.is_empty() {
                            content.insert(field.key.clone(), Value::Array(values));
                        }
                        content.insert(custom_key.clone(), Value::String(custom_text.to_string()));
                    } else {
                        values.push(Value::String(custom_text.to_string()));
                        content.insert(field.key.clone(), Value::Array(values));
                    }
                } else {
                    content.insert(field.key.clone(), Value::Array(values));
                }
            }
            ElicitationFieldKind::Boolean => {
                let raw = ans
                    .selected_option_ids
                    .first()
                    .map(String::as_str)
                    .or_else(|| ans.selected_labels.first().map(String::as_str))
                    .or(custom);
                if let Some(val) = raw.and_then(parse_bool_answer) {
                    content.insert(field.key.clone(), Value::Bool(val));
                }
            }
            ElicitationFieldKind::Integer => {
                if let Some(raw) = custom
                    .or_else(|| ans.selected_option_ids.first().map(String::as_str))
                    .or_else(|| ans.selected_labels.first().map(String::as_str))
                {
                    let val = raw
                        .parse::<i64>()
                        .map(|n| Value::Number(n.into()))
                        .unwrap_or_else(|_| Value::String(raw.to_string()));
                    content.insert(field.key.clone(), val);
                }
            }
            ElicitationFieldKind::Number => {
                if let Some(raw) = custom
                    .or_else(|| ans.selected_option_ids.first().map(String::as_str))
                    .or_else(|| ans.selected_labels.first().map(String::as_str))
                {
                    let val = raw
                        .parse::<i64>()
                        .map(|n| Value::Number(n.into()))
                        .or_else(|_| {
                            raw.parse::<f64>()
                                .ok()
                                .and_then(serde_json::Number::from_f64)
                                .map(Value::Number)
                                .ok_or(())
                        })
                        .unwrap_or_else(|_| Value::String(raw.to_string()));
                    content.insert(field.key.clone(), val);
                }
            }
            ElicitationFieldKind::Text => {
                if let Some(raw) = custom
                    .or_else(|| ans.selected_option_ids.first().map(String::as_str))
                    .or_else(|| ans.selected_labels.first().map(String::as_str))
                {
                    content.insert(field.key.clone(), Value::String(raw.to_string()));
                }
            }
        }
    }

    json!({
        "action": "accept",
        "content": Value::Object(content),
    })
}

/// Fallback mapper for custom and preset ACP agents that initiate questionnaires via
/// a `tool_call` update (`ask_question` / `AskUserQuestion` / `ask_user_question` /
/// `question` in `name`, `title`, or `_meta`) carrying `rawInput.questions` or
/// `args.questions` instead of standard `elicitation/create`.
///
/// Only maps `sessionUpdate == "tool_call"` frames to prevent duplicate events on
/// subsequent `tool_call_update` frames.
pub fn map_ask_question_tool_call(update: &Value) -> Vec<TaskEvent> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call") {
        return Vec::new();
    }
    let matches_tool = [
        update.get("name"),
        update.get("title"),
        update.pointer("/_meta/toolName"),
        update.pointer("/_meta/name"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .any(is_ask_question_tool_name);
    if !matches_tool {
        return Vec::new();
    }

    let Some(raw_questions) = update
        .pointer("/rawInput/questions")
        .or_else(|| update.pointer("/args/questions"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    let questions: Vec<QuestionItem> = raw_questions
        .iter()
        .enumerate()
        .filter_map(|(q_idx, q)| {
            let prompt = q
                .get("question")
                .or_else(|| q.get("prompt"))
                .and_then(Value::as_str)?
                .trim();
            if prompt.is_empty() {
                return None;
            }
            let id = q
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("q{}", q_idx + 1));
            let header = q
                .get("header")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let multi_select = q
                .get("is_multi_select")
                .or_else(|| q.get("multiSelect"))
                .or_else(|| q.get("multi_select"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let allow_other = q
                .get("allow_other")
                .or_else(|| q.get("allowOther"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let is_secret = q
                .get("is_secret")
                .or_else(|| q.get("isSecret"))
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let options = q
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .enumerate()
                        .filter_map(|(o_idx, opt)| parse_ask_question_option(o_idx, opt))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();

            Some(QuestionItem {
                id,
                header,
                prompt: prompt.to_string(),
                options,
                multi_select,
                allow_other,
                is_secret,
            })
        })
        .collect();

    if questions.is_empty() {
        return Vec::new();
    }

    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ask_question")
        .to_string();

    let title = update
        .pointer("/rawInput/title")
        .or_else(|| update.pointer("/args/title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    vec![TaskEvent::QuestionRequested {
        request_id: tool_call_id.clone(),
        item_id: Some(tool_call_id),
        title,
        mode: QuestionReplyMode::PromptReply,
        questions,
    }]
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
        Some("subagent") => ToolKind::Subagent,
        _ => ToolKind::Other,
    }
}

fn normalize_acp_tool_token(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    let stripped = trimmed.strip_prefix("run ").unwrap_or(&trimmed).trim();
    stripped
        .split([':', '(', ' ', '/'])
        .next()
        .unwrap_or(stripped)
        .to_string()
}

fn classify_acp_tool_kind(
    raw_kind: Option<&str>,
    name: Option<&str>,
    title: Option<&str>,
    input: Option<&Value>,
) -> ToolKind {
    let base = map_tool_kind(raw_kind);
    if base == ToolKind::Subagent {
        return ToolKind::Subagent;
    }

    let name_token = name.map(normalize_acp_tool_token);
    let title_token = title.map(normalize_acp_tool_token);
    let matches_explicit_subagent = |tok: &str| {
        matches!(
            tok,
            "invoke_subagent"
                | "define_subagent"
                | "manage_subagents"
                | "subagent"
                | "spawn_agent"
                | "spawn_subagent"
                | "run_subagent"
                | "delegate_task"
                | "run_workflow"
                | "swarm"
        )
    };
    if name_token.as_deref().is_some_and(matches_explicit_subagent)
        || title_token
            .as_deref()
            .is_some_and(matches_explicit_subagent)
    {
        return ToolKind::Subagent;
    }

    let is_generic_task_or_agent = |tok: &str| matches!(tok, "task" | "agent");
    let has_subagent_input = input.and_then(Value::as_object).is_some_and(|obj| {
        [
            "prompt",
            "Prompt",
            "subagent_type",
            "subagent_name",
            "TypeName",
            "Role",
            "description",
            "Description",
        ]
        .iter()
        .any(|k| obj.contains_key(*k))
    });
    if matches!(base, ToolKind::Other | ToolKind::Think)
        && (name_token.as_deref().is_some_and(is_generic_task_or_agent)
            || title_token.as_deref().is_some_and(is_generic_task_or_agent))
        && (has_subagent_input || name_token.as_deref().is_some_and(is_generic_task_or_agent))
    {
        return ToolKind::Subagent;
    }

    base
}

fn format_acp_subagent_title(raw_title: &str, name: Option<&str>, input: Option<&Value>) -> String {
    let token = normalize_acp_tool_token(raw_title);
    let is_generic = matches!(
        token.as_str(),
        "invoke_subagent"
            | "subagent"
            | "spawn_agent"
            | "spawn_subagent"
            | "run_subagent"
            | "delegate_task"
            | "task"
            | "agent"
            | "run_workflow"
            | "swarm"
    ) && !raw_title.contains(':');

    if !is_generic {
        return raw_title.to_string();
    }

    let Some(obj) = input.and_then(Value::as_object) else {
        return raw_title.to_string();
    };
    let role = [
        "Role",
        "role",
        "subagent_type",
        "subagent_name",
        "TypeName",
        "type",
        "agent",
    ]
    .into_iter()
    .find_map(|key| {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    });
    let summary = ["Description", "description", "title"]
        .into_iter()
        .find_map(|key| {
            obj.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            ["Prompt", "prompt", "brief"]
                .into_iter()
                .find_map(|key| obj.get(key).and_then(Value::as_str))
                .and_then(|p| p.lines().map(str::trim).find(|l| !l.is_empty()))
        });

    let clip = |text: &str, max_chars: usize| -> String {
        let mut out = String::new();
        for (idx, ch) in text.chars().enumerate() {
            if idx >= max_chars {
                out.push('…');
                break;
            }
            out.push(ch);
        }
        out
    };

    match (role, summary) {
        (Some(r), Some(s)) if !s.eq_ignore_ascii_case(r) => format!("{r}: {}", clip(s, 72)),
        (Some(r), _) => r.to_string(),
        (None, Some(s)) => clip(s, 80),
        (None, None) => name.unwrap_or(raw_title).to_string(),
    }
}

fn extract_acp_parent_item_id(direct: Option<&str>, meta: Option<&Value>) -> Option<String> {
    if let Some(id) = direct.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(id.to_string());
    }
    let obj = meta?.as_object()?;
    for key in [
        "parentToolCallId",
        "parent_tool_call_id",
        "parentToolUseId",
        "parent_tool_use_id",
    ] {
        if let Some(id) = obj
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(id.to_string());
        }
    }
    for ptr in ["/claudeCode/parentToolUseId", "/subagent/parentToolCallId"] {
        if let Some(id) = meta
            .and_then(|m| m.pointer(ptr))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(id.to_string());
        }
    }
    None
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

fn is_choice_schema(prop: &Value) -> bool {
    let Some(obj) = prop.as_object() else {
        return false;
    };
    let prop_type = obj.get("type").and_then(Value::as_str);
    match prop_type {
        Some("string") | None => {
            obj.get("oneOf")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
                || obj
                    .get("enum")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
        }
        Some("array") => obj
            .get("items")
            .and_then(Value::as_object)
            .is_some_and(|items| {
                items
                    .get("anyOf")
                    .or_else(|| items.get("oneOf"))
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
                    || items
                        .get("enum")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
            }),
        _ => false,
    }
}

fn is_plain_string_schema(prop: &Value) -> bool {
    let Some(obj) = prop.as_object() else {
        return false;
    };
    let is_str_type = matches!(
        obj.get("type").and_then(Value::as_str),
        Some("string") | None
    );
    let has_choices = obj.get("oneOf").is_some() || obj.get("enum").is_some();
    is_str_type && !has_choices
}

fn map_schema_property(
    key: &str,
    prop: &Value,
    custom_key: Option<String>,
) -> Option<(QuestionItem, ElicitationFieldMeta)> {
    let obj = prop.as_object()?;
    let prop_type = obj.get("type").and_then(Value::as_str);

    let title_str = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let desc_str = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let prompt = desc_str.or(title_str).unwrap_or(key).to_string();
    let header = title_str.filter(|&t| t != prompt).map(ToString::to_string);

    match prop_type {
        Some("array") => {
            let items = obj.get("items")?.as_object()?;
            let options = extract_schema_options(items, true);
            if options.is_empty() {
                return None;
            }
            let allow_other = custom_key.is_some();
            Some((
                QuestionItem {
                    id: key.to_string(),
                    header,
                    prompt,
                    options,
                    multi_select: true,
                    allow_other,
                    is_secret: false,
                },
                ElicitationFieldMeta {
                    key: key.to_string(),
                    custom_key,
                    kind: ElicitationFieldKind::MultiSelect,
                },
            ))
        }
        Some("boolean") => {
            let default_bool = obj.get("default").and_then(Value::as_bool);
            let options = vec![
                QuestionOption {
                    id: "true".into(),
                    label: "是".into(),
                    description: None,
                    recommended: default_bool == Some(true),
                },
                QuestionOption {
                    id: "false".into(),
                    label: "否".into(),
                    description: None,
                    recommended: default_bool == Some(false),
                },
            ];
            Some((
                QuestionItem {
                    id: key.to_string(),
                    header,
                    prompt,
                    options,
                    multi_select: false,
                    allow_other: false,
                    is_secret: false,
                },
                ElicitationFieldMeta {
                    key: key.to_string(),
                    custom_key: None,
                    kind: ElicitationFieldKind::Boolean,
                },
            ))
        }
        Some("integer") => Some((
            QuestionItem {
                id: key.to_string(),
                header,
                prompt,
                options: Vec::new(),
                multi_select: false,
                allow_other: true,
                is_secret: false,
            },
            ElicitationFieldMeta {
                key: key.to_string(),
                custom_key: None,
                kind: ElicitationFieldKind::Integer,
            },
        )),
        Some("number") => Some((
            QuestionItem {
                id: key.to_string(),
                header,
                prompt,
                options: Vec::new(),
                multi_select: false,
                allow_other: true,
                is_secret: false,
            },
            ElicitationFieldMeta {
                key: key.to_string(),
                custom_key: None,
                kind: ElicitationFieldKind::Number,
            },
        )),
        Some("string") | None => {
            let options = extract_schema_options(obj, false);
            if !options.is_empty() {
                let allow_other = custom_key.is_some();
                Some((
                    QuestionItem {
                        id: key.to_string(),
                        header,
                        prompt,
                        options,
                        multi_select: false,
                        allow_other,
                        is_secret: false,
                    },
                    ElicitationFieldMeta {
                        key: key.to_string(),
                        custom_key,
                        kind: ElicitationFieldKind::SingleSelect,
                    },
                ))
            } else {
                let format = obj.get("format").and_then(Value::as_str);
                let write_only = obj
                    .get("writeOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let is_secret =
                    write_only || looks_like_secret_field(key, title_str, desc_str, format);
                Some((
                    QuestionItem {
                        id: key.to_string(),
                        header,
                        prompt,
                        options: Vec::new(),
                        multi_select: false,
                        allow_other: true,
                        is_secret,
                    },
                    ElicitationFieldMeta {
                        key: key.to_string(),
                        custom_key: None,
                        kind: ElicitationFieldKind::Text,
                    },
                ))
            }
        }
        _ => None,
    }
}

fn extract_schema_options(obj: &Map<String, Value>, multi_items: bool) -> Vec<QuestionOption> {
    let variants = if multi_items {
        obj.get("anyOf")
            .or_else(|| obj.get("oneOf"))
            .and_then(Value::as_array)
    } else {
        obj.get("oneOf").and_then(Value::as_array)
    };

    if let Some(arr) = variants {
        let mut out = Vec::with_capacity(arr.len());
        for entry in arr {
            let Some(entry_obj) = entry.as_object() else {
                continue;
            };
            let Some(const_val) = entry_obj.get("const").and_then(json_scalar_to_string) else {
                continue;
            };
            if const_val.trim().is_empty() {
                continue;
            }
            let raw_label = entry_obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&const_val);
            let (label, recommended) = parse_recommended_label(raw_label);
            let description = entry_obj
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            out.push(QuestionOption {
                id: const_val,
                label,
                description,
                recommended,
            });
        }
        if !out.is_empty() {
            return out;
        }
    }

    if let Some(enum_arr) = obj.get("enum").and_then(Value::as_array) {
        let enum_names = obj.get("enumNames").and_then(Value::as_array);
        let mut out = Vec::with_capacity(enum_arr.len());
        for (idx, val) in enum_arr.iter().enumerate() {
            let Some(id) = json_scalar_to_string(val) else {
                continue;
            };
            if id.trim().is_empty() {
                continue;
            }
            let raw_label = enum_names
                .and_then(|names| names.get(idx))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id);
            let (label, recommended) = parse_recommended_label(raw_label);
            out.push(QuestionOption {
                id,
                label,
                description: None,
                recommended,
            });
        }
        return out;
    }

    Vec::new()
}

fn json_scalar_to_string(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn parse_bool_answer(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "y" | "是" => Some(true),
        "false" | "0" | "no" | "n" | "否" => Some(false),
        _ => None,
    }
}

fn looks_like_secret_field(
    key: &str,
    title: Option<&str>,
    description: Option<&str>,
    format: Option<&str>,
) -> bool {
    if format.is_some_and(|f| f.eq_ignore_ascii_case("password")) {
        return true;
    }

    let has_secret_keyword = |raw: &str| {
        let lower = raw.trim().to_ascii_lowercase();
        const SUBSTRINGS: &[&str] = &[
            "password",
            "passwd",
            "passphrase",
            "secret",
            "api_key",
            "apikey",
            "api-key",
            "api key",
            "access_token",
            "auth_token",
            "bearer_token",
            "private_key",
            "private key",
            "密码",
            "密钥",
            "口令",
            "令牌",
        ];
        if SUBSTRINGS.iter().any(|kw| lower.contains(kw)) {
            return true;
        }
        lower == "token"
            || lower.ends_with("_token")
            || lower.ends_with("-token")
            || lower.ends_with(" token")
    };

    has_secret_keyword(key)
        || title.is_some_and(has_secret_keyword)
        || description.is_some_and(has_secret_keyword)
}

fn natural_key_cmp(a: &str, b: &str) -> Ordering {
    let mut ai = a.as_bytes();
    let mut bi = b.as_bytes();

    while !ai.is_empty() && !bi.is_empty() {
        let a_digit = ai[0].is_ascii_digit();
        let b_digit = bi[0].is_ascii_digit();

        if a_digit && b_digit {
            let a_len = ai
                .iter()
                .position(|c| !c.is_ascii_digit())
                .unwrap_or(ai.len());
            let b_len = bi
                .iter()
                .position(|c| !c.is_ascii_digit())
                .unwrap_or(bi.len());
            let a_num = &ai[..a_len];
            let b_num = &bi[..b_len];
            let a_trim = trim_leading_zeros(a_num);
            let b_trim = trim_leading_zeros(b_num);
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim))
                .then_with(|| a_num.len().cmp(&b_num.len()));
            if ord != Ordering::Equal {
                return ord;
            }
            ai = &ai[a_len..];
            bi = &bi[b_len..];
        } else {
            let ord = ai[0].cmp(&bi[0]);
            if ord != Ordering::Equal {
                return ord;
            }
            ai = &ai[1..];
            bi = &bi[1..];
        }
    }

    ai.len().cmp(&bi.len())
}

fn trim_leading_zeros(digits: &[u8]) -> &[u8] {
    let first_non_zero = digits
        .iter()
        .position(|&b| b != b'0')
        .unwrap_or(digits.len());
    &digits[first_non_zero..]
}

fn is_ask_question_tool_name(raw: &str) -> bool {
    let normalized: String = raw
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    matches!(
        normalized.as_str(),
        "askquestion" | "askuserquestion" | "question"
    )
}

fn parse_ask_question_option(index: usize, raw: &Value) -> Option<QuestionOption> {
    if let Some(text) = raw.as_str() {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return None;
        }
        let (label, recommended) = parse_recommended_label(trimmed);
        return Some(QuestionOption {
            id: format!("opt_{}", index + 1),
            label,
            description: None,
            recommended,
        });
    }

    let obj = raw.as_object()?;
    let raw_label = obj
        .get("label")
        .or_else(|| obj.get("title"))
        .or_else(|| obj.get("value"))
        .and_then(Value::as_str)?
        .trim();
    if raw_label.is_empty() {
        return None;
    }
    let (label, label_recommended) = parse_recommended_label(raw_label);
    let recommended = obj
        .get("recommended")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || label_recommended;
    let id = obj
        .get("id")
        .or_else(|| obj.get("value"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("opt_{}", index + 1));
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Some(QuestionOption {
        id,
        label,
        description,
        recommended,
    })
}

fn parse_recommended_label(raw: &str) -> (String, bool) {
    let mut current = raw.trim();
    let mut recommended = false;

    loop {
        let before = current;
        if let Some(rest) = strip_ascii_prefix_ci(current, "(recommended)")
            .or_else(|| current.strip_prefix("（推荐）"))
            .or_else(|| current.strip_prefix("(推荐)"))
        {
            recommended = true;
            current = rest
                .trim_start_matches([' ', '\t', '-', ':', '：', '—'])
                .trim();
        }
        if let Some(rest) = strip_ascii_suffix_ci(current, "(recommended)")
            .or_else(|| current.strip_suffix("（推荐）"))
            .or_else(|| current.strip_suffix("(推荐)"))
        {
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

fn strip_ascii_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

fn strip_ascii_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() >= suffix.len()
        && bytes[bytes.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
    {
        Some(&s[..bytes.len() - suffix.len()])
    } else {
        None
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

    #[test]
    fn initialize_braid_default_advertises_elicitation_form() {
        let val = serde_json::to_value(crate::types::InitializeParams::braid_default()).unwrap();
        assert_eq!(val["clientCapabilities"]["elicitation"]["form"], json!({}));
        assert_eq!(val["clientCapabilities"]["terminal"], json!(false));
        assert_eq!(
            val["clientCapabilities"]["fs"]["readTextFile"],
            json!(false)
        );
        assert_eq!(
            val["clientCapabilities"]["fs"]["writeTextFile"],
            json!(false)
        );
    }

    #[test]
    fn maps_elicitation_schema_with_opencode_custom_merge_and_roundtrip_response() {
        let params: ElicitationCreateParams = serde_json::from_value(json!({
            "sessionId": "ses_1",
            "mode": "form",
            "toolCallId": "tc_q_1",
            "message": "请补充配置参数",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q0": {
                        "type": "string",
                        "title": "部署环境",
                        "description": "目标发布环境是？",
                        "oneOf": [
                            { "const": "staging", "title": "(Recommended) Staging", "description": "预发布验证" },
                            { "const": "prod", "title": "Production" }
                        ]
                    },
                    "q0_custom": {
                        "type": "string",
                        "title": "部署环境 (custom)"
                    },
                    "q1": {
                        "type": "array",
                        "title": "验收范围",
                        "description": "选择需要执行的检查",
                        "items": {
                            "anyOf": [
                                { "const": "unit", "title": "单元测试 (Recommended)" },
                                { "const": "e2e", "title": "端到端回归" }
                            ]
                        }
                    },
                    "q1_custom": {
                        "type": "string"
                    },
                    "q2": {
                        "type": "string",
                        "title": "策略",
                        "description": "是否自动合并？",
                        "enum": ["auto", "manual"],
                        "enumNames": ["自动合并", "人工确认"]
                    },
                    "q3": {
                        "type": "boolean",
                        "title": "Dry Run",
                        "description": "是否仅演练不写入？",
                        "default": true
                    },
                    "q4": {
                        "type": "integer",
                        "title": "并发度",
                        "description": "最大并发任务数"
                    },
                    "q5": {
                        "type": "number",
                        "title": "超时阈值",
                        "description": "超时秒数"
                    },
                    "q6": {
                        "type": "string",
                        "title": "备注",
                        "description": "补充说明"
                    },
                    "q7_api_token": {
                        "type": "string",
                        "title": "API Token",
                        "description": "部署令牌"
                    },
                    "q8": {
                        "type": "string",
                        "format": "password",
                        "title": "密钥"
                    },
                    "q10": {
                        "type": "array",
                        "description": "附加标签",
                        "items": {
                            "enum": ["canary", "hotfix"]
                        }
                    }
                }
            }
        }))
        .unwrap();

        let (event, meta) = map_elicitation_request("req-1".into(), &params).unwrap();
        let TaskEvent::QuestionRequested {
            request_id,
            item_id,
            title,
            mode,
            questions,
        } = event
        else {
            panic!("expected QuestionRequested");
        };

        assert_eq!(request_id, "req-1");
        assert_eq!(item_id.as_deref(), Some("tc_q_1"));
        assert_eq!(title.as_deref(), Some("请补充配置参数"));
        assert_eq!(mode, QuestionReplyMode::BlockingRpc);
        // 12 raw properties minus 2 companion `*_custom` fields = 10 questions, naturally sorted.
        let ids: Vec<&str> = questions.iter().map(|q| q.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "q0",
                "q1",
                "q2",
                "q3",
                "q4",
                "q5",
                "q6",
                "q7_api_token",
                "q8",
                "q10"
            ]
        );

        // q0: single select merged with q0_custom
        assert_eq!(questions[0].header.as_deref(), Some("部署环境"));
        assert_eq!(questions[0].prompt, "目标发布环境是？");
        assert!(!questions[0].multi_select);
        assert!(questions[0].allow_other);
        assert_eq!(questions[0].options[0].id, "staging");
        assert_eq!(questions[0].options[0].label, "Staging");
        assert!(questions[0].options[0].recommended);
        assert_eq!(
            questions[0].options[0].description.as_deref(),
            Some("预发布验证")
        );
        assert_eq!(meta.fields[0].custom_key.as_deref(), Some("q0_custom"));

        // q1: multi select merged with q1_custom
        assert!(questions[1].multi_select);
        assert!(questions[1].allow_other);
        assert!(questions[1].options[0].recommended);
        assert_eq!(questions[1].options[0].label, "单元测试");
        assert_eq!(meta.fields[1].custom_key.as_deref(), Some("q1_custom"));

        // q2: strict enum without custom
        assert!(!questions[2].multi_select);
        assert!(!questions[2].allow_other);
        assert_eq!(questions[2].options[0].id, "auto");
        assert_eq!(questions[2].options[0].label, "自动合并");

        // q3: boolean -> 2 options
        assert_eq!(questions[3].options.len(), 2);
        assert_eq!(questions[3].options[0].id, "true");
        assert_eq!(questions[3].options[0].label, "是");
        assert!(questions[3].options[0].recommended);
        assert_eq!(questions[3].options[1].id, "false");
        assert_eq!(questions[3].options[1].label, "否");

        // q4/q5/q6: free text / numeric
        assert!(questions[4].options.is_empty() && questions[4].allow_other);
        assert!(questions[5].options.is_empty() && questions[5].allow_other);
        assert!(questions[6].options.is_empty() && questions[6].allow_other);
        assert!(!questions[6].is_secret);

        // q7/q8: secret detection
        assert!(questions[7].is_secret);
        assert!(questions[8].is_secret);
        assert_eq!(questions[8].header, None);
        assert_eq!(questions[8].prompt, "密钥");

        // q10: multi select without _custom
        assert!(questions[9].multi_select);
        assert!(!questions[9].allow_other);

        // Build accept response exercising custom_key separation, multi-select merge, bool/int/float/text.
        let answers = vec![
            QuestionAnswer {
                question_id: "q0".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("canary-eu".into()),
            },
            QuestionAnswer {
                question_id: "q1".into(),
                selected_option_ids: vec!["unit".into(), "e2e".into()],
                selected_labels: vec![],
                custom_text: Some("smoke".into()),
            },
            QuestionAnswer {
                question_id: "q2".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("fallback-custom".into()),
            },
            QuestionAnswer {
                question_id: "q3".into(),
                selected_option_ids: vec!["true".into()],
                selected_labels: vec!["是".into()],
                custom_text: None,
            },
            QuestionAnswer {
                question_id: "q4".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("8".into()),
            },
            QuestionAnswer {
                question_id: "q5".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("12.5".into()),
            },
            QuestionAnswer {
                question_id: "q6".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("ship it".into()),
            },
            QuestionAnswer {
                question_id: "q10".into(),
                selected_option_ids: vec!["canary".into()],
                selected_labels: vec![],
                custom_text: Some("extra-tag".into()),
            },
        ];

        let resp = build_elicitation_response(&meta, &answers, false);
        assert_eq!(resp["action"], "accept");
        let content = resp["content"].as_object().unwrap();
        assert!(
            !content.contains_key("q0"),
            "custom text for companion key must not emit conflicting primary key: {content:?}"
        );
        assert_eq!(content["q0_custom"], json!("canary-eu"));
        assert_eq!(content["q1"], json!(["unit", "e2e"]));
        assert_eq!(content["q1_custom"], json!("smoke"));
        assert_eq!(content["q2"], json!("fallback-custom"));
        assert_eq!(content["q3"], json!(true));
        assert_eq!(content["q4"], json!(8));
        assert_eq!(content["q5"], json!(12.5));
        assert_eq!(content["q6"], json!("ship it"));
        assert_eq!(content["q10"], json!(["canary", "extra-tag"]));

        // Dismissed response always returns cancel without content.
        assert_eq!(
            build_elicitation_response(&meta, &[], true),
            json!({ "action": "cancel" })
        );
    }

    #[test]
    fn elicitation_declines_url_mode_and_empty_schema_and_falls_back_invalid_number() {
        let url_params: ElicitationCreateParams = serde_json::from_value(json!({
            "sessionId": "ses_1",
            "mode": "url",
            "message": "Authorize in browser",
            "url": "https://example.com/oauth"
        }))
        .unwrap();
        assert!(map_elicitation_request("req-url".into(), &url_params).is_none());

        let empty_params: ElicitationCreateParams = serde_json::from_value(json!({
            "sessionId": "ses_1",
            "mode": "form",
            "requestedSchema": { "type": "object", "properties": {} }
        }))
        .unwrap();
        assert!(map_elicitation_request("req-empty".into(), &empty_params).is_none());

        let meta = ElicitationMeta {
            fields: vec![
                ElicitationFieldMeta {
                    key: "count".into(),
                    custom_key: None,
                    kind: ElicitationFieldKind::Integer,
                },
                ElicitationFieldMeta {
                    key: "ratio".into(),
                    custom_key: None,
                    kind: ElicitationFieldKind::Number,
                },
            ],
        };
        let resp = build_elicitation_response(
            &meta,
            &[
                QuestionAnswer {
                    question_id: "count".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("not-an-int".into()),
                },
                QuestionAnswer {
                    question_id: "ratio".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("nan-val".into()),
                },
            ],
            false,
        );
        assert_eq!(resp["content"]["count"], json!("not-an-int"));
        assert_eq!(resp["content"]["ratio"], json!("nan-val"));
    }

    #[test]
    fn maps_fallback_ask_question_and_ask_user_question_tool_calls_once() {
        let raw = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc_ask_1",
            "name": "AskUserQuestion",
            "rawInput": {
                "title": "需求确认",
                "questions": [
                    {
                        "header": "框架",
                        "question": "选择哪个测试框架？",
                        "options": [
                            "(Recommended) Vitest",
                            { "id": "jest", "label": "Jest", "description": "传统方案" }
                        ],
                        "multiSelect": false
                    }
                ]
            }
        });

        let events = map_ask_question_tool_call(&raw);
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            TaskEvent::QuestionRequested {
                request_id,
                item_id: Some(item_id),
                title: Some(title),
                mode: QuestionReplyMode::PromptReply,
                questions,
            } if request_id == "tc_ask_1"
                && item_id == "tc_ask_1"
                && title == "需求确认"
                && questions.len() == 1
                && questions[0].options[0].recommended
                && questions[0].options[0].label == "Vitest"
                && questions[0].options[1].id == "jest"
        ));

        let update_frame = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc_ask_1",
            "name": "AskUserQuestion",
            "status": "pending",
            "rawInput": raw["rawInput"]
        });
        assert!(map_ask_question_tool_call(&update_frame).is_empty());

        // Standard ACP `tool_call` frames may omit `name` and identify the tool
        // via `title` or snake_case `_meta.toolName` (`ask_user_question`).
        let title_only = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc_kimi_1",
            "title": "Ask User Question",
            "_meta": { "toolName": "ask_user_question" },
            "rawInput": {
                "questions": [
                    {
                        "question": "使用哪种语言版本？",
                        "options": [
                            { "value": "rust", "label": "Rust" },
                            { "value": "ts" }
                        ]
                    }
                ]
            }
        });
        let title_events = map_ask_question_tool_call(&title_only);
        assert_eq!(title_events.len(), 1);
        assert!(matches!(
            &title_events[0],
            TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::PromptReply,
                questions,
                ..
            } if request_id == "tc_kimi_1"
                && questions.len() == 1
                && questions[0].options[0].id == "rust"
                && questions[0].options[0].label == "Rust"
                && questions[0].options[1].id == "ts"
                && questions[0].options[1].label == "ts"
        ));
    }

    #[test]
    fn maps_antigravity_other_companion_fields_into_allow_other_and_roundtrips() {
        let params: ElicitationCreateParams = serde_json::from_value(json!({
            "sessionId": "da4db38e",
            "mode": "form",
            "toolCallId": "call_2152590056990757662",
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "本次元数据补录要覆盖到哪一层？",
                        "oneOf": [
                            { "const": "1", "title": "(Recommended) 补齐第一层 + 第二层 + 第三层" },
                            { "const": "2", "title": "只补第一层" }
                        ]
                    },
                    "q1_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: 本次元数据补录要覆盖到哪一层？"
                    },
                    "q2": {
                        "type": "string",
                        "title": "目标执行环境是哪几套库？",
                        "oneOf": [
                            { "const": "1", "title": "(Recommended) 158 开发库与 92 测试库同步执行" },
                            { "const": "2", "title": "先只在 158 开发库执行" }
                        ]
                    },
                    "q2_other": {
                        "type": "string",
                        "title": "Other",
                        "description": "Optional free-form answer to: 目标执行环境是哪几套库？"
                    },
                    "q3": {
                        "type": "array",
                        "title": "附带检查项",
                        "items": {
                            "anyOf": [
                                { "const": "a", "title": "校验外键" },
                                { "const": "b", "title": "校验索引" }
                            ]
                        }
                    },
                    "q3_other": {
                        "type": "string",
                        "title": "Other"
                    }
                }
            }
        }))
        .unwrap();

        let (event, meta) = map_elicitation_request("req-agy-1".into(), &params).unwrap();
        let TaskEvent::QuestionRequested {
            item_id, questions, ..
        } = event
        else {
            panic!("expected QuestionRequested");
        };

        assert_eq!(item_id.as_deref(), Some("call_2152590056990757662"));
        let ids: Vec<&str> = questions.iter().map(|q| q.id.as_str()).collect();
        assert_eq!(ids, vec!["q1", "q2", "q3"]);
        assert!(questions.iter().all(|q| q.allow_other));
        assert_eq!(meta.fields[0].custom_key.as_deref(), Some("q1_other"));
        assert_eq!(meta.fields[1].custom_key.as_deref(), Some("q2_other"));
        assert_eq!(meta.fields[2].custom_key.as_deref(), Some("q3_other"));

        let resp = build_elicitation_response(
            &meta,
            &[
                QuestionAnswer {
                    question_id: "q1".into(),
                    selected_option_ids: vec!["1".into()],
                    selected_labels: vec!["补齐第一层 + 第二层 + 第三层".into()],
                    custom_text: None,
                },
                QuestionAnswer {
                    question_id: "q2".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("先只在测试库执行".into()),
                },
                QuestionAnswer {
                    question_id: "q3".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("只做只读检查".into()),
                },
            ],
            false,
        );
        assert_eq!(resp["action"], "accept");
        let content = resp["content"].as_object().unwrap();
        assert_eq!(content.get("q1"), Some(&json!("1")));
        assert!(!content.contains_key("q1_other"));
        assert!(!content.contains_key("q2"));
        assert_eq!(content.get("q2_other"), Some(&json!("先只在测试库执行")));
        assert!(
            !content.contains_key("q3"),
            "multi-select with custom-only answer must not emit empty array: {content:?}"
        );
        assert_eq!(content.get("q3_other"), Some(&json!("只做只读检查")));
    }

    #[test]
    fn classifies_acp_subagent_tools_formats_title_and_propagates_parent_tool_call_id() {
        let mut mapper = AcpMapper::new("/repo");

        // Antigravity `invoke_subagent` with Role + Prompt + structured rawOutput.
        let agy_events = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_sub_1",
                "name": "invoke_subagent",
                "title": "Run invoke_subagent",
                "kind": "other",
                "status": "in_progress",
                "rawInput": {
                    "TypeName": "research",
                    "Role": "Codebase Researcher",
                    "Prompt": "Survey all IPC handlers for authentication",
                    "Model": "inherit"
                }
            }))
            .unwrap();
        assert!(matches!(
            &agy_events[0],
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Subagent,
                title,
                parent_item_id: None,
                ..
            } if item_id == "call_sub_1"
                && title == "Codebase Researcher: Survey all IPC handlers for authentication"
        ));

        // Nested child tool call carrying `_meta.parentToolCallId`.
        let child_events = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_child_1",
                "name": "read_file",
                "title": "Read src/ipc.rs",
                "kind": "read",
                "status": "in_progress",
                "_meta": {
                    "parentToolCallId": "call_sub_1"
                }
            }))
            .unwrap();
        assert!(matches!(
            &child_events[0],
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Read,
                parent_item_id: Some(parent_id),
                ..
            } if item_id == "call_child_1" && parent_id == "call_sub_1"
        ));

        // Completion with structured `rawOutput.summary` preserves Subagent kind and extracts text.
        let done_events = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_sub_1",
                "kind": "other",
                "status": "completed",
                "rawOutput": {
                    "summary": "Found 4 IPC auth handlers in src/ipc.rs."
                }
            }))
            .unwrap();
        assert!(matches!(
            &done_events[0],
            TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Text { text }),
                ..
            } if item_id == "call_sub_1" && text.contains("Found 4 IPC auth handlers")
        ));

        // OpenCode / Kimi `task` subagent call.
        let opencode_events = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_oc_task",
                "name": "task",
                "title": "task",
                "kind": "other",
                "status": "in_progress",
                "rawInput": {
                    "subagent_type": "explore",
                    "description": "Inspect SQLite migrations",
                    "prompt": "Read crates/braid-store/migrations"
                }
            }))
            .unwrap();
        assert!(matches!(
            &opencode_events[0],
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Subagent,
                title,
                ..
            } if item_id == "call_oc_task" && title == "explore: Inspect SQLite migrations"
        ));

        // `manage_task` must NOT be misclassified as Subagent.
        let manage_events = mapper
            .map_update_value(&json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "call_manage_1",
                "name": "manage_task",
                "title": "Run manage_task",
                "kind": "other",
                "status": "in_progress",
                "rawInput": { "Action": "status", "TaskId": "t1" }
            }))
            .unwrap();
        assert!(matches!(
            &manage_events[0],
            TaskEvent::ToolCallStarted {
                kind: ToolKind::Other,
                ..
            }
        ));
    }
}
