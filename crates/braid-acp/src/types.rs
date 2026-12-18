//! Lenient ACP v1 protocol wire types grounded in ACP v1 and SP-01 real traces.
//!
//! Deliberately avoids `deny_unknown_fields`, preserves dual camelCase/snake_case
//! capability keys (as emitted by `agy` 1.5.x), retains legacy `models` &
//! `session/set_model` alongside modern `configOptions` & `session/set_config_option`,
//! includes `PromptResult.usage` unconditionally, and handles unknown `sessionUpdate`
//! variants without deserialization errors.

use braid_protocol::ContentBlock;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::path::normalize_acp_path;

/// ACP protocol version negotiated during `initialize`.
pub const ACP_PROTOCOL_VERSION: u32 = 1;

// ---------------------------------------------------------------------------
// Initialize
// ---------------------------------------------------------------------------

/// Parameters sent with `initialize`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub protocol_version: u32,
    pub client_capabilities: ClientCapabilities,
    pub client_info: ImplementationInfo,
}

impl InitializeParams {
    /// Builds default Braid client `initialize` parameters advertising standard
    /// form `elicitation` support while keeping `fs/*` and `terminal/*` disabled.
    pub fn braid_default() -> Self {
        Self {
            protocol_version: ACP_PROTOCOL_VERSION,
            client_capabilities: ClientCapabilities {
                fs: FsCapabilities::default(),
                terminal: false,
                elicitation: Some(ElicitationCapabilities {
                    form: Some(serde_json::json!({})),
                }),
            },
            client_info: ImplementationInfo {
                name: "braid".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                title: Some("Braid".to_string()),
            },
        }
    }
}

/// Capabilities advertised by the client during `initialize`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientCapabilities {
    #[serde(default)]
    pub fs: FsCapabilities,
    #[serde(default)]
    pub terminal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elicitation: Option<ElicitationCapabilities>,
}

/// Elicitation capabilities advertised by the client during `initialize`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationCapabilities {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<Value>,
}

/// Filesystem capabilities advertised by the client (both false for Braid).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsCapabilities {
    #[serde(default)]
    pub read_text_file: bool,
    #[serde(default)]
    pub write_text_file: bool,
}

/// Metadata identifying a client or agent implementation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImplementationInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// Response returned by `initialize`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    #[serde(default)]
    pub protocol_version: Option<u32>,
    #[serde(default)]
    pub agent_capabilities: AgentCapabilities,
    #[serde(default)]
    pub agent_info: Option<ImplementationInfo>,
    #[serde(default)]
    pub auth_methods: Vec<AuthMethod>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

/// Authentication method descriptor advertised by the agent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthMethod {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Agent capabilities advertised during `initialize`.
///
/// Explicitly models both camelCase (`loadSession`, `sessionCapabilities`) and
/// snake_case (`load_session`, `session_capabilities`) keys because `agy` 1.5.x
/// emits both simultaneously in the same JSON object (which would trigger
/// Serde's duplicate-field error if `#[serde(alias)]` were used).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentCapabilities {
    #[serde(default, rename = "loadSession")]
    pub load_session: Option<bool>,
    #[serde(default, rename = "load_session")]
    pub load_session_snake: Option<bool>,
    #[serde(default, rename = "promptCapabilities")]
    pub prompt_capabilities: PromptCapabilities,
    #[serde(default, rename = "sessionCapabilities")]
    pub session_capabilities: Option<SessionCapabilities>,
    #[serde(default, rename = "session_capabilities")]
    pub session_capabilities_snake: Option<SessionCapabilities>,
    #[serde(default)]
    pub auth: Option<Value>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

impl AgentCapabilities {
    /// Returns the merged view of `sessionCapabilities` / `session_capabilities`.
    pub fn effective_session_capabilities(&self) -> SessionCapabilities {
        let mut merged = self.session_capabilities.clone().unwrap_or_default();
        if let Some(snake) = &self.session_capabilities_snake {
            if merged.resume.is_none() {
                merged.resume = snake.resume.clone();
            }
            if merged.close.is_none() {
                merged.close = snake.close.clone();
            }
            if merged.load.is_none() {
                merged.load = snake.load.clone();
            }
            if merged.list.is_none() {
                merged.list = snake.list.clone();
            }
            if merged.fork.is_none() {
                merged.fork = snake.fork.clone();
            }
            if merged.additional_directories.is_none() {
                merged.additional_directories = snake.additional_directories.clone();
            }
        }
        merged
    }

    /// True when the agent supports `session/load`.
    pub fn supports_load_session(&self) -> bool {
        self.load_session.unwrap_or(false)
            || self.load_session_snake.unwrap_or(false)
            || self.effective_session_capabilities().load.is_some()
    }

