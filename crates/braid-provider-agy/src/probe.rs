//! Executable discovery, version check, and login-state probing for `agy`.
//!
//! `initialize` on `agy acp` is a static response that does NOT check
//! authentication (SP-01 Q1 & Q2). Therefore [`probe_agy`] checks:
//! 1. Locate `agy` executable (explicit override -> `PATH` -> Windows
//!    `%LOCALAPPDATA%\agy\bin\agy.exe` or Unix standard locations).
//! 2. Run `agy --version`.
//! 3. Run `agy models` (progress goes to stderr, clean TSV goes to stdout).
//!    Success with at least one parsed model means `Ready`, and the parsed
//!    models are returned for caching in [`crate::AgyFlavor`].

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::ssh::map_ssh_error;
use braid_core::updater::{UPDATE_TIMEOUT, run_update, update_command, update_output};
use braid_protocol::{ModelInfo, ProviderCapabilities, ProviderInfo, ProviderStatus};
use tokio::process::Command;
use tracing::debug;

use crate::launch::{DISABLE_AUTO_UPDATE_ENV, apply_cli_env, daily_env, remote_daily_setup};
use crate::models::parse_models_tsv;
use crate::{AgyConfig, DISPLAY_NAME, PROVIDER_ID};

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const MODELS_TIMEOUT: Duration = Duration::from_secs(25);

/// Guidance shown when `agy` cannot be found on the machine.
#[cfg(target_os = "macos")]
pub const INSTALL_GUIDANCE: &str =
    "未找到 Antigravity CLI (agy)。请安装命令行工具并在设置中选择 agy 的完整路径。";

#[cfg(not(target_os = "macos"))]
pub const INSTALL_GUIDANCE: &str = "未找到 Antigravity CLI (agy)。请安装 agy 并确保 `agy` 在 PATH 中或位于 %LOCALAPPDATA%\\agy\\bin\\agy.exe，然后重试。";

/// Guidance shown when `agy` is installed but not logged in.
pub const LOGIN_GUIDANCE: &str =
    "尚未登录 Antigravity。请在终端运行 `agy` 或 `agy acp --login` 完成登录后重试。";

/// Capabilities supported by the `agy` ACP adapter.
pub fn agy_capabilities() -> ProviderCapabilities {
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

/// Output of a full `probe_agy` run, including parsed models when `Ready`.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub info: ProviderInfo,
    pub models: Option<Vec<ModelInfo>>,
}

