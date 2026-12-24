//! Executable discovery, Windows npm shim unwrapping, and process launch builders for Pi CLI.
//!
//! Key platform guarantees:
//! - Discovers `pi.exe`, `pi.cmd`, `pi.bat` (Windows) and `pi` (Unix) across `PATH`,
//!   standard npm/local install locations, and explicit user overrides.
//! - Supports spaces, CJK characters, and Windows 8.3 short paths (`C:\Users\FOO~1\...`).
//! - On Windows, unwraps standard npm `.cmd` shims (`"%_prog%" "%dp0%\...\cli.js" %*`)
//!   directly onto `node.exe` + `cli.js` when `node` and the script exist, preventing
//!   `cmd.exe` argument quoting hazards and ensuring clean stdin-EOF shutdown.
//!   Non-npm `.cmd`/`.bat` scripts continue to execute directly.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use braid_core::error::{BraidError, Result};
use braid_core::process::SpawnOptions;
use braid_core::provider::SessionSpec;
use braid_core::ssh::{Ssh, normalize_posix_path, posix_quote, valid_absolute_path};

use crate::models::{MODE_READ_ONLY, READ_ONLY_TOOLS, normalize_mode};

/// Configuration options for [`crate::PiProvider`].
#[derive(Debug, Clone, Default)]
pub struct PiConfig {
    /// Optional explicit path (or bare command name) to the `pi` executable.
    pub executable: Option<PathBuf>,
    remote: Option<Ssh>,
    /// Additional process-level CLI arguments appended when spawning `pi --mode rpc`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `pi`.
    pub env: Vec<(String, String)>,
}

impl PiConfig {
    /// Creates a [`PiConfig`] using automatic executable discovery.
    pub fn new() -> Self {
        Self::default()
    }

    /// Configures this adapter to execute `pi` over the specified SSH transport.
    pub fn with_ssh(mut self, ssh: Ssh) -> Self {
        self.remote = Some(ssh);
        self
    }

    /// Returns the configured SSH transport when running in remote mode.
    pub fn remote(&self) -> Option<&Ssh> {
        self.remote.as_ref()
    }

    /// Returns `true` when this configuration targets a remote SSH host.
    pub fn is_remote(&self) -> bool {
        self.remote.is_some()
    }

    /// Returns the remote `pi` CLI command name or POSIX absolute path.
    pub fn ssh_program(&self) -> Option<&str> {
        self.remote
            .as_ref()
            .map(|ssh| ssh.host().pi_command.as_deref().unwrap_or("pi"))
    }

    /// Returns the Braid provider ID (`ssh:<host_id>:pi`) when configured for SSH.
    pub fn remote_id(&self) -> Option<String> {
        self.remote
            .as_ref()
            .map(|ssh| format!("ssh:{}:pi", ssh.host().id))
    }

    /// Returns the user-facing provider display name (`"Pi"` or `"Pi · <host_name>"`).
    pub fn display_name(&self) -> String {
        self.remote
            .as_ref()
            .map(|ssh| format!("{} · {}", crate::DISPLAY_NAME, ssh.host().name))
            .unwrap_or_else(|| crate::DISPLAY_NAME.to_string())
    }

    /// Sets an explicit `pi` executable path (or command name).
    pub fn with_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        self.executable = Some(executable.into());
        self
    }

    /// Sets extra CLI arguments appended to `pi --mode rpc`.
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    /// Sets extra environment variables passed to `pi`.
    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    /// Resolves the configured or auto-discovered `pi` executable path.
    pub fn resolved_executable(&self) -> Option<PathBuf> {
        self.ssh_program()
            .map(PathBuf::from)
            .or_else(|| find_pi_executable(self.executable.as_deref()))
    }
}