    /// True when the agent supports `session/resume` (non-replaying session restore).
    pub fn supports_resume_session(&self) -> bool {
        self.effective_session_capabilities().resume.is_some()
    }

    /// True when the agent supports `session/close`.
    pub fn supports_close_session(&self) -> bool {
        self.effective_session_capabilities().close.is_some()
    }

    /// True when the agent supports `session/list`.
    pub fn supports_list_session(&self) -> bool {
        self.effective_session_capabilities().list.is_some()
    }
}

/// Prompt input capabilities advertised by the agent.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptCapabilities {
    #[serde(default)]
    pub image: bool,
    #[serde(default)]
    pub audio: bool,
    #[serde(default)]
    pub embedded_context: bool,
}

/// Session lifecycle capabilities advertised by the agent.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilities {
    #[serde(default)]
    pub resume: Option<Value>,
    #[serde(default)]
    pub close: Option<Value>,
    #[serde(default)]
    pub load: Option<Value>,
    #[serde(default)]
    pub list: Option<Value>,
    #[serde(default)]
    pub fork: Option<Value>,
    #[serde(default)]
    pub additional_directories: Option<Value>,
}

// ---------------------------------------------------------------------------
// Session lifecycle & configuration
// ---------------------------------------------------------------------------

/// Parameters for `session/new`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNewParams {
    pub cwd: String,
    #[serde(default)]
    pub mcp_servers: Vec<Value>,
}

/// Parameters for `session/load` and `session/resume`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestoreParams {
    pub session_id: String,
    pub cwd: String,
    #[serde(default)]
    pub mcp_servers: Vec<Value>,
}

/// Parameters for the ACP `session/fork` extension.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionForkParams {
    pub session_id: String,
    pub cwd: String,
    pub mcp_servers: Vec<Value>,
}

/// Parameters for `session/close` and `session/cancel`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIdParams {
    pub session_id: String,
}

/// Parameters for `session/set_mode`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetModeParams {
    pub session_id: String,
    pub mode_id: String,
}

/// Parameters for `session/set_model` (legacy ACP v1, actively used by `agy` 1.5.x).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetModelParams {
    pub session_id: String,
    pub model_id: String,
}

/// Parameters for `session/set_config_option`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetConfigOptionParams {
    pub session_id: String,
    pub config_id: String,
    pub value: Value,
}

/// Response for `session/set_config_option`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetConfigOptionResult {
    #[serde(default)]
    pub config_options: Vec<SessionConfigOption>,
}

/// Response returned by `session/new`, `session/load`, and `session/resume`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSetupResult {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub models: Option<SessionModelState>,
    #[serde(default)]
    pub modes: Option<SessionModeState>,
    #[serde(default)]
    pub config_options: Vec<SessionConfigOption>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

/// Legacy model state returned by `session/new` (e.g. `agy` 1.5.x).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelState {
    #[serde(default)]
    pub current_model_id: Option<String>,
    #[serde(default)]
    pub available_models: Vec<AcpModelDescriptor>,
}

/// Model entry inside [`SessionModelState`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModelDescriptor {
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Mode state returned by `session/new`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeState {
    #[serde(default)]
    pub current_mode_id: Option<String>,
    #[serde(default)]
    pub available_modes: Vec<AcpModeDescriptor>,
}

/// Mode entry inside [`SessionModeState`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModeDescriptor {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Structured session configuration option (`model`, `thought_level`, `mode`, etc.).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigOption {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default, rename = "type")]
    pub option_type: Option<String>,
    #[serde(default)]
    pub current_value: Value,
    #[serde(default)]
    pub options: Vec<SessionConfigChoice>,
}

impl SessionConfigOption {
    /// Returns `current_value` as a string if it is a JSON string.
    pub fn current_value_str(&self) -> Option<&str> {
        self.current_value.as_str()
    }

    /// Returns flattened selectable choices across flat and grouped options.
    pub fn flat_options(&self) -> Vec<&SessionConfigSelectOption> {
        let mut out = Vec::new();
        for choice in &self.options {
            match choice {
                SessionConfigChoice::Option(opt) => out.push(opt),
                SessionConfigChoice::Group(group) => out.extend(group.options.iter()),
            }
        }
        out
    }

    /// Effective category key (prefers `category`, falls back to `id`).
    pub fn effective_category(&self) -> &str {
        self.category.as_deref().unwrap_or(&self.id)
    }
}

/// Entry in [`SessionConfigOption::options`], supporting both flat options and option groups.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SessionConfigChoice {
    Group(SessionConfigOptionGroup),
    Option(SessionConfigSelectOption),
}

