//! Executable discovery, version inspection, dual-path zero-credential auth probing
//! (official Claude subscription + API Key / third-party gateways such as DeepSeek),
//! metadata discovery, and `claude update` execution.
//!
//! Strictly credential-file free: NEVER reads `~/.claude.json`, `~/.claude/.credentials.json`,
//! or OS Keychain, and NEVER logs `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` values.
//! All probe handshakes pass `--no-session-persistence` and send zero user prompts
//! (0 API tokens consumed).

use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::process::spawn_agent_with_options;
use braid_protocol::{ModelInfo, ProviderCapabilities, ProviderInfo, ProviderStatus, SlashCommand};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use tokio::process::Command;
use tracing::debug;

use crate::PROVIDER_ID;
use crate::launch::{
    ClaudeCliCapabilities, ClaudeConfig, STRIPPED_ENV_VARS, build_probe_spawn_options,
    build_remote_env_setup_full, has_gateway_or_api_key_env, resolve_spawn_target,
};
#[cfg(test)]
use crate::models::build_claude_models;
use crate::models::{
    build_claude_models_with_endpoint, convert_claude_commands, convert_slash_command_names,
    is_standard_claude_model,
};
use crate::raw_log::RawLogWriter;
use crate::transport::{ClaudeTransport, ClaudeTransportHandler};
use crate::types::{
    ClaudeAccountInfo, ClaudeAuthStatus, ClaudeInboundControlRequest, ClaudeInitializeResponse,
    ClaudeSystemInit,
};

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const HELP_TIMEOUT: Duration = Duration::from_secs(5);
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Guidance shown when `claude` cannot be found on the machine.
pub const INSTALL_GUIDANCE: &str = "未找到 Claude Code CLI (claude)。请安装官方 Claude Code（如通过官方安装脚本或 `npm i -g @anthropic-ai/claude-code`）并确保 `claude` 在 PATH 或 ~/.local/bin 中，然后重试。";

/// Guidance shown when `claude` cannot be found on the remote SSH host.
pub const REMOTE_INSTALL_GUIDANCE: &str = "未在远端主机找到 Claude Code CLI (claude)。请在远端安装 Claude Code 或配置远端可执行文件路径后重试。";

/// Guidance shown when neither an official Claude subscription login nor an API Key /
/// third-party Anthropic-compatible gateway is configured.
///
/// Keeps `` `claude auth login` `` as the first backticked command so the Settings UI
/// login copy button extracts it automatically.
pub const LOGIN_GUIDANCE: &str = "尚未登录 Claude Code 或配置 API Key / 第三方网关。请在终端运行 `claude auth login` 登录官方账号，或在设置中配置 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL（如 DeepSeek 等 Anthropic 兼容网关环境变量）后重试。";

/// Guidance shown when remote `claude` is installed but unauthenticated.
pub const REMOTE_LOGIN_GUIDANCE: &str = "远端尚未登录 Claude Code 或配置 API Key / 第三方网关。请在远端终端运行 claude auth login 登录官方账号，或配置 ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL 后重试。";

fn install_guidance(config: &ClaudeConfig) -> &'static str {
    if config.is_remote() {
        REMOTE_INSTALL_GUIDANCE
    } else {
        INSTALL_GUIDANCE
    }
}

fn login_guidance(config: &ClaudeConfig) -> &'static str {
    if config.is_remote() {
        REMOTE_LOGIN_GUIDANCE
    } else {
        LOGIN_GUIDANCE
    }
}

fn is_remote_not_found(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not found") || lower.contains("no such file or directory")
}

/// Capabilities advertised by the native Claude Code `stream-json` adapter.
pub fn claude_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        load_session: true,
        set_model: true,
        set_mode: true,
        images: true,
        slash_commands: true,
        plan: true,
        usage: true,
    }
}

/// Output of a full [`probe_claude`] execution, carrying optional warm caches.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub info: ProviderInfo,
    pub models: Option<Vec<ModelInfo>>,
    pub commands: Option<Vec<SlashCommand>>,
    pub cli_capabilities: Option<ClaudeCliCapabilities>,
    pub auth_source: Option<String>,
}

