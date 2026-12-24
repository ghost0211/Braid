//! Offline fake-SSH integration tests for remote Claude Code (`ssh:<host>:claude`).
//!
//! Exercises `Ssh::test()` (`claude_version`), remote `ClaudeProvider` probe
//! (`Ready` / `NotInstalled`), `supports_external_sessions() == false`, remote
//! streaming session + `rate_limit_event` -> `UsageUpdated` + `usage()`, and `--resume`.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ProviderStatus, SshHostConfig, StopReason, TaskEvent,
};
use braid_provider_claude::{ClaudeConfig, claude_provider_with_config};
use tokio::sync::mpsc;

fn fake_claude_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake_claude"))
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
    let bin = fake_claude_bin();
    let tools = root.join("tools");
    fs::create_dir_all(&tools).unwrap();
    let fake_ssh = tools.join(format!("fake_ssh{}", std::env::consts::EXE_SUFFIX));
    let fake_claude_copy = tools.join(format!("fake_claude{}", std::env::consts::EXE_SUFFIX));
    fs::copy(&bin, &fake_ssh).unwrap();
    fs::copy(&bin, &fake_claude_copy).unwrap();
    (fake_ssh, fake_claude_copy)
}

fn make_remote_host(
    id: &str,
    name: &str,
    root: &Path,
    claude_command: Option<String>,
) -> SshHostConfig {
    SshHostConfig {
        id: id.into(),
        name: name.into(),
        host: "offline-ubuntu-claude".into(),
        port: Some(2222),
        user: Some("dev".into()),
        identity_file: None,
        extra_ssh_args: vec![],
        default_remote_root: Some(posix_path(root)),
        agy_command: None,
        codex_command: None,
        opencode_command: None,
        pi_command: None,
        enabled: true,
        claude_command,
    }
}

async fn recv_until_turn_completed(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
) -> Vec<TaskEvent> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("timed out waiting for TurnCompleted")
            .expect("sink closed before TurnCompleted");
        let done = matches!(msg.event, TaskEvent::TurnCompleted { .. });
        events.push(msg.event);
        if done {
            break;
        }
    }
    events
}

