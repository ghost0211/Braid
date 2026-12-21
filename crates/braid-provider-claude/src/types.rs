//! Lenient serde types and error definitions for Claude Code's official bidirectional
//! `stream-json` JSONL protocol (verified against `claude 2.1.341`).
//!
//! Tolerates extra fields and unknown variants across CLI versions while matching the
//! real `claude auth status`, `control_request` / `control_response`, `system`,
//! `stream_event`, `assistant`, `user`, and `result` frames.

use std::collections::HashMap;

use braid_core::error::BraidError;
use braid_protocol::TokenUsage;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Internal error type for `braid-provider-claude`, convertible into [`BraidError`].
#[derive(Debug, Error)]
pub enum ClaudeError {
    #[error("Claude Code CLI unavailable: {0}")]
    Unavailable(String),

    #[error("Claude Code control request `{subtype}` failed: {message}")]
    Control { subtype: String, message: String },

    #[error("Claude Code `{operation}` timed out after {timeout_ms}ms")]
    Timeout { operation: String, timeout_ms: u64 },

    #[error("Claude Code transport closed: {reason}")]
    TransportClosed { reason: String },

    #[error("Claude Code protocol error: {0}")]
    Protocol(String),

    #[error("Invalid Claude Code configuration or state: {0}")]
    Conflict(String),
}

impl From<ClaudeError> for BraidError {
    fn from(err: ClaudeError) -> Self {
        match err {
            ClaudeError::Unavailable(msg) => BraidError::new(BraidError::PROVIDER_UNAVAILABLE, msg),
            ClaudeError::Timeout { .. } | ClaudeError::TransportClosed { .. } => {
                BraidError::new(BraidError::PROVIDER_UNAVAILABLE, err.to_string())
            }
            ClaudeError::Conflict(msg) => BraidError::new(BraidError::CONFLICT, msg),
            ClaudeError::Control { .. } | ClaudeError::Protocol(_) => {
                BraidError::new(BraidError::INTERNAL, err.to_string())
            }
        }
    }
}

/// JSON payload returned by `claude auth status`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeAuthStatus {
    #[serde(rename = "loggedIn", alias = "logged_in", default)]
    pub logged_in: bool,
    #[serde(rename = "authMethod", alias = "auth_method", default)]
    pub auth_method: Option<String>,
    #[serde(rename = "apiProvider", alias = "api_provider", default)]
    pub api_provider: Option<String>,
    #[serde(rename = "apiKeySource", alias = "api_key_source", default)]
    pub api_key_source: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(rename = "subscriptionType", alias = "subscription_type", default)]
    pub subscription_type: Option<String>,
}

/// Top-level inbound `type: "control_response"` frame sent by Claude Code.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeControlResponse {
    #[serde(default)]
    pub response: ClaudeControlResponseBody,
}

/// Inner `response` object of an inbound `control_response` frame.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeControlResponseBody {
    #[serde(default)]
    pub subtype: String,
    #[serde(default)]
    pub request_id: String,
    #[serde(default)]
    pub response: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
}

impl ClaudeControlResponseBody {
    /// Returns `true` when Claude Code reported `subtype == "success"`.
    pub fn is_success(&self) -> bool {
        self.subtype.eq_ignore_ascii_case("success")
    }
}

/// Inbound `type: "control_request"` frame pushed by Claude Code to Braid (e.g. `can_use_tool`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeInboundControlRequest {
    #[serde(default)]
    pub request_id: String,
    #[serde(default, alias = "parentToolUseId")]
    pub parent_tool_use_id: Option<String>,
    #[serde(default)]
    pub request: ClaudeInboundControlBody,
}

/// Inner `request` object of an inbound `control_request` frame.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeInboundControlBody {
    #[serde(default)]
    pub subtype: String,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub input: Option<Value>,
    #[serde(default)]
    pub tool_use_id: Option<String>,
    #[serde(default, alias = "parentToolUseId")]
    pub parent_tool_use_id: Option<String>,
    #[serde(default)]
    pub decision_reason: Option<String>,
    #[serde(default)]
    pub blocked_path: Option<String>,
    #[serde(default)]
    pub permission_suggestions: Option<Vec<Value>>,
    #[serde(default)]
    pub callback_id: Option<String>,
}

/// Slash command entry returned inside `initialize` control response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeCommandInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "menuDescription", alias = "menu_description", default)]
    pub menu_description: Option<String>,
    #[serde(rename = "argumentHint", alias = "argument_hint", default)]
    pub argument_hint: Option<String>,
    #[serde(default)]
    pub builtin: bool,
}

/// Model descriptor returned inside `initialize` control response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeModelEntry {
    #[serde(default)]
    pub value: String,
    #[serde(rename = "resolvedModel", alias = "resolved_model", default)]
    pub resolved_model: Option<String>,
    #[serde(rename = "displayName", alias = "display_name", default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(rename = "supportsEffort", alias = "supports_effort", default)]
    pub supports_effort: Option<bool>,
    #[serde(
        rename = "supportedEffortLevels",
        alias = "supported_effort_levels",
        default
    )]
    pub supported_effort_levels: Vec<String>,
    #[serde(
        rename = "supportsAdaptiveThinking",
        alias = "supports_adaptive_thinking",
        default
    )]
    pub supports_adaptive_thinking: Option<bool>,
    #[serde(rename = "contextWindow", alias = "context_window", default)]
    pub context_window: Option<u64>,
}

