//! Executable discovery, version inspection, and `--mode rpc --no-session` metadata
//! probing for Pi (`@earendil-works/pi-coding-agent`).
//!
//! Strictly credential-file free: never reads `~/.pi` auth or key files.
//! All metadata queries pass `--mode rpc --no-session` so `~/.pi/agent/sessions`
//! is never polluted by probe/model/command checks.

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

use crate::launch::{PiConfig, build_probe_spawn_options, resolve_spawn_target};
use crate::models::{convert_pi_commands, convert_pi_models};
use crate::raw_log::RawLogWriter;
use crate::transport::{PiTransport, PiTransportHandler};
use crate::types::{
    PiAvailableModelsData, PiCommandsData, PiExtensionUiRequest, PiModel, PiStateData,
};
use crate::{DISPLAY_NAME, PROVIDER_ID};

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_RPC_TIMEOUT: Duration = Duration::from_secs(25);
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Guidance shown when `pi` cannot be found on the machine.
pub const INSTALL_GUIDANCE: &str = "未找到 Pi Agent CLI (pi)。请安装 `@earendil-works/pi-coding-agent`（如 `npm i -g @earendil-works/pi-coding-agent`）并确保 `pi` 在 PATH 中，然后重试。";

/// Guidance shown when `pi` is installed but has no configured/authenticated provider models.
///
/// Keeps `` `pi auth` `` as the first backticked command so the Settings UI login copy button
/// extracts it automatically.
pub const LOGIN_GUIDANCE: &str = "尚未配置 Pi 可用模型或登录凭据。请在终端运行 `pi auth` 登录提供商，或配置对应的 API Key 环境变量后重试。";

/// Capabilities advertised by the Pi RPC adapter.
pub fn pi_capabilities() -> ProviderCapabilities {
    ProviderCapabilities {
        load_session: true,
        set_model: true,
        set_mode: true,
        images: true,
        slash_commands: true,
        plan: false,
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
    status: ProviderStatus,
    version: Option<String>,
    executable: Option<String>,
    status_detail: Option<String>,
) -> ProviderInfo {
    ProviderInfo {
        id: PROVIDER_ID.to_string(),
        display_name: DISPLAY_NAME.to_string(),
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

async fn run_pi_version(
    executable: &Path,
    config: &PiConfig,
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    let (program, args) = resolve_spawn_target(executable, vec!["--version".to_string()]);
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

/// Probes Pi CLI installation, version, and model readiness via `--mode rpc --no-session`.
pub async fn probe_pi(config: &PiConfig) -> ProbeOutcome {
    let Some(executable) = config.resolved_executable() else {
        let detail = match &config.executable {
            Some(configured) => format!(
                "配置的 pi 可执行文件不存在：{}。{INSTALL_GUIDANCE}",
                configured.display()
            ),
            None => INSTALL_GUIDANCE.to_string(),
        };
        return ProbeOutcome {
            info: build_provider_info(ProviderStatus::NotInstalled, None, None, Some(detail)),
            models: None,
            raw_models: None,
        };
    };

    let exe_str = executable.to_string_lossy().into_owned();
    debug!(executable = %exe_str, "Probing Pi CLI");

    let version = match run_pi_version(&executable, config, VERSION_TIMEOUT).await {
        Ok(out) if out.success => parse_version_output(&out.stdout, &out.stderr),
        Ok(out) => {
            let snippet = first_non_empty_line(&out.stderr, &out.stdout)
                .unwrap_or_else(|| format!("exit code {:?}", out.exit_code));
            return ProbeOutcome {
                info: build_provider_info(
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
                    ProviderStatus::NotInstalled,
                    None,
                    None,
                    Some(INSTALL_GUIDANCE.to_string()),
                ),
                models: None,
                raw_models: None,
            };
        }
        Err(CliRunError::Timeout(dur)) => {
            return ProbeOutcome {
                info: build_provider_info(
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

    match query_models_via_rpc(&executable, config, &std::env::temp_dir()).await {
        Ok((models, raw_models)) if !models.is_empty() => ProbeOutcome {
            info: build_provider_info(ProviderStatus::Ready, version, Some(exe_str), None),
            models: Some(models),
            raw_models: Some(raw_models),
        },
        Ok(_) => ProbeOutcome {
            info: build_provider_info(
                ProviderStatus::NotLoggedIn,
                version,
                Some(exe_str),
                Some(LOGIN_GUIDANCE.to_string()),
            ),
            models: Some(Vec::new()),
            raw_models: Some(Vec::new()),
        },
        Err(err) => {
            let (status, detail) = classify_probe_error(&err.message);
            ProbeOutcome {
                info: build_provider_info(status, version, Some(exe_str), Some(detail)),
                models: None,
                raw_models: None,
            }
        }
    }
}

/// Fetches available models via a short-lived `pi --mode rpc --no-session` process.
pub async fn fetch_pi_models(config: &PiConfig) -> Result<(Vec<ModelInfo>, Vec<PiModel>)> {
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    query_models_via_rpc(&executable, config, &std::env::temp_dir()).await
}

/// Fetches available slash commands in `cwd` via a short-lived `pi --mode rpc --no-session` process.
pub async fn fetch_pi_commands(config: &PiConfig, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

    let effective_cwd: PathBuf = cwd
        .filter(|dir| dir.is_dir())
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);

    let transport = spawn_ephemeral_rpc(&executable, config, &effective_cwd)?;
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

async fn query_models_via_rpc(
    executable: &Path,
    config: &PiConfig,
    cwd: &Path,
) -> Result<(Vec<ModelInfo>, Vec<PiModel>)> {
    let transport = spawn_ephemeral_rpc(executable, config, cwd)?;
    let result = async {
        let state_data = transport
            .request("get_state", Map::new(), Some(PROBE_RPC_TIMEOUT))
            .await
            .map_err(BraidError::from)?;
        let state: PiStateData = state_data
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();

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

        let converted = convert_pi_models(&available.models, state.model.as_ref());
        Ok((converted, available.models))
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

fn spawn_ephemeral_rpc(executable: &Path, config: &PiConfig, cwd: &Path) -> Result<PiTransport> {
    let options = build_probe_spawn_options(executable, config, cwd);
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

fn classify_probe_error(message: &str) -> (ProviderStatus, String) {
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
        (
            ProviderStatus::NotLoggedIn,
            format!("{LOGIN_GUIDANCE}（{message}）"),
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
        assert_eq!(outcome.info.display_name, DISPLAY_NAME);
        assert!(outcome.info.version.is_none());
        assert!(outcome.info.executable.is_none());
        assert!(outcome.models.is_none());
        assert_eq!(outcome.info.capabilities, pi_capabilities());
        let detail = outcome.info.status_detail.unwrap();
        assert!(detail.contains("pi"));
    }
}
