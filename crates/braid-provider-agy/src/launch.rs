//! Process launch specification and host environment isolation for `agy acp`.
//!
//! Important `agy` 1.5.x constraints verified in SP-01:
//! - `agy acp` rejects `--model`, `--mode`, and `--effort` flags with exit code 1;
//!   those settings are always applied post-setup inside [`crate::AgyFlavor::configure_session`].
//! - Only process-level arguments (`acp`, `--dangerously-skip-permissions`,
//!   `--log-file`, user `extra_args`) belong in [`AcpLaunch`], so tasks with the
//!   same process profile share a single pooled `agy acp` process (ADR-001).
//! - Passing a `--log-file` whose parent directory does not exist causes `agy` to
//!   dump glog lines onto stderr; we always create the parent directory first.
//! - Host shells inside Antigravity/agy inject `AGY_*`, `ANTIGRAVITY_*`, and
//!   `JETSKI_*` environment variables that pollute spawned child processes; these
//!   are stripped via `env_remove`.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

use braid_acp::AcpLaunch;
use braid_core::provider::SessionSpec;
use braid_core::ssh::posix_quote;
use braid_protocol::ApprovalPolicy;
use tokio::process::Command;
use tracing::warn;

use crate::AgyConfig;
use crate::history::strip_app_data_dir_args;

/// Environment variable prefixes stripped from inherited host environments.
pub const STRIPPED_ENV_PREFIXES: &[&str] = &["AGY_", "ANTIGRAVITY_", "JETSKI_"];

/// Exact opt-out expected by the agy background updater.
pub const DISABLE_AUTO_UPDATE_ENV: (&str, &str) = ("AGY_CLI_DISABLE_AUTO_UPDATE", "true");

pub(crate) fn daily_env(
    config: &AgyConfig,
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    let (key, value) = DISABLE_AUTO_UPDATE_ENV;
    let defaults = [(key.to_owned(), value.to_owned())];
    merge_env(&merge_env(&defaults, &config.env), overrides)
}

pub(crate) fn apply_cli_env(command: &mut Command, config: &AgyConfig, updating: bool) {
    for key in collect_host_env_remove() {
        command.env_remove(key);
    }
    if updating {
        command.env_remove(DISABLE_AUTO_UPDATE_ENV.0);
        command.envs(
            config
                .env
                .iter()
                .filter(|(key, _)| !key.eq_ignore_ascii_case(DISABLE_AUTO_UPDATE_ENV.0))
                .cloned(),
        );
    } else {
        command.envs(daily_env(config, &[]));
    }
}

pub(crate) fn remote_daily_setup(env: &[(String, String)]) -> String {
    let (key, default) = DISABLE_AUTO_UPDATE_ENV;
    let value = env
        .iter()
        .find(|(name, _)| name == key)
        .map_or(default, |(_, value)| value.as_str());
    format!("export {key}={}", posix_quote(value))
}

/// Returns `true` if `key` matches one of the host prefixes stripped before spawning `agy`.
pub fn is_stripped_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    STRIPPED_ENV_PREFIXES
        .iter()
        .any(|prefix| upper.starts_with(prefix))
}

/// Filters an iterator of `(key, value)` environment entries and returns the sorted,
/// deduplicated list of variable names that should be stripped from child processes.
pub fn collect_env_remove_from<I, K, V>(vars: I) -> Vec<String>
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
{
    let mut keys: Vec<String> = vars
        .into_iter()
        .map(|(k, _)| k.into())
        .filter(|k| is_stripped_env_key(k))
        .collect();
    keys.sort();
    keys.dedup();
    keys
}

/// Collects all `AGY_*`, `ANTIGRAVITY_*`, and `JETSKI_*` variable names from the
/// current process environment.
pub fn collect_host_env_remove() -> Vec<String> {
    collect_env_remove_from(std::env::vars())
}

