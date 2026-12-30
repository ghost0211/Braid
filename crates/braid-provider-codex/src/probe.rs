//! Executable discovery, version-gate enforcement, and login/model/usage probing for Codex.
//!
//! Probe workflow (strictly credential-file free):
//! 1. Locate `codex` executable (explicit override -> `PATH` -> Windows
//!    `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` and standard paths).
//! 2. Run `codex --version` and verify semver `>= MIN_CODEX_VERSION` (`0.173.0`).
//! 3. Spawn a short-lived `codex app-server --stdio -c mcp_servers={}` via
//!    [`braid_core::process::spawn_agent_with_options`] (ensuring Windows
//!    `CREATE_NO_WINDOW` + Job Object cleanup), perform `initialize` + `initialized`,
//!    query `account/read`, `model/list`, and (when authenticated) `account/rateLimits/read`.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::process::{SpawnOptions, spawn_agent_with_options};
use braid_protocol::{
    ModelInfo, ProviderCapabilities, ProviderInfo, ProviderStatus, ProviderUsage,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tracing::debug;

use crate::models::{build_custom_codex_models, convert_codex_models};
use crate::types::{GetAccountRateLimitsResponse, GetAccountResponse, ModelListResponse};
use crate::usage::{now_epoch_ms, response_to_provider_usage};
use crate::{CodexConfig, DISPLAY_NAME, PROVIDER_ID};

/// Minimum verified `codex-cli` semantic version supported by this adapter.
pub const MIN_CODEX_VERSION: (u64, u64, u64) = (0, 173, 0);

/// Human-readable minimum version string shown in upgrade guidance.
pub const MIN_CODEX_VERSION_STR: &str = "0.173.0";

pub(crate) async fn update_codex(config: &CodexConfig) -> Result<Option<String>> {
    use braid_core::updater::{UPDATE_TIMEOUT, run_update, update_command, update_output};

    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let output = ssh
            .agent_output_with_timeout(program, &["update"], UPDATE_TIMEOUT)
            .await
            .map_err(braid_core::ssh::map_ssh_error)?;
        return update_output(crate::DISPLAY_NAME, output);
    }
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let mut command = update_command(&executable, &["update"]);
    command.envs(config.env.iter().cloned());
    run_update(crate::DISPLAY_NAME, command).await
}

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const APP_SERVER_RPC_TIMEOUT: Duration = Duration::from_secs(20);
const PROBE_SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Guidance shown when `codex` cannot be found on the machine.
#[cfg(target_os = "macos")]
pub const INSTALL_GUIDANCE: &str =
    "未找到 OpenAI Codex CLI。请安装 Codex CLI，或在设置中选择 codex 的完整路径。";

#[cfg(not(target_os = "macos"))]
pub const INSTALL_GUIDANCE: &str = "未找到 OpenAI Codex CLI (codex)。请安装 Codex CLI 并确保 `codex` 在 PATH 中或位于 %LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin\\codex.exe，然后重试。";

/// Guidance shown when `codex` requires OpenAI login.
///
/// Keeps `` `codex login` `` as the first backticked command so the Settings UI
/// login copy button extracts it automatically.
pub const LOGIN_GUIDANCE: &str = "尚未登录 Codex。请在终端运行 `codex login` 完成登录后重试。";

/// Capabilities advertised by the Codex `app-server` adapter.
pub fn codex_capabilities() -> ProviderCapabilities {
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

/// Output of a full [`probe_codex`] execution, carrying optional warm caches.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub info: ProviderInfo,
    pub models: Option<Vec<ModelInfo>>,
    pub usage: Option<ProviderUsage>,
    pub auth_source: Option<String>,
}

