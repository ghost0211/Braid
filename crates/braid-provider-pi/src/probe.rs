//! Executable discovery, version inspection, and `--mode rpc --no-session` metadata
//! probing for Pi (`@earendil-works/pi-coding-agent`).
//!
//! Strictly credential-file free: never reads `~/.pi` auth or key files.
//! All metadata queries pass `--mode rpc --no-session` so `~/.pi/agent/sessions`
//! is never polluted by probe/model/command checks.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::process::spawn_agent_with_options;
use braid_protocol::{ModelInfo, ProviderCapabilities, ProviderInfo, ProviderStatus, SlashCommand};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tokio::process::Command;
use tracing::debug;

use crate::PROVIDER_ID;
use crate::launch::{
    PiConfig, build_probe_spawn_options, build_remote_env_setup, resolve_spawn_target,
};
use crate::models::{convert_pi_commands, convert_pi_models, encode_model_id};
use crate::raw_log::RawLogWriter;
use crate::transport::{PiTransport, PiTransportHandler};
use crate::types::{
    PiAvailableModelsData, PiCommandsData, PiCycleModelData, PiExtensionUiRequest, PiModel,
    PiStateData,
};

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_RPC_TIMEOUT: Duration = Duration::from_secs(25);
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
const REFRESH_SETTLE_INITIAL_WAIT: Duration = Duration::from_millis(650);
const REFRESH_SETTLE_RETRY_WAIT: Duration = Duration::from_millis(400);
const REFRESH_SETTLE_MAX_WAIT: Duration = Duration::from_millis(1500);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Guidance shown when `pi` cannot be found on the machine.
pub const INSTALL_GUIDANCE: &str = "未找到 Pi Agent CLI (pi)。请安装 `@earendil-works/pi-coding-agent`（如 `npm i -g @earendil-works/pi-coding-agent`）并确保 `pi` 在 PATH 中，然后重试。";

/// Guidance shown when `pi` cannot be found on the remote SSH host.
pub const REMOTE_INSTALL_GUIDANCE: &str = "未在远端主机找到 Pi Agent CLI (pi)。请在远端安装 @earendil-works/pi-coding-agent（如 npm i -g @earendil-works/pi-coding-agent），或在 SSH 主机设置中填写远端 pi 的绝对路径后重试。";

/// Guidance shown when `pi` is installed but has no configured/authenticated provider models.
///
/// Keeps `` `pi auth` `` as the first backticked command so the Settings UI login copy button
/// extracts it automatically.
pub const LOGIN_GUIDANCE: &str = "尚未配置 Pi 可用模型或登录凭据。请在终端运行 `pi auth` 登录提供商，或配置对应的 API Key 环境变量后重试。";

/// Guidance shown when remote `pi` is installed but has no configured/authenticated provider models.
///
/// Deliberately avoids backticks so Settings UI builds the full `ssh ... pi auth` remote command.
pub const REMOTE_LOGIN_GUIDANCE: &str = "远端尚未配置 Pi 可用模型或登录凭据。请在远端终端运行 pi auth 登录提供商，或配置对应的 API Key 环境变量后重试。";

fn install_guidance(config: &PiConfig) -> &'static str {
    if config.is_remote() {
        REMOTE_INSTALL_GUIDANCE
    } else {
        INSTALL_GUIDANCE
    }
}

fn login_guidance(config: &PiConfig) -> &'static str {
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

/// Capabilities advertised by the Pi RPC adapter.
pub fn pi_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        load_session: true,
        set_model: true,
        set_mode: true,
        images: true,
        slash_commands: true,
        plan: true,
        usage: false,
    }
}

/// Output of a full [`probe_pi`] execution, carrying optional warm caches.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub info: ProviderInfo,
    pub models: Option<Vec<ModelInfo>>,
    pub raw_models: Option<Vec<PiModel>>,
}