/// Resolves the `pi` executable path.
///
/// When `configured` is `Some(path)`:
/// - If `path` is absolute or contains path separators, checks it directly without
///   falling back to `PATH`.
/// - If `path` is a bare command name, searches `PATH`.
///
/// When `configured` is `None`:
/// - Searches `PATH` first, then standard platform installation locations
///   (`%APPDATA%\npm\pi.cmd`, `%LOCALAPPDATA%\...` on Windows; `~/.local/bin/pi`,
///   `/usr/local/bin/pi`, `/opt/homebrew/bin/pi` on Unix).
pub fn find_pi_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.as_os_str().is_empty() {
            return None;
        }
        if has_path_separator(path) || path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        return search_in_path(path);
    }

    if let Some(found) = search_in_path(Path::new("pi")) {
        return Some(found);
    }

    #[cfg(windows)]
    {
        if let Some(app_data) = std::env::var_os("APPDATA") {
            let base = PathBuf::from(app_data);
            for candidate in [
                base.join("npm").join("pi.cmd"),
                base.join("npm").join("pi.exe"),
                base.join("npm").join("pi.bat"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            for candidate in [
                base.join("Programs").join("pi").join("pi.exe"),
                base.join("pi").join("pi.exe"),
                base.join("pnpm").join("pi.cmd"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(base) = directories::BaseDirs::new() {
            let home = base.home_dir();
            for candidate in [
                home.join(".local").join("bin").join("pi.exe"),
                home.join(".local").join("bin").join("pi.cmd"),
                home.join(".bun").join("bin").join("pi.exe"),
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
                home.join(".local").join("bin").join("pi"),
                home.join(".npm-global").join("bin").join("pi"),
                home.join(".bun").join("bin").join("pi"),
                home.join(".volta").join("bin").join("pi"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for candidate in ["/usr/local/bin/pi", "/opt/homebrew/bin/pi"] {
            let path = Path::new(candidate);
            if path.is_file() {
                return Some(path.to_path_buf());
            }
        }
    }

    None
}

/// Unwraps a Windows npm `.cmd` shim directly to `(node_exe, [cli_js, ...args])` when
/// applicable, otherwise returns `(executable, args)` unchanged.
pub fn resolve_spawn_target(executable: &Path, args: Vec<String>) -> (PathBuf, Vec<String>) {
    #[cfg(windows)]
    {
        if let Some((node_exe, script_path)) = unwrap_windows_npm_cmd_shim(executable) {
            let mut full_args = Vec::with_capacity(args.len() + 1);
            full_args.push(script_path.to_string_lossy().into_owned());
            full_args.extend(args);
            return (node_exe, full_args);
        }
    }

    (executable.to_path_buf(), args)
}

#[cfg(windows)]
fn unwrap_windows_npm_cmd_shim(cmd_path: &Path) -> Option<(PathBuf, PathBuf)> {
    let ext = cmd_path.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("cmd") && !ext.eq_ignore_ascii_case("bat") {
        return None;
    }
    let meta = std::fs::metadata(cmd_path).ok()?;
    if meta.len() > 8192 {
        return None;
    }
    let content = std::fs::read_to_string(cmd_path).ok()?;
    let rel_script = parse_npm_cmd_script_relpath(&content)?;
    let cmd_dir = cmd_path.parent()?;
    let script_path = cmd_dir.join(rel_script);
    if !script_path.is_file() {
        return None;
    }

    let local_node = cmd_dir.join("node.exe");
    let node_exe = if local_node.is_file() {
        local_node
    } else {
        search_in_path(Path::new("node"))?
    };

    Some((node_exe, script_path))
}

/// Extracts the relative `.js` / `.mjs` / `.cjs` entrypoint from an npm-generated `.cmd` shim.
#[cfg(any(windows, test))]
pub(crate) fn parse_npm_cmd_script_relpath(cmd_contents: &str) -> Option<String> {
    for marker in ["\"%dp0%\\", "\"%~dp0\\", "\"%~dp0"] {
        if let Some(start_idx) = cmd_contents.find(marker) {
            let after = &cmd_contents[start_idx + marker.len()..];
            if let Some(end_idx) = after.find('"') {
                let rel = after[..end_idx].trim_start_matches(['\\', '/']);
                let lower = rel.to_ascii_lowercase();
                if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
                    return Some(rel.to_string());
                }
            }
        }
    }
    None
}

/// Returns `true` if `name` is a valid POSIX shell variable identifier (`[A-Za-z_][A-Za-z0-9_]*`).
pub(crate) fn is_valid_posix_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Builds safe POSIX `export KEY='val'` statements for valid variable names only.
pub(crate) fn build_remote_env_setup(env: &[(String, String)]) -> String {
    env.iter()
        .filter(|(key, _)| is_valid_posix_env_name(key))
        .map(|(key, value)| format!("export {key}={}", posix_quote(value)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Builds a safe remote shell prelude with optional `cd -P -- <cwd> || exit 44`
/// followed by quoted environment variable exports.
pub(crate) fn build_remote_setup(
    remote_cwd: Option<&str>,
    env: &[(String, String)],
) -> Result<String> {
    let mut lines = Vec::new();
    if let Some(cwd) = remote_cwd {
        if !valid_absolute_path(cwd) || cwd.chars().any(char::is_control) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "远端工作目录须为合法的 POSIX 绝对路径，不能包含 .. 或控制字符。",
            ));
        }
        lines.push(format!("cd -P -- {} || exit 44", posix_quote(cwd)));
    }
    let env_setup = build_remote_env_setup(env);
    if !env_setup.is_empty() {
        lines.push(env_setup);
    }
    Ok(lines.join("\n"))
}

/// Returns a guaranteed existing local directory for spawning the local `ssh` executable.
///
/// Remote POSIX paths must never be passed to `Command::current_dir` on Windows.
pub(crate) fn local_ssh_spawn_cwd() -> PathBuf {
    std::env::current_dir()
        .ok()
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(std::env::temp_dir)
}

/// Builds [`SpawnOptions`] for short-lived metadata/probe RPC invocations.
///
/// Always passes `--mode rpc --no-session` to avoid creating session files in `~/.pi/agent/sessions`.
pub fn build_probe_spawn_options(
    executable: &Path,
    config: &PiConfig,
    cwd: Option<&Path>,
) -> Result<SpawnOptions> {
    let mut args = vec![
        "--mode".to_string(),
        "rpc".to_string(),
        "--no-session".to_string(),
    ];
    args.extend(config.extra_args.iter().cloned());

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let remote_cwd = match cwd {
            Some(dir) => Some(dir.to_str().ok_or_else(|| {
                BraidError::new(
                    BraidError::INVALID_PATH,
                    "远端工作目录须为合法 UTF-8 POSIX 绝对路径。",
                )
            })?),
            None => None,
        };
        let setup = build_remote_setup(remote_cwd, &config.env)?;
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        return Ok(SpawnOptions::new(
            ssh.executable().to_path_buf(),
            ssh.agent_argv_with_setup(program, &arg_refs, &setup),
            local_ssh_spawn_cwd(),
            Vec::new(),
        ));
    }

    let effective_cwd = cwd
        .filter(|dir| dir.is_dir())
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    let (program, resolved_args) = resolve_spawn_target(executable, args);
    Ok(SpawnOptions::new(
        program,
        resolved_args,
        effective_cwd,
        config.env.clone(),
    ))
}

/// Builds [`SpawnOptions`] for a live business task session (without `--no-session`).
///
/// - When `resume_session_file` is `Some`, appends `--session <path>`.
/// - When `mode` resolves to `"read-only"`, appends `--tools read,grep,find,ls`.
pub fn build_session_spawn_options(
    executable: &Path,
    config: &PiConfig,
    spec: &SessionSpec,
    mode: &str,
    resume_session_file: Option<&str>,
) -> Result<SpawnOptions> {
    let mut args = vec!["--mode".to_string(), "rpc".to_string()];

    if let Some(session_file) = resume_session_file.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--session".to_string());
        args.push(session_file.to_string());
    }

    finish_session_spawn_options(executable, config, spec, mode, args)
}

/// Builds [`SpawnOptions`] for native Pi 1.11+ `--fork <path|id>` session forking.
///
/// Validates `source_session` so leading dashes or control characters can never be
/// interpreted as CLI options, and safely POSIX-quotes the argument when spawning
/// over SSH.
pub fn build_fork_spawn_options(
    executable: &Path,
    config: &PiConfig,
    spec: &SessionSpec,
    mode: &str,
    source_session: &str,
) -> Result<SpawnOptions> {
    let trimmed = source_session.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) || trimmed.starts_with('-') {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "Invalid Pi fork source session path or ID",
        ));
    }

    let args = vec![
        "--mode".to_string(),
        "rpc".to_string(),
        "--fork".to_string(),
        trimmed.to_string(),
    ];

    finish_session_spawn_options(executable, config, spec, mode, args)
}

fn finish_session_spawn_options(
    executable: &Path,
    config: &PiConfig,
    spec: &SessionSpec,
    mode: &str,
    mut args: Vec<String>,
) -> Result<SpawnOptions> {
    if normalize_mode(Some(mode)) == MODE_READ_ONLY {
        args.push("--tools".to_string());
        args.push(READ_ONLY_TOOLS.to_string());
    }

    args.extend(config.extra_args.iter().cloned());
    args.extend(spec.extra_args.iter().cloned());

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let remote_cwd = spec.cwd.to_str().ok_or_else(|| {
            BraidError::new(
                BraidError::INVALID_PATH,
                "远端工作目录须为合法 UTF-8 POSIX 绝对路径。",
            )
        })?;
        let env = merge_env_with_case(&config.env, &spec.env, false);
        let setup = build_remote_setup(Some(remote_cwd), &env)?;
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        return Ok(SpawnOptions::new(
            ssh.executable().to_path_buf(),
            ssh.agent_argv_with_setup(program, &arg_refs, &setup),
            local_ssh_spawn_cwd(),
            Vec::new(),
        ));
    }

    let env = merge_env(&config.env, &spec.env);
    let (program, resolved_args) = resolve_spawn_target(executable, args);
    Ok(SpawnOptions::new(
        program,
        resolved_args,
        spec.cwd.clone(),
        env,
    ))
}

