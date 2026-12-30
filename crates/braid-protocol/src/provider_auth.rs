//! Provider authentication (`/login` & `/logout`) DTOs (contract v1.61).
//!
//! Strictly credential-file free: these types carry only non-secret command
//! guidance, interactive OAuth/device-code URLs, PTY terminal IDs, and
//! authentication provenance labels — never credential file contents or tokens.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ProviderId, ProviderInfo, TerminalId};

/// Interactive login transport supported by a provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderAuthMode {
    /// Native structured RPC login (Codex `app-server` OAuth / Device Code), with PTY fallback.
    Native,
    /// Interactive CLI login executed inside Braid's embedded PTY terminal (local or `ssh -t`).
    Terminal,
    /// Provider does not expose a standard CLI login/logout workflow.
    Unsupported,
}

/// Non-secret authentication capabilities and status provenance for one provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthInfo {
    pub provider_id: ProviderId,
    pub supports_login: bool,
    pub supports_logout: bool,
    pub login_mode: ProviderAuthMode,
    pub is_remote: bool,
    /// Display-ready CLI login command (e.g. `codex login`, `claude auth login`).
    pub login_command: String,
    /// Display-ready CLI logout command when supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub logout_command: Option<String>,
    /// Non-secret provenance label from the latest probe (e.g. `"ChatGPT · Plus"`, `"Claude 订阅"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub auth_source: Option<String>,
    /// True when the CLI requires selecting a sub-provider slug (e.g. `pi auth login <provider>`).
    #[serde(default)]
    pub requires_target: bool,
    /// Common sub-provider target slugs suggested in the UI when `requires_target` is true.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub target_suggestions: Vec<String>,
}

/// Preferred login method requested when calling `provider_auth_login_start`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProviderAuthLoginMethod {
    /// Default best method (Codex local -> browser OAuth, Codex remote -> device code, others -> PTY).
    #[default]
    Default,
    /// Browser OAuth flow (Codex native `chatgpt`).
    Browser,
    /// Device-code verification flow (Codex native `chatgptDeviceCode`).
    DeviceCode,
    /// Interactive CLI inside embedded PTY terminal.
    Terminal,
}

/// Initial response returned by `provider_auth_login_start`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderAuthLoginStartResult {
    /// Codex native browser OAuth flow waiting for callback completion.
    OAuth {
        session_id: String,
        auth_url: String,
    },
    /// Codex native device-code flow waiting for browser verification.
    DeviceCode {
        session_id: String,
        verification_url: String,
        user_code: String,
    },
    /// Embedded interactive PTY running the provider's official login CLI.
    Pty {
        session_id: String,
        terminal_id: TerminalId,
        command_display: String,
    },
    /// Login completed synchronously (e.g. mock or already completed).
    Completed {
        provider: ProviderInfo,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        output: Option<String>,
    },
}

/// Streaming lifecycle events emitted on the `provider_auth_login_start` channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderAuthLoginEvent {
    /// Raw UTF-8 terminal chunk from an interactive PTY login session.
    Output { data: String },
    /// Interactive PTY process exited with `exit_code`.
    Exited {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        exit_code: Option<i32>,
        success: bool,
    },
    /// Terminal or native OAuth/device-code flow settled and provider was re-probed.
    Completed {
        success: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        provider: Option<ProviderInfo>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        auth_source: Option<String>,
    },
}

/// Result returned by `provider_auth_logout`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthLogoutResult {
    pub provider: ProviderInfo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub auth_source: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ProviderCapabilities, ProviderStatus};

    #[test]
    fn serializes_provider_auth_dtos_in_camel_case() {
        let info = ProviderAuthInfo {
            provider_id: "codex".into(),
            supports_login: true,
            supports_logout: true,
            login_mode: ProviderAuthMode::Native,
            is_remote: false,
            login_command: "codex login".into(),
            logout_command: Some("codex logout".into()),
            auth_source: Some("ChatGPT · Plus".into()),
            requires_target: false,
            target_suggestions: vec![],
        };
        let val = serde_json::to_value(&info).unwrap();
        assert_eq!(val["providerId"], "codex");
        assert_eq!(val["loginMode"], "native");
        assert_eq!(val["authSource"], "ChatGPT · Plus");
        assert!(val.get("targetSuggestions").is_none());
        assert_eq!(
            serde_json::from_value::<ProviderAuthInfo>(val).unwrap(),
            info
        );

        let start = ProviderAuthLoginStartResult::DeviceCode {
            session_id: "auth-1".into(),
            verification_url: "https://auth.openai.com/device".into(),
            user_code: "ABCD-1234".into(),
        };
        let start_val = serde_json::to_value(&start).unwrap();
        assert_eq!(start_val["kind"], "deviceCode");
        assert_eq!(
            start_val["verificationUrl"],
            "https://auth.openai.com/device"
        );
        assert_eq!(start_val["userCode"], "ABCD-1234");
        assert_eq!(
            serde_json::from_value::<ProviderAuthLoginStartResult>(start_val).unwrap(),
            start
        );

        let event = ProviderAuthLoginEvent::Completed {
            success: true,
            error: None,
            provider: Some(ProviderInfo {
                id: "codex".into(),
                display_name: "Codex".into(),
                status: ProviderStatus::Ready,
                version: Some("0.180.0".into()),
                executable: Some("codex".into()),
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: true,
                    images: true,
                    slash_commands: true,
                    plan: true,
                    usage: true,
                },
                status_detail: None,
            }),
            auth_source: Some("ChatGPT".into()),
        };
        let ev_val = serde_json::to_value(&event).unwrap();
        assert_eq!(ev_val["type"], "completed");
        assert_eq!(ev_val["authSource"], "ChatGPT");
        assert_eq!(
            serde_json::from_value::<ProviderAuthLoginEvent>(ev_val).unwrap(),
            event
        );
    }
}
