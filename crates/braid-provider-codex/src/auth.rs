//! Native Codex `app-server` login (`account/login/start`, `account/login/cancel`,
//! `account/login/completed`) and logout (`account/logout` with `codex logout` fallback).
//!
//! Strictly credential-file free: delegates all token persistence to the official
//! `codex` process and exposes only OAuth URLs, device codes, and non-secret
//! authentication source labels.

use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::provider_auth::{
    LOGOUT_TIMEOUT, build_remote_env_setup, logout_command, logout_output, run_logout_command,
};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tracing::{debug, warn};

use crate::CodexConfig;
use crate::probe::{INSTALL_GUIDANCE, ProbeAppServerClient};
use crate::types::{AccountInfo, GetAccountResponse};

/// Maximum wall-clock wait for the user to complete a browser OAuth or device-code login.
const LOGIN_WAIT_TIMEOUT: Duration = Duration::from_secs(600);
/// Bounded timeout for sending `account/login/cancel` before tearing down the child process.
const CANCEL_RPC_TIMEOUT: Duration = Duration::from_secs(2);

/// Initial challenge returned by `account/login/start`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexNativeLoginChallenge {
    OAuth {
        login_id: String,
        auth_url: String,
    },
    DeviceCode {
        login_id: String,
        verification_url: String,
        user_code: String,
    },
}

/// Cancellation token for an in-flight native Codex login process.
pub struct CodexNativeLoginCancel {
    cancel_tx: Option<oneshot::Sender<()>>,
    teardown_rx: Option<oneshot::Receiver<()>>,
}

impl CodexNativeLoginCancel {
    /// Signals the background login task to send `account/login/cancel` and tear down
    /// the temporary `codex app-server` child process without waiting.
    pub fn cancel(mut self) {
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
        }
    }

    /// Signals cancellation and awaits child-process teardown up to `timeout` so OAuth
    /// callback ports and subprocesses are reclaimed cleanly before returning or exiting.
    pub async fn cancel_and_wait(mut self, timeout: Duration) {
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
        }
        if let Some(rx) = self.teardown_rx.take() {
            let _ = tokio::time::timeout(timeout, rx).await;
        }
    }
}

/// Live handle to an in-flight native Codex login process.
pub struct CodexNativeLoginHandle {
    cancel_tx: Option<oneshot::Sender<()>>,
    teardown_rx: Option<oneshot::Receiver<()>>,
    pub completion_rx: oneshot::Receiver<Result<()>>,
}

impl CodexNativeLoginHandle {
    /// Signals the background login task to send `account/login/cancel` and tear down
    /// the temporary `codex app-server` child process.
    pub fn cancel(mut self) {
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
        }
    }

    /// Splits this handle into a cancel token and the completion receiver.
    pub fn split(self) -> (CodexNativeLoginCancel, oneshot::Receiver<Result<()>>) {
        (
            CodexNativeLoginCancel {
                cancel_tx: self.cancel_tx,
                teardown_rx: self.teardown_rx,
            },
            self.completion_rx,
        )
    }
}

/// Derives a concise non-secret provenance label from `account/read` metadata.
pub fn format_codex_auth_source(account: &GetAccountResponse) -> Option<String> {
    match &account.account {
        Some(AccountInfo::Chatgpt { plan_type, .. }) => {
            let plan = plan_type
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("unknown"));
            match plan {
                Some(plan) => Some(format!("ChatGPT · {}", capitalize_plan(plan))),
                None => Some("ChatGPT 订阅".to_owned()),
            }
        }
        Some(AccountInfo::ApiKey) => Some("OpenAI API Key".to_owned()),
        Some(AccountInfo::AmazonBedrock { .. }) => Some("Amazon Bedrock".to_owned()),
        Some(AccountInfo::Gcp) => Some("Google Cloud".to_owned()),
        Some(AccountInfo::Other) => Some("Codex 账号".to_owned()),
        None if !account.requires_openai_auth => Some("自定义模型网关".to_owned()),
        None => None,
    }
}