/// Resolves the default Braid log directory (`%APPDATA%\Braid\logs` on Windows,
/// `~/Library/Application Support/Braid/logs` on macOS, `$XDG_CONFIG_HOME/Braid/logs`
/// on Linux, falling back to `<temp>/braid/logs`).
pub fn default_braid_log_dir() -> PathBuf {
    if let Some(base) = directories::BaseDirs::new() {
        return base.config_dir().join("Braid").join("logs");
    }
    std::env::temp_dir().join("braid").join("logs")
}

/// Builds the process-level [`AcpLaunch`] for `agy acp`.
///
/// Ensures the parent directory of `--log-file` exists before returning.
/// The derived `--log-file` path depends strictly on process-level parameters
/// (never `spec.task_id` or `spec.cwd`) so identical launch profiles share a
/// pooled `agy` process.
pub fn build_launch(config: &AgyConfig, spec: &SessionSpec) -> AcpLaunch {
    build_launch_inner(config, spec, None)
}

fn build_launch_inner(
    config: &AgyConfig,
    spec: &SessionSpec,
    app_data_dir_override: Option<&str>,
) -> AcpLaunch {
    let program = config.resolved_executable().unwrap_or_else(|| {
        config
            .executable
            .clone()
            .unwrap_or_else(|| PathBuf::from(default_executable_name()))
    });

    let mut args = vec!["acp".to_string()];
    if spec.approval_policy == ApprovalPolicy::FullAuto {
        args.push("--dangerously-skip-permissions".to_string());
    }

    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        args.extend(config.extra_args.iter().cloned());
        args.extend(spec.extra_args.iter().cloned());
        append_additional_dir_args(&mut args, &spec.additional_dirs);
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        return AcpLaunch {
            program: ssh.executable().to_path_buf(),
            args: ssh.agent_argv_with_setup(
                program,
                &args,
                &remote_daily_setup(&daily_env(config, &spec.env)),
            ),
            env: Vec::new(),
        };
    }

    let mut combined_extra = if app_data_dir_override.is_some() {
        strip_app_data_dir_args(&config.extra_args)
    } else {
        config.extra_args.clone()
    };
    if app_data_dir_override.is_some() {
        combined_extra.extend(strip_app_data_dir_args(&spec.extra_args));
    } else {
        combined_extra.extend(spec.extra_args.iter().cloned());
    }
    append_additional_dir_args(&mut combined_extra, &spec.additional_dirs);
    if let Some(app_data_dir) = app_data_dir_override {
        combined_extra.push("--app-data-dir".to_string());
        combined_extra.push(app_data_dir.to_string());
    }

    if let Some(user_log_path) = find_explicit_log_file(&combined_extra) {
        ensure_parent_dir(&user_log_path);
    } else {
        let log_dir = config.log_dir.clone().unwrap_or_else(default_braid_log_dir);
        let log_file = deterministic_log_file_path(
            &log_dir,
            spec.approval_policy == ApprovalPolicy::FullAuto,
            &combined_extra,
        );
        ensure_parent_dir(&log_file);
        args.push("--log-file".to_string());
        args.push(log_file.to_string_lossy().into_owned());
    }

    args.extend(combined_extra);

    let env = daily_env(config, &spec.env);

    AcpLaunch { program, args, env }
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

/// Builds an [`AcpLaunch`] routed to a specific `--app-data-dir` (for example `"antigravity"`
/// for Antigravity Desktop history replay and resume).
///
/// Any conflicting `--app-data-dir` / `--app_data_dir` entries in `extra_args` are stripped
/// first so the returned process signature deterministically targets `app_data_dir` and
/// receives an isolated `--log-file` and [`braid_acp::PoolKey`].
pub fn build_launch_with_app_data_dir(
    config: &AgyConfig,
    spec: &SessionSpec,
    app_data_dir: &str,
) -> AcpLaunch {
    build_launch_inner(config, spec, Some(app_data_dir))
}

fn default_executable_name() -> &'static str {
    if cfg!(windows) { "agy.exe" } else { "agy" }
}

