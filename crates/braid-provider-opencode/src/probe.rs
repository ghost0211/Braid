//! Executable discovery, version probing, and model listing for OpenCode CLI.
//!
//! Probe workflow (strictly credential-file free, zero empty session residue):
//! 1. Locate `opencode` executable (explicit override -> `PATH` -> standard
//!    Windows npm / local install paths or Unix standard locations).
//! 2. Run `opencode --version` to verify the binary and extract semver.
//! 3. Run `opencode models` to verify available models without creating any ACP
//!    session. Authentication errors or empty results map to
//!    [`ProviderStatus::NotLoggedIn`] with `` `opencode auth login` `` guidance.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::ssh::{SshError, map_ssh_error};
use braid_protocol::{ModelInfo, ProviderCapabilities, ProviderInfo, ProviderStatus};
use tokio::process::Command;
use tracing::debug;

use crate::launch::remote_env_setup;
use crate::models::{parse_models_output, strip_ansi_codes};
use crate::{OpenCodeConfig, PROVIDER_ID};

const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const MODELS_TIMEOUT: Duration = Duration::from_secs(25);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Guidance shown when `opencode` cannot be found on the machine.
pub const INSTALL_GUIDANCE: &str = "未找到 OpenCode CLI (opencode)。请安装 OpenCode 并确保 `opencode` 在 PATH 中，或在设置中指定可执行路径后重试。";

/// Guidance shown when `opencode` cannot be found on a remote SSH host.
pub const REMOTE_INSTALL_GUIDANCE: &str = "未在远端主机找到 OpenCode CLI (opencode)。请在远端安装 OpenCode，或在 SSH 主机设置中填写 opencode 的绝对路径后重试。";

/// Guidance shown when `opencode` is installed but has no authenticated providers/models.
///
/// Keeps `` `opencode auth login` `` as the first backticked command so the Settings UI
/// copy-login button extracts it automatically.
pub const LOGIN_GUIDANCE: &str =
    "尚未登录 OpenCode 或未配置可用模型。请在终端运行 `opencode auth login` 完成登录后重试。";

/// Guidance shown when remote `opencode` is installed but has no authenticated providers/models.
pub const REMOTE_LOGIN_GUIDANCE: &str = "尚未登录远端 OpenCode 或未配置可用模型。请在远端终端运行 `opencode auth login` 完成登录后重试。";

/// Capabilities advertised by the OpenCode ACP adapter.
pub fn opencode_capabilities() -> ProviderCapabilities {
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

/// Output of a full [`probe_opencode`] run, including parsed models when `Ready`.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub info: ProviderInfo,
    pub models: Option<Vec<ModelInfo>>,
}