/// Parses a version string from `pi --version` output (e.g. `"1.8.0"` or `"pi 1.8.0"`).
pub fn parse_version_output(stdout: &str, stderr: &str) -> Option<String> {
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;

    for token in first_line.split_whitespace() {
        let cleaned = token.trim_start_matches('v');
        if cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Some(cleaned.to_string());
        }
    }
    Some(first_line.to_string())
}

fn build_provider_info(
    config: &PiConfig,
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
        capabilities: pi_capabilities(),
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

const HELP_TIMEOUT: Duration = Duration::from_secs(5);

async fn run_pi_version(
    executable: &Path,
    config: &PiConfig,
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    run_pi_cli_flag(executable, config, "--version", timeout).await
}

async fn run_pi_cli_flag(
    executable: &Path,
    config: &PiConfig,
    flag: &str,
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let env_setup = build_remote_env_setup(&config.env);
        let output = match ssh
            .agent_output_with_setup(program, &[flag], &env_setup, timeout)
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

    let (program, args) = resolve_spawn_target(executable, vec![flag.to_string()]);
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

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

/// Parses whether `pi --help` advertises the native `--fork <path|id>` flag (Pi 1.11+).
pub fn parse_supports_fork(stdout: &str, stderr: &str) -> bool {
    let combined = format!("{stdout}\n{stderr}");
    combined.split_whitespace().any(|tok| {
        let cleaned = tok.trim_matches(|c: char| matches!(c, ',' | ';' | ':' | '(' | ')' | '['));
        cleaned == "--fork" || cleaned.starts_with("--fork=")
    })
}

/// Probes whether the configured `pi` binary supports `--fork <path|id>`.
pub async fn probe_supports_fork(executable: &Path, config: &PiConfig) -> bool {
    match run_pi_cli_flag(executable, config, "--help", HELP_TIMEOUT).await {
        Ok(out) if out.success => parse_supports_fork(&out.stdout, &out.stderr),
        _ => false,
    }
}

pub(crate) async fn update_pi(config: &PiConfig) -> Result<Option<String>> {
    use braid_core::updater::{UPDATE_TIMEOUT, run_update, update_command, update_output};

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let env_setup = build_remote_env_setup(&config.env);
        let output = ssh
            .agent_output_with_setup(
                program,
                &["update", "--self", "--no-approve"],
                &env_setup,
                UPDATE_TIMEOUT,
            )
            .await
            .map_err(braid_core::ssh::map_ssh_error)?;
        return update_output(&config.display_name(), output);
    }

    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let args = ["update", "--self", "--no-approve"].map(str::to_owned);
    let (program, args) = resolve_spawn_target(&executable, args.into());
    let mut command = update_command(&program, &args);
    command.envs(config.env.iter().cloned());
    run_update(crate::DISPLAY_NAME, command).await
}

pub(crate) async fn logout_pi(config: &PiConfig, target: Option<&str>) -> Result<Option<String>> {
    use braid_core::provider_auth::{
        LOGOUT_TIMEOUT, logout_command, logout_output, run_logout_command, validate_auth_target,
    };

    let provider_slug = validate_auth_target(target.unwrap_or_default())?;

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let env_setup = build_remote_env_setup(&config.env);
        let output = ssh
            .agent_output_with_setup(
                program,
                &["auth", "logout", &provider_slug],
                &env_setup,
                LOGOUT_TIMEOUT,
            )
            .await
            .map_err(braid_core::ssh::map_ssh_error)?;
        return logout_output(&config.display_name(), output);
    }

    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let raw_args = vec!["auth".to_owned(), "logout".to_owned(), provider_slug];
    let (program, args) = resolve_spawn_target(&executable, raw_args);
    let mut command = logout_command(&program, &args);
    command.envs(config.env.iter().cloned());
    run_logout_command(crate::DISPLAY_NAME, command).await
}