/// Account metadata object inside `initialize` control response.
///
/// Contains only non-secret provenance metadata (e.g. `tokenSource: "ANTHROPIC_AUTH_TOKEN"`
/// or `"none"`, `apiKeySource: "ANTHROPIC_API_KEY"`, `apiProvider: "firstParty"`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeAccountInfo {
    #[serde(rename = "tokenSource", alias = "token_source", default)]
    pub token_source: Option<String>,
    #[serde(rename = "apiKeySource", alias = "api_key_source", default)]
    pub api_key_source: Option<String>,
    #[serde(rename = "apiProvider", alias = "api_provider", default)]
    pub api_provider: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub organization: Option<String>,
    #[serde(rename = "subscriptionType", alias = "subscription_type", default)]
    pub subscription_type: Option<String>,
}

/// Inner `response` payload of a successful `initialize` control response.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeInitializeResponse {
    #[serde(default)]
    pub commands: Vec<ClaudeCommandInfo>,
    #[serde(default)]
    pub models: Vec<ClaudeModelEntry>,
    #[serde(default)]
    pub account: Option<ClaudeAccountInfo>,
    #[serde(default)]
    pub claude_code_version: Option<String>,
    #[serde(default)]
    pub current_permission_mode: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

/// Read-only MCP server entry reported inside Claude Code's `system` (`subtype == "init"`) frame.
///
/// Never deserializes credentials, headers, or secret environment variables.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeMcpServerEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(rename = "toolCount", alias = "tool_count", default)]
    pub tool_count: Option<u32>,
    #[serde(default)]
    pub tools: Option<Vec<Value>>,
}

/// Optional skill entry reported inside Claude Code's `system` (`subtype == "init"`) frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ClaudeSystemSkillEntry {
    Name(String),
    Detail {
        #[serde(default)]
        name: String,
        #[serde(default)]
        description: Option<String>,
        #[serde(default)]
        source: Option<String>,
        #[serde(default)]
        enabled: Option<bool>,
        #[serde(
            rename = "argumentHint",
            alias = "argument_hint",
            alias = "inputHint",
            default
        )]
        argument_hint: Option<String>,
    },
}

/// Inner `response` payload of `system` (`subtype == "init"`) frames.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeSystemInit {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(rename = "permissionMode", alias = "permission_mode", default)]
    pub permission_mode: Option<String>,
    #[serde(rename = "apiKeySource", alias = "api_key_source", default)]
    pub api_key_source: Option<String>,
    #[serde(default)]
    pub slash_commands: Vec<String>,
    #[serde(rename = "mcp_servers", alias = "mcpServers", default)]
    pub mcp_servers: Vec<ClaudeMcpServerEntry>,
    #[serde(default)]
    pub skills: Vec<ClaudeSystemSkillEntry>,
    #[serde(default)]
    pub claude_code_version: Option<String>,
}

/// Inner `response` payload of `get_context_usage` control response.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeContextUsageResponse {
    #[serde(rename = "totalTokens", alias = "total_tokens", default)]
    pub total_tokens: Option<u64>,
    #[serde(rename = "maxTokens", alias = "max_tokens", default)]
    pub max_tokens: Option<u64>,
    #[serde(rename = "rawMaxTokens", alias = "raw_max_tokens", default)]
    pub raw_max_tokens: Option<u64>,
    #[serde(default)]
    pub model: Option<String>,
}

/// Optional detailed output token breakdown present on newer Claude CLI versions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeOutputTokensDetails {
    #[serde(default)]
    pub thinking: Option<u64>,
    #[serde(default)]
    pub reasoning: Option<u64>,
}

/// Raw Anthropic / Claude Code token usage object from `assistant` or `result` frames.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeUsage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_input_tokens: u64,
    #[serde(default)]
    pub cache_creation_input_tokens: u64,
    #[serde(default)]
    pub output_tokens_details: Option<ClaudeOutputTokensDetails>,
}

impl ClaudeUsage {
    /// Normalizes Claude Code usage into Braid's canonical [`TokenUsage`] convention:
    /// `input = input_tokens + cache_read_input_tokens + cache_creation_input_tokens`,
    /// `output = output_tokens`, `cached = cache_read_input_tokens (when > 0)`, `reasoning = None`.
    pub fn to_braid_token_usage(&self) -> Option<TokenUsage> {
        let total_input = self
            .input_tokens
            .saturating_add(self.cache_read_input_tokens)
            .saturating_add(self.cache_creation_input_tokens);
        if total_input == 0 && self.output_tokens == 0 && self.cache_read_input_tokens == 0 {
            return None;
        }
        Some(TokenUsage {
            input: total_input,
            output: self.output_tokens,
            cached: (self.cache_read_input_tokens > 0).then_some(self.cache_read_input_tokens),
            reasoning: None,
        })
    }
}

/// Per-model usage and context window entry inside `result.modelUsage`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeModelUsageEntry {
    #[serde(rename = "inputTokens", alias = "input_tokens", default)]
    pub input_tokens: u64,
    #[serde(rename = "outputTokens", alias = "output_tokens", default)]
    pub output_tokens: u64,
    #[serde(
        rename = "cacheReadInputTokens",
        alias = "cache_read_input_tokens",
        default
    )]
    pub cache_read_input_tokens: u64,
    #[serde(
        rename = "cacheCreationInputTokens",
        alias = "cache_creation_input_tokens",
        default
    )]
    pub cache_creation_input_tokens: u64,
    #[serde(rename = "contextWindow", alias = "context_window", default)]
    pub context_window: Option<u64>,
}

/// Parsed `type: "result"` frame emitted at the end of a Claude Code turn.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClaudeResultFrame {
    #[serde(default)]
    pub subtype: String,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub num_turns: Option<u64>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub usage: Option<ClaudeUsage>,
    #[serde(rename = "modelUsage", alias = "model_usage", default)]
    pub model_usage: HashMap<String, ClaudeModelUsageEntry>,
    #[serde(default)]
    pub errors: Vec<String>,
}