/// Resolves the `agy` executable path.
///
/// When `configured` is `Some(path)`:
/// - If `path` is absolute or contains path separators, it is checked directly
///   and returns `None` when the file does not exist (never silently falling
///   back to `PATH`).
/// - If `path` is a bare command name (no separators), `PATH` is searched.
///
/// When `configured` is `None`:
/// - Searches `PATH` first, then falls back to platform-standard install paths
///   (`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows; `~/.local/bin/agy`,
///   `/usr/local/bin/agy`, `/opt/homebrew/bin/agy` on Unix).
pub fn find_agy_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.as_os_str().is_empty() {
            return None;
        }
        if has_path_separator(path) || path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        return search_in_path(path);
    }

    if let Some(found) = search_in_path(Path::new("agy")) {
        return Some(found);
    }

    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app_data)
                .join("agy")
                .join("bin")
                .join("agy.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(base) = directories::BaseDirs::new() {
            let candidate = base.home_dir().join(".local").join("bin").join("agy");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        for candidate in ["/usr/local/bin/agy", "/opt/homebrew/bin/agy"] {
            let path = Path::new(candidate);
            if path.is_file() {
                return Some(path.to_path_buf());
            }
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

async fn run_agy_cli(
    executable: &Path,
    args: &[&str],
    config: &AgyConfig,
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let setup = remote_daily_setup(&daily_env(config, &[]));
        let output = match ssh
            .agent_output_with_setup(program, args, &setup, timeout)
            .await
        {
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

    let mut cmd = agy_command(executable, args, config, false);
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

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

pub(crate) fn agy_command(
    executable: &Path,
    args: &[&str],
    config: &AgyConfig,
    updating: bool,
) -> Command {
    let mut command = update_command(executable, args);
    apply_cli_env(&mut command, config, updating);
    command
}

pub(crate) async fn update_agy(config: &AgyConfig) -> Result<Option<String>> {
    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let setup = format!("unset {}", DISABLE_AUTO_UPDATE_ENV.0);
        let output = ssh
            .agent_output_with_setup(program, &["update"], &setup, UPDATE_TIMEOUT)
            .await
            .map_err(map_ssh_error)?;
        return update_output(DISPLAY_NAME, output);
    }
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    run_update(
        DISPLAY_NAME,
        agy_command(&executable, &["update"], config, true),
    )
    .await
}

pub(crate) async fn logout_agy(config: &AgyConfig) -> Result<Option<String>> {
    use braid_core::provider_auth::{LOGOUT_TIMEOUT, logout_output, run_logout_command};

    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let output = ssh
            .agent_output_with_timeout(program, &["logout"], LOGOUT_TIMEOUT)
            .await
            .map_err(map_ssh_error)?;
        return logout_output(DISPLAY_NAME, output);
    }
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    run_logout_command(
        DISPLAY_NAME,
        agy_command(&executable, &["logout"], config, false),
    )
    .await
}

/// Parses a version string from `agy --version` output (e.g. `"1.5.24"` or `"agy 1.5.24"`).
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

/// Heuristic keywords indicating an unauthenticated / logged-out `agy` CLI state.
///
/// Includes the internal `agy` 1.5.24 strings captured in SP-01 Q2 logs
/// (`"You are not logged into Antigravity."`, `"Auth mode is unspecified"`,
/// `"error getting token source"`) alongside common OAuth/CLI auth errors.
const AUTH_ERROR_PATTERNS: &[&str] = &[
    "not logged in",
    "not logged into",
    "you are not logged into antigravity",
    "auth mode is unspecified",
    "error getting token source",
    "unauthenticated",
    "unauthorized",
    "login required",
    "please log in",
    "please sign in",
    "not authenticated",
    "no credentials",
    "missing credentials",
    "token expired",
    "run `agy` to log in",
    "agy acp --login",
];

const NETWORK_ERROR_PATTERNS: &[&str] = &[
    "timed out waiting for available models",
    "timed out",
    "timeout",
    "deadline exceeded",
    "connection refused",
    "connection reset",
    "connection closed",
    "unexpected eof",
    "network is unreachable",
    "no such host",
    "proxyconnect",
    "tls handshake",
    "dial tcp",
];

fn contains_eof_token(lowered: &str) -> bool {
    lowered
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|tok| tok == "eof")
}

fn looks_like_network_or_timeout(lowered: &str) -> bool {
    NETWORK_ERROR_PATTERNS
        .iter()
        .any(|pattern| lowered.contains(pattern))
        || contains_eof_token(lowered)
}

/// Classifies a failed (or empty-result) `agy models` invocation into
/// [`ProviderStatus::NotLoggedIn`] or [`ProviderStatus::Error`] with a
/// user-facing remediation message.
pub fn classify_models_failure(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> (ProviderStatus, String) {
    let combined = format!("{stderr}\n{stdout}");
    let lowered = combined.to_ascii_lowercase();
    let snippet = first_meaningful_error_line(stderr, stdout);

    if AUTH_ERROR_PATTERNS
        .iter()
        .any(|pattern| lowered.contains(pattern))
    {
        let detail = match snippet {
            Some(line) => format!("{LOGIN_GUIDANCE}（{line}）"),
            None => LOGIN_GUIDANCE.to_string(),
        };
        return (ProviderStatus::NotLoggedIn, detail);
    }

    let code_text = exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "unknown".to_string());
    if looks_like_network_or_timeout(&lowered) {
        let detail = match snippet {
            Some(line) => format!(
                "执行 `agy models` 超时或网络异常（退出码 {code_text}）：{line}。请检查网络、代理节点地区（如美/日/新/台）或 TUN/代理端口配置后重试。"
            ),
            None => format!(
                "执行 `agy models` 超时或网络异常（退出码 {code_text}）：请检查网络、代理节点地区（如美/日/新/台）或 TUN/代理端口配置后重试。"
            ),
        };
        return (ProviderStatus::Error, detail);
    }

    // Exit 0 with no models typically happens when auth mode is unspecified
    // (SP-01 Q2 observed `skipping fetchAvailableModels and returning empty response`).
    if exit_code == Some(0) {
        return (
            ProviderStatus::NotLoggedIn,
            format!("`agy models` 未返回任何可用模型，可能尚未登录。{LOGIN_GUIDANCE}"),
        );
    }

    let detail = match snippet {
        Some(line) => {
            format!(
                "执行 `agy models` 失败（退出码 {code_text}）：{line}。如尚未登录，请在终端运行 `agy` 或 `agy acp --login`。"
            )
        }
        None => {
            format!(
                "执行 `agy models` 失败（退出码 {code_text}）。如尚未登录，请在终端运行 `agy` 或 `agy acp --login`。"
            )
        }
    };
    (ProviderStatus::Error, detail)
}

fn first_meaningful_error_line(stderr: &str, stdout: &str) -> Option<String> {
    stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.eq_ignore_ascii_case("fetching available models..."))
        .map(|line| {
            let mut truncated: String = line.chars().take(200).collect();
            if line.chars().count() > 200 {
                truncated.push_str("...");
            }
            truncated
        })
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
        capabilities: agy_capabilities(),
        status_detail,
    }
}