/// Resolves the `opencode` executable path.
///
/// When `configured` is `Some(path)`:
/// - If `path` is absolute or contains path separators, checks `path.is_file()`
///   directly and returns `None` when missing (never silently falling back to `PATH`).
/// - If `path` is a bare command name, searches `PATH`.
///
/// When `configured` is `None`:
/// - Searches `PATH` first (preferring `.exe` -> `.cmd` -> `.bat` -> bare on Windows
///   so npm's `opencode.cmd` is chosen ahead of the POSIX `opencode` shell shim),
///   then falls back to platform-standard install locations.
pub fn find_opencode_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.as_os_str().is_empty() {
            return None;
        }
        if has_path_separator(path) || path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        return search_in_path(path);
    }

    if let Some(found) = search_in_path(Path::new("opencode")) {
        return Some(found);
    }

    #[cfg(windows)]
    {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            let npm_dir = PathBuf::from(app_data).join("npm");
            for candidate in [
                npm_dir.join("opencode.cmd"),
                npm_dir
                    .join("node_modules")
                    .join("@opencode")
                    .join("cli")
                    .join("bin")
                    .join("opencode.exe"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            for candidate in [
                base.join("opencode").join("bin").join("opencode.exe"),
                base.join("opencode").join("opencode.exe"),
                base.join("Programs").join("opencode").join("opencode.exe"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(base) = directories::BaseDirs::new() {
            let home = base.home_dir();
            for candidate in [
                home.join(".opencode").join("bin").join("opencode.exe"),
                home.join(".local").join("bin").join("opencode.exe"),
                home.join("scoop").join("shims").join("opencode.exe"),
                home.join("scoop").join("shims").join("opencode.cmd"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Some(base) = directories::BaseDirs::new() {
            let home = base.home_dir();
            for candidate in [
                home.join(".opencode").join("bin").join("opencode"),
                home.join(".local").join("bin").join("opencode"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for candidate in ["/usr/local/bin/opencode", "/opt/homebrew/bin/opencode"] {
            let path = Path::new(candidate);
            if path.is_file() {
                return Some(path.to_path_buf());
            }
        }
    }

    None
}

/// Resolves a discovered npm `.cmd` shim on Windows directly to its sibling
/// `node_modules\@opencode\cli\bin\opencode.exe` when the shim explicitly delegates
/// to it.
///
/// Running the native `.exe` directly avoids an intermediate `cmd.exe /c` shell,
/// prevents batch metacharacter escaping pitfalls with spaces/CJK paths, and ensures
/// clean stdin-EOF shutdown and Job Object process-tree cleanup. Custom `.cmd`/`.bat`
/// scripts (such as user wrappers or test scripts) are left untouched.
pub fn resolve_runtime_executable(executable: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let is_batch = executable
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
        if is_batch
            && let Some(parent) = executable.parent()
            && let Ok(content) = std::fs::read_to_string(executable)
        {
            let normalized = content.to_ascii_lowercase().replace('/', "\\");
            let relative_bin = "node_modules\\@opencode\\cli\\bin\\opencode.exe";
            if normalized.contains(relative_bin) {
                let direct_exe = parent
                    .join("node_modules")
                    .join("@opencode")
                    .join("cli")
                    .join("bin")
                    .join("opencode.exe");
                if direct_exe.is_file() {
                    return direct_exe;
                }
            }
        }
    }

    executable.to_path_buf()
}

fn has_path_separator(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.contains('/') || s.contains('\\')
}

fn search_in_path(command: &Path) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    search_in_path_var(command, &path_var)
}

fn search_in_path_var(command: &Path, path_var: &std::ffi::OsStr) -> Option<PathBuf> {
    let candidates = candidate_filenames(command);

    for dir in std::env::split_paths(path_var) {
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

async fn run_opencode_cli(
    executable: &Path,
    args: &[&str],
    config: &OpenCodeConfig,
    timeout: Duration,
) -> std::result::Result<CliOutput, CliRunError> {
    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let setup = remote_env_setup(&config.env);
        let output = match ssh
            .agent_output_with_setup(program, args, &setup, timeout)
            .await
        {
            Ok(output) if output.status.code() == Some(127) => {
                return Err(CliRunError::NotFound);
            }
            Ok(output) => output,
            Err(SshError::Timeout) => return Err(CliRunError::Timeout(timeout)),
            Err(error) => return Err(CliRunError::Spawn(io::Error::other(error))),
        };
        return Ok(CliOutput {
            exit_code: output.status.code(),
            success: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        });
    }

    let runtime_exe = resolve_runtime_executable(executable);
    let mut cmd = Command::new(&runtime_exe);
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

pub(crate) async fn update_opencode(config: &OpenCodeConfig) -> Result<Option<String>> {
    use braid_core::updater::{UPDATE_TIMEOUT, run_update, update_command, update_output};

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let setup = remote_env_setup(&config.env);
        let output = ssh
            .agent_output_with_setup(program, &["upgrade"], &setup, UPDATE_TIMEOUT)
            .await
            .map_err(map_ssh_error)?;
        return update_output(&config.display_name(), output);
    }

    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let mut command = update_command(&resolve_runtime_executable(&executable), &["upgrade"]);
    command.envs(config.env.iter().cloned());
    run_update(crate::DISPLAY_NAME, command).await
}

pub(crate) async fn logout_opencode(config: &OpenCodeConfig) -> Result<Option<String>> {
    use braid_core::provider_auth::{
        LOGOUT_TIMEOUT, logout_command, logout_output, run_logout_command,
    };

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let setup = remote_env_setup(&config.env);
        let output = ssh
            .agent_output_with_setup(program, &["auth", "logout"], &setup, LOGOUT_TIMEOUT)
            .await
            .map_err(map_ssh_error)?;
        return logout_output(&config.display_name(), output);
    }

    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let mut command = logout_command(
        &resolve_runtime_executable(&executable),
        &["auth", "logout"],
    );
    command.envs(config.env.iter().cloned());
    run_logout_command(crate::DISPLAY_NAME, command).await
}

/// Parses a version string from `opencode --version` output
/// (supports `"opencode v2.4.5"`, `"v2.4.5"`, and `"2.4.5"`).
pub fn parse_version_output(stdout: &str, stderr: &str) -> Option<String> {
    let first_line = stdout
        .lines()
        .chain(stderr.lines())
        .map(strip_ansi_codes)
        .map(|line| line.trim().to_string())
        .find(|line| !line.is_empty())?;

    for token in first_line.split_whitespace() {
        let cleaned = token.trim_start_matches(['v', 'V']);
        if cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Some(cleaned.to_string());
        }
    }
    Some(first_line)
}

/// Heuristic keywords indicating an unauthenticated / unconfigured OpenCode CLI state.
const AUTH_ERROR_PATTERNS: &[&str] = &[
    "not logged in",
    "not logged into",
    "opencode auth login",
    "auth login",
    "unauthenticated",
    "unauthorized",
    "login required",
    "authentication required",
    "please log in",
    "please sign in",
    "please authenticate",
    "not authenticated",
    "no credentials",
    "missing credentials",
    "missing api key",
    "no api key",
    "api key not found",
    "invalid api key",
    "no providers configured",
    "no configured providers",
    "token expired",
];

/// Classifies a failed or empty-result `opencode models` invocation into
/// [`ProviderStatus::NotLoggedIn`] or [`ProviderStatus::Error`] with a user-facing
/// remediation message.
pub fn classify_models_failure(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> (ProviderStatus, String) {
    let clean_stderr = strip_ansi_codes(stderr);
    let clean_stdout = strip_ansi_codes(stdout);
    let combined = format!("{clean_stderr}\n{clean_stdout}");
    let lowered = combined.to_ascii_lowercase();
    let snippet = first_meaningful_error_line(&clean_stderr, &clean_stdout);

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

    if exit_code == Some(0) {
        return (
            ProviderStatus::NotLoggedIn,
            format!("`opencode models` 未返回任何可用模型，可能尚未登录。{LOGIN_GUIDANCE}"),
        );
    }

    let code_text = exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "unknown".to_string());
    let detail = match snippet {
        Some(line) => format!(
            "执行 `opencode models` 失败（退出码 {code_text}）：{line}。如尚未登录，请在终端运行 `opencode auth login`。"
        ),
        None => format!(
            "执行 `opencode models` 失败（退出码 {code_text}）。如尚未登录，请在终端运行 `opencode auth login`。"
        ),
    };
    (ProviderStatus::Error, detail)
}

fn first_meaningful_error_line(stderr: &str, stdout: &str) -> Option<String> {
    stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| {
            let mut truncated: String = line.chars().take(200).collect();
            if line.chars().count() > 200 {
                truncated.push_str("...");
            }
            truncated
        })
}

fn build_provider_info(
    config: &OpenCodeConfig,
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
        capabilities: opencode_capabilities(),
        status_detail,
    }
}

fn install_guidance(config: &OpenCodeConfig) -> &'static str {
    if config.is_remote() {
        REMOTE_INSTALL_GUIDANCE
    } else {
        INSTALL_GUIDANCE
    }
}

fn format_models_failure_for_config(
    config: &OpenCodeConfig,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> (ProviderStatus, String) {
    let (status, detail) = classify_models_failure(exit_code, stdout, stderr);
    if config.is_remote() && status == ProviderStatus::NotLoggedIn {
        (
            status,
            detail.replace(LOGIN_GUIDANCE, REMOTE_LOGIN_GUIDANCE),
        )
    } else {
        (status, detail)
    }
}

/// Probes `opencode` installation, version, and model readiness without creating sessions.
pub async fn probe_opencode(config: &OpenCodeConfig) -> ProbeOutcome {
    let guidance = install_guidance(config);
    let Some(executable) = config.resolved_executable() else {
        let detail = match &config.executable {
            Some(configured) => format!(
                "配置的 opencode 可执行文件不存在：{}。{guidance}",
                configured.display()
            ),
            None => guidance.to_string(),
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
        };
    };

    let exe_str = executable.to_string_lossy().into_owned();
    debug!(executable = %exe_str, remote = config.is_remote(), "Probing OpenCode CLI");

    let version = match run_opencode_cli(&executable, &["--version"], config, VERSION_TIMEOUT).await
    {
        Ok(out) if out.success => parse_version_output(&out.stdout, &out.stderr),
        Ok(out) => {
            let clean_err = strip_ansi_codes(&out.stderr);
            let clean_out = strip_ansi_codes(&out.stdout);
            let snippet = first_meaningful_error_line(&clean_err, &clean_out)
                .unwrap_or_else(|| format!("exit code {:?}", out.exit_code));
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("执行 `opencode --version` 失败：{snippet}")),
                ),
                models: None,
            };
        }
        Err(CliRunError::NotFound) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::NotInstalled,
                    None,
                    None,
                    Some(guidance.to_string()),
                ),
                models: None,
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
                        "执行 `opencode --version` 超时（{}s）。",
                        dur.as_secs()
                    )),
                ),
                models: None,
            };
        }
        Err(CliRunError::Spawn(err)) => {
            return ProbeOutcome {
                info: build_provider_info(
                    config,
                    ProviderStatus::Error,
                    None,
                    Some(exe_str),
                    Some(format!("启动 `opencode --version` 失败：{err}")),
                ),
                models: None,
            };
        }
    };

    match run_opencode_cli(&executable, &["models"], config, MODELS_TIMEOUT).await {
        Ok(out) if out.success => {
            let models = parse_models_output(&out.stdout);
            if models.is_empty() {
                let (status, detail) = format_models_failure_for_config(
                    config,
                    out.exit_code,
                    &out.stdout,
                    &out.stderr,
                );
                ProbeOutcome {
                    info: build_provider_info(config, status, version, Some(exe_str), Some(detail)),
                    models: None,
                }
            } else {
                ProbeOutcome {
                    info: build_provider_info(
                        config,
                        ProviderStatus::Ready,
                        version,
                        Some(exe_str),
                        None,
                    ),
                    models: Some(models),
                }
            }
        }
        Ok(out) => {
            let (status, detail) =
                format_models_failure_for_config(config, out.exit_code, &out.stdout, &out.stderr);
            ProbeOutcome {
                info: build_provider_info(config, status, version, Some(exe_str), Some(detail)),
                models: None,
            }
        }
        Err(CliRunError::NotFound) => ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::NotInstalled,
                None,
                None,
                Some(guidance.to_string()),
            ),
            models: None,
        },
        Err(CliRunError::Timeout(dur)) => ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::Error,
                version,
                Some(exe_str),
                Some(format!(
                    "执行 `opencode models` 超时（{}s）。请检查网络，或在终端运行 `opencode auth login` 确认登录状态。",
                    dur.as_secs()
                )),
            ),
            models: None,
        },
        Err(CliRunError::Spawn(err)) => ProbeOutcome {
            info: build_provider_info(
                config,
                ProviderStatus::Error,
                version,
                Some(exe_str),
                Some(format!("启动 `opencode models` 失败：{err}")),
            ),
            models: None,
        },
    }
}