/// Named group of selectable config values.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigOptionGroup {
    pub group: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub options: Vec<SessionConfigSelectOption>,
}

/// Single selectable option within a [`SessionConfigOption`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigSelectOption {
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Response returned by `session/list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListResult {
    #[serde(default)]
    pub sessions: Vec<SessionListEntry>,
}

/// Entry returned by `session/list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListEntry {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

impl SessionListEntry {
    /// Returns `cwd` normalized for the local platform (handling `/C:/...` and `%xx` encoding).
    pub fn normalized_cwd(&self) -> String {
        normalize_acp_path(&self.cwd)
    }
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/// Parameters sent with `session/prompt`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptParams {
    pub session_id: String,
    pub prompt: Vec<AcpContentBlock>,
}

/// Content block used in `session/prompt`, `session/update` chunks, and tool outputs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpContentBlock {
    Text {
        #[serde(default)]
        text: String,
    },
    Image {
        #[serde(rename = "mimeType")]
        mime_type: String,
        data: String,
    },
    #[serde(other)]
    Other,
}

impl AcpContentBlock {
    /// Converts a Braid [`ContentBlock`] into an ACP prompt content block.
    pub fn from_braid(block: &ContentBlock) -> Self {
        match block {
            ContentBlock::Text { text } => Self::Text { text: text.clone() },
            ContentBlock::Image {
                mime_type,
                data_base64,
            } => Self::Image {
                mime_type: mime_type.clone(),
                data: data_base64.clone(),
            },
            ContentBlock::FileRef { path, range } => {
                let text = match range {
                    Some((start, end)) => format!("@{path}#L{start}-L{end}"),
                    None => format!("@{path}"),
                };
                Self::Text { text }
            }
        }
    }

    /// Extracts text content when this block is a text block.
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text { text } => Some(text.as_str()),
            _ => None,
        }
    }
}

/// Response returned by `session/prompt`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptResult {
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub usage: Option<AcpTurnUsage>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

/// Token usage returned on `session/prompt` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpTurnUsage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cached_read_tokens: Option<u64>,
    #[serde(default)]
    pub cached_write_tokens: Option<u64>,
    #[serde(default)]
    pub thought_tokens: Option<u64>,
    #[serde(default)]
    pub total_tokens: Option<u64>,
}

// ---------------------------------------------------------------------------
// session/update notifications
// ---------------------------------------------------------------------------

/// Parameters of an inbound `session/update` notification.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUpdateNotification {
    pub session_id: String,
    pub update: Value,
}

/// Parsed `session/update` payload supporting all standard ACP v1 updates,
/// `agy` extensions (`usage_update`, `session_info_update`, `config_option_update`,
/// `tool_call.name`/`args`), and an infallible fallback for unknown future variants.
#[derive(Debug, Clone, PartialEq)]
pub enum SessionUpdate {
    UserMessageChunk(ContentChunk),
    AgentMessageChunk(ContentChunk),
    AgentThoughtChunk(ContentChunk),
    ToolCall(AcpToolCall),
    ToolCallUpdate(AcpToolCallUpdate),
    Plan(AcpPlan),
    PlanUpdate(AcpPlanUpdate),
    AvailableCommandsUpdate(AvailableCommandsUpdate),
    CurrentModeUpdate(CurrentModeUpdate),
    ConfigOptionUpdate(ConfigOptionUpdate),
    SessionInfoUpdate(SessionInfoUpdate),
    UsageUpdate(UsageUpdate),
    Unknown { kind: String, raw: Value },
}

impl<'de> Deserialize<'de> for SessionUpdate {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = Value::deserialize(deserializer)?;
        Self::from_value(&raw).map_err(serde::de::Error::custom)
    }
}

impl SessionUpdate {
    /// Parses a `session/update` `update` JSON value into a typed [`SessionUpdate`].
    pub fn from_value(raw: &Value) -> Result<Self, serde_json::Error> {
        let kind = raw
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "user_message_chunk" => {
                Ok(Self::UserMessageChunk(serde_json::from_value(raw.clone())?))
            }
            "agent_message_chunk" => Ok(Self::AgentMessageChunk(serde_json::from_value(
                raw.clone(),
            )?)),
            "agent_thought_chunk" => Ok(Self::AgentThoughtChunk(serde_json::from_value(
                raw.clone(),
            )?)),
            "tool_call" => Ok(Self::ToolCall(serde_json::from_value(raw.clone())?)),
            "tool_call_update" => Ok(Self::ToolCallUpdate(serde_json::from_value(raw.clone())?)),
            "plan" => Ok(Self::Plan(serde_json::from_value(raw.clone())?)),
            "plan_update" => Ok(Self::PlanUpdate(serde_json::from_value(raw.clone())?)),
            "available_commands_update" => Ok(Self::AvailableCommandsUpdate(
                serde_json::from_value(raw.clone())?,
            )),
            "current_mode_update" => Ok(Self::CurrentModeUpdate(serde_json::from_value(
                raw.clone(),
            )?)),
            "config_option_update" => Ok(Self::ConfigOptionUpdate(serde_json::from_value(
                raw.clone(),
            )?)),
            "session_info_update" => Ok(Self::SessionInfoUpdate(serde_json::from_value(
                raw.clone(),
            )?)),
            "usage_update" => Ok(Self::UsageUpdate(serde_json::from_value(raw.clone())?)),
            other => Ok(Self::Unknown {
                kind: other.to_string(),
                raw: raw.clone(),
            }),
        }
    }
}