/// Parses optional CLI flags supported by `claude` from `claude --help` output.
///
/// Returns `None` when the output does not resemble Claude Code's help text so
/// callers fall back cleanly to [`ClaudeCliCapabilities::default`].
pub fn parse_cli_capabilities(stdout: &str, stderr: &str) -> Option<ClaudeCliCapabilities> {
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if !combined.contains("usage:")
        && !combined.contains("options:")
        && !combined.contains("--output-format")
    {
        return None;
    }
    Some(ClaudeCliCapabilities {
        forward_subagent_text: combined.contains("--forward-subagent-text"),
        effort: combined.contains("--effort"),
        fork_session: combined.contains("--fork-session"),
    })
}

/// Probes optional CLI flags via `claude --help` (strictly offline, zero tokens).
pub async fn probe_cli_capabilities(
    executable: &Path,
    config: &ClaudeConfig,
) -> ClaudeCliCapabilities {
    match run_claude_cli(executable, config, &["--help"], HELP_TIMEOUT).await {
        Ok(out) => {
            if let Some(caps) = parse_cli_capabilities(&out.stdout, &out.stderr) {
                debug!(
                    forward_subagent_text = caps.forward_subagent_text,
                    effort = caps.effort,
                    fork_session = caps.fork_session,
                    "Detected Claude Code CLI flag capabilities"
                );
                caps
            } else {
                ClaudeCliCapabilities::default()
            }
        }
        Err(err) => {
            debug!(error = ?err, "claude --help unavailable; using default CLI flag capabilities");
            ClaudeCliCapabilities::default()
        }
    }
}

/// Parses a version string from `claude --version` output
/// (e.g. `"2.1.341 (Claude Code)"` -> `Some("2.1.341")`).
pub fn parse_version_output(stdout: &str, stderr: &str) -> Option<String> {
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;

    for token in first_line.split_whitespace() {
        let cleaned = token
            .trim_start_matches('v')
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-');
        if cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Some(cleaned.to_string());
        }
    }
    Some(first_line.to_string())
}

/// Parses `claude auth status` output (JSON by default on `claude 2.1+`, or plain text fallback).
pub fn parse_auth_status_output(stdout: &str, stderr: &str) -> Option<ClaudeAuthStatus> {
    for raw in [stdout, stderr] {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<ClaudeAuthStatus>(trimmed) {
            return Some(parsed);
        }
        if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}'))
            && end > start
            && let Ok(parsed) = serde_json::from_str::<ClaudeAuthStatus>(&trimmed[start..=end])
        {
            return Some(parsed);
        }
    }

    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if combined.contains("not logged in")
        || combined.contains("logged out")
        || combined.contains("unauthenticated")
    {
        return Some(ClaudeAuthStatus {
            logged_in: false,
            auth_method: Some("none".to_string()),
            ..Default::default()
        });
    }
    if combined.contains("logged in") || combined.contains("authenticated") {
        return Some(ClaudeAuthStatus {
            logged_in: true,
            ..Default::default()
        });
    }
    None
}

/// Pure readiness evaluation combining `claude auth status`, zero-token `initialize`
/// handshake metadata, and gateway/API-Key environment presence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadinessDecision {
    pub ready: bool,
    pub active_model: Option<String>,
}