/// Probes Pi CLI installation, version, and model readiness via `--mode rpc --no-session`.
pub async fn probe_pi(config: &PiConfig) -> ProbeOutcome {
    let Some(executable) = config.resolved_executable() else {
        let detail = match &config.executable {
            Some(configured) => format!(
                "配置的 pi 可执行文件不存在：{}。{}",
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
            raw_models: None,
        };
    };

    let exe_str = executable.to_string_lossy().into_owned();
    debug!(executable = %exe_str, remote = config.is_remote(), "Probing Pi CLI");

    let version = match run_pi_version(&executable, config, VERSION_TIMEOUT).await {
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
                    Some(format!("执行 `pi --version` 失败：{snippet}")),
                ),
                models: None,
                raw_models: None,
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
                raw_models: None,
            };
        }
        Err(CliRunError::Timeout(dur)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("执行 `pi --version` 超时（{}s）。", dur.as_secs())),
                ),
                models: None,
                raw_models: None,
            };
        }
        Err(CliRunError::Spawn(err)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("启动 `pi --version` 失败：{err}")),
                ),
                models: None,
                raw_models: None,
            };
        }
    };

    match query_models_via_rpc(&executable, config, None, false).await {
        Ok((models, raw_models)) if !models.is_empty() => ProbeOutcome {
            info: build_provider_info(config, ProviderStatus::Ready, version, Some(exe_str), None),
            models: Some(models),
            raw_models: Some(raw_models),
        },
        Ok(_) => ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::NotLoggedIn,
                version,
                Some(exe_str),
                Some(login_guidance(config).to_string()),
            ),
            models: Some(Vec::new()),
            raw_models: Some(Vec::new()),
        },
        Err(err) => {
            if config.is_remote() && is_remote_not_found(&err.message) {
                return ProbeOutcome {
                    info: build_provider_info(
                        config,
                        ProviderStatus::NotInstalled,
                        None,
                        None,
                        Some(REMOTE_INSTALL_GUIDANCE.to_string()),
                    ),
                    models: None,
                    raw_models: None,
                };
            }
            let (status, detail) = classify_probe_error(&err.message, config.is_remote());
            ProbeOutcome {
                info: build_provider_info(config, status, version, Some(exe_str), Some(detail)),
                models: None,
                raw_models: None,
            }
        }
    }
}

/// Fetches available models via a short-lived `pi --mode rpc --no-session` process.
pub async fn fetch_pi_models(config: &PiConfig) -> Result<(Vec<ModelInfo>, Vec<PiModel>)> {
    fetch_pi_models_with_refresh(config, false).await
}

/// Fetches fresh available models via `pi --mode rpc --no-session`, allowing a brief
/// settle window so asynchronous dynamic model extensions finish populating.
pub async fn fetch_pi_models_fresh(config: &PiConfig) -> Result<(Vec<ModelInfo>, Vec<PiModel>)> {
    fetch_pi_models_with_refresh(config, true).await
}

async fn fetch_pi_models_with_refresh(
    config: &PiConfig,
    refresh: bool,
) -> Result<(Vec<ModelInfo>, Vec<PiModel>)> {
    let executable = config.resolved_executable().ok_or_else(|| {
        BraidError::new(BraidError::PROVIDER_UNAVAILABLE, install_guidance(config))
    })?;
    query_models_via_rpc(&executable, config, None, refresh).await
}

/// Fetches available slash commands in `cwd` via a short-lived `pi --mode rpc --no-session` process.
pub async fn fetch_pi_commands(config: &PiConfig, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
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

    let transport = spawn_ephemeral_rpc(&executable, config, effective_cwd.as_deref())?;
    let result = async {
        let data = transport
            .request("get_commands", Map::new(), Some(PROBE_RPC_TIMEOUT))
            .await
            .map_err(BraidError::from)?;
        let parsed: PiCommandsData = match data {
            Some(val) => serde_json::from_value(val).unwrap_or_default(),
            None => PiCommandsData::default(),
        };
        Ok(convert_pi_commands(&parsed.commands))
    }
    .await;

    transport.shutdown(PROBE_SHUTDOWN_GRACE).await;
    result
}