/// Probes `agy` installation, version, and login readiness.
pub async fn probe_agy(config: &AgyConfig) -> ProbeOutcome {
    let Some(executable) = config.resolved_executable() else {
        let detail = match &config.executable {
            Some(configured) => format!(
                "配置的 agy 可执行文件不存在：{}。{INSTALL_GUIDANCE}",
                configured.display()
            ),
            None => INSTALL_GUIDANCE.to_string(),
        };
        return ProbeOutcome {
            info: build_provider_info(ProviderStatus::NotInstalled, None, None, Some(detail)),
            models: None,
        };
    };

    let exe_str = executable.to_string_lossy().into_owned();
    debug!(executable = %exe_str, "Probing agy CLI");

    let version = match run_agy_cli(&executable, &["--version"], config, VERSION_TIMEOUT).await {
        Ok(out) if out.success => parse_version_output(&out.stdout, &out.stderr),
        Ok(out) => {
            let snippet = first_meaningful_error_line(&out.stderr, &out.stdout)
                .unwrap_or_else(|| format!("exit code {:?}", out.exit_code));
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("执行 `agy --version` 失败：{snippet}")),
                ),
                models: None,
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
            };
        }
        Err(CliRunError::Timeout(dur)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("执行 `agy --version` 超时（{}s）。", dur.as_secs())),
                ),
                models: None,
            };
        }
        Err(CliRunError::Spawn(err)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("启动 `agy --version` 失败：{err}")),
                ),
                models: None,
            };
        }
    };

    match run_agy_cli(&executable, &["models"], config, MODELS_TIMEOUT).await {
        Ok(out) if out.success => {
            let models = parse_models_tsv(&out.stdout);
            if models.is_empty() {
                let (status, detail) =
                    classify_models_failure(out.exit_code, &out.stdout, &out.stderr);
                ProbeOutcome {
                    info: build_provider_info(status, version, Some(exe_str), Some(detail)),
                    models: None,
                }
            } else {
                ProbeOutcome {
                    info: build_provider_info(ProviderStatus::Ready, version, Some(exe_str), None),
                    models: Some(models),
                }
            }
        }
        Ok(out) => {
            let (status, detail) = classify_models_failure(out.exit_code, &out.stdout, &out.stderr);
            ProbeOutcome {
                info: build_provider_info(status, version, Some(exe_str), Some(detail)),
                models: None,
            }
        }
        Err(CliRunError::NotFound) => ProbeOutcome {
            info: build_provider_info(
                ProviderStatus::NotInstalled,
                None,
                None,
                Some(INSTALL_GUIDANCE.to_string()),
            ),
            models: None,
        },
        Err(CliRunError::Timeout(dur)) => ProbeOutcome {
            info: build_provider_info(
                ProviderStatus::Error,
                version,
                Some(exe_str),
                Some(format!(
                    "执行 `agy models` 超时（{}s）：请检查网络、代理节点地区（如美/日/新/台）或 TUN/代理端口配置后重试。",
                    dur.as_secs()
                )),
            ),
            models: None,
        },
        Err(CliRunError::Spawn(err)) => ProbeOutcome {
            info: build_provider_info(
                ProviderStatus::Error,
                version,
                Some(exe_str),
                Some(format!("启动 `agy models` 失败：{err}")),
            ),
            models: None,
        },
    }
}