/// Evaluates whether Claude Code is ready to serve requests under either:
/// 1. Official Claude subscription (`claude auth status` `loggedIn: true`), OR
/// 2. API Key / third-party Anthropic-compatible gateway (e.g. DeepSeek, OpenRouter,
///    LiteLLM, Bedrock, Vertex, Foundry) detected via zero-token `initialize` handshake
///    or environment variables (`ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` /
///    `ANTHROPIC_AUTH_TOKEN`).
pub fn evaluate_readiness(
    auth_status: Option<&ClaudeAuthStatus>,
    init_resp: Option<&ClaudeInitializeResponse>,
    system_init: Option<&ClaudeSystemInit>,
    config_env: &[(String, String)],
    check_process_env: bool,
) -> ReadinessDecision {
    let official_logged_in = auth_status.is_some_and(|a| a.logged_in);

    let account_authed = init_resp
        .and_then(|r| r.account.as_ref())
        .is_some_and(account_has_credentials);

    let system_init_authed = system_init.is_some_and(|s| {
        let key_src_ok = s
            .api_key_source
            .as_deref()
            .map(str::trim)
            .is_some_and(|src| !src.is_empty() && !src.eq_ignore_ascii_case("none"));
        let custom_model_ok = s
            .model
            .as_deref()
            .map(str::trim)
            .is_some_and(|m| !m.is_empty() && !is_standard_claude_model(m));
        key_src_ok || custom_model_ok
    });

    let env_gateway_ready = has_gateway_or_api_key_env(config_env, check_process_env);

    let active_model = system_init
        .and_then(|s| s.model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            init_resp
                .and_then(|r| r.model.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            init_resp.and_then(|r| {
                r.models
                    .iter()
                    .find(|m| m.value.eq_ignore_ascii_case("default"))
                    .and_then(|m| m.resolved_model.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
        })
        .map(ToString::to_string);

    ReadinessDecision {
        ready: official_logged_in || account_authed || system_init_authed || env_gateway_ready,
        active_model,
    }
}

fn account_has_credentials(account: &ClaudeAccountInfo) -> bool {
    let has_token = account
        .token_source
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"));
    let has_api_key = account
        .api_key_source
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"));
    let has_third_party_provider = account
        .api_provider
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("firstparty"));
    let has_identity = account
        .email
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
        || account
            .subscription_type
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());

    has_token || has_api_key || has_third_party_provider || has_identity
}

fn build_provider_info(
    config: &ClaudeConfig,
    status: ProviderStatus,
    version: Option<String>,
    executable: Option<String>,
    status_detail: Option<String>,
) -> ProviderInfo {
    ProviderInfo {
        id: config
            .remote_id()
            .unwrap_or_else(|| PROVIDER_ID.to_string()),
        display_name: config.display_name(),
        status,
        version,
        executable,
        capabilities: claude_capabilities(),
        status_detail,
    }
}

#[derive(Debug)]
struct CliOutput {
    exit_code: Option<i32>,
    success: bool,
    stdout: String,
    stderr: String,
}

#[derive(Debug)]
enum CliRunError {
    NotFound,
    Spawn(io::Error),
    Timeout(Duration),
}

async fn run_claude_cli(
    executable: &Path,
    config: &ClaudeConfig,
    cli_args: &[&str],
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let env_setup = build_remote_env_setup_full(
            &config.env,
            &config.env_remove,
            &config.remote_env_aliases,
        );
        let output = match ssh
            .agent_output_with_setup(program, cli_args, &env_setup, timeout)
            .await
        {
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if output.status.code() == Some(127)
                    || (!output.status.success() && is_remote_not_found(&stderr))
                {
                    return Err(CliRunError::NotFound);
                }
                output
            }
            Err(braid_core::ssh::SshError::Timeout) => return Err(CliRunError::Timeout(timeout)),
            Err(error) => return Err(CliRunError::Spawn(io::Error::other(error))),
        };
        return Ok(CliOutput {
            exit_code: output.status.code(),
            success: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        });
    }

    let owned_args: Vec<String> = cli_args.iter().map(|s| (*s).to_string()).collect();
    let (program, args) = resolve_spawn_target(executable, owned_args);
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for stripped in STRIPPED_ENV_VARS {
        cmd.env_remove(stripped);
    }
    for stripped in &config.env_remove {
        cmd.env_remove(stripped);
    }
    for (k, v) in &config.env {
        cmd.env(k, v);
    }

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            CliRunError::NotFound
        } else {
            CliRunError::Spawn(err)
        }
    })?;

    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => Ok(CliOutput {
            exit_code: output.status.code(),
            success: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }),
        Ok(Err(err)) => Err(CliRunError::Spawn(err)),
        Err(_) => Err(CliRunError::Timeout(timeout)),
    }
}

