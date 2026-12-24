use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_acp::{
    GenericAcpConfig, GenericAcpProvider, ProcessMode, generic_acp_provider,
    validate_custom_acp_config,
};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec, SinkMessage};
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CustomAcpProviderConfig, ProviderEnvEntry, ProviderProcessMode,
    ProviderStatus, QuestionAnswer, QuestionReplyMode, SshHostConfig, StopReason, TaskEvent,
    ToolStatus,
};
use tokio::{sync::mpsc, time::timeout};

fn config(id: &str, command: &str, args: &[&str]) -> CustomAcpProviderConfig {
    CustomAcpProviderConfig {
        id: id.into(),
        display_name: "Local ACP Agent".into(),
        command: command.into(),
        args: args.iter().map(|arg| arg.to_string()).collect(),
        env: vec![],
        process_mode: ProviderProcessMode::Shared,
        enabled: true,
        ssh_host_id: None,
    }
}

fn fake_provider(args: &[&str]) -> GenericAcpProvider {
    generic_acp_provider(
        config("fake", env!("CARGO_BIN_EXE_fake_agent"), args)
            .try_into()
            .unwrap(),
    )
}

fn spec(cwd: &Path) -> SessionSpec {
    SessionSpec {
        task_id: "generic-task".into(),
        cwd: cwd.to_path_buf(),
        additional_dirs: Vec::new(),
        model: Some("fake-smart".into()),
        mode: Some("accept-edits".into()),
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: Vec::new(),
        env: Vec::new(),
        raw_log_path: cwd.join("generic.jsonl"),
    }
}

async fn events_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    done: impl Fn(&TaskEvent) -> bool,
) -> Vec<TaskEvent> {
    timeout(Duration::from_secs(10), async {
        let mut events = Vec::new();
        loop {
            let event = rx.recv().await.expect("event sink closed").event;
            let done = done(&event);
            events.push(event);
            if done {
                return events;
            }
        }
    })
    .await
    .expect("timed out waiting for the scripted ACP event")
}

async fn send(session: &dyn ProviderSession, prompt: &str) {
    session
        .prompt(
            prompt.into(),
            vec![ContentBlock::Text {
                text: prompt.into(),
            }],
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn generic_acp_fake_agent_full_lifecycle() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = fake_provider(&[]);
    let info = provider.probe().await;
    assert_eq!(info.id, "acp:fake");
    assert_eq!(info.status, ProviderStatus::Ready);
    assert_eq!(info.version.as_deref(), Some("0.1.0"));
    assert!(info.capabilities.load_session && info.capabilities.images);
    assert!(info.capabilities.set_model && info.capabilities.set_mode);
    assert!(info.capabilities.slash_commands && info.capabilities.plan);
    assert!(!info.capabilities.usage);
    assert_eq!(provider.pool().active_process_count().await, 0);

    let models = provider.list_models().await.unwrap();
    assert!(
        models
            .iter()
            .any(|model| model.id == "fake-fast" && model.is_default)
    );
    assert!(models.iter().any(|model| model.id == "fake-smart"));
    assert_eq!(provider.list_models().await.unwrap(), models);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec(cwd.path()), EventSink::new("generic-task".into(), tx))
        .await
        .unwrap();
    send(session.as_ref(), "basic").await;
    let completed = |event: &TaskEvent| matches!(event, TaskEvent::TurnCompleted { .. });
    let reply = events_until(&mut rx, completed).await;
    assert!(
        reply
            .iter()
            .any(|event| matches!(event, TaskEvent::MessageDelta { text, .. }
        if text.contains("model=fake-smart") && text.contains("mode=accept-edits")))
    );
    assert!(reply.iter().any(
        |event| matches!(event, TaskEvent::CommandsAvailable { commands }
        if commands.iter().any(|command| command.name == "plan"))
    ));

    send(session.as_ref(), "tool_edit").await;
    let tool_events = events_until(&mut rx, completed).await;
    assert!(
        tool_events
            .iter()
            .any(|event| matches!(event, TaskEvent::ToolCallStarted { .. }))
    );
    assert!(tool_events.iter().any(|event| matches!(event,
        TaskEvent::FileChanged { unified_diff: Some(diff), .. } if !diff.is_empty()
    )));

    send(session.as_ref(), "approval_str").await;
    let approval = events_until(&mut rx, |event| {
        matches!(event, TaskEvent::PermissionRequested { .. })
    })
    .await;
    let Some(TaskEvent::PermissionRequested { request_id, .. }) = approval.last() else {
        panic!("permission request was not emitted");
    };
    session
        .respond_permission(request_id, "allow")
        .await
        .unwrap();
    assert!(
        events_until(&mut rx, completed)
            .await
            .iter()
            .any(|event| matches!(
                event,
                TaskEvent::ToolCallUpdated {
                    status: ToolStatus::Completed,
                    ..
                }
            ))
    );

    send(session.as_ref(), "cancel_stream").await;
    events_until(&mut rx, |event| {
        matches!(event, TaskEvent::MessageDelta { .. })
    })
    .await;
    session.cancel().await.unwrap();
    assert!(
        events_until(&mut rx, completed)
            .await
            .iter()
            .any(|event| matches!(
                event,
                TaskEvent::TurnCompleted {
                    stop_reason: StopReason::Cancelled,
                    ..
                }
            ))
    );

    session.shutdown().await.unwrap();
    assert!(provider.pool().active_process_count().await > 0);
    provider.shutdown_pool().await;
    assert_eq!(provider.pool().active_process_count().await, 0);
}