/// Resolves the `codex` executable path.
///
/// When `configured` is `Some(path)`:
/// - If `path` is absolute or contains path separators, checks it directly without
///   falling back to `PATH`.
/// - If `path` is a bare command name, searches `PATH`.
///
/// When `configured` is `None`:
/// - Searches `PATH` first, then platform-standard Codex installation paths.
pub fn find_codex_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.as_os_str().is_empty() {
            return None;
        }
        if has_path_separator(path) || path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        return search_in_path(path);
    }

    if let Some(found) = search_in_path(Path::new("codex")) {
        return Some(found);
    }

    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(&local_app_data);
            for candidate in [
                base.join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin")
                    .join("codex.exe"),
                base.join("codex").join("codex.exe"),
                base.join("codex").join("bin").join("codex.exe"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(app_data) = std::env::var_os("APPDATA") {
            let candidate = PathBuf::from(app_data).join("npm").join("codex.cmd");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Some(base) = directories::BaseDirs::new() {
            let candidate = base.home_dir().join(".cargo").join("bin").join("codex.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(base) = directories::BaseDirs::new() {
            for candidate in [
                base.home_dir().join(".local").join("bin").join("codex"),
                base.home_dir().join(".cargo").join("bin").join("codex"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for candidate in ["/usr/local/bin/codex", "/opt/homebrew/bin/codex"] {
            let path = Path::new(candidate);
            if path.is_file() {
                return Some(path.to_path_buf());
            }
        }
    }

    // Bundled CLIs are fallbacks only. Never override an explicit executable.
    #[cfg(target_os = "macos")]
    for candidate in [
        "/Applications/Codex.app/Contents/Resources/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    ] {
        if Path::new(candidate).is_file() {
            return Some(candidate.into());
        }
    }

    None
}

fn has_path_separator(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.contains('/') || s.contains('\\')
}

fn search_in_path(command: &Path) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let candidates = candidate_filenames(command);

    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in &candidates {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

fn candidate_filenames(command: &Path) -> Vec<OsString> {
    let base = command.as_os_str();
    #[cfg(windows)]
    {
        if command.extension().is_some() {
            return vec![base.to_os_string()];
        }
        let base_str = base.to_string_lossy();
        vec![
            OsString::from(format!("{base_str}.exe")),
            OsString::from(format!("{base_str}.cmd")),
            OsString::from(format!("{base_str}.bat")),
            base.to_os_string(),
        ]
    }
    #[cfg(not(windows))]
    {
        vec![base.to_os_string()]
    }
}

/// Parses a version string from `codex --version` output (e.g. `"codex-cli 0.173.0"`).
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

/// Parses a `MAJOR.MINOR.PATCH` semantic version tuple (ignoring optional `-prerelease`/`+build`).
pub fn parse_semver(version: &str) -> Option<(u64, u64, u64)> {
    let cleaned = version.trim().trim_start_matches('v');
    let core = cleaned.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

/// Returns `true` if `version` satisfies [`MIN_CODEX_VERSION`].
pub fn meets_minimum_version(version: &str) -> bool {
    parse_semver(version).is_some_and(|v| v >= MIN_CODEX_VERSION)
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
        capabilities: codex_capabilities(),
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

async fn run_codex_cli(
    executable: &Path,
    args: &[&str],
    config: &CodexConfig,
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let setup = crate::build_remote_env_setup(&config.env);
        let result = if setup.is_empty() {
            ssh.agent_output_with_timeout(program, args, timeout).await
        } else {
            ssh.agent_output_with_setup(program, args, &setup, timeout)
                .await
        };
        let output = match result {
            Ok(output) if output.status.code() == Some(127) => {
                return Err(CliRunError::NotFound);
            }
            Ok(output) => output,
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

    let mut cmd = Command::new(executable);
    cmd.args(args)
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

/// Probes Codex CLI installation, minimum version gate, login state, models, and usage.
pub async fn probe_codex(config: &CodexConfig) -> ProbeOutcome {
    let Some(executable) = config.resolved_executable() else {
        let detail = match &config.executable {
            Some(configured) => format!(
                "配置的 codex 可执行文件不存在：{}。{INSTALL_GUIDANCE}",
                configured.display()
            ),
            None => INSTALL_GUIDANCE.to_string(),
        };
        return ProbeOutcome {
            info: build_provider_info(ProviderStatus::NotInstalled, None, None, Some(detail)),
            models: None,
            usage: None,
            auth_source: None,
        };
    };

    let exe_str = executable.to_string_lossy().into_owned();
    debug!(executable = %exe_str, "Probing Codex CLI");

    let version = match run_codex_cli(&executable, &["--version"], config, VERSION_TIMEOUT).await {
        Ok(out) if out.success => parse_version_output(&out.stdout, &out.stderr),
        Ok(out) => {
            let snippet = first_non_empty_line(&out.stderr, &out.stdout)
                .unwrap_or_else(|| format!("exit code {:?}", out.exit_code));
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("执行 `codex --version` 失败：{snippet}")),
                ),
                models: None,
                usage: None,
                auth_source: None,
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
                usage: None,
                auth_source: None,
            };
        }
        Err(CliRunError::Timeout(dur)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!(
                        "执行 `codex --version` 超时（{}s）。",
                        dur.as_secs()
                    )),
                ),
                models: None,
                usage: None,
                auth_source: None,
            };
        }
        Err(CliRunError::Spawn(err)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("启动 `codex --version` 失败：{err}")),
                ),
                models: None,
                usage: None,
                auth_source: None,
            };
        }
    };

    match version.as_deref() {
        Some(ver) if meets_minimum_version(ver) => {}
        Some(ver) => {
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    Some(ver.to_string()),
                    Some(exe_str),
                    Some(format!(
                        "当前 Codex CLI 版本（{ver}）低于 Braid 要求的最低兼容版本 {MIN_CODEX_VERSION_STR}。请升级 Codex CLI 后重试。"
                    )),
                ),
                models: None,
                usage: None,
                auth_source: None,
            };
        }
        None => {
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!(
                        "无法解析 `codex --version` 输出；Braid 要求 Codex CLI 版本 >= {MIN_CODEX_VERSION_STR}。"
                    )),
                ),
                models: None,
                usage: None,
                auth_source: None,
            };
        }
    }

    match query_app_server_probe(&executable, config, true).await {
        Ok(AppServerProbeResult::NotLoggedIn) => ProbeOutcome {
            info: build_provider_info(
                ProviderStatus::NotLoggedIn,
                version,
                Some(exe_str),
                Some(LOGIN_GUIDANCE.to_string()),
            ),
            models: None,
            usage: None,
            auth_source: None,
        },
        Ok(AppServerProbeResult::Ready {
            models,
            usage,
            auth_source,
        }) => ProbeOutcome {
            info: build_provider_info(ProviderStatus::Ready, version, Some(exe_str), None),
            models: Some(models),
            usage,
            auth_source,
        },
        Err(err) => {
            let (status, detail) = classify_probe_error(&err.message);
            ProbeOutcome {
                info: build_provider_info(status, version, Some(exe_str), Some(detail)),
                models: None,
                usage: None,
                auth_source: None,
            }
        }
    }
}