async fn fetch_available_models(transport: &PiTransport) -> Result<Vec<PiModel>> {
    let models_data = transport
        .request("get_available_models", Map::new(), Some(PROBE_RPC_TIMEOUT))
        .await
        .map_err(BraidError::from)?;
    let available: PiAvailableModelsData = match models_data {
        Some(v) => serde_json::from_value(v).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("解析 Pi `get_available_models` 响应失败：{err}"),
            )
        })?,
        None => PiAvailableModelsData::default(),
    };
    Ok(available.models)
}

async fn fetch_available_models_with_settle(
    transport: &PiTransport,
    refresh: bool,
) -> Result<Vec<PiModel>> {
    let mut models = fetch_available_models(transport).await?;
    if !refresh {
        return Ok(models);
    }

    let deadline = tokio::time::Instant::now() + REFRESH_SETTLE_MAX_WAIT;
    let mut delay = REFRESH_SETTLE_INITIAL_WAIT;

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        tokio::time::sleep(delay.min(remaining)).await;

        let next = match fetch_available_models(transport).await {
            Ok(next) => next,
            Err(err) => {
                debug!(
                    error = %err,
                    "Pi refresh settle re-poll failed; keeping previous model snapshot"
                );
                break;
            }
        };

        if next == models && !next.is_empty() {
            break;
        }
        models = next;
        delay = REFRESH_SETTLE_RETRY_WAIT;
    }

    Ok(models)
}

/// Probes Pi's active `enabledModels` scope using `cycle_model` on the ephemeral
/// `--no-session` RPC process (zero credential-file access, zero disk mutation).
///
/// Returns `Some(scoped_models)` when Pi enforces a model scope (`isScoped == true`,
/// or a single-model scope where `cycle_model` returns `null` while `raw_models.len() > 1`),
/// or `None` to fall back to the full `raw_models` catalog.
async fn detect_scoped_models(
    transport: &PiTransport,
    raw_models: &[PiModel],
    current_model: Option<&PiModel>,
) -> Option<Vec<PiModel>> {
    if raw_models.len() <= 1 {
        return None;
    }

    let first_resp = match transport
        .request("cycle_model", Map::new(), Some(PROBE_RPC_TIMEOUT))
        .await
    {
        Ok(val) => val,
        Err(err) => {
            debug!(
                error = %err,
                "Pi `cycle_model` unavailable during probe; falling back to full model list"
            );
            return None;
        }
    };

    // Per Pi RPC docs, `cycle_model` returns `data: null` when only 1 model is in the cycle.
    // Because `raw_models.len() > 1`, a `null` response indicates a 1-model `enabledModels` scope.
    if matches!(first_resp, None | Some(Value::Null)) {
        let current = current_model.filter(|m| !m.id.trim().is_empty())?;
        let current_id = encode_model_id(&current.provider, &current.id);
        if let Some(matched) = raw_models
            .iter()
            .find(|m| encode_model_id(&m.provider, &m.id) == current_id)
        {
            return Some(vec![matched.clone()]);
        }
        return Some(vec![current.clone()]);
    }

    let first_data: PiCycleModelData = first_resp.and_then(|v| serde_json::from_value(v).ok())?;
    if !first_data.is_scoped {
        return None;
    }

    let mut scoped_ids: HashSet<String> = HashSet::new();
    let mut cycled_models: Vec<(String, PiModel)> = Vec::new();

    let mut record = |model: Option<PiModel>| -> bool {
        let Some(model) = model.filter(|m| !m.id.trim().is_empty()) else {
            return false;
        };
        let encoded = encode_model_id(&model.provider, &model.id);
        if !scoped_ids.insert(encoded.clone()) {
            return false;
        }
        cycled_models.push((encoded, model));
        true
    };

    if !record(first_data.model) {
        return None;
    }

    for _ in 0..raw_models.len() {
        let step_resp = match transport
            .request("cycle_model", Map::new(), Some(PROBE_RPC_TIMEOUT))
            .await
        {
            Ok(val) => val,
            Err(err) => {
                debug!(
                    error = %err,
                    "Pi `cycle_model` failed mid-cycle; falling back to full model list"
                );
                return None;
            }
        };

        let Some(step_val) = step_resp.filter(|v| !v.is_null()) else {
            break;
        };
        let Ok(step_data) = serde_json::from_value::<PiCycleModelData>(step_val) else {
            break;
        };
        if !step_data.is_scoped {
            return None;
        }
        if !record(step_data.model) {
            break;
        }
    }

    if scoped_ids.is_empty() {
        return None;
    }

    // Filter `raw_models` in original order so full `thinkingLevelMap` & metadata stay intact.
    let mut filtered: Vec<PiModel> = raw_models
        .iter()
        .filter(|m| scoped_ids.contains(&encode_model_id(&m.provider, &m.id)))
        .cloned()
        .collect();

    let present: HashSet<String> = filtered
        .iter()
        .map(|m| encode_model_id(&m.provider, &m.id))
        .collect();
    for (id, model) in cycled_models {
        if !present.contains(&id) {
            filtered.push(model);
        }
    }

    (!filtered.is_empty()).then_some(filtered)
}