/// Fetches and parses available models by invoking `opencode models`.
pub async fn fetch_opencode_models(config: &OpenCodeConfig) -> Result<Vec<ModelInfo>> {
    let guidance = install_guidance(config);
    let executable = config
        .resolved_executable()
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, guidance))?;

    match run_opencode_cli(&executable, &["models"], config, MODELS_TIMEOUT).await {
        Ok(out) if out.success => {
            let models = parse_models_output(&out.stdout);
            if models.is_empty() {
                let (_, detail) = format_models_failure_for_config(
                    config,
                    out.exit_code,
                    &out.stdout,
                    &out.stderr,
                );
                return Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, detail));
            }
            Ok(models)
        }
        Ok(out) => {
            let (_, detail) =
                format_models_failure_for_config(config, out.exit_code, &out.stdout, &out.stderr);
            Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, detail))
        }
        Err(CliRunError::NotFound) => {
            Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, guidance))
        }
        Err(CliRunError::Timeout(dur)) => Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("`opencode models` timed out after {}s", dur.as_secs()),
        )),
        Err(CliRunError::Spawn(err)) => Err(BraidError::new(
            BraidError::INTERNAL,
            format!("Failed to run `opencode models`: {err}"),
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
            root.path().join("fake opencode 更新.cmd"),
            "@echo off\r\necho stdout: %~1\r\necho stderr: simulated failure 1>&2\r\nexit /b 7\r\n",
        );
        #[cfg(unix)]
        let (path, script) = (
            root.path().join("fake opencode 更新"),
            "#!/bin/sh\necho \"stdout: $*\"\necho 'stderr: simulated failure' >&2\nexit 7\n",
        );
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let error = update_opencode(&OpenCodeConfig::new().with_executable(path))
            .await
            .unwrap_err();
        assert!(error.message.contains("stdout: upgrade"), "{error:?}");
        assert!(
            error.message.contains("stderr: simulated failure"),
            "{error:?}"
        );
    }

    #[test]
    fn parses_opencode_version_strings() {
        assert_eq!(
            parse_version_output("opencode v2.4.5\r\n", ""),
            Some("2.4.5".into())
        );
        assert_eq!(parse_version_output("2.4.5\n", ""), Some("2.4.5".into()));
        assert_eq!(
            parse_version_output("\x1b[32mopencode v2.5.0-beta.1\x1b[0m\n", ""),
            Some("2.5.0-beta.1".into())
        );
        assert_eq!(
            parse_version_output("", "opencode v2.4.4\n"),
            Some("2.4.4".into())
        );
        assert_eq!(parse_version_output("   \n", ""), None);
    }

    #[test]
    fn classifies_auth_failures_empty_output_and_generic_errors() {
        let (status, detail) = classify_models_failure(
            Some(1),
            "",
            "Error: Authentication required. Run `opencode auth login` first.\n",
        );
        assert_eq!(status, ProviderStatus::NotLoggedIn);
        assert!(detail.contains("`opencode auth login`"));

        let (status, detail) = classify_models_failure(Some(0), "", "");
        assert_eq!(status, ProviderStatus::NotLoggedIn);
        assert!(detail.contains("`opencode auth login`"));

        let (status, detail) = classify_models_failure(Some(2), "", "dial tcp: i/o timeout\n");
        assert_eq!(status, ProviderStatus::Error);
        assert!(detail.contains("退出码 2"));
        assert!(detail.contains("dial tcp: i/o timeout"));
        assert!(detail.contains("`opencode auth login`"));
    }

    #[test]
    fn windows_path_search_prefers_cmd_over_bare_posix_npm_shim() {
        let dir = tempfile::tempdir().unwrap();
        let npm_dir = dir.path().join("中文 npm 目录");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::write(npm_dir.join("opencode"), "#!/bin/sh\n").unwrap();
        let cmd_path = npm_dir.join("opencode.cmd");
        std::fs::write(&cmd_path, "@ECHO off\r\n").unwrap();

        let path_var = std::env::join_paths([&npm_dir]).unwrap();
        let found = search_in_path_var(Path::new("opencode"), &path_var).unwrap();
        #[cfg(windows)]
        assert_eq!(found, cmd_path);
        #[cfg(not(windows))]
        assert_eq!(found, npm_dir.join("opencode"));
    }

    #[cfg(windows)]
    #[test]
    fn resolves_npm_cmd_shim_to_native_exe_and_preserves_custom_cmd() {
        let dir = tempfile::tempdir().unwrap();
        let npm_dir = dir.path().join("测试 空格");
        let native_exe = npm_dir
            .join("node_modules")
            .join("@opencode")
            .join("cli")
            .join("bin")
            .join("opencode.exe");
        std::fs::create_dir_all(native_exe.parent().unwrap()).unwrap();
        std::fs::write(&native_exe, b"").unwrap();

        let npm_shim = npm_dir.join("opencode.cmd");
        std::fs::write(
            &npm_shim,
            "@ECHO off\r\n\"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe\" %*\r\n",
        )
        .unwrap();
        assert_eq!(resolve_runtime_executable(&npm_shim), native_exe);

        let custom_cmd = npm_dir.join("custom-opencode.cmd");
        std::fs::write(&custom_cmd, "@ECHO off\r\necho opencode v2.4.5\r\n").unwrap();
        assert_eq!(resolve_runtime_executable(&custom_cmd), custom_cmd);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn executes_custom_cmd_script_in_cjk_and_space_directory() {
        let dir = tempfile::tempdir().unwrap();
        let script_dir = dir.path().join("测试 目录");
        std::fs::create_dir_all(&script_dir).unwrap();
        let fake_cmd = script_dir.join("opencode.cmd");
        std::fs::write(
            &fake_cmd,
            "@echo off\r\nif \"%1\"==\"--version\" (\r\n  echo opencode v2.4.5\r\n  exit /b 0\r\n)\r\nif \"%1\"==\"models\" (\r\n  echo opencode/deepseek-v4.1-flash-free\r\n  exit /b 0\r\n)\r\nexit /b 1\r\n",
        )
        .unwrap();

        let cfg = OpenCodeConfig::new().with_executable(&fake_cmd);
        let outcome = probe_opencode(&cfg).await;
        assert_eq!(outcome.info.status, ProviderStatus::Ready);
        assert_eq!(outcome.info.version.as_deref(), Some("2.4.5"));
        let models = outcome.models.expect("models should be parsed");
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "opencode/deepseek-v4.1-flash-free");
    }

    #[tokio::test]
    async fn missing_configured_executable_reports_not_installed_with_guidance() {
        let dir = tempfile::tempdir().unwrap();
        let nonexistent = dir.path().join("does-not-exist").join("opencode.exe");
        let cfg = OpenCodeConfig::new().with_executable(&nonexistent);

        let outcome = probe_opencode(&cfg).await;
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
            detail.contains("安装") && detail.contains("opencode"),
            "unexpected status_detail: {detail}"
        );
    }
}