#[tokio::test]
async fn generic_acp_missing_executable_is_not_installed() {
    let missing = config("missing", "braid-wp77-nonexistent-cli", &[]);
    let info = generic_acp_provider(missing.try_into().unwrap())
        .probe()
        .await;
    assert_eq!(info.status, ProviderStatus::NotInstalled);
    assert!(info.status_detail.unwrap().contains("未找到可执行文件"));
}

#[tokio::test]
async fn generic_acp_supports_agents_without_models_or_optional_setters() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = fake_provider(&["--minimal"]);
    assert!(provider.list_models().await.unwrap().is_empty());
    let commands = provider.list_commands(None).await.unwrap();
    assert!(commands.iter().any(|command| command.name == "plan"));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec(cwd.path()), EventSink::new("generic-task".into(), tx))
        .await
        .unwrap();
    send(session.as_ref(), "basic").await;
    let events = events_until(&mut rx, |event| {
        matches!(event, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        events
            .iter()
            .any(|event| matches!(event, TaskEvent::MessageDelta { .. }))
    );
    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn generic_acp_auth_required_returns_login_guidance() {
    let info = fake_provider(&["--auth-required"]).probe().await;
    assert_eq!(info.status, ProviderStatus::NotLoggedIn);
    assert!(info.status_detail.unwrap().contains("需要登录"));
}

#[tokio::test]
async fn generic_acp_launch_config_changes_process_mode_and_capabilities() {
    let mut provider = fake_provider(&[]);
    // `--no-load` alone still advertises `sessionCapabilities.resume` (matching e.g. `dsh --profile acp`).
    let resume_only = config("fake", env!("CARGO_BIN_EXE_fake_agent"), &["--no-load"]);
    provider.set_config(resume_only.try_into().unwrap()).await;
    let resume_info = provider.probe().await;
    assert_eq!(resume_info.status, ProviderStatus::Ready);
    assert!(resume_info.capabilities.load_session);

    let mut updated = config(
        "fake",
        env!("CARGO_BIN_EXE_fake_agent"),
        &["--no-load", "--no-resume"],
    );
    updated.process_mode = ProviderProcessMode::PerTask;
    provider.set_config(updated.try_into().unwrap()).await;
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::Ready);
    assert!(!info.capabilities.load_session);
    assert_eq!(provider.pool().config().process_mode, ProcessMode::PerTask);
}

#[cfg(windows)]
#[tokio::test]
async fn generic_acp_accepts_windows_batch_path_with_spaces_and_unicode() {
    let cwd = tempfile::tempdir().unwrap();
    let script = cwd.path().join("测试 ACP agent.cmd");
    std::fs::write(
        &script,
        format!(
            "@echo off\r\n\"{}\" %*\r\n",
            env!("CARGO_BIN_EXE_fake_agent")
        ),
    )
    .unwrap();
    let provider = generic_acp_provider(
        config(
            "batch",
            script.to_str().unwrap(),
            &["--no-load", "--no-resume"],
        )
        .try_into()
        .unwrap(),
    );
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::Ready);
    assert!(!info.capabilities.load_session);
}