async fn query_models_via_rpc(
    executable: &Path,
    config: &PiConfig,
    cwd: Option<&Path>,
    refresh: bool,
) -> Result<(Vec<ModelInfo>, Vec<PiModel>)> {
    let transport = spawn_ephemeral_rpc(executable, config, cwd)?;
    let result = async {
        let mut raw_models = fetch_available_models_with_settle(&transport, refresh).await?;

        let state_data = transport
            .request("get_state", Map::new(), Some(PROBE_RPC_TIMEOUT))
            .await
            .map_err(BraidError::from)?;
        let state: PiStateData = state_data
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();

        let scoped_raw = detect_scoped_models(&transport, &raw_models, state.model.as_ref()).await;
        if let Some(scoped) = scoped_raw.as_ref() {
            let known: HashSet<String> = raw_models
                .iter()
                .map(|m| encode_model_id(&m.provider, &m.id))
                .collect();
            for model in scoped {
                let encoded = encode_model_id(&model.provider, &model.id);
                if !known.contains(&encoded) {
                    raw_models.push(model.clone());
                }
            }
        }

        let effective_raw = scoped_raw.as_deref().unwrap_or(&raw_models);
        let converted = convert_pi_models(effective_raw, state.model.as_ref());
        Ok((converted, raw_models))
    }
    .await;

    transport.shutdown(PROBE_SHUTDOWN_GRACE).await;
    result
}

struct EphemeralProbeHandler {
    transport: Mutex<Option<PiTransport>>,
}

impl PiTransportHandler for EphemeralProbeHandler {
    fn on_extension_ui_request(&self, request: PiExtensionUiRequest) {
        debug!(
            id = %request.id,
            method = %request.method,
            "Ignoring async extension_ui_request during Pi metadata probe"
        );
        // Never allow an extension dialog to deadlock a short-lived probe process.
        if matches!(
            request.method.as_str(),
            "select" | "confirm" | "input" | "editor"
        ) && !request.id.is_empty()
            && let Some(transport) = self.transport.lock().clone()
        {
            let _ = transport.send_raw(json!({
                "type": "extension_ui_response",
                "id": request.id,
                "cancelled": true,
            }));
        }
    }

    fn on_event(&self, _event_type: &str, _raw: Value) {}

    fn on_closed(&self, _reason: String, _intentional: bool) {}
}

