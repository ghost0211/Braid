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

use braid_core::process::SpawnOptions;
use braid_core::provider::SessionSpec;

use crate::models::{MODE_READ_ONLY, READ_ONLY_TOOLS, normalize_mode};

/// Configuration options for [`crate::PiProvider`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PiConfig {
    /// Optional explicit path (or bare command name) to the `pi` executable.
    pub executable: Option<PathBuf>,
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
        find_pi_executable(self.executable.as_deref())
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

/// Builds [`SpawnOptions`] for short-lived metadata/probe RPC invocations.
///
/// Always passes `--mode rpc --no-session` to avoid creating session files in `~/.pi/agent/sessions`.
pub fn build_probe_spawn_options(executable: &Path, config: &PiConfig, cwd: &Path) -> SpawnOptions {
    let mut args = vec![
        "--mode".to_string(),
        "rpc".to_string(),
        "--no-session".to_string(),
    ];
    args.extend(config.extra_args.iter().cloned());
    let (program, resolved_args) = resolve_spawn_target(executable, args);
    SpawnOptions::new(
        program,
        resolved_args,
        cwd.to_path_buf(),
        config.env.clone(),
    )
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
) -> SpawnOptions {
    let mut args = vec!["--mode".to_string(), "rpc".to_string()];

    if let Some(session_file) = resume_session_file.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--session".to_string());
        args.push(session_file.to_string());
    }

    if normalize_mode(Some(mode)) == MODE_READ_ONLY {
        args.push("--tools".to_string());
        args.push(READ_ONLY_TOOLS.to_string());
    }

    args.extend(config.extra_args.iter().cloned());
    args.extend(spec.extra_args.iter().cloned());

    let env = merge_env(&config.env, &spec.env);
    let (program, resolved_args) = resolve_spawn_target(executable, args);
    SpawnOptions::new(program, resolved_args, spec.cwd.clone(), env)
}

/// Normalizes a filesystem path into a canonical cache/comparison key that tolerates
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
    let mut out = base.to_vec();
    for (k, v) in overrides {
        let same_key = |existing: &(String, String)| {
            if cfg!(windows) {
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

        let probe_opts = build_probe_spawn_options(&fake_exe, &cfg, dir.path());
        assert_eq!(
            probe_opts.args,
            vec!["--mode", "rpc", "--no-session", "--offline"]
        );

        let spec = SessionSpec {
            task_id: "t-1".into(),
            cwd: dir.path().to_path_buf(),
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
        );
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
}