#[tokio::test]
#[ignore = "requires a locally installed and authenticated agy CLI"]
async fn generic_acp_agy_smoke() {
    let provider = generic_acp_provider(config("agy-smoke", "agy", &["acp"]).try_into().unwrap());
    let info = provider.probe().await;
    assert_eq!(info.id, "acp:agy-smoke");
    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "{:?}",
        info.status_detail
    );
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

#[test]
fn generic_acp_validates_remote_host_id_and_command() {
    let mut cfg = config("hermes", "/home/dev/.local/bin/hermes", &["acp"]);
    cfg.ssh_host_id = Some("  ubuntu-dev  ".into());
    let normalized = validate_custom_acp_config(cfg).unwrap();
    assert_eq!(normalized.ssh_host_id.as_deref(), Some("ubuntu-dev"));

    let mut blank_host = config("hermes", "hermes", &["acp"]);
    blank_host.ssh_host_id = Some("   ".into());
    assert_eq!(
        validate_custom_acp_config(blank_host).unwrap().ssh_host_id,
        None
    );

    for bad_cmd in [
        "hermes;rm -rf /",
        "-bad",
        "/home/dev/../bin/hermes",
        "relative/bin/hermes",
    ] {
        let mut bad = config("hermes", bad_cmd, &["acp"]);
        bad.ssh_host_id = Some("ubuntu-dev".into());
        assert!(
            validate_custom_acp_config(bad).is_err(),
            "expected remote command {bad_cmd:?} to be rejected"
        );
    }

    let mut bad_host = config("hermes", "hermes", &["acp"]);
    bad_host.ssh_host_id = Some("bad:host".into());
    assert!(validate_custom_acp_config(bad_host).is_err());
}

