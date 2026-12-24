//! Process-level launch configuration for `opencode acp`.
//!
//! Only process-level arguments (`acp` + user `extra_args`) belong in [`AcpLaunch`]
//! so tasks sharing the same process profile multiplex over one pooled `opencode acp`
//! child process (ADR-001). Session-level settings (`model`, `effort`, `mode`) are
//! applied post-setup in `OpenCodeFlavor::configure_session`.
//!
//! `opencode acp` does not accept a `--auto` CLI flag; permission approval policies
//! (`Ask` / `AutoEdit` / `FullAuto`) are enforced via `braid_core::ApprovalBroker`
//! on ACP `session/request_permission` callbacks.

use std::path::PathBuf;

use braid_acp::AcpLaunch;
use braid_core::provider::SessionSpec;
use braid_core::ssh::posix_quote;

use crate::OpenCodeConfig;
use crate::probe::resolve_runtime_executable;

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
pub(crate) fn remote_env_setup(env: &[(String, String)]) -> String {
    env.iter()
        .filter(|(key, _)| is_valid_posix_env_name(key))
        .map(|(key, value)| format!("export {key}={}", posix_quote(value)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Builds the process-level [`AcpLaunch`] for `opencode acp`.
pub fn build_launch(config: &OpenCodeConfig, spec: &SessionSpec) -> AcpLaunch {
    let mut args = vec!["acp".to_string()];
    args.extend(config.extra_args.iter().cloned());
    args.extend(spec.extra_args.iter().cloned());

    let env = merge_env(&config.env, &spec.env);

    if let (Some(ssh), Some(program)) = (config.remote(), config.ssh_program()) {
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let setup = remote_env_setup(&env);
        return AcpLaunch {
            program: ssh.executable().to_path_buf(),
            args: ssh.agent_argv_with_setup(program, &arg_refs, &setup),
            env: Vec::new(),
        };
    }

    let raw_program = config.resolved_executable().unwrap_or_else(|| {
        config
            .executable
            .clone()
            .unwrap_or_else(|| PathBuf::from(default_executable_name()))
    });
    let program = resolve_runtime_executable(&raw_program);

    AcpLaunch { program, args, env }
}

fn default_executable_name() -> &'static str {
    if cfg!(windows) {
        "opencode.cmd"
    } else {
        "opencode"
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
    use braid_acp::{PoolKey, ProcessMode};
    use braid_protocol::{ApprovalPolicy, Effort};

    fn dummy_spec(task_id: &str, cwd: &str, policy: ApprovalPolicy) -> SessionSpec {
        SessionSpec {
            task_id: task_id.into(),
            cwd: PathBuf::from(cwd),
            additional_dirs: Vec::new(),
            model: Some("opencode/deepseek-v4.1-flash-free".into()),
            mode: Some("plan".into()),
            effort: Some(Effort::High),
            approval_policy: policy,
            extra_args: vec![],
            env: vec![],
            raw_log_path: PathBuf::from(format!("logs/raw/{task_id}.jsonl")),
        }
    }

    #[test]
    fn launch_is_process_level_and_shares_pool_key_across_tasks_and_policies() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("测试 空格").join("opencode.exe");
        std::fs::create_dir_all(fake_exe.parent().unwrap()).unwrap();
        std::fs::write(&fake_exe, b"").unwrap();

        let cfg = OpenCodeConfig::new()
            .with_executable(&fake_exe)
            .with_extra_args(vec!["--log-level".into(), "warn".into()])
            .with_env(vec![("OPENCODE_FOO".into(), "1".into())]);

        let ask = build_launch(&cfg, &dummy_spec("t1", "D:\\repo a", ApprovalPolicy::Ask));
        let full = build_launch(
            &cfg,
            &dummy_spec("t2", "D:\\repo 中文", ApprovalPolicy::FullAuto),
        );

        assert_eq!(ask.program, fake_exe);
        assert_eq!(ask.args, vec!["acp", "--log-level", "warn"]);
        assert!(
            !ask.args
                .iter()
                .any(|a| a == "--model" || a == "--mode" || a == "--effort" || a == "--auto")
        );

        let k1 = PoolKey::compute("opencode", &ask, &[], ProcessMode::Shared, "t1");
        let k2 = PoolKey::compute("opencode", &full, &[], ProcessMode::Shared, "t2");
        assert_eq!(
            k1, k2,
            "Shared mode multiplexes tasks with identical launch"
        );

        let k_pt1 = PoolKey::compute("opencode", &ask, &[], ProcessMode::PerTask, "t1");
        let k_pt2 = PoolKey::compute("opencode", &full, &[], ProcessMode::PerTask, "t2");
        assert_ne!(k_pt1, k_pt2, "PerTask mode isolates by task_id");
    }

    #[test]
    fn merges_spec_env_overrides_case_insensitively_on_windows() {
        let dir = tempfile::tempdir().unwrap();
        let fake_exe = dir.path().join("opencode.exe");
        std::fs::write(&fake_exe, b"").unwrap();

        let cfg = OpenCodeConfig::new()
            .with_executable(&fake_exe)
            .with_env(vec![
                ("BRAID_A".into(), "1".into()),
                ("BRAID_B".into(), "2".into()),
            ]);
        let mut spec = dummy_spec("t1", ".", ApprovalPolicy::Ask);
        spec.extra_args = vec!["--print-logs".into()];
        spec.env = vec![
            (
                if cfg!(windows) { "braid_a" } else { "BRAID_A" }.into(),
                "override".into(),
            ),
            ("BRAID_C".into(), "3".into()),
        ];

        let launch = build_launch(&cfg, &spec);
        assert_eq!(launch.args, vec!["acp", "--print-logs"]);
        assert_eq!(launch.env.len(), 3);
        assert_eq!(launch.env[0].1, "override");
        assert_eq!(launch.env[1], ("BRAID_B".into(), "2".into()));
        assert_eq!(launch.env[2], ("BRAID_C".into(), "3".into()));
    }

    #[test]
    fn remote_launch_wraps_opencode_acp_in_ssh_with_safe_env_exports() {
        let ssh = braid_core::ssh::Ssh::with_executable(
            braid_protocol::SshHostConfig {
                id: "ubuntu-dev".into(),
                name: "Ubuntu Dev".into(),
                host: "ubuntu.example".into(),
                port: Some(2222),
                user: Some("dev".into()),
                identity_file: None,
                extra_ssh_args: vec![],
                default_remote_root: Some("/home/dev/work".into()),
                agy_command: None,
                codex_command: None,
                opencode_command: Some("/home/dev/.local/bin/opencode".into()),
                pi_command: None,
                enabled: true,
                claude_command: None,
            },
            PathBuf::from("fake-ssh"),
        )
        .unwrap();

        let cfg = OpenCodeConfig::new()
            .with_ssh(ssh)
            .with_extra_args(vec!["--log-level".into(), "warn".into()])
            .with_env(vec![
                ("VALID_VAR".into(), "a 'b' c".into()),
                ("BAD;rm -rf /".into(), "evil".into()),
                ("1BAD".into(), "nope".into()),
            ]);

        assert!(cfg.is_remote());
        assert_eq!(cfg.remote_id().as_deref(), Some("ssh:ubuntu-dev:opencode"));
        assert_eq!(cfg.display_name(), "OpenCode · Ubuntu Dev");
        assert_eq!(cfg.ssh_program(), Some("/home/dev/.local/bin/opencode"));

        let setup = remote_env_setup(&cfg.env);
        assert_eq!(setup, "export VALID_VAR='a '\\''b'\\'' c'");

        let launch1 = build_launch(
            &cfg,
            &dummy_spec("t1", "/home/dev/repo-a", ApprovalPolicy::Ask),
        );
        let launch2 = build_launch(
            &cfg,
            &dummy_spec("t2", "/home/dev/repo-b", ApprovalPolicy::FullAuto),
        );

        assert_eq!(launch1.program, PathBuf::from("fake-ssh"));
        assert!(launch1.env.is_empty());
        let remote_cmd = launch1.args.last().expect("remote command");
        assert!(remote_cmd.contains("export VALID_VAR="));
        assert!(!remote_cmd.contains("BAD;rm"));
        assert!(!remote_cmd.contains("1BAD"));
        assert!(remote_cmd.contains("'/home/dev/.local/bin/opencode'"));
        assert!(remote_cmd.contains("'acp'"));
        assert!(remote_cmd.contains("'--log-level'"));
        assert!(remote_cmd.contains("'warn'"));

        let k1 = PoolKey::compute(
            "ssh:ubuntu-dev:opencode",
            &launch1,
            &[],
            ProcessMode::Shared,
            "t1",
        );
        let k2 = PoolKey::compute(
            "ssh:ubuntu-dev:opencode",
            &launch2,
            &[],
            ProcessMode::Shared,
            "t2",
        );
        assert_eq!(k1, k2);
    }
}