fn spawn_ephemeral_rpc(
    executable: &Path,
    config: &PiConfig,
    cwd: Option<&Path>,
) -> Result<PiTransport> {
    let options = build_probe_spawn_options(executable, config, cwd)?;
    let process = spawn_agent_with_options(&options)?;
    let handler = Arc::new(EphemeralProbeHandler {
        transport: Mutex::new(None),
    });
    let transport = PiTransport::spawn(
        process,
        RawLogWriter::noop(),
        Arc::clone(&handler) as Arc<dyn PiTransportHandler>,
    )
    .map_err(BraidError::from)?;
    *handler.transport.lock() = Some(transport.clone());
    Ok(transport)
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

fn classify_probe_error(message: &str, remote: bool) -> (ProviderStatus, String) {
    let lower = message.to_ascii_lowercase();
    let is_auth = [
        "no models available",
        "no api key",
        "not logged in",
        "unauthorized",
        "unauthenticated",
        "pi auth",
        "missing credentials",
    ]
    .iter()
    .any(|marker| lower.contains(marker));

    if is_auth {
        let guidance = if remote {
            REMOTE_LOGIN_GUIDANCE
        } else {
            LOGIN_GUIDANCE
        };
        (
            ProviderStatus::NotLoggedIn,
            format!("{guidance}（{message}）"),
        )
    } else {
        (
            ProviderStatus::Error,
            format!("探测 Pi RPC 失败：{message}"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn update_calls_the_configured_cli_and_preserves_failure_output() {
        let root = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let (path, script) = (
            root.path().join("fake pi 更新.cmd"),
            "@echo off\r\necho stdout: %~1 %~2 %~3\r\necho stderr: simulated failure 1>&2\r\nexit /b 7\r\n",
        );
        #[cfg(unix)]
        let (path, script) = (
            root.path().join("fake pi 更新"),
            "#!/bin/sh\necho \"stdout: $*\"\necho 'stderr: simulated failure' >&2\nexit 7\n",
        );
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let error = update_pi(&PiConfig::new().with_executable(path))
            .await
            .unwrap_err();
        assert!(
            error.message.contains("stdout: update --self --no-approve"),
            "{error:?}"
        );
        assert!(
            error.message.contains("stderr: simulated failure"),
            "{error:?}"
        );
    }

    #[test]
    fn parses_pi_version_strings() {
        assert_eq!(parse_version_output("1.8.0\r\n", ""), Some("1.8.0".into()));
        assert_eq!(
            parse_version_output("pi v1.8.1-beta.1\n", ""),
            Some("1.8.1-beta.1".into())
        );
        assert_eq!(parse_version_output("", "1.8.0\n"), Some("1.8.0".into()));
        assert_eq!(parse_version_output("   \n", ""), None);
    }

    #[tokio::test]
    async fn missing_configured_executable_reports_not_installed() {
        let dir = tempfile::tempdir().unwrap();
        let nonexistent = dir.path().join("missing").join("pi.cmd");
        let cfg = PiConfig::new().with_executable(&nonexistent);

        let outcome = probe_pi(&cfg).await;
        assert_eq!(outcome.info.status, ProviderStatus::NotInstalled);
        assert_eq!(outcome.info.id, PROVIDER_ID);
        assert_eq!(outcome.info.display_name, crate::DISPLAY_NAME);
        assert!(outcome.info.version.is_none());
        assert!(outcome.info.executable.is_none());
        assert!(outcome.models.is_none());
        assert_eq!(outcome.info.capabilities, pi_capabilities());
        assert!(outcome.info.capabilities.plan);
        let detail = outcome.info.status_detail.unwrap();
        assert!(detail.contains("pi"));
    }

    #[test]
    fn detects_fork_flag_in_pi_help_output() {
        let v1_11_help = r#"Options:
  --session <path|id>  Open a session
  --fork <path|id>     Fork a session by file path or full/partial ID
  --mode <mode>        Output mode
"#;
        assert!(parse_supports_fork(v1_11_help, ""));

        let old_help = r#"Options:
  --session <path|id>  Open a session
  --mode <mode>        Output mode
"#;
        assert!(!parse_supports_fork(old_help, ""));
        assert!(!parse_supports_fork("  --forking-mode", ""));
    }
}
