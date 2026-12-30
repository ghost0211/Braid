//! Executable discovery, Windows npm shim unwrapping, and process launch builders
//! for Claude Code CLI (`claude`).
//!
//! Key platform guarantees:
//! - Discovers `claude.exe`, `claude.cmd`, `claude.bat` (Windows) and `claude` (Unix)
//!   across explicit config overrides, `PATH`, and standard install locations
//!   (`%USERPROFILE%\.local\bin\claude.exe`, `%APPDATA%\npm\claude.cmd`,
//!   `%LOCALAPPDATA%\Programs\claude\claude.exe`, `~/.bun/bin/claude.exe`,
//!   `~/.local/bin/claude`, `/usr/local/bin/claude`, `/opt/homebrew/bin/claude`).
//! - On Windows, unwraps npm `.cmd` shims directly to `node.exe` + `cli.js`.
//! - Always strips `CLAUDECODE` from child environments to avoid nested-session errors.
//! - Reserves [`ClaudeConfig::with_ssh`] with safe `cd -P -- <cwd> || exit 44` remote
//!   prelude so `ssh:<host>:claude` can be wired without modifying core crate APIs.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use braid_core::error::{BraidError, Result};
use braid_core::process::SpawnOptions;
use braid_core::provider::SessionSpec;
use braid_core::ssh::{Ssh, normalize_posix_path, posix_quote, valid_absolute_path};
use braid_protocol::{ApprovalPolicy, Effort};
use ulid::Ulid;

use crate::models::{MODE_PLAN, claude_permission_mode, effort_to_claude_flag, normalize_mode};

/// Environment variables stripped from spawned `claude` child processes to prevent
/// nested-session conflicts when Braid is launched from inside Claude Code.
pub const STRIPPED_ENV_VARS: &[&str] = &["CLAUDECODE"];

/// Prefix used to carry a deferred native `--fork-session` source session ID until
/// the forked task's first session launch materializes its new Claude session UUID.
pub const FORK_SESSION_PREFIX: &str = "fork:";

/// Session identity / resume strategy for launching a live Claude Code subprocess.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeMode {
    /// Start a brand-new conversation with a deterministic RFC-4122 UUID.
    Fresh { session_id: String },
    /// Resume an existing persisted conversation via `--resume <session_id>`.
    Resume { session_id: String },
    /// Fork an existing conversation into a fresh session via `--resume <source> --fork-session`.
    Fork { source_session_id: String },
}

/// Optional CLI flags supported by the detected `claude` binary version.
///
/// Defaults keep backward compatibility with older Claude Code builds:
/// `--forward-subagent-text` (2.1.35x+) is opted in only when capability-probed,
/// while `--effort` and `--fork-session` stay enabled unless `--help` or runtime
/// fallback reports them unsupported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClaudeCliCapabilities {
    /// Supports `--forward-subagent-text` for forwarding subagent text/thinking blocks.
    pub forward_subagent_text: bool,
    /// Supports startup `--effort <level>` selection.
    pub effort: bool,
    /// Supports `--fork-session` alongside `--resume <session_id>`.
    pub fork_session: bool,
}

impl Default for ClaudeCliCapabilities {
    fn default() -> Self {
        Self {
            forward_subagent_text: false,
            effort: true,
            fork_session: true,
        }
    }
}

/// Returns `true` when `error_message` indicates that the invoked `claude` CLI
/// rejected `flag` as an unknown/unrecognized option.
pub fn is_unknown_option_error(error_message: &str, flag: &str) -> bool {
    let lower = error_message.to_ascii_lowercase();
    let flag_lower = flag.to_ascii_lowercase();
    if !lower.contains(&flag_lower) {
        return false;
    }
    lower.contains("unknown option")
        || lower.contains("unrecognized option")
        || lower.contains("unexpected argument")
        || lower.contains("unknown flag")
        || lower.contains("invalid option")
}