#[tokio::test]
async fn remote_ssh_claude_test_probe_session_rate_limit_resume_and_missing_binary() {
    let tmp = tempfile::tempdir().unwrap();
    let work_dir = tmp.path().join("项目 空间").join("remote repo");
    fs::create_dir_all(&work_dir).unwrap();
    let (fake_ssh, fake_claude) = prepare_fake_ssh(tmp.path());

    // Ensure fake_ssh knows which POSIX shell to run on Windows.
    let shell = posix_shell();
    // SAFETY: Test-only env var read exclusively by our spawned fake_ssh helper.
    unsafe {
        std::env::set_var("BRAID_CLAUDE_TEST_SH", &shell);
    }

    let host = make_remote_host(
        "ubuntu-claude",
        "Ubuntu Claude",
        tmp.path(),
        Some(posix_path(&fake_claude)),
    );
    let ssh = Ssh::with_executable(host.clone(), fake_ssh.clone()).unwrap();

    // 1. Ssh::test() probes remote `claude --version` and populates `claude_version`.
    let test_res = ssh.test().await;
    assert!(test_res.reachable, "{test_res:?}");
    assert_eq!(
        test_res.claude_version.as_deref(),
        Some("2.1.341 (Claude Code)")
    );

    // 2. Remote ClaudeProvider identity, probe, and local-history opt-out.
    let provider = claude_provider_with_config(
        ClaudeConfig::new()
            .with_ssh(ssh)
            .with_env(vec![("FAKE_CLAUDE_AUTH_MODE".into(), "official".into())]),
    );
    assert_eq!(provider.id(), "ssh:ubuntu-claude:claude");
    assert_eq!(provider.display_name(), "Claude Code · Ubuntu Claude");
    assert!(!provider.supports_external_sessions());
    assert!(
        provider
            .list_external_sessions(None)
            .await
            .unwrap()
            .is_empty()
    );

    let info = provider.probe_isolated().await;
    assert_eq!(info.id, "ssh:ubuntu-claude:claude");
    assert_eq!(info.display_name, "Claude Code · Ubuntu Claude");
    assert_eq!(info.status, ProviderStatus::Ready, "{info:?}");
    assert_eq!(info.version.as_deref(), Some("2.1.341"));
    assert!(info.capabilities.usage);

    // 3. Start remote session in Chinese/space POSIX path, trigger rate_limit_event -> UsageUpdated + usage().
    let (tx, mut rx) = mpsc::unbounded_channel();
    let remote_cwd = PathBuf::from(posix_path(&work_dir));
    let session = provider
        .start(
            SessionSpec {
                task_id: "task-remote-claude".into(),
                cwd: remote_cwd.clone(),
                additional_dirs: Vec::new(),
                model: None,
                mode: Some("default".into()),
                effort: Some(Effort::Medium),
                approval_policy: ApprovalPolicy::Ask,
                extra_args: vec![],
                env: vec![],
                raw_log_path: tmp.path().join("raw-remote.jsonl"),
            },
            EventSink::new("task-remote-claude".into(), tx),
        )
        .await
        .unwrap();
    let sid = session.provider_session_id().to_string();
    while rx.try_recv().is_ok() {}

    session
        .prompt(
            "turn-remote-1".into(),
            vec![ContentBlock::Text {
                text: "emit-rate-limit".into(),
            }],
        )
        .await
        .unwrap();
    let events = recv_until_turn_completed(&mut rx).await;
    assert!(events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, TaskEvent::UsageUpdated { .. }))
    );
    let usage = provider
        .usage()
        .await
        .unwrap()
        .expect("remote cached usage");
    assert_eq!(usage.items.len(), 2);
    session.shutdown().await.unwrap();

    // 4. Resume the remote session over SSH with `--resume <sid>`.
    let (tx_res, mut rx_res) = mpsc::unbounded_channel();
    let resumed = provider
        .resume(
            SessionSpec {
                task_id: "task-remote-claude-resume".into(),
                cwd: remote_cwd,
                additional_dirs: Vec::new(),
                model: None,
                mode: Some("default".into()),
                effort: Some(Effort::Medium),
                approval_policy: ApprovalPolicy::Ask,
                extra_args: vec![],
                env: vec![],
                raw_log_path: tmp.path().join("raw-remote-resume.jsonl"),
            },
            &sid,
            EventSink::new("task-remote-claude-resume".into(), tx_res),
        )
        .await
        .unwrap();
    assert_eq!(resumed.provider_session_id(), sid);
    while rx_res.try_recv().is_ok() {}
    resumed
        .prompt(
            "turn-remote-2".into(),
            vec![ContentBlock::Text {
                text: "echo-session".into(),
            }],
        )
        .await
        .unwrap();
    let resume_events = recv_until_turn_completed(&mut rx_res).await;
    let resume_reply: String = resume_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        resume_reply.contains(&format!("sid={sid}|fork=false")),
        "{resume_reply}"
    );
    resumed.shutdown().await.unwrap();

    // 5. Missing remote claude binary reports NotInstalled with remote guidance.
    let missing_host = SshHostConfig {
        claude_command: Some("braid-wp109-missing-remote-claude".into()),
        ..host
    };
    let missing_ssh = Ssh::with_executable(missing_host, fake_ssh).unwrap();
    let missing_provider = claude_provider_with_config(ClaudeConfig::new().with_ssh(missing_ssh));
    let missing_info = missing_provider.probe_isolated().await;
    assert_eq!(missing_info.status, ProviderStatus::NotInstalled);
    assert!(
        missing_info
            .status_detail
            .as_deref()
            .is_some_and(|d| d.contains("远端")),
        "{missing_info:?}"
    );
}