/// Fetches available models via a short-lived `codex app-server` handshake.
pub async fn fetch_codex_models(config: &CodexConfig) -> Result<Vec<ModelInfo>> {
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

    match query_app_server_probe(&executable, config, false).await? {
        AppServerProbeResult::NotLoggedIn => Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            LOGIN_GUIDANCE,
        )),
        AppServerProbeResult::Ready { models, .. } => Ok(models),
    }
}

/// Fetches account rate limits via a short-lived `codex app-server` handshake.
///
/// Returns `Ok(None)` when the active provider does not require OpenAI auth or exposes
/// no rate-limit buckets.
pub async fn fetch_codex_usage(config: &CodexConfig) -> Result<Option<ProviderUsage>> {
    if config.endpoint_label.is_some() {
        return Ok(None);
    }
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

    let mut client = ProbeAppServerClient::spawn(&executable, config).await?;
    let outcome = async {
        client.initialize().await?;
        let account: GetAccountResponse = serde_json::from_value(
            client
                .request("account/read", json!({ "refreshToken": false }))
                .await?,
        )
        .unwrap_or_default();

        if account.account.is_none() {
            return Ok(None);
        }

        match client.request("account/rateLimits/read", json!({})).await {
            Ok(val) => {
                let parsed: GetAccountRateLimitsResponse =
                    serde_json::from_value(val).unwrap_or_default();
                Ok(response_to_provider_usage(&parsed, now_epoch_ms()))
            }
            Err(err) if is_auth_error_text(&err.message) => Ok(None),
            Err(err) => Err(err),
        }
    }
    .await;

    client.shutdown().await;
    outcome
}