/// Normalizes a filesystem path into a canonical cache/comparison key.
///
/// For remote SSH paths, uses lexical POSIX normalization without touching the local filesystem
/// or lowercasing path segments.
pub fn normalize_cache_path_for(path: &Path, remote: bool) -> String {
    if remote {
        return normalize_posix_path(&path.to_string_lossy());
    }
    normalize_cache_path(path)
}

/// Normalizes a local filesystem path into a canonical cache/comparison key that tolerates
/// Windows 8.3 short paths (`C:\Users\NAME~1\...`), verbatim prefixes (`\\?\`),
/// separator differences, and Windows case-insensitivity.
pub fn normalize_cache_path(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    if cfg!(windows) {
        stripped
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    } else {
        stripped.trim_end_matches('/').to_string()
    }
}

/// Merges base environment variables with per-session overrides (case-insensitive on Windows).
pub fn merge_env(
    base: &[(String, String)],
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    merge_env_with_case(base, overrides, cfg!(windows))
}

fn merge_env_with_case(
    base: &[(String, String)],
    overrides: &[(String, String)],
    case_insensitive: bool,
) -> Vec<(String, String)> {
    let mut out = base.to_vec();
    for (k, v) in overrides {
        let same_key = |existing: &(String, String)| {
            if case_insensitive {
                existing.0.eq_ignore_ascii_case(k)
            } else {
                existing.0 == *k
            }
        };
        if let Some(entry) = out.iter_mut().find(|e| same_key(e)) {
            entry.1 = v.clone();
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

fn has_path_separator(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.contains('/') || s.contains('\\')
}

pub(crate) fn search_in_path(command: &Path) -> Option<PathBuf> {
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
        // On Windows, prefer runnable extensions (.exe, .cmd, .bat) and never pick up
        // extensionless POSIX shell shims installed alongside npm `.cmd` wrappers.
        vec![
            OsString::from(format!("{base_str}.exe")),
            OsString::from(format!("{base_str}.cmd")),
            OsString::from(format!("{base_str}.bat")),
        ]
    }
    #[cfg(not(windows))]
    {
        vec![base.to_os_string()]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::ApprovalPolicy;

    #[test]
    fn extracts_npm_cmd_shim_js_path() {
        let shim = r#"@ECHO off
SETLOCAL
CALL :find_dp0
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js" %*
"#;
        assert_eq!(
            parse_npm_cmd_script_relpath(shim).as_deref(),
            Some(r"node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js")
        );
        assert_eq!(
            parse_npm_cmd_script_relpath("@echo off\r\nfake_pi.exe %*\r\n"),
            None
        );
    }

    #[test]
    fn probe_spawn_includes_no_session_and_session_spawn_omits_it() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("fake_pi.exe");
        let cfg = PiConfig::new()
            .with_executable(&fake_exe)
            .with_extra_args(vec!["--offline".into()])
            .with_env(vec![("BASE_KEY".into(), "1".into())]);

        let probe_opts = build_probe_spawn_options(&fake_exe, &cfg, Some(dir.path())).unwrap();
        assert_eq!(
            probe_opts.args,
            vec!["--mode", "rpc", "--no-session", "--offline"]
        );

        let spec = SessionSpec {
            task_id: "t-1".into(),
            cwd: dir.path().to_path_buf(),
            additional_dirs: Vec::new(),
            model: None,
            mode: Some("read-only".into()),
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec!["--verbose".into()],
            env: vec![
                ("BASE_KEY".into(), "2".into()),
                ("TASK_KEY".into(), "ok".into()),
            ],
            raw_log_path: dir.path().join("raw.jsonl"),
        };

        let session_opts = build_session_spawn_options(
            &fake_exe,
            &cfg,
            &spec,
            "read-only",
            Some(r"C:\sessions\demo.jsonl"),
        )
        .unwrap();
        assert!(!session_opts.args.iter().any(|a| a == "--no-session"));
        assert_eq!(
            session_opts.args,
            vec![
                "--mode",
                "rpc",
                "--session",
                r"C:\sessions\demo.jsonl",
                "--tools",
                "read,grep,find,ls",
                "--offline",
                "--verbose",
            ]
        );
        assert_eq!(
            session_opts.env,
            vec![
                ("BASE_KEY".into(), "2".into()),
                ("TASK_KEY".into(), "ok".into()),
            ]
        );
    }

    #[test]
    fn remote_session_spawn_uses_local_cwd_remote_cd_and_safe_env_exports() {
        let ssh = Ssh::with_executable(
            braid_protocol::SshHostConfig {
                id: "ubuntu-dev".into(),
                name: "Ubuntu Dev".into(),
                host: "ubuntu.example".into(),
                port: Some(2222),
                user: Some("alice".into()),
                identity_file: None,
                extra_ssh_args: vec![],
                default_remote_root: Some("/home/alice/work".into()),
                agy_command: None,
                codex_command: None,
                opencode_command: None,
                pi_command: Some("/home/alice/.bun/bin/pi".into()),
                enabled: true,
                claude_command: None,
            },
            PathBuf::from("fake-ssh"),
        )
        .unwrap();
        let cfg = PiConfig::new()
            .with_ssh(ssh)
            .with_extra_args(vec!["--offline".into()])
            .with_env(vec![
                ("VALID_KEY".into(), "val'with spaces".into()),
                ("BAD;rm -rf /".into(), "evil".into()),
                ("1INVALID".into(), "nope".into()),
            ]);

        assert_eq!(cfg.remote_id().as_deref(), Some("ssh:ubuntu-dev:pi"));
        assert_eq!(cfg.display_name(), "Pi · Ubuntu Dev");
        assert_eq!(cfg.ssh_program(), Some("/home/alice/.bun/bin/pi"));
        assert_eq!(
            normalize_cache_path_for(Path::new("/Home/Alice//Proj/../App/"), true),
            "/Home/Alice/App"
        );

        let spec = SessionSpec {
            task_id: "t-remote".into(),
            cwd: PathBuf::from("/home/alice/项目 ' repo"),
            additional_dirs: Vec::new(),
            model: None,
            mode: Some("default".into()),
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![("SPEC_VAR".into(), "ok".into())],
            raw_log_path: PathBuf::from("raw.jsonl"),
        };

        let opts = build_session_spawn_options(
            Path::new("/home/alice/.bun/bin/pi"),
            &cfg,
            &spec,
            "default",
            Some("/home/alice/.pi/agent/sessions/s1.jsonl"),
        )
        .unwrap();

        assert_eq!(opts.program, PathBuf::from("fake-ssh"));
        assert!(
            opts.cwd.is_dir(),
            "local ssh process cwd must be an existing local directory: {:?}",
            opts.cwd
        );
        assert_ne!(opts.cwd, spec.cwd);
        assert!(
            opts.env.is_empty(),
            "remote env vars must be exported on remote host, not local ssh process"
        );

        let remote_cmd = opts.args.last().expect("ssh remote command");
        assert!(
            remote_cmd.contains("cd -P -- ") && remote_cmd.contains("|| exit 44"),
            "remote shell prelude must cd -P into remote cwd: {remote_cmd}"
        );
        assert!(
            remote_cmd.contains("export VALID_KEY="),
            "valid env var must be exported: {remote_cmd}"
        );
        assert!(
            remote_cmd.contains("export SPEC_VAR="),
            "session env var must be exported: {remote_cmd}"
        );
        assert!(
            !remote_cmd.contains("BAD;rm") && !remote_cmd.contains("1INVALID"),
            "invalid env var names must be ignored: {remote_cmd}"
        );
        assert!(
            remote_cmd.contains("/home/alice/.bun/bin/pi")
                && remote_cmd.contains("--session")
                && remote_cmd.contains("/home/alice/.pi/agent/sessions/s1.jsonl"),
            "remote argv must carry program and --session path: {remote_cmd}"
        );

        // Reject invalid remote cwd (relative / traversal).
        let bad_spec = SessionSpec {
            cwd: PathBuf::from("/home/alice/../etc"),
            additional_dirs: Vec::new(),
            ..spec
        };
        let err = build_session_spawn_options(
            Path::new("/home/alice/.bun/bin/pi"),
            &cfg,
            &bad_spec,
            "default",
            None,
        )
        .unwrap_err();
        assert_eq!(err.code, BraidError::INVALID_PATH);
    }

    #[test]
    fn fork_spawn_supports_local_and_ssh_remote_and_rejects_unsafe_targets() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("fake_pi");
        let cfg = PiConfig::new().with_executable(&fake_exe);
        let spec = SessionSpec {
            task_id: "t-fork".into(),
            cwd: dir.path().to_path_buf(),
            additional_dirs: Vec::new(),
            model: None,
            mode: Some("default".into()),
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("fork.jsonl"),
        };

        let local_opts =
            build_fork_spawn_options(&fake_exe, &cfg, &spec, "default", "/tmp/会话 '1'/s.jsonl")
                .unwrap();
        assert_eq!(
            local_opts.args,
            vec!["--mode", "rpc", "--fork", "/tmp/会话 '1'/s.jsonl"]
        );

        for bad in ["", "   ", "--evil", "abc\ndef", "bad\0id"] {
            assert_eq!(
                build_fork_spawn_options(&fake_exe, &cfg, &spec, "default", bad)
                    .unwrap_err()
                    .code,
                BraidError::CONFLICT,
                "expected CONFLICT for unsafe fork target {bad:?}"
            );
        }

        let ssh = Ssh::with_executable(
            braid_protocol::SshHostConfig {
                id: "dev".into(),
                name: "Dev".into(),
                host: "dev.example".into(),
                port: None,
                user: Some("alice".into()),
                identity_file: None,
                extra_ssh_args: vec![],
                default_remote_root: None,
                agy_command: None,
                codex_command: None,
                opencode_command: None,
                pi_command: Some("/opt/pi/bin/pi".into()),
                enabled: true,
                claude_command: None,
            },
            PathBuf::from("fake-ssh"),
        )
        .unwrap();
        let remote_cfg = PiConfig::new().with_ssh(ssh);
        let remote_spec = SessionSpec {
            cwd: PathBuf::from("/home/alice/repo"),
            additional_dirs: Vec::new(),
            ..spec
        };
        let remote_opts = build_fork_spawn_options(
            Path::new("/opt/pi/bin/pi"),
            &remote_cfg,
            &remote_spec,
            "default",
            "/home/alice/sessions/my '会话'.jsonl",
        )
        .unwrap();
        let remote_cmd = remote_opts.args.last().unwrap();
        assert!(remote_cmd.contains("--fork"), "{remote_cmd}");
        assert!(
            remote_cmd.contains("my '\\''会话'\\''.jsonl"),
            "{remote_cmd}"
        );
    }
}