#[tokio::test]
async fn generic_acp_remote_ssh_full_lifecycle() {
    let temp = tempfile::tempdir().unwrap();
    let root = canonical_path(temp.path());
    let tools = root.join("tools");
    fs::create_dir_all(&tools).unwrap();
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_fake_agent"));
    let fake_ssh = tools.join(format!("fake_ssh{}", std::env::consts::EXE_SUFFIX));
    let fake_hermes = tools.join(format!("fake_hermes{}", std::env::consts::EXE_SUFFIX));
    fs::copy(&bin, &fake_ssh).unwrap();
    fs::copy(&bin, &fake_hermes).unwrap();

    let shell = posix_shell();
    // SAFETY: scoped test binary env for fake_ssh child processes.
    unsafe {
        std::env::set_var("BRAID_ACP_FAKE_SSH_SH", &shell);
        std::env::set_var("BRAID_ACP_FAKE_SSH_HOME", posix_path(&root));
    }

    let make_host = |default_root: Option<String>| SshHostConfig {
        id: "ubuntu-dev".into(),
        name: "Ubuntu Dev".into(),
        host: "offline-ubuntu".into(),
        port: Some(2222),
        user: Some("dev".into()),
        identity_file: None,
        extra_ssh_args: vec![],
        default_remote_root: default_root,
        agy_command: None,
        codex_command: None,
        opencode_command: None,
        pi_command: None,
        enabled: true,
        claude_command: None,
    };

    // 1. Remote custom ACP with explicit default_remote_root + --require-posix-cwd + safe env export.
    let ssh_with_root =
        Ssh::with_executable(make_host(Some(posix_path(&root))), fake_ssh.clone()).unwrap();
    let mut hermes_def = config(
        "hermes",
        &posix_path(&fake_hermes),
        &["--require-posix-cwd"],
    );
    hermes_def.display_name = "Hermes".into();
    hermes_def.ssh_host_id = Some("ubuntu-dev".into());
    hermes_def.env = vec![
        ProviderEnvEntry {
            key: "BRAID_ACP_ECHO_ENV".into(),
            value: "HERMES_CUSTOM_VAL".into(),
        },
        ProviderEnvEntry {
            key: "HERMES_CUSTOM_VAL".into(),
            value: "hello 'ssh' world".into(),
        },
        ProviderEnvEntry {
            key: "BAD;INJECT".into(),
            value: "ignored".into(),
        },
    ];
    let hermes_cfg = GenericAcpConfig::try_from(hermes_def)
        .unwrap()
        .with_ssh(ssh_with_root);
    let provider = generic_acp_provider(hermes_cfg);
    assert_eq!(provider.id(), "ssh:ubuntu-dev:acp:hermes");
    assert_eq!(provider.display_name(), "Hermes");

    let info = provider.probe().await;
    assert_eq!(info.id, "ssh:ubuntu-dev:acp:hermes");
    assert_eq!(info.display_name, "Hermes");
    assert_eq!(info.status, ProviderStatus::Ready, "info={info:?}");
    assert_eq!(info.version.as_deref(), Some("0.1.0"));

    // discover_models passes POSIX default_remote_root (verified by --require-posix-cwd).
    let models = provider.list_models().await.unwrap();
    assert!(models.iter().any(|m| m.id == "fake-fast" && m.is_default));
    assert!(models.iter().any(|m| m.id == "fake-smart"));

    // start + prompt with remote POSIX cwd and quoted env var.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let remote_spec = SessionSpec {
        task_id: "remote-hermes-task".into(),
        cwd: PathBuf::from("/home/dev/hermes-project"),
        additional_dirs: Vec::new(),
        model: Some("fake-smart".into()),
        mode: Some("accept-edits".into()),
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: root.join("raw-hermes.jsonl"),
    };
    let session = provider
        .start(remote_spec, EventSink::new("remote-hermes-task".into(), tx))
        .await
        .unwrap();
    send(session.as_ref(), "basic").await;
    let reply = events_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(
        reply.iter().any(|ev| matches!(
            ev,
            TaskEvent::MessageDelta { text, .. }
                if text.contains("model=fake-smart")
                    && text.contains("mode=accept-edits")
                    && text.contains("cwd=/home/dev/hermes-project")
                    && text.contains("env=hello 'ssh' world")
        )),
        "unexpected remote reply events: {reply:?}"
    );
    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;

    // 2. Remote custom ACP WITHOUT default_remote_root falls back to ssh.canonical_dir(None)
    //    (still strictly POSIX, verified by --require-posix-cwd).
    let ssh_no_root = Ssh::with_executable(make_host(None), fake_ssh.clone()).unwrap();
    let mut fallback_def = config(
        "openclaw",
        &posix_path(&fake_hermes),
        &["--require-posix-cwd"],
    );
    fallback_def.display_name = "OpenClaw".into();
    fallback_def.ssh_host_id = Some("ubuntu-dev".into());
    let fallback_provider = generic_acp_provider(
        GenericAcpConfig::try_from(fallback_def)
            .unwrap()
            .with_ssh(ssh_no_root),
    );
    let fallback_models = fallback_provider.list_models().await.unwrap();
    assert!(fallback_models.iter().any(|m| m.id == "fake-fast"));
    fallback_provider.shutdown_pool().await;

    // 3. Remote missing executable maps to NotInstalled; auth-required maps to NotLoggedIn.
    let ssh_check = Ssh::with_executable(make_host(Some(posix_path(&root))), fake_ssh).unwrap();
    let mut missing_def = config("missing-remote", "braid-wp85-nonexistent-acp", &["acp"]);
    missing_def.ssh_host_id = Some("ubuntu-dev".into());
    let missing_info = generic_acp_provider(
        GenericAcpConfig::try_from(missing_def)
            .unwrap()
            .with_ssh(ssh_check.clone()),
    )
    .probe()
    .await;
    assert_eq!(missing_info.status, ProviderStatus::NotInstalled);
    assert!(
        missing_info
            .status_detail
            .as_deref()
            .is_some_and(|d| d.contains("Ubuntu Dev")),
        "missing_info={missing_info:?}"
    );

    let mut auth_def = config(
        "auth-remote",
        &posix_path(&fake_hermes),
        &["--auth-required"],
    );
    auth_def.ssh_host_id = Some("ubuntu-dev".into());
    let auth_info = generic_acp_provider(
        GenericAcpConfig::try_from(auth_def)
            .unwrap()
            .with_ssh(ssh_check),
    )
    .probe()
    .await;
    assert_eq!(auth_info.status, ProviderStatus::NotLoggedIn);
    assert!(
        auth_info
            .status_detail
            .as_deref()
            .is_some_and(|d| d.contains("远端")),
        "auth_info={auth_info:?}"
    );
}