/// Runs `claude update` (local or remote SSH) via Braid's bounded updater helpers.
/// Derives a concise non-secret authentication provenance label from Claude's probe
/// metadata and configured environment variable presence (never reading secret values).
pub fn detect_claude_auth_source(
    auth_status: Option<&ClaudeAuthStatus>,
    init_resp: Option<&ClaudeInitializeResponse>,
    system_init: Option<&ClaudeSystemInit>,
    config_env: &[(String, String)],
    check_process_env: bool,
) -> Option<String> {
    let has_env_key = |key: &str| {
        if let Some((_, val)) = config_env.iter().rev().find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case(key)
            } else {
                k == key
            }
        }) {
            return !val.trim().is_empty();
        }
        check_process_env
            && std::env::var(key)
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false)
    };

    if has_env_key("ANTHROPIC_BASE_URL") {
        return Some("第三方兼容网关".to_owned());
    }
    if has_env_key("CLAUDE_CODE_USE_BEDROCK")
        || has_env_key("CLAUDE_CODE_USE_VERTEX")
        || has_env_key("CLAUDE_CODE_USE_FOUNDRY")
    {
        return Some("云托管网关".to_owned());
    }
    if has_env_key("ANTHROPIC_API_KEY") || has_env_key("ANTHROPIC_AUTH_TOKEN") {
        return Some("Anthropic API Key".to_owned());
    }
    if let Some(status) = auth_status
        && status.logged_in
    {
        let method = status
            .auth_method
            .as_deref()
            .map(str::trim)
            .unwrap_or_default();
        if method.eq_ignore_ascii_case("console") {
            return Some("Anthropic Console".to_owned());
        }
        if method.eq_ignore_ascii_case("apiKey") || method.eq_ignore_ascii_case("api_key") {
            return Some("Anthropic API Key".to_owned());
        }
        return Some("Claude 订阅".to_owned());
    }
    if system_init.is_some_and(|s| {
        s.model
            .as_deref()
            .map(str::trim)
            .is_some_and(|m| !m.is_empty() && !is_standard_claude_model(m))
    }) {
        return Some("第三方兼容网关".to_owned());
    }
    if init_resp
        .and_then(|r| r.account.as_ref())
        .is_some_and(account_has_credentials)
        || system_init.is_some_and(|s| {
            s.api_key_source
                .as_deref()
                .map(str::trim)
                .is_some_and(|src| !src.is_empty() && !src.eq_ignore_ascii_case("none"))
        })
    {
        return Some("Claude 账号".to_owned());
    }
    None
}

pub(crate) async fn logout_claude(config: &ClaudeConfig) -> Result<Option<String>> {
    use braid_core::provider_auth::{
        LOGOUT_TIMEOUT, logout_command, logout_output, run_logout_command,
    };

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let env_setup = build_remote_env_setup_full(
            &config.env,
            &config.env_remove,
            &config.remote_env_aliases,
        );
        let output = ssh
            .agent_output_with_setup(program, &["auth", "logout"], &env_setup, LOGOUT_TIMEOUT)
            .await
            .map_err(braid_core::ssh::map_ssh_error)?;
        return logout_output(&config.display_name(), output);
    }

    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let (program, args) =
        resolve_spawn_target(&executable, vec!["auth".to_string(), "logout".to_string()]);
    let mut command = logout_command(&program, &args);
    for stripped in STRIPPED_ENV_VARS {
        command.env_remove(stripped);
    }
    command.envs(config.env.iter().cloned());
    run_logout_command(crate::DISPLAY_NAME, command).await
}

pub(crate) async fn update_claude(config: &ClaudeConfig) -> Result<Option<String>> {
    use braid_core::updater::{UPDATE_TIMEOUT, run_update, update_command, update_output};

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let env_setup = build_remote_env_setup_full(
            &config.env,
            &config.env_remove,
            &config.remote_env_aliases,
        );
        let output = ssh
            .agent_output_with_setup(program, &["update"], &env_setup, UPDATE_TIMEOUT)
            .await
            .map_err(braid_core::ssh::map_ssh_error)?;
        return update_output(&config.display_name(), output);
    }

    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let (program, args) = resolve_spawn_target(&executable, vec!["update".to_string()]);
    let mut command = update_command(&program, &args);
    for stripped in STRIPPED_ENV_VARS {
        command.env_remove(stripped);
    }
    command.envs(config.env.iter().cloned());
    run_update(crate::DISPLAY_NAME, command).await
}

/// Probes Claude Code installation, version, authentication (official subscription OR
/// API Key / DeepSeek third-party gateway), and model/command metadata.
pub async fn probe_claude(config: &ClaudeConfig) -> ProbeOutcome {
    probe_claude_with_env_check(config, true).await
}