enum AppServerProbeResult {
    NotLoggedIn,
    Ready {
        models: Vec<ModelInfo>,
        usage: Option<ProviderUsage>,
        auth_source: Option<String>,
    },
}

async fn query_app_server_probe(
    executable: &Path,
    config: &CodexConfig,
    include_usage: bool,
) -> Result<AppServerProbeResult> {
    let mut client = ProbeAppServerClient::spawn(executable, config).await?;
    let result = async {
        client.initialize().await?;

        let account_val = client
            .request("account/read", json!({ "refreshToken": false }))
            .await?;
        let account: GetAccountResponse = serde_json::from_value(account_val).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to parse Codex `account/read` response: {err}"),
            )
        })?;

        if account.account.is_none() && account.requires_openai_auth {
            return Ok(AppServerProbeResult::NotLoggedIn);
        }

        let models = if !config.custom_models.is_empty() {
            build_custom_codex_models(&config.custom_models)
        } else {
            let listed = client.list_all_models().await?;
            if listed.is_empty() {
                if account.requires_openai_auth && account.account.is_none() {
                    return Ok(AppServerProbeResult::NotLoggedIn);
                }
                return Err(BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    "`codex app-server` 的 `model/list` 返回为空，请检查 Codex 模型配置或登录状态。",
                ));
            }
            listed
        };

        let usage = if include_usage && config.endpoint_label.is_none() && account.account.is_some()
        {
            match client.request("account/rateLimits/read", json!({})).await {
                Ok(val) => serde_json::from_value::<GetAccountRateLimitsResponse>(val)
                    .ok()
                    .and_then(|resp| response_to_provider_usage(&resp, now_epoch_ms())),
                Err(err) => {
                    debug!(error = %err, "Optional rateLimits read during probe unavailable");
                    None
                }
            }
        } else {
            None
        };

        let auth_source = config
            .endpoint_label
            .as_deref()
            .map(|label| format!("第三方网关 · {label}"))
            .or_else(|| crate::auth::format_codex_auth_source(&account));

        Ok(AppServerProbeResult::Ready {
            models,
            usage,
            auth_source,
        })
    }
    .await;

    client.shutdown().await;
    result
}

/// Minimal single-connection stdio client for metadata probing.
///
/// Spawns `codex app-server --stdio -c mcp_servers={}` via [`spawn_agent_with_options`]
/// so Windows `CREATE_NO_WINDOW` and Job Object tree cleanup are always enforced and
/// user MCP servers are not launched just to inspect version/login/models.
pub(crate) struct ProbeAppServerClient {
    process: braid_core::process::AgentProcess,
    stdin: tokio::process::ChildStdin,
    stdout: BufReader<tokio::process::ChildStdout>,
    next_id: i64,
}

impl ProbeAppServerClient {
    pub(crate) async fn spawn(executable: &Path, config: &CodexConfig) -> Result<Self> {
        let mut args = vec![
            "app-server".to_string(),
            "--stdio".to_string(),
            "-c".to_string(),
            "mcp_servers={}".to_string(),
        ];
        args.extend(config.extra_args.iter().cloned());

        let (program, args, env) = match (&config.remote, config.ssh_program()) {
            (Some(ssh), Some(program)) => {
                let setup = crate::build_remote_env_setup(&config.env);
                let args = args.iter().map(String::as_str).collect::<Vec<_>>();
                let ssh_argv = if setup.is_empty() {
                    ssh.agent_argv(program, &args)
                } else {
                    ssh.agent_argv_with_setup(program, &args, &setup)
                };
                (ssh.executable().to_path_buf(), ssh_argv, Vec::new())
            }
            _ => (executable.to_path_buf(), args, config.env.clone()),
        };
        let options = SpawnOptions::new(program, args, std::env::temp_dir(), env);
        let mut process = spawn_agent_with_options(&options)?;
        let stdin = process
            .take_stdin()
            .ok_or_else(|| BraidError::new(BraidError::INTERNAL, "Probe stdin unavailable"))?;
        let stdout = process
            .take_stdout()
            .ok_or_else(|| BraidError::new(BraidError::INTERNAL, "Probe stdout unavailable"))?;

        Ok(Self {
            process,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        })
    }