/// Configuration options for [`crate::ClaudeProvider`].
#[derive(Clone, Default)]
pub struct ClaudeConfig {
    /// Optional explicit path (or bare command name) to the `claude` executable.
    pub executable: Option<PathBuf>,
    remote: Option<Ssh>,
    remote_command: Option<String>,
    /// Additional process-level CLI arguments appended when spawning `claude`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `claude`.
    pub env: Vec<(String, String)>,
    /// Extra environment variable names removed from spawned `claude` processes
    /// (in addition to `STRIPPED_ENV_VARS`, e.g. stripping conflicting `ANTHROPIC_API_KEY`).
    pub env_remove: Vec<String>,
    /// Remote SSH env-var indirections `(target, source)` emitted as `export TARGET="${SOURCE}"`
    /// without transmitting secrets in local `ssh` argv.
    pub remote_env_aliases: Vec<(String, String)>,
    /// Custom models configured on an active Braid third-party endpoint profile.
    pub custom_models: Vec<String>,
    /// Non-secret display label of an active Braid third-party endpoint profile.
    pub endpoint_label: Option<String>,
    /// `true` when the active Braid third-party endpoint requires a key that could not be resolved.
    pub endpoint_missing_secret: bool,
}

impl std::fmt::Debug for ClaudeConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let env_keys: Vec<&str> = self.env.iter().map(|(k, _)| k.as_str()).collect();
        f.debug_struct("ClaudeConfig")
            .field("executable", &self.executable)
            .field("is_remote", &self.remote.is_some())
            .field("remote_command", &self.remote_command)
            .field("extra_args_len", &self.extra_args.len())
            .field("env_keys", &env_keys)
            .field("env_remove", &self.env_remove)
            .field("remote_env_aliases", &self.remote_env_aliases)
            .field("custom_models", &self.custom_models)
            .field("endpoint_label", &self.endpoint_label)
            .field("endpoint_missing_secret", &self.endpoint_missing_secret)
            .finish()
    }
}

impl ClaudeConfig {
    /// Creates a [`ClaudeConfig`] using automatic `claude` executable discovery.
    pub fn new() -> Self {
        Self::default()
    }

    /// Configures this adapter to execute `claude` over the specified SSH transport.
    pub fn with_ssh(mut self, ssh: Ssh) -> Self {
        self.remote = Some(ssh);
        self
    }

    /// Overrides the remote `claude` command name or POSIX absolute path used over SSH.
    pub fn with_remote_command(mut self, command: impl Into<String>) -> Self {
        let trimmed = command.into().trim().to_string();
        if !trimmed.is_empty() {
            self.remote_command = Some(trimmed);
        }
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

    /// Returns the remote `claude` CLI command name or POSIX absolute path.
    pub fn ssh_program(&self) -> Option<&str> {
        let ssh = self.remote.as_ref()?;
        if let Some(cmd) = self.remote_command.as_deref() {
            return Some(cmd);
        }
        Some(ssh.host().claude_command.as_deref().unwrap_or("claude"))
    }

    /// Returns the Braid provider ID (`ssh:<host_id>:claude`) when configured for SSH.
    pub fn remote_id(&self) -> Option<String> {
        self.remote
            .as_ref()
            .map(|ssh| format!("ssh:{}:claude", ssh.host().id))
    }

    /// Returns the user-facing provider display name (`"Claude Code"` or `"Claude Code · <host>"`).
    pub fn display_name(&self) -> String {
        self.remote
            .as_ref()
            .map(|ssh| format!("{} · {}", crate::DISPLAY_NAME, ssh.host().name))
            .unwrap_or_else(|| crate::DISPLAY_NAME.to_string())
    }

    /// Sets an explicit `claude` executable path (or bare command name).
    pub fn with_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        self.executable = Some(executable.into());
        self
    }

    /// Sets extra CLI arguments appended to `claude`.
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    /// Sets extra environment variables passed to `claude`.
    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    /// Sets extra environment variable names removed from child `claude` processes.
    pub fn with_env_remove(mut self, env_remove: Vec<String>) -> Self {
        self.env_remove = env_remove;
        self
    }

    /// Sets remote shell env-var indirections `(target, source)` for SSH mode.
    pub fn with_remote_env_aliases(mut self, aliases: Vec<(String, String)>) -> Self {
        self.remote_env_aliases = aliases;
        self
    }

    /// Sets custom model IDs declared by an active third-party endpoint profile.
    pub fn with_custom_models(mut self, custom_models: Vec<String>) -> Self {
        self.custom_models = custom_models;
        self
    }

    /// Sets the non-secret display label of an active third-party endpoint profile.
    pub fn with_endpoint_label(mut self, label: impl Into<String>) -> Self {
        let trimmed = label.into().trim().to_string();
        if !trimmed.is_empty() {
            self.endpoint_label = Some(trimmed);
        }
        self
    }