pub(crate) async fn probe_claude_with_env_check(
    config: &ClaudeConfig,
    check_process_env: bool,
) -> ProbeOutcome {
    let Some(executable) = config.resolved_executable() else {
        let detail = match &config.executable {
            Some(configured) => format!(
                "配置的 claude 可执行文件不存在：{}。{}",
                configured.display(),
                install_guidance(config)
            ),
            None => install_guidance(config).to_string(),
        };
        return ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::NotInstalled,
                None,
                None,
                Some(detail),
            ),
            models: None,
            commands: None,
            cli_capabilities: None,
            auth_source: None,
        };
    };

    let exe_str = executable.to_string_lossy().into_owned();
    debug!(executable = %exe_str, remote = config.is_remote(), "Probing Claude Code CLI");

    let version = match run_claude_cli(&executable, config, &["--version"], VERSION_TIMEOUT).await {
        Ok(out) if out.success => parse_version_output(&out.stdout, &out.stderr),
        Ok(out) => {
            let snippet = first_non_empty_line(&out.stderr, &out.stdout)
                .unwrap_or_else(|| format!("exit code {:?}", out.exit_code));
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("执行 `claude --version` 失败：{snippet}")),
                ),
                models: None,
                commands: None,
                cli_capabilities: None,
                auth_source: None,
            };
        }
        Err(CliRunError::NotFound) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::NotInstalled,
                    None,
                    None,
                    Some(install_guidance(config).to_string()),
                ),
                models: None,
                commands: None,
                cli_capabilities: None,
                auth_source: None,
            };
        }
        Err(CliRunError::Timeout(dur)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!(
                        "执行 `claude --version` 超时（{}s）。",
                        dur.as_secs()
                    )),
                ),
                models: None,
                commands: None,
                cli_capabilities: None,
                auth_source: None,
            };
        }
        Err(CliRunError::Spawn(err)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("启动 `claude --version` 失败：{err}")),
                ),
                models: None,
                commands: None,
                cli_capabilities: None,
                auth_source: None,
            };
        }
    };

    let cli_capabilities = probe_cli_capabilities(&executable, config).await;

    // Step 1: Run `claude auth status` (zero credentials read from disk).
    let auth_status = match run_claude_cli(
        &executable,
        config,
        &["auth", "status"],
        AUTH_STATUS_TIMEOUT,
    )
    .await
    {
        Ok(out) => parse_auth_status_output(&out.stdout, &out.stderr),
        Err(err) => {
            debug!(error = ?err, "claude auth status unavailable; falling back to stream-json handshake");
            None
        }
    };

    // Step 2: Run zero-token `--no-session-persistence` stream-json `initialize` handshake
    // to inspect available models, slash commands, and non-secret account/gateway provenance.
    let handshake = match query_handshake_via_stream_json(&executable, config, None).await {
        Ok(h) => Some(h),
        Err(err) => {
            debug!(error = %err, "Zero-token Claude initialize handshake did not complete");
            None
        }
    };

    let init_resp = handshake.as_ref().and_then(|h| h.init_response.as_ref());
    let system_init = handshake.as_ref().and_then(|h| h.system_init.as_ref());
    let decision = evaluate_readiness(
        auth_status.as_ref(),
        init_resp,
        system_init,
        &config.env,
        check_process_env,
    );

    if config.endpoint_missing_secret {
        return ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::NotLoggedIn,
                version,
                Some(exe_str),
                Some(
                    "当前激活的第三方模型网关尚未配置 API Key，请在设置中填入密钥或确认环境变量已设置。".into(),
                ),
            ),
            models: None,
            commands: None,
            cli_capabilities: Some(cli_capabilities),
            auth_source: config
                .endpoint_label
                .as_deref()
                .map(|label| format!("第三方网关 · {label}")),
        };
    }

    if decision.ready {
        let init_models = init_resp.map(|r| r.models.as_slice()).unwrap_or(&[]);
        let models = build_claude_models_with_endpoint(
            init_models,
            decision.active_model.as_deref(),
            &config.env,
            &config.custom_models,
            config.endpoint_label.is_some() && !config.custom_models.is_empty(),
            check_process_env,
        );
        let commands = extract_commands_from_handshake(handshake.as_ref());
        let auth_source = config
            .endpoint_label
            .as_deref()
            .map(|label| format!("第三方网关 · {label}"))
            .or_else(|| {
                detect_claude_auth_source(
                    auth_status.as_ref(),
                    init_resp,
                    system_init,
                    &config.env,
                    check_process_env,
                )
            });
        ProbeOutcome {
            info: build_provider_info(config, ProviderStatus::Ready, version, Some(exe_str), None),
            models: Some(models),
            commands: (!commands.is_empty()).then_some(commands),
            cli_capabilities: Some(cli_capabilities),
            auth_source,
        }
    } else {
        ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::NotLoggedIn,
                version,
                Some(exe_str),
                Some(login_guidance(config).to_string()),
            ),
            models: None,
            commands: None,
            cli_capabilities: Some(cli_capabilities),
            auth_source: None,
        }
    }
}

