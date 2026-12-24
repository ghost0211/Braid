//! Offline fake-SSH integration tests for remote Pi Agent (`ssh:<host>:pi`).
//!
//! Exercises the full SSH transport + Pi JSONL RPC stack (`Ssh::test`, `probe`,
//! `list_models`, `refresh_models`, `list_commands`, `start` + `prompt`,
//! `resume` with remote POSIX session path, `fork_session`, and `update_cli`)
//! without contacting any external host or reading credential files.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ProviderStatus, SshHostConfig, StopReason, TaskEvent,
};
use braid_provider_pi::launch::PiConfig;
use braid_provider_pi::{PiProvider, pi_provider_with_config};
use serde_json::Value;
use tokio::sync::mpsc;

fn fake_pi_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake_pi"))
}

fn canonical_path(path: &Path) -> PathBuf {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical
        .to_str()
        .and_then(|value| value.strip_prefix(r"\\?\"))
        .map(PathBuf::from)
        .unwrap_or(canonical)
}

fn posix_path(path: &Path) -> String {
    let path = canonical_path(path);
    let raw = path.to_str().expect("UTF-8 test path");
    if cfg!(windows) {
        let (drive, rest) = raw
            .split_once(':')
            .expect("Windows temp path has a drive letter");
        format!("/{}{}", drive.to_ascii_lowercase(), rest.replace('\\', "/"))
    } else {
        raw.to_string()
    }
}

fn posix_shell() -> PathBuf {
    if cfg!(windows) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        std::env::split_paths(&path)
            .filter(|dir| dir.join("git.exe").is_file())
            .filter_map(|dir| {
                dir.parent()
                    .map(|parent| parent.join("bin").join("bash.exe"))
            })
            .chain(
                std::env::var_os("ProgramFiles")
                    .map(|dir| PathBuf::from(dir).join("Git").join("bin").join("bash.exe")),
            )
            .find(|candidate| candidate.is_file())
            .expect("Windows SSH integration test requires Git Bash")
    } else {
        PathBuf::from("/bin/sh")
    }
}

fn prepare_fake_ssh(root: &Path) -> (PathBuf, PathBuf) {
    let bin = fake_pi_bin();
    let tools = root.join("tools");
    fs::create_dir_all(&tools).unwrap();
    let fake_ssh = tools.join(format!("fake_ssh{}", std::env::consts::EXE_SUFFIX));
    let fake_pi_copy = tools.join(format!("fake_pi{}", std::env::consts::EXE_SUFFIX));
    fs::copy(&bin, &fake_ssh).unwrap();
    fs::copy(&bin, &fake_pi_copy).unwrap();
    (fake_ssh, fake_pi_copy)
}

fn make_remote_host(
    id: &str,
    name: &str,
    root: &Path,
    pi_command: Option<String>,
) -> SshHostConfig {
    SshHostConfig {
        id: id.into(),
        name: name.into(),
        host: "offline-ubuntu-pi".into(),
        port: Some(2222),
        user: Some("dev".into()),
        identity_file: None,
        extra_ssh_args: vec![],
        default_remote_root: Some(posix_path(root)),
        agy_command: None,
        codex_command: None,
        opencode_command: None,
        pi_command,
        enabled: true,
        claude_command: None,
    }
}

async fn collect_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut predicate: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("timed out waiting for remote Pi event")
            .expect("event sink closed unexpectedly");
        let matched = predicate(&msg.event);
        events.push(msg);
        if matched {
            return events;
        }
    }
}