/// Streaming message/thought chunk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentChunk {
    pub content: AcpContentBlock,
}

/// Tool call initiation payload (`sessionUpdate: "tool_call"`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCall {
    pub tool_call_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub args: Option<Value>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub content: Vec<AcpToolCallContent>,
    #[serde(default)]
    pub locations: Vec<AcpToolCallLocation>,
    #[serde(default)]
    pub raw_input: Option<Value>,
    #[serde(default)]
    pub raw_output: Option<Value>,
    #[serde(default, alias = "parent_tool_call_id")]
    pub parent_tool_call_id: Option<String>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

/// Tool call progress/result update payload (`sessionUpdate: "tool_call_update"`),
/// also embedded inside `session/request_permission.params.toolCall`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCallUpdate {
    pub tool_call_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub args: Option<Value>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub content: Option<Vec<AcpToolCallContent>>,
    #[serde(default)]
    pub locations: Option<Vec<AcpToolCallLocation>>,
    #[serde(default)]
    pub raw_input: Option<Value>,
    #[serde(default)]
    pub raw_output: Option<Value>,
    #[serde(default, alias = "parent_tool_call_id")]
    pub parent_tool_call_id: Option<String>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<Value>,
}

/// File location entry attached to a tool call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCallLocation {
    pub path: String,
    #[serde(default)]
    pub line: Option<u32>,
}

/// Content item inside a tool call result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpToolCallContent {
    Content {
        content: AcpContentBlock,
    },
    Diff {
        path: String,
        #[serde(default, rename = "oldText")]
        old_text: Option<String>,
        #[serde(rename = "newText")]
        new_text: String,
    },
    Terminal {
        #[serde(rename = "terminalId")]
        terminal_id: String,
    },
    #[serde(other)]
    Other,
}

/// Standard ACP `plan` update payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPlan {
    #[serde(default)]
    pub entries: Vec<AcpPlanEntry>,
}

/// ACP v1.22 `plan_update` payload (`plan: { type: "items", entries: [...] }`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPlanUpdate {
    pub plan: Value,
}

/// One checklist entry inside an ACP plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPlanEntry {
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub priority: Option<String>,
}

/// Slash commands advertised via `available_commands_update`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableCommandsUpdate {
    #[serde(default)]
    pub available_commands: Vec<AcpAvailableCommand>,
}

/// Single slash command item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAvailableCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input: Option<AcpCommandInput>,
    #[serde(default)]
    pub input_hint: Option<String>,
}

/// Optional structured input hint for a slash command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCommandInput {
    #[serde(default)]
    pub hint: Option<String>,
}

/// Mode change notification (`current_mode_update`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentModeUpdate {
    pub current_mode_id: String,
}

/// Session configuration options notification (`config_option_update`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigOptionUpdate {
    #[serde(default)]
    pub config_options: Vec<SessionConfigOption>,
}

/// Session metadata notification (`session_info_update`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfoUpdate {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Context window / cost update (`usage_update`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageUpdate {
    #[serde(default)]
    pub used: u64,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub cost: Option<Value>,
}

// ---------------------------------------------------------------------------
// session/request_permission (agent -> client request)
// ---------------------------------------------------------------------------

/// Parameters of an inbound `session/request_permission` request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestPermissionParams {
    pub session_id: String,
    #[serde(default)]
    pub tool_call: Option<AcpToolCallUpdate>,
    #[serde(default)]
    pub options: Vec<AcpPermissionOption>,
}

/// Permission option proposed by the agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub name: String,
    #[serde(default)]
    pub kind: String,
}

// ---------------------------------------------------------------------------
// elicitation/create (agent -> client request)
// ---------------------------------------------------------------------------

/// Parameters of an inbound ACP `elicitation/create` request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationCreateParams {
    pub session_id: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub requested_schema: Option<Value>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub elicitation_id: Option<String>,
}