/// Fetches and parses available models by invoking `agy models`.
pub async fn fetch_agy_models(config: &AgyConfig) -> Result<Vec<ModelInfo>> {
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

    match run_agy_cli(&executable, &["models"], config, MODELS_TIMEOUT).await {
        Ok(out) if out.success => {
            let models = parse_models_tsv(&out.stdout);
            if models.is_empty() {
                let (_, detail) = classify_models_failure(out.exit_code, &out.stdout, &out.stderr);
                return Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, detail));
            }
            Ok(models)
        }
        Ok(out) => {
            let (_, detail) = classify_models_failure(out.exit_code, &out.stdout, &out.stderr);
            Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, detail))
        }
        Err(CliRunError::NotFound) => Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            INSTALL_GUIDANCE,
        )),
        Err(CliRunError::Timeout(dur)) => Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("`agy models` timed out after {}s", dur.as_secs()),
        )),
        Err(CliRunError::Spawn(err)) => Err(BraidError::new(
            BraidError::INTERNAL,
            format!("Failed to run `agy models`: {err}"),
        )),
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
            root.path().join("fake agy 更新.cmd"),
            "@echo off\r\necho stdout: %~1\r\necho stderr: simulated failure 1>&2\r\nexit /b 7\r\n",
        );
        #[cfg(unix)]
        let (path, script) = (
            root.path().join("fake agy 更新"),
            "#!/bin/sh\necho \"stdout: $*\"\necho 'stderr: simulated failure' >&2\nexit 7\n",
        );
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let error = update_agy(&AgyConfig::new().with_executable(path))
            .await
            .unwrap_err();
        assert!(error.message.contains("stdout: update"), "{error:?}");
        assert!(
            error.message.contains("stderr: simulated failure"),
            "{error:?}"
        );
    }

    #[test]
    fn daily_commands_default_to_exact_true_and_explicit_update_unsets_the_opt_out() {
        fn value(command: &Command) -> Option<Option<&std::ffi::OsStr>> {
            command
                .as_std()
                .get_envs()
                .find(|(key, _)| *key == DISABLE_AUTO_UPDATE_ENV.0)
                .map(|(_, value)| value)
        }
        for args in [
            &["--version"][..],
            &["models"][..],
            &["usage", "--json"][..],
        ] {
            let command = agy_command(Path::new("fake-agy"), args, &AgyConfig::new(), false);
            assert_eq!(value(&command), Some(Some("true".as_ref())));
        }
        let config =
            AgyConfig::new().with_env(vec![(DISABLE_AUTO_UPDATE_ENV.0.into(), "false".into())]);
        let overridden = agy_command(Path::new("fake-agy"), &["models"], &config, false);
        assert_eq!(value(&overridden), Some(Some("false".as_ref())));
        let update = agy_command(Path::new("fake-agy"), &["update"], &config, true);
        assert_eq!(value(&update), Some(None));
    }

    #[test]
    fn parses_version_strings() {
        assert_eq!(
            parse_version_output("1.5.24\r\n", ""),
            Some("1.5.24".into())
        );
        assert_eq!(
            parse_version_output("agy v1.5.24 (windows)\n", ""),
            Some("1.5.24".into())
        );
        assert_eq!(parse_version_output("", "1.5.23\n"), Some("1.5.23".into()));
        assert_eq!(parse_version_output("   \n", ""), None);
    }

    #[test]
    fn classifies_auth_failures_vs_generic_errors() {
        let (status, detail) = classify_models_failure(
            Some(1),
            "",
            "Fetching available models...\nError: You are not logged into Antigravity.\n",
        );
        assert_eq!(status, ProviderStatus::NotLoggedIn);
        assert!(detail.contains("agy"));
        assert!(detail.contains("agy acp --login"));

        let (status, detail) =
            classify_models_failure(Some(0), "", "Fetching available models...\n");
        assert_eq!(status, ProviderStatus::NotLoggedIn);
        assert!(detail.contains("agy acp --login"));

        let (status, detail) = classify_models_failure(
            Some(2),
            "",
            "Fetching available models...\nnetwork dial tcp timeout\n",
        );
        assert_eq!(status, ProviderStatus::Error);
        assert!(detail.contains("退出码 2"));
        assert!(detail.contains("network dial tcp timeout"));
        assert!(detail.contains("代理节点"));
        assert!(!detail.contains("登录"));
        assert!(!detail.contains("agy acp --login"));

        for err_text in [
            "Error: timed out waiting for available models",
            "context deadline exceeded",
            "dial tcp 127.0.0.1:7890: connection refused",
            "Post https://example.com: unexpected EOF",
            "read tcp: EOF",
        ] {
            let (st, msg) = classify_models_failure(Some(1), "", err_text);
            assert_eq!(st, ProviderStatus::Error, "expected Error for {err_text}");
            assert!(
                msg.contains("代理节点") && msg.contains("TUN"),
                "expected network/proxy guidance for {err_text}: {msg}"
            );
            assert!(
                !msg.contains("登录") && !msg.contains("agy acp --login"),
                "must not suggest login on network timeout {err_text}: {msg}"
            );
        }

        // Even exit code 0 with timeout text must not be misclassified as NotLoggedIn.
        let (st0, msg0) =
            classify_models_failure(Some(0), "", "timed out waiting for available models\n");
        assert_eq!(st0, ProviderStatus::Error);
        assert!(!msg0.contains("登录"));

        // Words merely containing "eof" substring must not trigger network classification.
        assert!(!looks_like_network_or_timeout("end thereof"));
    }

    #[tokio::test]
    async fn missing_configured_executable_reports_not_installed_with_guidance() {
        let dir = tempfile::tempdir().unwrap();
        let nonexistent = dir.path().join("does-not-exist").join("agy.exe");
        let cfg = AgyConfig::new().with_executable(&nonexistent);

        let outcome = probe_agy(&cfg).await;
        assert_eq!(outcome.info.status, ProviderStatus::NotInstalled);
        assert_eq!(outcome.info.id, PROVIDER_ID);
        assert!(outcome.info.version.is_none());
        assert!(outcome.info.executable.is_none());
        assert!(outcome.models.is_none());
        let detail = outcome
            .info
            .status_detail
            .expect("install guidance should be present");
        assert!(
            detail.contains("安装") && detail.contains("agy"),
            "unexpected status_detail: {detail}"
        );
    }
}
