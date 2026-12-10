use std::path::Path;
use std::time::Duration;

use braid_acp::{GenericAcpProvider, ProcessMode, generic_acp_provider};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CustomAcpProviderConfig, ProviderProcessMode, ProviderStatus,
    StopReason, TaskEvent, ToolStatus,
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
    let mut updated = config("fake", env!("CARGO_BIN_EXE_fake_agent"), &["--no-load"]);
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
        config("batch", script.to_str().unwrap(), &["--no-load"])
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
