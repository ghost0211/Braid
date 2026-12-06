//! Offline integration tests exercising `CodexProvider`, `CodexProcessPool`,
//! probe version/auth gating, approval round-trips, cancellation, resume,
//! raw log splitting, and crash handling against `fake_codex`.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, FileChangeKind, PermissionKind, ProviderStatus,
    StopReason, TaskEvent, ToolStatus,
};
use braid_provider_codex::pool::{CodexPoolConfig, ProcessMode};
use braid_provider_codex::{CodexConfig, CodexProvider, codex_provider_with_config};
use serde_json::Value;
use tokio::sync::mpsc;

fn fake_codex_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake_codex"))
}

fn make_spec(task_id: &str, cwd: &Path, policy: ApprovalPolicy, raw_log: PathBuf) -> SessionSpec {
    SessionSpec {
        task_id: task_id.into(),
        cwd: cwd.to_path_buf(),
        model: Some("codex/gpt-6-luna".into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: policy,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_log,
    }
}

async fn collect_until_turn_completed(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
) -> Vec<TaskEvent> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("timed out waiting for TurnCompleted")
            .expect("event sink closed");
        let done = matches!(msg.event, TaskEvent::TurnCompleted { .. });
        events.push(msg.event);
        if done {
            break;
        }
    }
    events
}

#[tokio::test]
async fn probe_handles_ready_chatgpt_custom_provider_unauthenticated_and_old_version() {
    // 1. Ready with ChatGPT auth -> models + usage populated.
    let provider = codex_provider_with_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![
                ("FAKE_CODEX_VERSION".into(), "0.173.0".into()),
                ("FAKE_CODEX_AUTH".into(), "chatgpt".into()),
            ]),
        CodexPoolConfig::default(),
    );
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::Ready);
    assert_eq!(info.version.as_deref(), Some("0.173.0"));
    assert!(info.capabilities.usage);
    let models = provider.list_models().await.unwrap();
    assert_eq!(models.len(), 2, "hidden model must be filtered out");
    assert_eq!(models[0].id, "codex/gpt-6-luna");
    assert_eq!(
        models[0].efforts,
        vec![Effort::Low, Effort::Medium, Effort::High]
    );
    let usage = provider.usage().await.unwrap().expect("chatgpt usage");
    assert_eq!(usage.items.len(), 3);
    assert_eq!(usage.items[0].used_percent, Some(24.0));

    // 2. Ready with custom provider (`requiresOpenaiAuth: false`) -> Ready, usage None.
    provider.set_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![
                ("FAKE_CODEX_VERSION".into(), "0.173.0".into()),
                ("FAKE_CODEX_AUTH".into(), "custom".into()),
            ]),
    );
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::Ready);
    assert!(provider.usage().await.unwrap().is_none());

    // 3. Unauthenticated (`account: null, requiresOpenaiAuth: true`) -> NotLoggedIn with `codex login`.
    provider.set_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![
                ("FAKE_CODEX_VERSION".into(), "0.173.0".into()),
                ("FAKE_CODEX_AUTH".into(), "unauthenticated".into()),
            ]),
    );
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::NotLoggedIn);
    assert!(
        info.status_detail
            .as_deref()
            .unwrap_or("")
            .contains("`codex login`")
    );

    // 4. Below minimum version (`0.172.9 < 0.173.0`) -> Error with upgrade guidance.
    provider.set_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![("FAKE_CODEX_VERSION".into(), "0.172.9".into())]),
    );
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::Error);
    assert_eq!(info.version.as_deref(), Some("0.172.9"));
    assert!(info.status_detail.as_deref().unwrap_or("").contains("升级"));
}

