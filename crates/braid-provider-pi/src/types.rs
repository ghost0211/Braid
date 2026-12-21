//! Lenient serde types and error definitions for the Pi `--mode rpc` JSONL protocol.
//!
//! Matches `@earendil-works/pi-coding-agent` (`pi 1.8.0`) RPC commands, session events,
//! and extension UI records while tolerating extra fields and unknown variants for
//! forward compatibility.

use std::collections::HashMap;

use braid_core::error::BraidError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Internal error type for `braid-provider-pi`, convertible into [`BraidError`].
#[derive(Debug, Error)]
pub enum PiError {
    #[error("Pi CLI unavailable: {0}")]
    Unavailable(String),

    #[error("Pi RPC `{command}` failed: {message}")]
    Rpc { command: String, message: String },

    #[error("Pi RPC `{command}` timed out after {timeout_ms}ms")]
    Timeout { command: String, timeout_ms: u64 },

    #[error("Pi transport closed: {reason}")]
    TransportClosed { reason: String },

    #[error("Pi protocol error: {0}")]
    Protocol(String),

    #[error("Invalid Pi configuration or state: {0}")]
    Conflict(String),
}

impl From<PiError> for BraidError {
    fn from(err: PiError) -> Self {
        match err {
            PiError::Unavailable(msg) => BraidError::new(BraidError::PROVIDER_UNAVAILABLE, msg),
            PiError::Timeout { .. } | PiError::TransportClosed { .. } => {
                BraidError::new(BraidError::PROVIDER_UNAVAILABLE, err.to_string())
            }
            PiError::Conflict(msg) => BraidError::new(BraidError::CONFLICT, msg),
            PiError::Rpc { .. } | PiError::Protocol(_) => {
                BraidError::new(BraidError::INTERNAL, err.to_string())
            }
        }
    }
}

/// Generic `type: "response"` frame returned by Pi RPC.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiRpcResponse {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub success: bool,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Complete configured model object returned by `get_available_models`, `get_state`,
/// and `set_model`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiModel {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub api: Option<String>,
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default)]
    pub thinking_level_map: Option<HashMap<String, Option<String>>>,
    #[serde(default)]
    pub input: Vec<String>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_tokens: Option<u64>,
}

/// Payload of `get_state` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiStateData {
    #[serde(default)]
    pub model: Option<PiModel>,
    #[serde(default)]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub is_streaming: bool,
    #[serde(default)]
    pub is_compacting: bool,
    #[serde(default)]
    pub session_file: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_name: Option<String>,
    #[serde(default)]
    pub auto_compaction_enabled: Option<bool>,
    #[serde(default)]
    pub message_count: Option<u64>,
    #[serde(default)]
    pub pending_message_count: Option<u64>,
}

/// Payload of `get_available_models` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiAvailableModelsData {
    #[serde(default)]
    pub models: Vec<PiModel>,
}

/// Payload of `cycle_model` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiCycleModelData {
    #[serde(default)]
    pub model: Option<PiModel>,
    #[serde(default)]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub is_scoped: bool,
}

/// Optional nested input metadata on a Pi slash command entry.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiCommandInput {
    #[serde(default)]
    pub hint: Option<String>,
}

/// Single command entry returned by `get_commands`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiCommandInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default, alias = "input_hint")]
    pub input_hint: Option<String>,
    #[serde(default)]
    pub hint: Option<String>,
    #[serde(default, alias = "argument_hint")]
    pub argument_hint: Option<String>,
    #[serde(default)]
    pub usage: Option<String>,
    #[serde(default)]
    pub input: Option<PiCommandInput>,
    #[serde(default)]
    pub location: Option<String>,
}

impl PiCommandInfo {
    /// Returns the first non-empty argument hint across supported Pi command metadata fields.
    pub fn effective_input_hint(&self) -> Option<String> {
        [
            self.input_hint.as_deref(),
            self.input.as_ref().and_then(|i| i.hint.as_deref()),
            self.hint.as_deref(),
            self.argument_hint.as_deref(),
            self.usage.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(ToString::to_string)
    }
}

/// Payload of `get_commands` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiCommandsData {
    #[serde(default)]
    pub commands: Vec<PiCommandInfo>,
}

/// Payload of `prompt` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiPromptData {
    #[serde(default)]
    pub disposition: Option<String>,
}

/// Payload of `clone` / `switch_session` / `new_session` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiCancelledData {
    #[serde(default)]
    pub cancelled: bool,
}

/// Token usage reported on assistant messages and `message_update.usage`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiUsage {
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub reasoning: Option<u64>,
    #[serde(default)]
    pub total_tokens: u64,
}

/// Cumulative session token totals in `get_session_stats.data.tokens`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiSessionTokens {
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub total: u64,
}

/// Context window estimate in `get_session_stats.data.contextUsage`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiContextUsage {
    #[serde(default)]
    pub tokens: Option<u64>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub percent: Option<f64>,
}

/// Payload of `get_session_stats` response `data`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiSessionStatsData {
    #[serde(default)]
    pub session_file: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub tokens: Option<PiSessionTokens>,
    #[serde(default)]
    pub context_usage: Option<PiContextUsage>,
}

/// Inbound `type: "extension_ui_request"` frame pushed asynchronously by Pi extensions.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiExtensionUiRequest {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub method: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub options: Option<Vec<String>>,
    #[serde(default)]
    pub placeholder: Option<String>,
    #[serde(default)]
    pub prefill: Option<String>,
    #[serde(default)]
    pub timeout: Option<u64>,
    #[serde(default)]
    pub notify_type: Option<String>,
    #[serde(default)]
    pub status_key: Option<String>,
    #[serde(default)]
    pub status_text: Option<String>,
    #[serde(default)]
    pub widget_key: Option<String>,
    #[serde(default)]
    pub widget_lines: Option<Vec<String>>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default, alias = "extension_name")]
    pub extension_name: Option<String>,
    #[serde(default)]
    pub extension: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

impl PiExtensionUiRequest {
    /// Returns the optional extension identifier/source attached to this UI request.
    pub fn effective_extension_source(&self) -> Option<&str> {
        [
            self.extension_name.as_deref(),
            self.extension.as_deref(),
            self.source.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
    }
}