#[tokio::test]
async fn generic_acp_supports_elicitation_create_and_ask_question_fallback() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = fake_provider(&[]);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec(cwd.path()), EventSink::new("generic-q".into(), tx))
        .await
        .unwrap();

    // 1. Standard ACP `elicitation/create` works out of the box on GenericAcpProvider.
    send(session.as_ref(), "elicitation_form").await;
    let elicit_wait = events_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::QuestionRequested { .. })
    })
    .await;
    let req_id = elicit_wait
        .iter()
        .find_map(|ev| match ev {
            TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::BlockingRpc,
                questions,
                ..
            } if questions.len() == 4 => Some(request_id.clone()),
            _ => None,
        })
        .expect("expected BlockingRpc QuestionRequested on GenericAcpProvider");

    session
        .respond_question(
            &req_id,
            vec![
                QuestionAnswer {
                    question_id: "env".into(),
                    selected_option_ids: vec!["staging".into()],
                    selected_labels: vec!["Staging".into()],
                    custom_text: None,
                },
                QuestionAnswer {
                    question_id: "checks".into(),
                    selected_option_ids: vec!["test".into()],
                    selected_labels: vec![],
                    custom_text: None,
                },
                QuestionAnswer {
                    question_id: "retries".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("2".into()),
                },
                QuestionAnswer {
                    question_id: "dry_run".into(),
                    selected_option_ids: vec!["true".into()],
                    selected_labels: vec![],
                    custom_text: None,
                },
            ],
            false,
        )
        .await
        .unwrap();

    let elicit_done =
        events_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(elicit_done.iter().any(|ev| matches!(
        ev,
        TaskEvent::MessageDelta { text, .. }
            if text.contains(r#""action":"accept""#) && text.contains(r#""env":"staging""#)
    )));

    // 2. Non-elicitation `AskUserQuestion` tool_call fallback emits PromptReply once (deduped).
    send(session.as_ref(), "ask_question_fallback").await;
    let fallback_done =
        events_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    let question_events: Vec<_> = fallback_done
        .iter()
        .filter(|ev| matches!(ev, TaskEvent::QuestionRequested { .. }))
        .collect();
    assert_eq!(
        question_events.len(),
        1,
        "tool_call_update must not duplicate QuestionRequested: {fallback_done:?}"
    );
    assert!(matches!(
        question_events[0],
        TaskEvent::QuestionRequested {
            request_id,
            mode: QuestionReplyMode::PromptReply,
            questions,
            ..
        } if request_id == "call_ask_fallback_1"
            && questions.len() == 1
            && questions[0].id == "branch"
            && questions[0].options[0].recommended
            && questions[0].options[0].label == "main"
    ));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}