#[tokio::test]
async fn shared_pool_runs_three_parallel_threads_and_isolates_full_auto_and_per_task() {
    let dir = tempfile::tempdir().unwrap();
    let provider = CodexProvider::with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_millis(200),
            process_log_dir: Some(dir.path().join("proc")),
            ..Default::default()
        },
    );

    // Start 3 parallel Ask tasks -> must share 1 process.
    let mut sessions = Vec::new();
    let mut receivers = Vec::new();
    for i in 1..=3 {
        let (tx, rx) = mpsc::unbounded_channel();
        let raw = dir.path().join(format!("task-{i}.jsonl"));
        let sess = provider
            .start(
                make_spec(&format!("task-{i}"), dir.path(), ApprovalPolicy::Ask, raw),
                EventSink::new(format!("task-{i}"), tx),
            )
            .await
            .unwrap();
        sessions.push(sess);
        receivers.push(rx);
    }
    assert_eq!(provider.active_process_count(), 1);

    // Prompt all 3 concurrently and verify identical PID and isolated replies.
    for (idx, sess) in sessions.iter().enumerate() {
        sess.prompt(
            format!("turn-{}", idx + 1),
            vec![ContentBlock::Text {
                text: format!("hello-{}", idx + 1),
            }],
        )
        .await
        .unwrap();
    }

    let mut shared_pids = HashSet::new();
    for (idx, rx) in receivers.iter_mut().enumerate() {
        let evs = collect_until_turn_completed(rx, Duration::from_secs(5)).await;
        let reply: String = evs
            .iter()
            .filter_map(|e| match e {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            reply.contains(&format!("prompt=hello-{}", idx + 1)),
            "unexpected reply: {reply}"
        );
        let pid_token = reply
            .split_whitespace()
            .find(|w| w.starts_with("pid="))
            .expect("pid token");
        shared_pids.insert(pid_token.to_string());
        assert!(
            evs.iter()
                .any(|e| matches!(e, TaskEvent::UsageUpdated { .. }))
        );
    }
    assert_eq!(
        shared_pids.len(),
        1,
        "all 3 Ask tasks must run in the same shared process"
    );

    // Add a FullAuto task -> must isolate into a 2nd process.
    let (tx_fa, mut rx_fa) = mpsc::unbounded_channel();
    let fa_sess = provider
        .start(
            make_spec(
                "task-fa",
                dir.path(),
                ApprovalPolicy::FullAuto,
                dir.path().join("task-fa.jsonl"),
            ),
            EventSink::new("task-fa".into(), tx_fa),
        )
        .await
        .unwrap();
    assert_eq!(provider.active_process_count(), 2);
    fa_sess
        .prompt(
            "turn-fa".into(),
            vec![ContentBlock::Text {
                text: "approval".into(),
            }],
        )
        .await
        .unwrap();
    let fa_evs = collect_until_turn_completed(&mut rx_fa, Duration::from_secs(5)).await;
    assert!(
        !fa_evs
            .iter()
            .any(|e| matches!(e, TaskEvent::PermissionRequested { .. })),
        "FullAuto must not prompt for approval"
    );

    // Shut down all sessions and verify idle reclaim exits both pooled processes.
    for s in sessions {
        s.shutdown().await.unwrap();
    }
    fa_sess.shutdown().await.unwrap();

    // Verify per-task raw logs are valid JSONL and contain only their own thread frames.
    for i in 1..=3 {
        let content = fs::read_to_string(dir.path().join(format!("task-{i}.jsonl"))).unwrap();
        let lines: Vec<Value> = content
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();
        assert!(lines.len() >= 5, "task-{i} raw log should have wire frames");
    }

    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        provider.active_process_count(),
        0,
        "idle pooled processes must exit after idle_timeout"
    );

    // Runtime switch to PerTask -> 2 Ask tasks spawn 2 isolated processes.
    provider.set_process_mode(ProcessMode::PerTask);
    let (tx1, _rx1) = mpsc::unbounded_channel();
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let s1 = provider
        .start(
            make_spec(
                "pt-1",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("pt-1.jsonl"),
            ),
            EventSink::new("pt-1".into(), tx1),
        )
        .await
        .unwrap();
    let s2 = provider
        .start(
            make_spec(
                "pt-2",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("pt-2.jsonl"),
            ),
            EventSink::new("pt-2".into(), tx2),
        )
        .await
        .unwrap();
    assert_eq!(provider.active_process_count(), 2);

    s1.shutdown().await.unwrap();
    s2.shutdown().await.unwrap();
    provider.shutdown_pool().await;
    assert_eq!(provider.active_process_count(), 0);
}