fn deterministic_log_file_path(log_dir: &Path, full_auto: bool, extra_args: &[String]) -> PathBuf {
    let profile = if full_auto { "full-auto" } else { "default" };
    if extra_args.is_empty() {
        return log_dir.join(format!("agy-acp-{profile}.log"));
    }

    let mut hasher = DefaultHasher::new();
    extra_args.hash(&mut hasher);
    let sig = format!("{:08x}", hasher.finish() & 0xffff_ffff);
    log_dir.join(format!("agy-acp-{profile}-{sig}.log"))
}

fn find_explicit_log_file(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if matches!(arg.as_str(), "--log-file" | "--cli_log_file") {
            return iter.next().map(PathBuf::from);
        }
        if let Some(val) = arg
            .strip_prefix("--log-file=")
            .or_else(|| arg.strip_prefix("--cli_log_file="))
        {
            return Some(PathBuf::from(val));
        }
    }
    None
}

fn ensure_parent_dir(file_path: &Path) {
    if let Some(parent) = file_path.parent()
        && !parent.as_os_str().is_empty()
        && let Err(err) = std::fs::create_dir_all(parent)
    {
        warn!(
            path = %parent.display(),
            error = %err,
            "Failed to create parent directory for agy --log-file"
        );
    }
}

fn merge_env(base: &[(String, String)], overrides: &[(String, String)]) -> Vec<(String, String)> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_and_desktop_launches_default_to_exact_true_with_config_and_spec_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let config = AgyConfig::new().with_log_dir(dir.path());
        let mut spec = dummy_spec("t", ".", ApprovalPolicy::Ask);
        let opt_out = ("AGY_CLI_DISABLE_AUTO_UPDATE".to_owned(), "true".to_owned());
        assert!(build_launch(&config, &spec).env.contains(&opt_out));
        assert!(
            build_launch_with_app_data_dir(&config, &spec, "antigravity")
                .env
                .contains(&opt_out)
        );

        let override_entry = (opt_out.0.clone(), "false".to_owned());
        let config = config.with_env(vec![override_entry.clone()]);
        assert!(build_launch(&config, &spec).env.contains(&override_entry));
        spec.env.push(opt_out.clone());
        assert!(
            build_launch_with_app_data_dir(&config, &spec, "antigravity")
                .env
                .contains(&opt_out)
        );
    }
    use braid_acp::{PoolKey, ProcessMode};
    use braid_protocol::Effort;

    fn dummy_spec(task_id: &str, cwd: &str, policy: ApprovalPolicy) -> SessionSpec {
        SessionSpec {
            task_id: task_id.into(),
            cwd: PathBuf::from(cwd),
            additional_dirs: Vec::new(),
            model: Some("gemini-4-hydrogen".into()),
            mode: Some("plan".into()),
            effort: Some(Effort::Low),
            approval_policy: policy,
            extra_args: vec![],
            env: vec![],
            raw_log_path: PathBuf::from(format!("logs/raw/{task_id}.jsonl")),
        }
    }

    #[test]
    fn strips_agy_antigravity_and_jetski_env_vars_case_insensitively() {
        let vars = vec![
            ("PATH", "C:\\Windows"),
            ("AGY_SESSION_ID", "123"),
            ("agy_account", "work"),
            ("ANTIGRAVITY_PORT", "9000"),
            ("JETSKI_TOKEN", "abc"),
            ("RUST_LOG", "debug"),
        ];
        let removed = collect_env_remove_from(vars);
        assert_eq!(
            removed,
            vec![
                "AGY_SESSION_ID",
                "ANTIGRAVITY_PORT",
                "JETSKI_TOKEN",
                "agy_account",
            ]
        );
    }

    #[test]
    fn launch_omits_session_flags_creates_log_dir_and_shares_pool_key_for_ask() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("nested").join("agy-logs");
        let cfg = AgyConfig::new()
            .with_executable(dir.path().join("fake-agy.exe"))
            .with_log_dir(&log_dir);

        let ask1 = build_launch(&cfg, &dummy_spec("t1", "C:\\repo-a", ApprovalPolicy::Ask));
        let ask2 = build_launch(&cfg, &dummy_spec("t2", "C:\\repo-b", ApprovalPolicy::Ask));
        let auto_edit = build_launch(
            &cfg,
            &dummy_spec("t3", "C:\\repo-c", ApprovalPolicy::AutoEdit),
        );
        let full_auto = build_launch(
            &cfg,
            &dummy_spec("t4", "C:\\repo-d", ApprovalPolicy::FullAuto),
        );

        assert!(log_dir.is_dir(), "--log-file parent dir must be created");
        assert_eq!(ask1.args[0], "acp");
        assert!(
            !ask1
                .args
                .iter()
                .any(|a| a == "--dangerously-skip-permissions")
        );
        assert!(
            !ask1
                .args
                .iter()
                .any(|a| a == "--model" || a == "--mode" || a == "--effort")
        );
        assert!(ask1.args.iter().any(|a| a == "--log-file"));

        assert!(
            full_auto
                .args
                .iter()
                .any(|a| a == "--dangerously-skip-permissions")
        );

        let k1 = PoolKey::compute("agy", &ask1, &[], ProcessMode::Shared, "t1");
        let k2 = PoolKey::compute("agy", &ask2, &[], ProcessMode::Shared, "t2");
        let k3 = PoolKey::compute("agy", &auto_edit, &[], ProcessMode::Shared, "t3");
        let k4 = PoolKey::compute("agy", &full_auto, &[], ProcessMode::Shared, "t4");

        assert_eq!(k1, k2, "Ask tasks share the same pool key");
        assert_eq!(k1, k3, "AutoEdit shares the default agy process pool");
        assert_ne!(k1, k4, "FullAuto uses a separate process pool");
    }

    #[test]
    fn launch_respects_user_log_file_and_creates_its_parent() {
        let dir = tempfile::tempdir().unwrap();
        let custom_log = dir.path().join("custom").join("my.log");
        let cfg = AgyConfig::new().with_executable(dir.path().join("fake-agy.exe"));
        let mut spec = dummy_spec("t1", "C:\\repo", ApprovalPolicy::Ask);
        spec.extra_args = vec![
            "--log-file".into(),
            custom_log.to_string_lossy().into_owned(),
            "--disable-telemetry".into(),
        ];

        let launch = build_launch(&cfg, &spec);
        assert!(custom_log.parent().unwrap().is_dir());
        assert_eq!(
            launch
                .args
                .iter()
                .filter(|a| a.as_str() == "--log-file")
                .count(),
            1
        );
        assert!(launch.args.iter().any(|a| a == "--disable-telemetry"));
    }

    #[test]
    fn app_data_dir_launch_isolates_pool_key_and_overrides_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("agy-logs");
        let cfg = AgyConfig::new()
            .with_executable(dir.path().join("fake-agy.exe"))
            .with_log_dir(&log_dir)
            .with_extra_args(vec!["--app-data-dir".into(), "other".into()]);
        let spec = dummy_spec("t1", "C:\\repo", ApprovalPolicy::Ask);

        let cli_cfg = AgyConfig::new()
            .with_executable(dir.path().join("fake-agy.exe"))
            .with_log_dir(&log_dir);
        let cli_launch = build_launch(&cli_cfg, &spec);
        let desktop_launch = build_launch_with_app_data_dir(&cfg, &spec, "antigravity");

        assert!(
            desktop_launch
                .args
                .windows(2)
                .any(|w| w == ["--app-data-dir", "antigravity"])
        );
        assert!(
            !desktop_launch.args.iter().any(|arg| arg == "other"),
            "conflicting --app-data-dir value should be stripped"
        );

        let cli_key = PoolKey::compute("agy", &cli_launch, &[], ProcessMode::Shared, "t1");
        let desktop_key = PoolKey::compute(
            "agy:desktop",
            &desktop_launch,
            &[],
            ProcessMode::Shared,
            "t1",
        );
        let cli_history_key =
            PoolKey::compute("agy:history", &cli_launch, &[], ProcessMode::Shared, "h1");
        let desktop_history_key = PoolKey::compute(
            "agy:history:desktop",
            &desktop_launch,
            &[],
            ProcessMode::Shared,
            "h1",
        );

        assert_ne!(cli_key, desktop_key);
        assert_ne!(cli_history_key, desktop_history_key);
        assert_ne!(desktop_key, desktop_history_key);
    }

    #[test]
    fn add_dir_and_sandbox_flags_are_preserved_and_isolate_pool_keys() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("agy-logs");
        let base_cfg = AgyConfig::new()
            .with_executable(dir.path().join("fake-agy.exe"))
            .with_log_dir(&log_dir);

        let plain_spec = dummy_spec("t1", "C:\\repo", ApprovalPolicy::Ask);
        let plain_launch = build_launch(&base_cfg, &plain_spec);

        let mut add_dir_spec_a = dummy_spec("t2", "C:\\repo", ApprovalPolicy::Ask);
        add_dir_spec_a.extra_args = vec!["--add-dir".into(), "/work/extra dir 中文".into()];
        let add_dir_launch_a1 = build_launch(&base_cfg, &add_dir_spec_a);
        let mut add_dir_spec_a2 = dummy_spec("t3", "C:\\repo-2", ApprovalPolicy::Ask);
        add_dir_spec_a2.extra_args = vec!["--add-dir".into(), "/work/extra dir 中文".into()];
        let add_dir_launch_a2 = build_launch(&base_cfg, &add_dir_spec_a2);

        let mut sandbox_spec = dummy_spec("t4", "C:\\repo", ApprovalPolicy::Ask);
        sandbox_spec.extra_args = vec![
            "--add-dir".into(),
            "/work/extra dir 中文".into(),
            "--sandbox".into(),
        ];
        let sandbox_launch = build_launch(&base_cfg, &sandbox_spec);
        let desktop_sandbox =
            build_launch_with_app_data_dir(&base_cfg, &sandbox_spec, "antigravity");

        assert!(
            add_dir_launch_a1
                .args
                .windows(2)
                .any(|w| w == ["--add-dir", "/work/extra dir 中文"])
        );
        assert!(sandbox_launch.args.iter().any(|a| a == "--sandbox"));
        assert!(
            desktop_sandbox
                .args
                .windows(2)
                .any(|w| w == ["--add-dir", "/work/extra dir 中文"])
        );
        assert!(desktop_sandbox.args.iter().any(|a| a == "--sandbox"));

        let k_plain = PoolKey::compute("agy", &plain_launch, &[], ProcessMode::Shared, "t1");
        let k_add_a1 = PoolKey::compute("agy", &add_dir_launch_a1, &[], ProcessMode::Shared, "t2");
        let k_add_a2 = PoolKey::compute("agy", &add_dir_launch_a2, &[], ProcessMode::Shared, "t3");
        let k_sandbox = PoolKey::compute("agy", &sandbox_launch, &[], ProcessMode::Shared, "t4");

        assert_ne!(k_plain, k_add_a1);
        assert_eq!(k_add_a1, k_add_a2);
        assert_ne!(k_add_a1, k_sandbox);

        // Structured `spec.additional_dirs` also translates into repeatable `--add-dir` flags
        // (without duplicating an explicit `--add-dir` in `extra_args`) and isolates pool keys.
        let mut structured = dummy_spec("t5", "C:\\repo", ApprovalPolicy::Ask);
        structured.additional_dirs = vec![
            PathBuf::from("/work/extra dir 中文"),
            PathBuf::from("/work/shared-docs"),
        ];
        structured.extra_args = vec!["--add-dir".into(), "/work/extra dir 中文".into()];
        let structured_launch = build_launch(&base_cfg, &structured);
        let add_dir_count = structured_launch
            .args
            .iter()
            .filter(|arg| *arg == "--add-dir")
            .count();
        assert_eq!(add_dir_count, 2);
        assert!(
            structured_launch
                .args
                .windows(2)
                .any(|w| w == ["--add-dir", "/work/shared-docs"])
        );
        let k_structured =
            PoolKey::compute("agy", &structured_launch, &[], ProcessMode::Shared, "t5");
        assert_ne!(k_plain, k_structured);
        assert_ne!(k_add_a1, k_structured);
    }
}