    /// Resolves the configured or auto-discovered `claude` executable path.
    pub fn resolved_executable(&self) -> Option<PathBuf> {
        self.ssh_program()
            .map(PathBuf::from)
            .or_else(|| find_claude_executable(self.executable.as_deref()))
    }
}

/// Generates a standards-compliant RFC-4122 UUID v4 string without adding external crates.
pub fn generate_uuid_v4() -> String {
    let mut bytes = Ulid::generate().to_bytes();
    // Mix in an extra ULID's lower random bytes so rapid successive calls stay distinct.
    let extra = Ulid::generate().to_bytes();
    for (dst, src) in bytes.iter_mut().zip(extra.iter().rev()) {
        *dst ^= *src;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC-4122
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    )
}

/// Returns `true` when `value` has the canonical 36-character UUID layout (`8-4-4-4-12`).
pub fn is_valid_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// Resolves the `claude` executable path.
///
/// When `configured` is `Some(path)`:
/// - If `path` is absolute or contains path separators, checks it directly without
///   falling back to `PATH`.
/// - If `path` is a bare command name, searches `PATH`.
///
/// When `configured` is `None`:
/// - Searches `PATH` first, then standard platform installation locations:
///   - Windows: `%USERPROFILE%\.local\bin\claude.exe`, `%APPDATA%\npm\claude.cmd`,
///     `%LOCALAPPDATA%\Programs\claude\claude.exe`, `%USERPROFILE%\.bun\bin\claude.exe`,
///     `%LOCALAPPDATA%\pnpm\claude.cmd`
///   - Unix: `~/.local/bin/claude`, `~/.npm-global/bin/claude`, `~/.bun/bin/claude`,
///     `/usr/local/bin/claude`, `/opt/homebrew/bin/claude`
pub fn find_claude_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.as_os_str().is_empty() {
            return None;
        }
        if has_path_separator(path) || path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        return search_in_path(path);
    }

    if let Some(found) = search_in_path(Path::new("claude")) {
        return Some(found);
    }

    #[cfg(windows)]
    {
        if let Some(base) = directories::BaseDirs::new() {
            let home = base.home_dir();
            for candidate in [
                home.join(".local").join("bin").join("claude.exe"),
                home.join(".local").join("bin").join("claude.cmd"),
                home.join(".bun").join("bin").join("claude.exe"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(app_data) = std::env::var_os("APPDATA") {
            let base = PathBuf::from(app_data);
            for candidate in [
                base.join("npm").join("claude.cmd"),
                base.join("npm").join("claude.exe"),
                base.join("npm").join("claude.bat"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            for candidate in [
                base.join("Programs").join("claude").join("claude.exe"),
                base.join("claude").join("claude.exe"),
                base.join("pnpm").join("claude.cmd"),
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
                home.join(".local").join("bin").join("claude"),
                home.join(".npm-global").join("bin").join("claude"),
                home.join(".bun").join("bin").join("claude"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        for candidate in ["/usr/local/bin/claude", "/opt/homebrew/bin/claude"] {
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

/// Checks whether API Key or third-party Anthropic-compatible gateway environment
/// variables are present (non-empty) in `config_env` or optionally the current process
/// environment.
///
/// Strictly checks presence only; never returns or logs secret values.
pub fn has_gateway_or_api_key_env(
    config_env: &[(String, String)],
    check_process_env: bool,
) -> bool {
    const AUTH_ENV_KEYS: &[&str] = &[
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ];

    for key in AUTH_ENV_KEYS {
        if let Some((_, val)) = config_env.iter().rev().find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case(key)
            } else {
                k == key
            }
        }) {
            if is_active_env_value(key, val) {
                return true;
            }
            continue;
        }
        if check_process_env
            && let Ok(val) = std::env::var(key)
            && is_active_env_value(key, &val)
        {
            return true;
        }
    }
    false
}

fn is_active_env_value(key: &str, val: &str) -> bool {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return false;
    }
    if key.starts_with("CLAUDE_CODE_USE_") {
        return trimmed == "1" || trimmed.eq_ignore_ascii_case("true");
    }
    true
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

/// Builds safe POSIX `unset` + `export KEY='val'` + `export TARGET="${SOURCE}"` statements.
pub(crate) fn build_remote_env_setup_full(
    env: &[(String, String)],
    env_remove: &[String],
    remote_env_aliases: &[(String, String)],
) -> String {
    let mut lines = vec!["unset CLAUDECODE".to_string()];
    for removed in env_remove {
        if is_valid_posix_env_name(removed) && !removed.eq_ignore_ascii_case("CLAUDECODE") {
            lines.push(format!("unset {removed}"));
        }
    }
    for (key, value) in env {
        if is_valid_posix_env_name(key) && !key.eq_ignore_ascii_case("CLAUDECODE") {
            lines.push(format!("export {key}={}", posix_quote(value)));
        }
    }
    for (target, source) in remote_env_aliases {
        if is_valid_posix_env_name(target)
            && is_valid_posix_env_name(source)
            && !target.eq_ignore_ascii_case("CLAUDECODE")
        {
            lines.push(format!("export {target}=\"${{{source}}}\""));
        }
    }
    lines.join("\n")
}

/// Builds a safe remote shell prelude including `env_remove` unsets and `remote_env_aliases`.
pub(crate) fn build_remote_setup_full(
    remote_cwd: Option<&str>,
    env: &[(String, String)],
    env_remove: &[String],
    remote_env_aliases: &[(String, String)],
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
    let env_setup = build_remote_env_setup_full(env, env_remove, remote_env_aliases);
    if !env_setup.is_empty() {
        lines.push(env_setup);
    }
    Ok(lines.join("\n"))
}

/// Returns a guaranteed existing local directory for spawning the local `ssh` executable.
pub(crate) fn local_ssh_spawn_cwd() -> PathBuf {
    std::env::current_dir()
        .ok()
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(std::env::temp_dir)
}

fn append_additional_dir_args(args: &mut Vec<String>, additional_dirs: &[PathBuf]) {
    for dir in additional_dirs {
        let value = dir.to_string_lossy();
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        let already_present = args
            .windows(2)
            .any(|pair| pair[0] == "--add-dir" && pair[1] == trimmed)
            || args.iter().any(|arg| {
                arg.strip_prefix("--add-dir=")
                    .is_some_and(|existing| existing == trimmed)
            });
        if !already_present {
            args.push("--add-dir".to_string());
            args.push(trimmed.to_string());
        }
    }
}

/// Builds [`SpawnOptions`] for zero-token metadata/probe handshakes.
///
/// Always passes `--no-session-persistence` so probe handshakes never pollute the
/// user's Claude Code session history, and strips `CLAUDECODE`.
pub fn build_probe_spawn_options(
    executable: &Path,
    config: &ClaudeConfig,
    cwd: Option<&Path>,
) -> Result<SpawnOptions> {
    let mut args = vec![
        "-p".to_string(),
        "--verbose".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--no-session-persistence".to_string(),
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
        let setup = build_remote_setup_full(
            remote_cwd,
            &config.env,
            &config.env_remove,
            &config.remote_env_aliases,
        )?;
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
    Ok(
        SpawnOptions::new(program, resolved_args, effective_cwd, config.env.clone())
            .with_env_remove(stripped_env_vec_for(config)),
    )
}

/// Builds [`SpawnOptions`] for a live bidirectional Claude Code session using
/// default [`ClaudeCliCapabilities`].
pub fn build_session_spawn_options(
    executable: &Path,
    config: &ClaudeConfig,
    spec: &SessionSpec,
    mode: &str,
    effort: Option<&Effort>,
    resume_mode: &ResumeMode,
) -> Result<SpawnOptions> {
    build_session_spawn_options_with_capabilities(
        executable,
        config,
        spec,
        mode,
        effort,
        resume_mode,
        ClaudeCliCapabilities::default(),
    )
}

/// Builds [`SpawnOptions`] for a live bidirectional Claude Code session gated by
/// probed [`ClaudeCliCapabilities`].
pub fn build_session_spawn_options_with_capabilities(
    executable: &Path,
    config: &ClaudeConfig,
    spec: &SessionSpec,
    mode: &str,
    effort: Option<&Effort>,
    resume_mode: &ResumeMode,
    cli_caps: ClaudeCliCapabilities,
) -> Result<SpawnOptions> {
    let mut args = vec![
        "-p".to_string(),
        "--verbose".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--include-partial-messages".to_string(),
    ];

    if cli_caps.forward_subagent_text {
        args.push("--forward-subagent-text".to_string());
    }

    let normalized_mode = normalize_mode(Some(mode));
    let perm_mode = claude_permission_mode(Some(normalized_mode), &spec.approval_policy);
    args.push("--permission-mode".to_string());
    args.push(perm_mode.to_string());

    if normalized_mode == MODE_PLAN {
        args.push("--permission-prompts".to_string());
        args.push("host".to_string());
    } else if spec.approval_policy == ApprovalPolicy::FullAuto {
        args.push("--allow-dangerously-skip-permissions".to_string());
    } else {
        args.push("--permission-prompts".to_string());
        args.push("host".to_string());
    }

    if let Some(model) = spec
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty() && !m.eq_ignore_ascii_case("default"))
    {
        args.push("--model".to_string());
        args.push(model.to_string());
    }

    if cli_caps.effort
        && let Some(eff) = effort
    {
        args.push("--effort".to_string());
        args.push(effort_to_claude_flag(eff).to_string());
    }

    match resume_mode {
        ResumeMode::Fresh { session_id } => {
            let sid = session_id.trim();
            if is_valid_uuid(sid) {
                args.push("--session-id".to_string());
                args.push(sid.to_string());
            }
        }
        ResumeMode::Resume { session_id } => {
            let sid = session_id.trim();
            if !sid.is_empty() {
                args.push("--resume".to_string());
                args.push(sid.to_string());
            }
        }
        ResumeMode::Fork { source_session_id } => {
            if !cli_caps.fork_session {
                return Err(BraidError::new(
                    BraidError::NOT_IMPLEMENTED,
                    "当前 Claude Code CLI 版本不支持 `--fork-session` 原生分叉，请升级 Claude Code 后重试。",
                ));
            }
            let sid = source_session_id.trim();
            if !sid.is_empty() {
                args.push("--resume".to_string());
                args.push(sid.to_string());
                args.push("--fork-session".to_string());
            }
        }
    }

    args.extend(config.extra_args.iter().cloned());
    args.extend(spec.extra_args.iter().cloned());
    append_additional_dir_args(&mut args, &spec.additional_dirs);

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let remote_cwd = spec.cwd.to_str().ok_or_else(|| {
            BraidError::new(
                BraidError::INVALID_PATH,
                "远端工作目录须为合法 UTF-8 POSIX 绝对路径。",
            )
        })?;
        let env = merge_env_with_case(&config.env, &spec.env, false);
        let setup = build_remote_setup_full(
            Some(remote_cwd),
            &env,
            &config.env_remove,
            &config.remote_env_aliases,
        )?;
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
    Ok(
        SpawnOptions::new(program, resolved_args, spec.cwd.clone(), env)
            .with_env_remove(stripped_env_vec_for(config)),
    )
}

/// Normalizes a filesystem path into a canonical cache key (local or remote POSIX).
pub fn normalize_cache_path_for(path: &Path, remote: bool) -> String {
    if remote {
        return normalize_posix_path(&path.to_string_lossy());
    }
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

fn stripped_env_vec_for(config: &ClaudeConfig) -> Vec<String> {
    let mut removed: Vec<String> = STRIPPED_ENV_VARS.iter().map(|k| (*k).to_string()).collect();
    for key in &config.env_remove {
        if !removed
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(key))
        {
            removed.push(key.clone());
        }
    }
    removed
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

    #[test]
    fn extracts_npm_cmd_shim_js_path_and_generates_valid_uuid() {
        let shim = r#"@ECHO off
SETLOCAL
CALL :find_dp0
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
"#;
        assert_eq!(
            parse_npm_cmd_script_relpath(shim).as_deref(),
            Some(r"node_modules\@anthropic-ai\claude-code\cli.js")
        );
        assert_eq!(
            parse_npm_cmd_script_relpath("@echo off\r\nfake_claude.exe %*\r\n"),
            None
        );

        let uuid1 = generate_uuid_v4();
        let uuid2 = generate_uuid_v4();
        assert!(is_valid_uuid(&uuid1), "invalid uuid: {uuid1}");
        assert!(is_valid_uuid(&uuid2), "invalid uuid: {uuid2}");
        assert_ne!(uuid1, uuid2);
    }

    #[test]
    fn probe_and_session_spawn_options_cover_policies_effort_resume_fork_and_claudecode_strip() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("fake_claude.exe");
        std::fs::write(&fake_exe, b"stub").unwrap();
        assert_eq!(
            find_claude_executable(Some(&fake_exe)),
            Some(fake_exe.clone())
        );
        assert_eq!(
            find_claude_executable(Some(&dir.path().join("missing.exe"))),
            None
        );

        let cfg = ClaudeConfig::new()
            .with_executable(&fake_exe)
            .with_extra_args(vec!["--extra-cfg".into()])
            .with_env(vec![("BASE_KEY".into(), "1".into())]);

        let probe_opts = build_probe_spawn_options(&fake_exe, &cfg, Some(dir.path())).unwrap();
        assert!(
            probe_opts
                .args
                .iter()
                .any(|a| a == "--no-session-persistence")
        );
        assert!(probe_opts.env_remove.iter().any(|k| k == "CLAUDECODE"));

        let base_spec = SessionSpec {
            task_id: "t-1".into(),
            cwd: dir.path().to_path_buf(),
            additional_dirs: Vec::new(),
            model: Some("deepseek-chat".into()),
            mode: Some("default".into()),
            effort: Some(Effort::High),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec!["--extra-spec".into()],
            env: vec![
                ("BASE_KEY".into(), "2".into()),
                ("TASK_KEY".into(), "ok".into()),
            ],
            raw_log_path: dir.path().join("raw.jsonl"),
        };

        // 1. Fresh Ask session
        let fresh_uuid = "11111111-2222-4333-8444-555555555555";
        let ask_opts = build_session_spawn_options(
            &fake_exe,
            &cfg,
            &base_spec,
            "default",
            Some(&Effort::High),
            &ResumeMode::Fresh {
                session_id: fresh_uuid.into(),
            },
        )
        .unwrap();
        assert!(
            !ask_opts
                .args
                .iter()
                .any(|a| a == "--no-session-persistence")
        );
        assert!(ask_opts.env_remove.iter().any(|k| k == "CLAUDECODE"));
        assert_eq!(
            ask_opts.args,
            vec![
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--permission-mode",
                "default",
                "--permission-prompts",
                "host",
                "--model",
                "deepseek-chat",
                "--effort",
                "high",
                "--session-id",
                fresh_uuid,
                "--extra-cfg",
                "--extra-spec",
            ]
        );
        assert_eq!(
            ask_opts.env,
            vec![
                ("BASE_KEY".into(), "2".into()),
                ("TASK_KEY".into(), "ok".into()),
            ]
        );

        // 2. FullAuto session
        let full_auto_spec = SessionSpec {
            approval_policy: ApprovalPolicy::FullAuto,
            model: Some("default".into()),
            ..base_spec
        };
        let full_opts = build_session_spawn_options(
            &fake_exe,
            &cfg,
            &full_auto_spec,
            "default",
            Some(&Effort::Max),
            &ResumeMode::Resume {
                session_id: "sess-old".into(),
            },
        )
        .unwrap();
        assert!(
            full_opts
                .args
                .windows(2)
                .any(|w| w == ["--permission-mode", "bypassPermissions"])
        );

        // 3. Structured `additional_dirs` appends repeatable `--add-dir` flags without duplicates.
        let mut multi_dir_spec = SessionSpec {
            task_id: "t-multi".into(),
            cwd: dir.path().to_path_buf(),
            additional_dirs: vec![
                PathBuf::from("/shared/公共 脚本"),
                PathBuf::from("/shared/docs"),
            ],
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec!["--add-dir".into(), "/shared/docs".into()],
            env: Vec::new(),
            raw_log_path: dir.path().join("raw-multi.jsonl"),
        };
        multi_dir_spec
            .additional_dirs
            .push(PathBuf::from("/shared/docs"));
        let multi_opts = build_session_spawn_options(
            &fake_exe,
            &cfg,
            &multi_dir_spec,
            "default",
            None,
            &ResumeMode::Fresh {
                session_id: fresh_uuid.into(),
            },
        )
        .unwrap();
        assert_eq!(
            multi_opts
                .args
                .iter()
                .filter(|arg| *arg == "--add-dir")
                .count(),
            2
        );
        assert!(
            multi_opts
                .args
                .windows(2)
                .any(|w| w == ["--add-dir", "/shared/公共 脚本"])
        );
        assert!(
            multi_opts
                .args
                .windows(2)
                .any(|w| w == ["--add-dir", "/shared/docs"])
        );
        assert!(
            full_opts
                .args
                .iter()
                .any(|a| a == "--allow-dangerously-skip-permissions")
        );
        // "default" model alias is omitted from --model.
        assert!(!full_opts.args.iter().any(|a| a == "--model"));
        assert!(full_opts.args.windows(2).any(|w| w == ["--effort", "max"]));
        assert!(
            full_opts
                .args
                .windows(2)
                .any(|w| w == ["--resume", "sess-old"])
        );

        // 3. Plan mode overrides FullAuto + Fork session adds --fork-session
        let fork_opts = build_session_spawn_options(
            &fake_exe,
            &cfg,
            &full_auto_spec,
            "plan",
            None,
            &ResumeMode::Fork {
                source_session_id: "sess-src".into(),
            },
        )
        .unwrap();
        assert!(
            fork_opts
                .args
                .windows(2)
                .any(|w| w == ["--permission-mode", "plan"])
        );
        assert!(
            fork_opts
                .args
                .windows(2)
                .any(|w| w == ["--permission-prompts", "host"])
        );
        assert!(
            fork_opts
                .args
                .windows(2)
                .any(|w| w == ["--resume", "sess-src"])
        );
        assert!(fork_opts.args.iter().any(|a| a == "--fork-session"));
    }

    #[test]
    fn remote_ssh_spawn_uses_local_cwd_unset_claudecode_cd_p_and_safe_env_exports() {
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
                pi_command: None,
                enabled: true,
                claude_command: Some("/home/alice/.local/bin/claude-from-host".into()),
            },
            PathBuf::from("fake-ssh"),
        )
        .unwrap();

        // Host's `claude_command` is picked up automatically when `remote_command` is not set.
        let cfg_from_host = ClaudeConfig::new().with_ssh(ssh.clone());
        assert_eq!(
            cfg_from_host.ssh_program(),
            Some("/home/alice/.local/bin/claude-from-host")
        );

        let cfg = ClaudeConfig::new()
            .with_ssh(ssh)
            .with_remote_command("/home/alice/.local/bin/claude")
            .with_extra_args(vec!["--strict-mcp-config".into()])
            .with_env(vec![
                (
                    "ANTHROPIC_BASE_URL".into(),
                    "https://api.deepseek.com/anthropic".into(),
                ),
                ("BAD;rm -rf /".into(), "evil".into()),
                ("CLAUDECODE".into(), "1".into()),
            ]);

        assert_eq!(cfg.remote_id().as_deref(), Some("ssh:ubuntu-dev:claude"));
        assert_eq!(cfg.display_name(), "Claude Code · Ubuntu Dev");
        assert_eq!(cfg.ssh_program(), Some("/home/alice/.local/bin/claude"));
        assert_eq!(
            normalize_cache_path_for(Path::new("/Home/Alice//Proj/../App/"), true),
            "/Home/Alice/App"
        );

        let spec = SessionSpec {
            task_id: "t-remote".into(),
            cwd: PathBuf::from("/home/alice/项目 ' repo"),
            additional_dirs: Vec::new(),
            model: Some("deepseek-chat".into()),
            mode: Some("default".into()),
            effort: Some(Effort::Medium),
            approval_policy: ApprovalPolicy::AutoEdit,
            extra_args: vec![],
            env: vec![("SPEC_VAR".into(), "ok".into())],
            raw_log_path: PathBuf::from("raw.jsonl"),
        };

        let opts = build_session_spawn_options(
            Path::new("/home/alice/.local/bin/claude"),
            &cfg,
            &spec,
            "default",
            Some(&Effort::Medium),
            &ResumeMode::Resume {
                session_id: "sess-remote-1".into(),
            },
        )
        .unwrap();

        assert_eq!(opts.program, PathBuf::from("fake-ssh"));
        assert!(opts.cwd.is_dir());
        assert_ne!(opts.cwd, spec.cwd);
        assert!(opts.env.is_empty());

        let remote_cmd = opts.args.last().expect("ssh remote command");
        assert!(remote_cmd.contains("cd -P -- ") && remote_cmd.contains("|| exit 44"));
        assert!(remote_cmd.contains("unset CLAUDECODE"));
        assert!(remote_cmd.contains("export ANTHROPIC_BASE_URL="));
        assert!(remote_cmd.contains("export SPEC_VAR="));
        assert!(!remote_cmd.contains("BAD;rm"));
        assert!(!remote_cmd.contains("export CLAUDECODE="));
        assert!(remote_cmd.contains("/home/alice/.local/bin/claude"));
        assert!(remote_cmd.contains("--resume") && remote_cmd.contains("sess-remote-1"));

        // Reject traversal in remote cwd.
        let bad_spec = SessionSpec {
            cwd: PathBuf::from("/home/alice/../etc"),
            additional_dirs: Vec::new(),
            ..spec
        };
        let err = build_session_spawn_options(
            Path::new("/home/alice/.local/bin/claude"),
            &cfg,
            &bad_spec,
            "default",
            None,
            &ResumeMode::Fresh {
                session_id: generate_uuid_v4(),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, BraidError::INVALID_PATH);
    }

    #[test]
    fn detects_gateway_and_api_key_env_presence_cleanly() {
        assert!(!has_gateway_or_api_key_env(&[], false));
        assert!(has_gateway_or_api_key_env(
            &[(
                "ANTHROPIC_BASE_URL".into(),
                "https://api.deepseek.com/anthropic".into()
            )],
            false
        ));
        assert!(has_gateway_or_api_key_env(
            &[("ANTHROPIC_API_KEY".into(), "dummy".into())],
            false
        ));
        assert!(has_gateway_or_api_key_env(
            &[("CLAUDE_CODE_USE_BEDROCK".into(), "1".into())],
            false
        ));
        assert!(!has_gateway_or_api_key_env(
            &[("CLAUDE_CODE_USE_BEDROCK".into(), "0".into())],
            false
        ));
    }

    #[test]
    fn capability_gates_forward_subagent_text_effort_and_fork_session() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("fake_claude");
        std::fs::write(&fake_exe, b"stub").unwrap();
        let cfg = ClaudeConfig::new().with_executable(&fake_exe);
        let spec = SessionSpec {
            task_id: "t-caps".into(),
            cwd: dir.path().to_path_buf(),
            additional_dirs: Vec::new(),
            model: Some("sonnet".into()),
            mode: Some("default".into()),
            effort: Some(Effort::XHigh),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("raw.jsonl"),
        };

        // Modern 2.1.35x CLI enables --forward-subagent-text, --effort, and --fork-session.
        let modern = ClaudeCliCapabilities {
            forward_subagent_text: true,
            effort: true,
            fork_session: true,
        };
        let opts = build_session_spawn_options_with_capabilities(
            &fake_exe,
            &cfg,
            &spec,
            "default",
            Some(&Effort::XHigh),
            &ResumeMode::Fork {
                source_session_id: "sess-1".into(),
            },
            modern,
        )
        .unwrap();
        assert!(opts.args.iter().any(|a| a == "--forward-subagent-text"));
        assert!(opts.args.windows(2).any(|w| w == ["--effort", "xhigh"]));
        assert!(opts.args.windows(2).any(|w| w == ["--resume", "sess-1"]));
        assert!(opts.args.iter().any(|a| a == "--fork-session"));

        // Older CLI omits --forward-subagent-text and --effort, and returns NOT_IMPLEMENTED for fork.
        let legacy = ClaudeCliCapabilities {
            forward_subagent_text: false,
            effort: false,
            fork_session: false,
        };
        let legacy_fresh = build_session_spawn_options_with_capabilities(
            &fake_exe,
            &cfg,
            &spec,
            "default",
            Some(&Effort::XHigh),
            &ResumeMode::Fresh {
                session_id: generate_uuid_v4(),
            },
            legacy,
        )
        .unwrap();
        assert!(
            !legacy_fresh
                .args
                .iter()
                .any(|a| a == "--forward-subagent-text")
        );
        assert!(!legacy_fresh.args.iter().any(|a| a == "--effort"));

        let fork_err = build_session_spawn_options_with_capabilities(
            &fake_exe,
            &cfg,
            &spec,
            "default",
            None,
            &ResumeMode::Fork {
                source_session_id: "sess-1".into(),
            },
            legacy,
        )
        .unwrap_err();
        assert_eq!(fork_err.code, BraidError::NOT_IMPLEMENTED);
        assert!(fork_err.message.contains("--fork-session"));

        assert!(is_unknown_option_error(
            "error: unknown option '--forward-subagent-text'",
            "--forward-subagent-text"
        ));
        assert!(is_unknown_option_error(
            "unrecognized option: --effort",
            "--effort"
        ));
        assert!(!is_unknown_option_error(
            "error: unknown option '--other'",
            "--effort"
        ));
    }
}