    pub(crate) async fn initialize(&mut self) -> Result<()> {
        let _ = self
            .request(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "braid",
                        "title": "Braid",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "capabilities": {
                        "experimentalApi": true
                    }
                }),
            )
            .await?;
        self.notify("initialized", json!({})).await?;
        Ok(())
    }

    async fn list_all_models(&mut self) -> Result<Vec<ModelInfo>> {
        let mut raw_models = Vec::new();
        let mut cursor: Option<String> = None;

        for _ in 0..16 {
            let mut params = serde_json::Map::new();
            params.insert("includeHidden".to_string(), Value::Bool(false));
            if let Some(c) = cursor.take() {
                params.insert("cursor".to_string(), Value::String(c));
            }
            let val = self.request("model/list", Value::Object(params)).await?;
            let page: ModelListResponse = serde_json::from_value(val).map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to parse Codex `model/list` response: {err}"),
                )
            })?;
            raw_models.extend(page.data);
            match page.next_cursor {
                Some(next) if !next.is_empty() => cursor = Some(next),
                _ => break,
            }
        }

        Ok(convert_codex_models(&raw_models))
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        let line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;

        self.stdin
            .write_all(format!("{line}\n").as_bytes())
            .await
            .map_err(|e| {
                BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    format!("Failed writing Codex probe notification `{method}`: {e}"),
                )
            })?;
        self.stdin.flush().await.map_err(|e| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Failed flushing Codex probe stdin: {e}"),
            )
        })?;
        Ok(())
    }

    pub(crate) async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;

        let line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;

        self.stdin
            .write_all(format!("{line}\n").as_bytes())
            .await
            .map_err(|e| {
                BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    format!("Failed writing Codex probe request `{method}`: {e}"),
                )
            })?;
        self.stdin.flush().await.map_err(|e| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Failed flushing Codex probe stdin: {e}"),
            )
        })?;

        let deadline = tokio::time::Instant::now() + APP_SERVER_RPC_TIMEOUT;
        let mut buf = Vec::new();
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            if rem.is_zero() {
                return Err(BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    format!(
                        "`codex app-server` 请求 `{method}` 超时（{}s）。",
                        APP_SERVER_RPC_TIMEOUT.as_secs()
                    ),
                ));
            }
            buf.clear();
            let read_res = tokio::time::timeout(rem, self.stdout.read_until(b'\n', &mut buf)).await;
            let bytes = match read_res {
                Ok(Ok(0)) => {
                    let stderr_tail = self.process.recent_stderr().join(" | ");
                    let msg = if stderr_tail.is_empty() {
                        format!("`codex app-server` 在响应 `{method}` 前意外退出。")
                    } else {
                        format!(
                            "`codex app-server` 在响应 `{method}` 前意外退出（stderr: {stderr_tail}）。"
                        )
                    };
                    return Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, msg));
                }
                Ok(Ok(n)) => n,
                Ok(Err(err)) => {
                    return Err(BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        format!("读取 `codex app-server` 输出失败：{err}"),
                    ));
                }
                Err(_) => {
                    return Err(BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        format!(
                            "`codex app-server` 请求 `{method}` 超时（{}s）。",
                            APP_SERVER_RPC_TIMEOUT.as_secs()
                        ),
                    ));
                }
            };
            if bytes == 0 {
                continue;
            }
            let text = String::from_utf8_lossy(&buf);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            // Ignore notifications and responses for other IDs.
            if msg.get("id").and_then(Value::as_i64) != Some(id) || msg.get("method").is_some() {
                continue;
            }
            if let Some(err) = msg.get("error") {
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown RPC error");
                return Err(BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    format!("Codex RPC `{method}` 失败（{code}）：{message}"),
                ));
            }
            return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    pub(crate) async fn read_next_json_message(
        &mut self,
        timeout: Duration,
    ) -> Result<Option<Value>> {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut buf = Vec::new();
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            if rem.is_zero() {
                return Err(BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    "等待 `codex app-server` 消息超时。",
                ));
            }
            buf.clear();
            match tokio::time::timeout(rem, self.stdout.read_until(b'\n', &mut buf)).await {
                Ok(Ok(0)) => return Ok(None),
                Ok(Ok(_)) => {
                    let text = String::from_utf8_lossy(&buf);
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                        return Ok(Some(val));
                    }
                }
                Ok(Err(err)) => {
                    return Err(BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        format!("读取 `codex app-server` 输出失败：{err}"),
                    ));
                }
                Err(_) => {
                    return Err(BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        "等待 `codex app-server` 消息超时。",
                    ));
                }
            }
        }
    }

    pub(crate) async fn shutdown(mut self) {
        let _ = self.stdin.shutdown().await;
        drop(self.stdin);
        let _ = self.process.shutdown(PROBE_SHUTDOWN_GRACE).await;
    }
}