fn read_invocation_log(path: &Path) -> Vec<Value> {
    let raw = fs::read_to_string(path).unwrap_or_default();
    raw.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[tokio::test]
async fn remote_pi_full_lifecycle_via_fake_ssh() {
    let shell = posix_shell();
    // Safe in integration test binary where tests share the same shell binary path.
    unsafe {
        std::env::set_var("BRAID_PI_TEST_SH", &shell);
    }

    let temp = tempfile::Builder::new()
        .prefix("braid-wp83-测试 'pi-")
        .tempdir()
        .unwrap();
    let root = canonical_path(temp.path());
    let (fake_ssh, fake_pi_copy) = prepare_fake_ssh(&root);

    let proj_dir = root.join("项目 ' repo");
    let sessions_dir = root.join("remote-sessions");
    let raw_log_dir = root.join("local-logs");
    fs::create_dir_all(&proj_dir).unwrap();
    fs::create_dir_all(&sessions_dir).unwrap();
    fs::create_dir_all(&raw_log_dir).unwrap();

    let args_log = root.join("pi-args.jsonl");
    let remote_pi_posix = posix_path(&fake_pi_copy);
    let remote_proj_posix = posix_path(&proj_dir);

    let host = make_remote_host(
        "ubuntu-dev",
        "Ubuntu Dev",
        &root,
        Some(remote_pi_posix.clone()),
    );
    let ssh = Ssh::with_executable(host, fake_ssh).unwrap();

    // 1. Ssh::test() detects remote pi --version in parallel.
    let test_res = ssh.test().await;
    assert!(test_res.reachable, "ssh.test failed: {test_res:?}");
    assert_eq!(test_res.pi_version.as_deref(), Some("1.8.0"));

    // 2. Construct remote PiProvider and verify identity + probe + models + commands.
    let provider: PiProvider =
        pi_provider_with_config(PiConfig::new().with_ssh(ssh).with_env(vec![
            (
                "FAKE_PI_ARGS_LOG".into(),
                args_log.to_string_lossy().into_owned(),
            ),
            (
                "FAKE_PI_SESSIONS_DIR".into(),
                sessions_dir.to_string_lossy().into_owned(),
            ),
            ("CUSTOM_REMOTE_VAR".into(), "ok 'value'".into()),
            ("BAD;INJECT".into(), "must-be-ignored".into()),
        ]));
    assert_eq!(provider.id(), "ssh:ubuntu-dev:pi");
    assert_eq!(provider.display_name(), "Pi · Ubuntu Dev");

    let info = provider.probe().await;
    assert_eq!(info.id, "ssh:ubuntu-dev:pi");
    assert_eq!(info.display_name, "Pi · Ubuntu Dev");
    assert_eq!(info.status, ProviderStatus::Ready, "{info:?}");
    assert_eq!(info.version.as_deref(), Some("1.8.0"));
    assert_eq!(info.executable.as_deref(), Some(remote_pi_posix.as_str()));

    let models = provider.list_models().await.unwrap();
    assert!(
        models.iter().any(|m| m.id == "agy-router/codex/gpt-6-luna"),
        "unexpected remote Pi models: {models:?}"
    );
    let refreshed = provider.refresh_models().await.unwrap();
    assert_eq!(refreshed.len(), models.len());

    let commands = provider
        .list_commands(Some(Path::new(&remote_proj_posix)))
        .await
        .unwrap();
    assert!(!commands.is_empty(), "expected remote slash commands");

    // 3. Start session with remote POSIX cwd and run a streaming prompt turn.
    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let make_spec = |task_id: &str| SessionSpec {
        task_id: task_id.into(),
        cwd: PathBuf::from(&remote_proj_posix),
        additional_dirs: Vec::new(),
        model: Some("agy-router/codex/gpt-6-luna".into()),
        mode: Some("default".into()),
        effort: Some(Effort::High),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_log_dir.join(format!("{task_id}.jsonl")),
    };
    let session1 = provider
        .start(
            make_spec("remote-task-1"),
            EventSink::new("remote-task-1".into(), tx1),
        )
        .await
        .unwrap();

    let startup1 = collect_until(&mut rx1, Duration::from_secs(15), |ev| {
        matches!(ev, TaskEvent::SessionStarted { .. })
    })
    .await;
    let started_session_id = startup1
        .iter()
        .find_map(|msg| match &msg.event {
            TaskEvent::SessionStarted {
                provider_session_id,
                ..
            } => Some(provider_session_id.clone()),
            _ => None,
        })
        .expect("SessionStarted event");
    assert!(!started_session_id.is_empty());

    session1
        .prompt(
            "turn-1".into(),
            vec![ContentBlock::Text {
                text: "hello remote pi".into(),
            }],
        )
        .await
        .unwrap();

    let turn1_events = collect_until(&mut rx1, Duration::from_secs(15), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        turn1_events
            .iter()
            .any(|m| matches!(&m.event, TaskEvent::MessageDelta { text, .. } if !text.is_empty())),
        "expected MessageDelta from remote Pi: {turn1_events:?}"
    );
    assert!(turn1_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));
    session1.shutdown().await.unwrap();

    // Verify fake_pi actually ran with its cwd inside the remote project dir (via remote `cd -P`).
    let invocations = read_invocation_log(&args_log);
    let session_inv = invocations
        .iter()
        .find(|entry| {
            let args = entry["args"].as_array().unwrap();
            args.iter().any(|a| a == "--mode")
                && args.iter().any(|a| a == "rpc")
                && !args.iter().any(|a| a == "--no-session")
        })
        .expect("recorded live session invocation");
    let recorded_cwd = canonical_path(Path::new(session_inv["cwd"].as_str().unwrap()));
    assert_eq!(recorded_cwd, proj_dir);

    // 4. Resume session with a remote-only POSIX sessionFile path (must NOT pre-check locally!).
    let remote_session_file = "/remote/only/sessions/existing-session.jsonl";
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let session2 = provider
        .resume(
            make_spec("remote-task-2"),
            remote_session_file,
            EventSink::new("remote-task-2".into(), tx2),
        )
        .await
        .unwrap();
    assert_eq!(session2.provider_session_id(), remote_session_file);

    let startup2 = collect_until(&mut rx2, Duration::from_secs(15), |ev| {
        matches!(ev, TaskEvent::SessionStarted { .. })
    })
    .await;
    assert!(startup2.iter().any(|m| matches!(
        &m.event,
        TaskEvent::SessionStarted {
            provider_session_id,
            ..
        } if provider_session_id == remote_session_file
    )));

    session2
        .prompt(
            "turn-2".into(),
            vec![ContentBlock::Text {
                text: "resumed remote turn".into(),
            }],
        )
        .await
        .unwrap();
    let turn2_events = collect_until(&mut rx2, Duration::from_secs(15), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(turn2_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));
    session2.shutdown().await.unwrap();

    // Confirm `--session /remote/only/sessions/existing-session.jsonl` reached remote fake_pi.
    let all_invocations = read_invocation_log(&args_log);
    assert!(
        all_invocations.iter().any(|entry| {
            let args: Vec<&str> = entry["args"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect();
            args.windows(2)
                .any(|w| w == ["--session", remote_session_file])
        }),
        "expected --session {remote_session_file} in invocations: {all_invocations:?}"
    );

    // 5. Fork remote session over SSH via Pi RPC `clone`.
    let forked_id = provider
        .fork_session(&make_spec("remote-task-fork"), remote_session_file)
        .await
        .unwrap()
        .expect("forked remote session id");
    assert!(!forked_id.is_empty() && forked_id != remote_session_file);

    // 6. Remote CLI update passes `update --self --no-approve` over SSH.
    let update_out = provider.update_cli().await.unwrap().unwrap_or_default();
    assert!(
        update_out.contains("update --self --no-approve"),
        "unexpected remote update output: {update_out:?}"
    );
}

#[tokio::test]
async fn remote_pi_probe_reports_not_installed_and_not_logged_in() {
    let shell = posix_shell();
    unsafe {
        std::env::set_var("BRAID_PI_TEST_SH", &shell);
    }

    let temp = tempfile::tempdir().unwrap();
    let root = canonical_path(temp.path());
    let (fake_ssh, fake_pi_copy) = prepare_fake_ssh(&root);

    // Missing remote pi binary -> NotInstalled with remote guidance.
    let missing_host = make_remote_host(
        "ubuntu-missing",
        "Ubuntu Missing",
        &root,
        Some("definitely_missing_pi_wp83".into()),
    );
    let missing_ssh = Ssh::with_executable(missing_host, fake_ssh.clone()).unwrap();
    let missing_provider = pi_provider_with_config(PiConfig::new().with_ssh(missing_ssh));
    let missing_info = missing_provider.probe().await;
    assert_eq!(missing_info.id, "ssh:ubuntu-missing:pi");
    assert_eq!(missing_info.display_name, "Pi · Ubuntu Missing");
    assert_eq!(missing_info.status, ProviderStatus::NotInstalled);
    assert!(missing_info.version.is_none());
    let missing_detail = missing_info.status_detail.unwrap();
    assert!(
        missing_detail.contains("远端"),
        "expected remote install guidance, got: {missing_detail}"
    );

    // Installed remote pi without authenticated models -> NotLoggedIn with remote `pi auth` guidance (no backticks).
    let unauth_host = make_remote_host(
        "ubuntu-unauth",
        "Ubuntu Unauth",
        &root,
        Some(posix_path(&fake_pi_copy)),
    );
    let unauth_ssh = Ssh::with_executable(unauth_host, fake_ssh).unwrap();
    let unauth_provider = pi_provider_with_config(
        PiConfig::new()
            .with_ssh(unauth_ssh)
            .with_env(vec![("FAKE_PI_AUTH".into(), "empty".into())]),
    );
    let unauth_info = unauth_provider.probe().await;
    assert_eq!(unauth_info.id, "ssh:ubuntu-unauth:pi");
    assert_eq!(unauth_info.display_name, "Pi · Ubuntu Unauth");
    assert_eq!(unauth_info.status, ProviderStatus::NotLoggedIn);
    assert_eq!(unauth_info.version.as_deref(), Some("1.8.0"));
    let unauth_detail = unauth_info.status_detail.unwrap();
    assert!(
        unauth_detail.contains("pi auth") && !unauth_detail.contains('`'),
        "remote login guidance should reference pi auth without backticks: {unauth_detail}"
    );
}