/// Fetches Claude Code models via a short-lived zero-token `--no-session-persistence`
/// `initialize` handshake (falling back to standard + env models if handshake omits them).
pub async fn fetch_claude_models(config: &ClaudeConfig) -> Result<Vec<ModelInfo>> {
    let executable = config.resolved_executable().ok_or_else(|| {
        BraidError::new(BraidError::PROVIDER_UNAVAILABLE, install_guidance(config))
    })?;

    let handshake = query_handshake_via_stream_json(&executable, config, None).await?;
    let init_resp = handshake.init_response.as_ref();
    let system_init = handshake.system_init.as_ref();
    let decision = evaluate_readiness(None, init_resp, system_init, &config.env, true);
    let init_models = init_resp.map(|r| r.models.as_slice()).unwrap_or(&[]);
    Ok(build_claude_models_with_endpoint(
        init_models,
        decision.active_model.as_deref(),
        &config.env,
        &config.custom_models,
        config.endpoint_label.is_some() && !config.custom_models.is_empty(),
        true,
    ))
}

/// Fetches available slash commands in `cwd` via a short-lived zero-token
/// `--no-session-persistence` `initialize` handshake.
pub async fn fetch_claude_commands(
    config: &ClaudeConfig,
    cwd: Option<&Path>,
) -> Result<Vec<SlashCommand>> {
    let executable = config.resolved_executable().ok_or_else(|| {
        BraidError::new(BraidError::PROVIDER_UNAVAILABLE, install_guidance(config))
    })?;

    let effective_cwd: Option<PathBuf> = if config.is_remote() {
        cwd.map(Path::to_path_buf)
    } else {
        Some(
            cwd.filter(|dir| dir.is_dir())
                .map(Path::to_path_buf)
                .unwrap_or_else(std::env::temp_dir),
        )
    };

    let handshake =
        query_handshake_via_stream_json(&executable, config, effective_cwd.as_deref()).await?;
    Ok(extract_commands_from_handshake(Some(&handshake)))
}

#[derive(Debug, Default)]
pub(crate) struct HandshakeResult {
    pub init_response: Option<ClaudeInitializeResponse>,
    pub system_init: Option<ClaudeSystemInit>,
}

fn extract_commands_from_handshake(handshake: Option<&HandshakeResult>) -> Vec<SlashCommand> {
    let Some(h) = handshake else {
        return Vec::new();
    };
    if let Some(init) = h.init_response.as_ref()
        && !init.commands.is_empty()
    {
        return convert_claude_commands(&init.commands);
    }
    if let Some(sys) = h.system_init.as_ref()
        && !sys.slash_commands.is_empty()
    {
        return convert_slash_command_names(&sys.slash_commands);
    }
    Vec::new()
}

struct EphemeralHandshakeHandler {
    transport: Mutex<Option<ClaudeTransport>>,
    system_init: Mutex<Option<ClaudeSystemInit>>,
}

impl ClaudeTransportHandler for EphemeralHandshakeHandler {
    fn on_control_request(&self, request: ClaudeInboundControlRequest) {
        if !request.request_id.is_empty()
            && let Some(transport) = self.transport.lock().clone()
        {
            let _ = transport.send_control_response_error(
                &request.request_id,
                "Ephemeral probe does not accept interactive control requests",
            );
        }
    }

    fn on_frame(&self, frame_type: &str, raw: Value) {
        if frame_type == "system"
            && raw.get("subtype").and_then(Value::as_str) == Some("init")
            && let Ok(parsed) = serde_json::from_value::<ClaudeSystemInit>(raw)
        {
            *self.system_init.lock() = Some(parsed);
        }
    }

