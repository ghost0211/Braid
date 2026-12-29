//! Protocol DTOs for third-party model / compatible gateway endpoint profiles
//! on built-in providers (`claude`, `codex`, and their SSH remote variants).
//!
//! Security invariant: API key values are NEVER stored in [`ProviderEndpointProfile`]
//! or serialized into SQLite `provider_configs.config_json`. Secrets live either in
//! the OS native Keychain (`keySource: "keychain"`) or in an external environment
//! variable (`keySource: "envVar"`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Where a third-party endpoint obtains its API key at runtime.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderEndpointKeySource {
    /// Stored in the OS native Keychain (Windows Credential Manager, macOS Keychain,
    /// Linux Secret Service / keyutils). Never persisted in SQLite or returned in plaintext.
    #[default]
    Keychain,
    /// Referenced by environment variable name (e.g. `DEEPSEEK_API_KEY`). Works for both
    /// local and SSH remote hosts without transmitting secrets on command lines.
    EnvVar,
    /// No API key required (e.g. local Ollama / LM Studio gateways).
    None,
}

/// Which Anthropic authentication environment variable Claude Code should receive.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderEndpointAuthHeader {
    /// Injects `ANTHROPIC_AUTH_TOKEN` (used by most third-party Anthropic-compatible gateways
    /// such as DeepSeek, GLM, Kimi, OpenRouter, DashScope, SiliconFlow).
    #[default]
    AuthToken,
    /// Injects `ANTHROPIC_API_KEY` (standard Anthropic API key header `x-api-key`).
    ApiKey,
}

/// Wire protocol spoken by a Codex third-party OpenAI-compatible gateway.
///
/// Modern Codex CLI (`>= 0.173`) requires the OpenAI Responses API (`responses`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderEndpointWireApi {
    /// OpenAI Responses API (`/v1/responses`). Required by Codex CLI `>= 0.173`.
    #[default]
    Responses,
}

/// Optional Claude Code alias mapping (`sonnet` / `opus` / `haiku`) for third-party gateways.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEndpointModelMapping {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub sonnet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub opus: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub haiku: Option<String>,
}

const fn default_disable_nonessential_traffic() -> bool {
    true
}

/// Saved third-party model / compatible gateway profile stored inside `ProviderConfig.endpoints`.
///
/// Strictly non-secret metadata only; never contains plaintext API keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEndpointProfile {
    /// Stable profile identifier (e.g. `ep-deepseek` or ULID-based slug).
    pub id: String,
    /// User-facing display name (e.g. `"DeepSeek 官方"`).
    pub name: String,
    /// Optional preset template slug used to initialize this profile (e.g. `"deepseek"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub preset: Option<String>,
    /// Gateway base URL (`http://` or `https://`), e.g. `https://api.deepseek.com/anthropic`.
    pub base_url: String,
    /// How the API key is resolved at launch / probe time.
    #[serde(default)]
    pub key_source: ProviderEndpointKeySource,
    /// Environment variable name when `keySource == "envVar"` (e.g. `DEEPSEEK_API_KEY`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub env_var_name: Option<String>,
    /// Claude Code auth header selection (`authToken` vs `apiKey`). Ignored by Codex.
    #[serde(default)]
    pub auth_header: ProviderEndpointAuthHeader,
    /// Codex wire API protocol (`responses`). Ignored by Claude Code.
    #[serde(default)]
    pub wire_api: ProviderEndpointWireApi,
    /// Primary default model ID for this gateway (e.g. `deepseek-chat`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_model: Option<String>,
    /// Curated or `/models`-discovered model IDs selectable in Braid's model picker.
    #[serde(default)]
    pub models: Vec<String>,
    /// Optional Claude Code `sonnet` / `opus` / `haiku` model alias mapping.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model_mapping: Option<ProviderEndpointModelMapping>,
    /// When `true` (default), sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` for Claude Code.
    #[serde(default = "default_disable_nonessential_traffic")]
    pub disable_nonessential_traffic: bool,
}

/// Non-secret presence report for an endpoint's configured credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEndpointSecretStatus {
    pub endpoint_id: String,
    /// `true` when a Keychain secret is stored for `(providerId, endpointId)`.
    pub has_keychain_secret: bool,
    /// `true` when the referenced local environment variable (if any) is currently non-empty.
    pub env_var_present: bool,
}

/// Request payload for testing connectivity and fetching `/models` from a gateway profile.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEndpointTestRequest {
    pub provider_id: String,
    pub endpoint: ProviderEndpointProfile,
    /// Optional unsaved plaintext API key used only for this in-memory test call (never stored or logged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub api_key_override: Option<String>,
}

impl std::fmt::Debug for ProviderEndpointTestRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderEndpointTestRequest")
            .field("provider_id", &self.provider_id)
            .field("endpoint", &self.endpoint)
            .field(
                "api_key_override",
                &self.api_key_override.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

/// Outcome of a connectivity test + `/models` discovery call against a third-party gateway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEndpointTestResult {
    pub ok: bool,
    #[ts(type = "number")]
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub status_code: Option<u16>,
    /// Deduplicated model IDs returned by `/models` (empty if endpoint does not expose `/models`).
    #[serde(default)]
    pub models: Vec<String>,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProviderConfig;

    #[test]
    fn provider_endpoint_profile_and_config_round_trip_with_backwards_compat() {
        // Legacy ProviderConfig JSON without endpoint fields must deserialize cleanly.
        let legacy: ProviderConfig = serde_json::from_value(serde_json::json!({
            "processMode": "shared",
            "executable": null,
            "extraArgs": [],
            "env": [],
            "enabled": true,
            "disabledModels": []
        }))
        .unwrap();
        assert_eq!(legacy.active_endpoint_id, None);
        assert!(legacy.endpoints.is_empty());

        let profile = ProviderEndpointProfile {
            id: "ep-deepseek".into(),
            name: "DeepSeek".into(),
            preset: Some("deepseek".into()),
            base_url: "https://api.deepseek.com/anthropic".into(),
            key_source: ProviderEndpointKeySource::Keychain,
            env_var_name: None,
            auth_header: ProviderEndpointAuthHeader::AuthToken,
            wire_api: ProviderEndpointWireApi::Responses,
            default_model: Some("deepseek-chat".into()),
            models: vec!["deepseek-chat".into(), "deepseek-reasoner".into()],
            model_mapping: Some(ProviderEndpointModelMapping {
                sonnet: Some("deepseek-chat".into()),
                opus: Some("deepseek-reasoner".into()),
                haiku: Some("deepseek-chat".into()),
            }),
            disable_nonessential_traffic: true,
        };
        let wire = serde_json::to_value(&profile).unwrap();
        assert_eq!(wire["keySource"], "keychain");
        assert_eq!(wire["authHeader"], "authToken");
        assert_eq!(wire["wireApi"], "responses");
        let parsed: ProviderEndpointProfile = serde_json::from_value(wire).unwrap();
        assert_eq!(parsed, profile);
    }
}