fn capitalize_plan(raw: &str) -> String {
    let mut chars = raw.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

/// Starts a native `codex app-server` OAuth (`chatgpt`) or device-code
/// (`chatgptDeviceCode`) login flow and spawns a background reader that resolves
/// `completion_rx` once `account/login/completed` arrives.
pub async fn start_codex_native_login(
    config: &CodexConfig,
    use_device_code: bool,
) -> Result<(CodexNativeLoginChallenge, CodexNativeLoginHandle)> {
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

    let mut client = ProbeAppServerClient::spawn(&executable, config).await?;
    if let Err(err) = client.initialize().await {
        client.shutdown().await;
        return Err(err);
    }

    let params = if use_device_code {
        json!({ "type": "chatgptDeviceCode" })
    } else {
        json!({ "type": "chatgpt" })
    };

    let response = match client.request("account/login/start", params).await {
        Ok(val) => val,
        Err(err) => {
            client.shutdown().await;
            return Err(err);
        }
    };

    let challenge = match parse_login_start_response(&response) {
        Ok(c) => c,
        Err(err) => {
            client.shutdown().await;
            return Err(err);
        }
    };

    let login_id = match &challenge {
        CodexNativeLoginChallenge::OAuth { login_id, .. }
        | CodexNativeLoginChallenge::DeviceCode { login_id, .. } => login_id.clone(),
    };

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    let (done_tx, done_rx) = oneshot::channel::<Result<()>>();
    let (teardown_tx, teardown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + LOGIN_WAIT_TIMEOUT;
        let outcome = loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                let _ = tokio::time::timeout(
                    CANCEL_RPC_TIMEOUT,
                    client.request("account/login/cancel", json!({ "loginId": login_id })),
                )
                .await;
                break Err(BraidError::new(
                    BraidError::INTERNAL,
                    "Codex 登录超时（10 分钟），请重试。",
                ));
            }
            tokio::select! {
                _ = &mut cancel_rx => {
                    debug!(login_id = %login_id, "Cancelling native Codex login");
                    let _ = tokio::time::timeout(
                        CANCEL_RPC_TIMEOUT,
                        client.request("account/login/cancel", json!({ "loginId": login_id })),
                    )
                    .await;
                    break Err(BraidError::new(BraidError::CONFLICT, "已取消登录。"));
                }
                msg = client.read_next_json_message(remaining) => {
                    match msg {
                        Ok(Some(val)) => {
                            if let Some(res) = parse_login_completed(&val, &login_id) {
                                break res;
                            }
                        }
                        Ok(None) => {
                            break Err(BraidError::new(
                                BraidError::PROVIDER_UNAVAILABLE,
                                "Codex 登录进程提前退出，未收到完成通知。",
                            ));
                        }
                        Err(err) => break Err(err),
                    }
                }
            }
        };
        client.shutdown().await;
        let _ = done_tx.send(outcome);
        let _ = teardown_tx.send(());
    });

    Ok((
        challenge,
        CodexNativeLoginHandle {
            cancel_tx: Some(cancel_tx),
            teardown_rx: Some(teardown_rx),
            completion_rx: done_rx,
        },
    ))
}

fn parse_login_start_response(val: &Value) -> Result<CodexNativeLoginChallenge> {
    let kind = val.get("type").and_then(Value::as_str).unwrap_or_default();
    match kind {
        "chatgpt" => {
            let login_id = val
                .get("loginId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        "Codex `account/login/start` 缺少 loginId。",
                    )
                })?;
            let auth_url = val
                .get("authUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        "Codex `account/login/start` 缺少 authUrl。",
                    )
                })?;
            Ok(CodexNativeLoginChallenge::OAuth {
                login_id: login_id.to_owned(),
                auth_url: auth_url.to_owned(),
            })
        }
        "chatgptDeviceCode" => {
            let login_id = val
                .get("loginId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        "Codex `account/login/start` 缺少 loginId。",
                    )
                })?;
            let verification_url = val
                .get("verificationUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        "Codex `account/login/start` 缺少 verificationUrl。",
                    )
                })?;
            let user_code = val
                .get("userCode")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        "Codex `account/login/start` 缺少 userCode。",
                    )
                })?;
            Ok(CodexNativeLoginChallenge::DeviceCode {
                login_id: login_id.to_owned(),
                verification_url: verification_url.to_owned(),
                user_code: user_code.to_owned(),
            })
        }
        other => Err(BraidError::new(
            BraidError::INTERNAL,
            format!("Codex `account/login/start` 返回了未预期的登录类型：{other}"),
        )),
    }
}