fn is_auth_error_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "not logged in",
        "authentication required",
        "unauthorized",
        "login required",
        "unauthenticated",
        "codex login",
    ];
    PATTERNS.iter().any(|p| lower.contains(p))
}

fn classify_probe_error(message: &str) -> (ProviderStatus, String) {
    if is_auth_error_text(message) {
        return (
            ProviderStatus::NotLoggedIn,
            format!("{LOGIN_GUIDANCE}（{message}）"),
        );
    }
    (ProviderStatus::Error, message.to_string())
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

    #[tokio::test]
    async fn update_calls_the_configured_cli_and_preserves_failure_output() {
        let root = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let (path, script) = (
            root.path().join("fake codex 更新.cmd"),
            "@echo off\r\necho stdout: %~1\r\necho stderr: simulated failure 1>&2\r\nexit /b 7\r\n",
        );
        #[cfg(unix)]
        let (path, script) = (
            root.path().join("fake codex 更新"),
            "#!/bin/sh\necho \"stdout: $*\"\necho 'stderr: simulated failure' >&2\nexit 7\n",
        );
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let error = update_codex(&CodexConfig::new().with_executable(path))
            .await
            .unwrap_err();
        assert!(error.message.contains("stdout: update"), "{error:?}");
        assert!(
            error.message.contains("stderr: simulated failure"),
            "{error:?}"
        );
    }

    #[test]
    fn parses_codex_version_and_enforces_minimum_gate() {
        assert_eq!(
            parse_version_output("codex-cli 0.173.0\r\n", ""),
            Some("0.173.0".into())
        );
        assert_eq!(
            parse_version_output("codex v0.174.2-beta.1\n", ""),
            Some("0.174.2-beta.1".into())
        );

        assert_eq!(parse_semver("0.173.0"), Some((0, 173, 0)));
        assert_eq!(parse_semver("v0.173.0-rc.1"), Some((0, 173, 0)));
        assert_eq!(parse_semver("1.0.0"), Some((1, 0, 0)));
        assert_eq!(parse_semver("invalid"), None);

        assert!(!meets_minimum_version("0.172.9"));
        assert!(!meets_minimum_version("0.42.0"));
        assert!(meets_minimum_version("0.173.0"));
        assert!(meets_minimum_version("0.173.1"));
        assert!(meets_minimum_version("0.174.0"));
        assert!(meets_minimum_version("1.0.0"));
    }

    #[test]
    fn login_guidance_places_codex_login_as_first_backticked_command() {
        let start = LOGIN_GUIDANCE.find('`').expect("opening backtick");
        let end = LOGIN_GUIDANCE[start + 1..]
            .find('`')
            .expect("closing backtick");
        assert_eq!(&LOGIN_GUIDANCE[start + 1..start + 1 + end], "codex login");
    }

    #[tokio::test]
    async fn missing_configured_executable_reports_not_installed_with_guidance() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("no-such-dir").join("codex.exe");
        let cfg = CodexConfig::new().with_executable(&missing);

        let outcome = probe_codex(&cfg).await;
        assert_eq!(outcome.info.status, ProviderStatus::NotInstalled);
        assert_eq!(outcome.info.id, PROVIDER_ID);
        assert!(outcome.info.version.is_none());
        assert!(outcome.info.executable.is_none());
        let detail = outcome.info.status_detail.expect("install guidance");
        assert!(detail.contains("codex"));
        assert!(detail.contains("安装"));
    }
}