    fn on_closed(&self, _reason: String, _intentional: bool) {}
}

pub(crate) async fn query_handshake_via_stream_json(
    executable: &Path,
    config: &ClaudeConfig,
    cwd: Option<&Path>,
) -> Result<HandshakeResult> {
    let options = build_probe_spawn_options(executable, config, cwd)?;
    let process = spawn_agent_with_options(&options)?;
    let handler = Arc::new(EphemeralHandshakeHandler {
        transport: Mutex::new(None),
        system_init: Mutex::new(None),
    });
    let transport = ClaudeTransport::spawn(
        process,
        RawLogWriter::noop(),
        Arc::clone(&handler) as Arc<dyn ClaudeTransportHandler>,
    )
    .map_err(BraidError::from)?;
    *handler.transport.lock() = Some(transport.clone());

    let result = transport
        .control_request("initialize", Map::new(), Some(PROBE_HANDSHAKE_TIMEOUT))
        .await;

    transport.shutdown(PROBE_SHUTDOWN_GRACE).await;

    let init_response = match result {
        Ok(Some(val)) => serde_json::from_value::<ClaudeInitializeResponse>(val).ok(),
        Ok(None) => Some(ClaudeInitializeResponse::default()),
        Err(err) => {
            // If the CLI emitted a spontaneous `system/init` frame before exiting, preserve it.
            let captured_sys = handler.system_init.lock().clone();
            if captured_sys.is_some() {
                return Ok(HandshakeResult {
                    init_response: None,
                    system_init: captured_sys,
                });
            }
            return Err(BraidError::from(err));
        }
    };

    Ok(HandshakeResult {
        init_response,
        system_init: handler.system_init.lock().clone(),
    })
}