fn parse_login_completed(val: &Value, expected_login_id: &str) -> Option<Result<()>> {
    let method = val.get("method").and_then(Value::as_str)?;
    if method != "account/login/completed" {
        return None;
    }
    let params = val.get("params")?;
    if let Some(id) = params.get("loginId").and_then(Value::as_str)
        && !id.is_empty()
        && id != expected_login_id
    {
        return None;
    }
    let success = params
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if success {
        Some(Ok(()))
    } else {
        let error = params
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Codex 登录未完成或被拒绝。");
        Some(Err(BraidError::new(BraidError::INTERNAL, error)))
    }
}

/// Logs out of Codex via `app-server` `account/logout`, falling back to `codex logout`.
pub(crate) async fn logout_codex(config: &CodexConfig) -> Result<Option<String>> {
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

    if let Ok(mut client) = ProbeAppServerClient::spawn(&executable, config).await {
        let rpc_res = async {
            client.initialize().await?;
            client.request("account/logout", json!({})).await
        }
        .await;
        client.shutdown().await;
        match rpc_res {
            Ok(_) => return Ok(Some("已退出 Codex 账号登录。".to_owned())),
            Err(err) => {
                warn!(error = %err, "Codex app-server account/logout failed; falling back to `codex logout` CLI");
            }
        }
    }

    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let env_setup = build_remote_env_setup(&config.env);
        let output = if env_setup.is_empty() {
            ssh.agent_output_with_timeout(program, &["logout"], LOGOUT_TIMEOUT)
                .await
        } else {
            ssh.agent_output_with_setup(program, &["logout"], &env_setup, LOGOUT_TIMEOUT)
                .await
        }
        .map_err(braid_core::ssh::map_ssh_error)?;
        return logout_output(crate::DISPLAY_NAME, output);
    }

    let mut command = logout_command(&executable, &["logout"]);
    command.envs(config.env.iter().cloned());
    run_logout_command(crate::DISPLAY_NAME, command).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_codex_auth_source_labels() {
        let plus = GetAccountResponse {
            account: Some(AccountInfo::Chatgpt {
                email: Some("alice@example.com".into()),
                plan_type: Some("plus".into()),
                workspace_name: None,
            }),
            requires_openai_auth: true,
            user_id: None,
        };
        assert_eq!(
            format_codex_auth_source(&plus).as_deref(),
            Some("ChatGPT · Plus")
        );

        let api_key = GetAccountResponse {
            account: Some(AccountInfo::ApiKey),
            requires_openai_auth: true,
            user_id: None,
        };
        assert_eq!(
            format_codex_auth_source(&api_key).as_deref(),
            Some("OpenAI API Key")
        );

        let gateway = GetAccountResponse {
            account: None,
            requires_openai_auth: false,
            user_id: None,
        };
        assert_eq!(
            format_codex_auth_source(&gateway).as_deref(),
            Some("自定义模型网关")
        );
    }

    #[test]
    fn parses_oauth_device_code_and_completion_notifications() {
        let oauth = parse_login_start_response(&json!({
            "type": "chatgpt",
            "loginId": "login-1",
            "authUrl": "https://auth.openai.com/authorize?foo=1"
        }))
        .unwrap();
        assert_eq!(
            oauth,
            CodexNativeLoginChallenge::OAuth {
                login_id: "login-1".into(),
                auth_url: "https://auth.openai.com/authorize?foo=1".into(),
            }
        );

        let device = parse_login_start_response(&json!({
            "type": "chatgptDeviceCode",
            "loginId": "login-2",
            "verificationUrl": "https://auth.openai.com/codex/device",
            "userCode": "WXYZ-9876"
        }))
        .unwrap();
        assert_eq!(
            device,
            CodexNativeLoginChallenge::DeviceCode {
                login_id: "login-2".into(),
                verification_url: "https://auth.openai.com/codex/device".into(),
                user_code: "WXYZ-9876".into(),
            }
        );

        assert!(
            parse_login_completed(
                &json!({
                    "method": "account/login/completed",
                    "params": { "loginId": "login-1", "success": true }
                }),
                "login-1"
            )
            .unwrap()
            .is_ok()
        );

        let err = parse_login_completed(
            &json!({
                "method": "account/login/completed",
                "params": { "loginId": "login-1", "success": false, "error": "cancelled" }
            }),
            "login-1",
        )
        .unwrap()
        .unwrap_err();
        assert!(err.message.contains("cancelled"));
    }
}