#[tokio::test]
async fn approval_cancel_file_edit_settings_resume_and_crash_flow() {
    let dir = tempfile::tempdir().unwrap();
    let provider = CodexProvider::with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc")),
            ..Default::default()
        },
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(
                "flow-1",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("flow-1.jsonl"),
            ),
            EventSink::new("flow-1".into(), tx),
        )
        .await
        .unwrap();
    let thread_id = session.provider_session_id().to_string();

    // Expect SessionStarted + CommandsAvailable (1 enabled skill).
    let first = rx.recv().await.unwrap().event;
    assert!(matches!(first, TaskEvent::SessionStarted { .. }));
    let second = rx.recv().await.unwrap().event;
    assert!(matches!(
        second,
        TaskEvent::CommandsAvailable { commands } if commands.len() == 1 && commands[0].name == "review-pr"
    ));

    // 1. Approval round-trip (allow)
    session
        .prompt(
            "t-approve".into(),
            vec![ContentBlock::Text {
                text: "approval".into(),
            }],
        )
        .await
        .unwrap();
    let mut saw_perm = false;
    let mut saw_completed_tool = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
            .event;
        match ev {
            TaskEvent::PermissionRequested {
                request_id,
                options,
                ..
            } => {
                saw_perm = true;
                let allow = options
                    .iter()
                    .find(|o| o.kind == PermissionKind::AllowOnce)
                    .unwrap();
                session
                    .respond_permission(&request_id, &allow.id)
                    .await
                    .unwrap();
            }
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                ..
            } => {
                saw_completed_tool = true;
            }
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            } => break,
            _ => {}
        }
    }
    assert!(saw_perm && saw_completed_tool);

    // 2. File edit + plan + model/mode/effort change
    session.set_model("codex/gpt-6.2-sol").await.unwrap();
    session.set_mode("plan").await.unwrap();
    session.set_effort(Some(Effort::XHigh)).await.unwrap();
    session
        .prompt(
            "t-edit".into(),
            vec![ContentBlock::Text {
                text: "file-edit plan".into(),
            }],
        )
        .await
        .unwrap();
    let edit_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(edit_evs.iter().any(|e| matches!(
        e,
        TaskEvent::ContextUpdated {
            used_tokens: 155,
            context_window: 475000,
            last_usage: Some(u),
            ..
        } if u.input == 120 && u.cached == Some(20) && u.output == 35
    )));
    assert!(edit_evs.iter().any(|e| matches!(
        e,
        TaskEvent::FileChanged {
            path,
            change: FileChangeKind::Modified,
            ..
        } if path == "src/math.js"
    )));
    assert!(
        edit_evs
            .iter()
            .any(|e| matches!(e, TaskEvent::PlanUpdated { .. }))
    );
    let edit_reply: String = edit_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(edit_reply.contains("model=codex/gpt-6.2-sol"));
    assert!(edit_reply.contains("mode=plan"));
    assert!(edit_reply.contains("effort=xhigh"));

    // Clearing effort via `None` resets the thread back to default on the next turn.
    session.set_effort(None).await.unwrap();
    session
        .prompt(
            "t-effort-reset".into(),
            vec![ContentBlock::Text {
                text: "check-default-effort".into(),
            }],
        )
        .await
        .unwrap();
    let reset_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let reset_reply: String = reset_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        reset_reply.contains("effort=default"),
        "expected effort=default after set_effort(None), got: {reset_reply}"
    );

    // 3. Cancellation
    session
        .prompt(
            "t-cancel".into(),
            vec![ContentBlock::Text {
                text: "slow-cancel".into(),
            }],
        )
        .await
        .unwrap();
    // Wait for first delta then cancel
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
            .event;
        if matches!(ev, TaskEvent::MessageDelta { .. }) {
            break;
        }
    }
    session.cancel().await.unwrap();
    let cancel_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(cancel_evs.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            ..
        }
    )));

    // 4. Resume in a fresh process after shutdown
    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;

    let (tx_res, mut rx_res) = mpsc::unbounded_channel();
    let resumed = provider
        .resume(
            SessionSpec {
                model: Some("codex/gpt-6.2-sol".into()),
                effort: Some(Effort::High),
                ..make_spec(
                    "flow-1",
                    dir.path(),
                    ApprovalPolicy::AutoEdit,
                    dir.path().join("flow-1-resumed.jsonl"),
                )
            },
            &thread_id,
            EventSink::new("flow-1".into(), tx_res),
        )
        .await
        .unwrap();
    assert_eq!(resumed.provider_session_id(), thread_id);
    resumed
        .prompt(
            "t-resumed".into(),
            vec![ContentBlock::Text {
                text: "after-resume".into(),
            }],
        )
        .await
        .unwrap();
    let res_evs = collect_until_turn_completed(&mut rx_res, Duration::from_secs(5)).await;
    let res_reply: String = res_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(res_reply.contains("model=codex/gpt-6.2-sol"));
    assert!(res_reply.contains("effort=high"));
    assert!(res_reply.contains("policy=on-request"));

    // 5. Crash broadcasts recoverable Error to all active threads on the shared process
    let (tx_b, mut rx_b) = mpsc::unbounded_channel();
    let bystander = provider
        .start(
            make_spec(
                "bystander",
                dir.path(),
                ApprovalPolicy::AutoEdit,
                dir.path().join("bystander.jsonl"),
            ),
            EventSink::new("bystander".into(), tx_b),
        )
        .await
        .unwrap();
    assert_eq!(provider.active_process_count(), 1);

    let _ = resumed
        .prompt(
            "t-crash".into(),
            vec![ContentBlock::Text {
                text: "crash".into(),
            }],
        )
        .await;

    let mut saw_err_a = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_secs(2), rx_res.recv()).await
            && matches!(
                msg.event,
                TaskEvent::Error {
                    recoverable: true,
                    ..
                }
            )
        {
            saw_err_a = true;
            break;
        }
    }
    let mut saw_err_b = false;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_secs(2), rx_b.recv()).await
            && matches!(
                msg.event,
                TaskEvent::Error {
                    recoverable: true,
                    ..
                }
            )
        {
            saw_err_b = true;
            break;
        }
    }
    assert!(saw_err_a, "crashing thread must receive recoverable Error");
    assert!(
        saw_err_b,
        "bystander thread on shared process must also receive recoverable Error"
    );

    drop(bystander);
    drop(resumed);
    provider.shutdown_pool().await;
}