fn first_non_empty_line(stderr: &str, stdout: &str) -> Option<String> {
    stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| {
            let mut out: String = line.chars().take(200).collect();
            if line.chars().count() > 200 {
                out.push_str("...");
            }
            out
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ClaudeModelEntry;

    #[test]
    fn parses_claude_version_and_auth_status_variants() {
        assert_eq!(
            parse_version_output("2.1.341 (Claude Code)\r\n", ""),
            Some("2.1.341".into())
        );
        assert_eq!(
            parse_version_output("claude v2.2.0-beta.1\n", ""),
            Some("2.2.0-beta.1".into())
        );
        assert_eq!(parse_version_output("   \n", ""), None);

        let authed = parse_auth_status_output(
            r#"{"loggedIn": true, "authMethod": "oauth_token", "apiProvider": "firstParty"}"#,
            "",
        )
        .unwrap();
        assert!(authed.logged_in);
        assert_eq!(authed.auth_method.as_deref(), Some("oauth_token"));

        let unauthed = parse_auth_status_output(
            r#"{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty"}"#,
            "",
        )
        .unwrap();
        assert!(!unauthed.logged_in);

        let plain_out =
            parse_auth_status_output("Not logged in. Run `claude auth login`.", "").unwrap();
        assert!(!plain_out.logged_in);
    }

    #[test]
    fn evaluates_dual_path_readiness_for_official_subscription_deepseek_and_unauthenticated() {
        // 1. Official Claude subscription logged in -> Ready
        let official_auth = ClaudeAuthStatus {
            logged_in: true,
            auth_method: Some("oauth_token".into()),
            api_provider: Some("firstParty".into()),
            ..Default::default()
        };
        let d1 = evaluate_readiness(Some(&official_auth), None, None, &[], false);
        assert!(d1.ready);

        // 2. Official subscription NOT logged in, but DeepSeek third-party gateway via handshake
        let no_official_auth = ClaudeAuthStatus {
            logged_in: false,
            auth_method: Some("none".into()),
            api_provider: Some("firstParty".into()),
            ..Default::default()
        };
        let deepseek_init = ClaudeInitializeResponse {
            models: vec![ClaudeModelEntry {
                value: "default".into(),
                resolved_model: Some("deepseek-chat".into()),
                ..Default::default()
            }],
            account: Some(ClaudeAccountInfo {
                token_source: Some("ANTHROPIC_AUTH_TOKEN".into()),
                api_provider: Some("firstParty".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let d2 = evaluate_readiness(
            Some(&no_official_auth),
            Some(&deepseek_init),
            None,
            &[],
            false,
        );
        assert!(d2.ready);
        assert_eq!(d2.active_model.as_deref(), Some("deepseek-chat"));
        let models = build_claude_models(
            &deepseek_init.models,
            d2.active_model.as_deref(),
            &[],
            false,
        );
        assert_eq!(models[0].id, "deepseek-chat");
        assert!(models[0].is_default);

        // 3. Official subscription NOT logged in, configured via config.env (DeepSeek) -> Ready
        let env = vec![
            (
                "ANTHROPIC_BASE_URL".into(),
                "https://api.deepseek.com/anthropic".into(),
            ),
            ("ANTHROPIC_API_KEY".into(), "dummy".into()),
            ("ANTHROPIC_MODEL".into(), "deepseek-chat".into()),
        ];
        let d3 = evaluate_readiness(Some(&no_official_auth), None, None, &env, false);
        assert!(d3.ready);
        let env_models = build_claude_models(&[], d3.active_model.as_deref(), &env, false);
        assert_eq!(env_models[0].id, "deepseek-chat");

        // 4. Neither official login nor gateway/API key -> NotLoggedIn
        let unauthed_init = ClaudeInitializeResponse {
            account: Some(ClaudeAccountInfo {
                token_source: Some("none".into()),
                api_provider: Some("firstParty".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let d4 = evaluate_readiness(
            Some(&no_official_auth),
            Some(&unauthed_init),
            None,
            &[],
            false,
        );
        assert!(!d4.ready);
        // Verify first backticked command in LOGIN_GUIDANCE is `claude auth login`.
        let first_cmd = LOGIN_GUIDANCE
            .split('`')
            .nth(1)
            .expect("first backticked command");
        assert_eq!(first_cmd, "claude auth login");
    }

    #[tokio::test]
    async fn missing_configured_executable_reports_not_installed() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing").join("claude.exe");
        let cfg = ClaudeConfig::new().with_executable(&missing);

        let outcome = probe_claude_with_env_check(&cfg, false).await;
        assert_eq!(outcome.info.status, ProviderStatus::NotInstalled);
        assert_eq!(outcome.info.id, PROVIDER_ID);
        assert_eq!(outcome.info.display_name, crate::DISPLAY_NAME);
        assert!(outcome.info.version.is_none());
        assert!(outcome.info.executable.is_none());
        assert_eq!(outcome.info.capabilities, claude_capabilities());
        assert!(outcome.info.status_detail.unwrap().contains("claude"));
    }

    #[tokio::test]
    async fn update_invokes_claude_update_and_preserves_failure_output() {
        let root = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let (path, script) = (
            root.path().join("fake claude 更新.cmd"),
            "@echo off\r\necho stdout: %~1\r\necho stderr: simulated failure 1>&2\r\nexit /b 9\r\n",
        );
        #[cfg(unix)]
        let (path, script) = (
            root.path().join("fake claude 更新"),
            "#!/bin/sh\necho \"stdout: $*\"\necho 'stderr: simulated failure' >&2\nexit 9\n",
        );
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let err = update_claude(&ClaudeConfig::new().with_executable(path))
            .await
            .unwrap_err();
        assert!(err.message.contains("stdout: update"), "{err:?}");
        assert!(err.message.contains("stderr: simulated failure"), "{err:?}");
    }

    #[test]
    fn parses_cli_capabilities_from_help_output() {
        let modern_help = r#"Usage: claude [options]
Options:
  --effort <level>
  --fork-session
  --forward-subagent-text
  --output-format <format>
"#;
        assert_eq!(
            parse_cli_capabilities(modern_help, ""),
            Some(ClaudeCliCapabilities {
                forward_subagent_text: true,
                effort: true,
                fork_session: true,
            })
        );

        let old_help = r#"Usage: claude [options]
Options:
  --output-format <format>
  --resume <session>
"#;
        assert_eq!(
            parse_cli_capabilities(old_help, ""),
            Some(ClaudeCliCapabilities {
                forward_subagent_text: false,
                effort: false,
                fork_session: false,
            })
        );

        assert_eq!(parse_cli_capabilities("", ""), None);
    }
}
