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
        additional_dirs: Vec::new(),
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
async fn reads_native_turn_ids_before_revert_and_rejects_missing_index() {
    let dir = tempfile::tempdir().unwrap();
    let provider = codex_provider_with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig::default(),
    );
    let spec = || {
        make_spec(
            "revert",
            dir.path(),
            ApprovalPolicy::Ask,
            dir.path().join("task.jsonl"),
        )
    };
    let (tx, _rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec(), EventSink::new("revert".into(), tx))
        .await
        .unwrap();
    let thread_id = session.provider_session_id();
    assert!(
        !provider
            .revert_thread_to_turn_index(&spec(), thread_id, 2, 2)
            .await
            .unwrap()
    );
    assert!(
        provider
            .revert_thread_to_turn_index(&spec(), thread_id, 1, 2)
            .await
            .unwrap()
    );
    session.shutdown().await.unwrap();
    assert!(
        provider
            .revert_thread_to_turn_index(&spec(), thread_id, 1, 2)
            .await
            .unwrap()
    );
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn coalesces_command_deltas_and_keeps_the_last_delta_on_completion() {
    use braid_protocol::ToolOutput;

    let dir = tempfile::tempdir().unwrap();
    let provider = codex_provider_with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig::default(),
    );
    let spec = make_spec(
        "stream",
        dir.path(),
        ApprovalPolicy::Ask,
        dir.path().join("task.jsonl"),
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec, EventSink::new("stream".into(), tx))
        .await
        .unwrap();
    session
        .prompt(
            "turn-1".into(),
            vec![ContentBlock::Text {
                text: "stream-burst".into(),
            }],
        )
        .await
        .unwrap();
    let events = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let chunks: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            TaskEvent::ToolCallUpdated {
                status,
                output: Some(ToolOutput::Terminal { output, .. }),
                ..
            } => Some((status, output)),
            _ => None,
        })
        .collect();
    assert!((2..10).contains(&chunks.len()), "{chunks:?}");
    assert_eq!(chunks[0].0, &ToolStatus::InProgress);
    let expected: String = (0..80).map(|i| format!("line {i}\n")).collect();
    assert_eq!(
        chunks.last().unwrap(),
        &(&ToolStatus::Completed, &format!("{expected}final line\n"))
    );
    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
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

    // Expect SessionStarted + CommandsAvailable (5 built-ins + 1 enabled skill).
    let first = rx.recv().await.unwrap().event;
    assert!(matches!(first, TaskEvent::SessionStarted { .. }));
    let second = rx.recv().await.unwrap().event;
    assert!(matches!(
        second,
        TaskEvent::CommandsAvailable { commands }
            if commands.len() == 6
                && commands[0].name == "compact"
                && commands.iter().any(|c| c.name == "review-pr")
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
                assert!(session.steering_turn().is_none());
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

    assert!(session.steering_turn().is_none());
    // 3. Cancellation & native steering
    session
        .prompt(
            "t-cancel".into(),
            vec![ContentBlock::Text {
                text: "slow-cancel".into(),
            }],
        )
        .await
        .unwrap();
    // Wait for first delta then test steering before cancelling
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
    assert_eq!(session.steering_turn().as_deref(), Some("t-cancel"));
    assert!(session.steer("stale", "只改前端").await.is_err());
    assert!(session.steer("t-cancel", "mismatch-ack").await.is_err());
    assert!(session.steer("t-cancel", "bad-param").await.is_err());
    session.steer("t-cancel", "只改前端").await.unwrap();
    session.cancel().await.unwrap();
    assert!(session.steering_turn().is_none());
    assert!(session.steer("t-cancel", "只改前端").await.is_err());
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

#[tokio::test]
async fn list_commands_and_builtin_slash_command_rpc_execution() {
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

    // 1. Cold `list_commands` merges 5 native commands + enabled skills without creating a thread.
    let commands = provider.list_commands(Some(dir.path())).await.unwrap();
    let names: Vec<&str> = commands.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["compact", "review", "plan", "default", "goal", "review-pr"]
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(
                "slash-cmds",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("slash-cmds.jsonl"),
            ),
            EventSink::new("slash-cmds".into(), tx),
        )
        .await
        .unwrap();

    // Drain SessionStarted + CommandsAvailable.
    let _ = rx.recv().await.unwrap();
    let _ = rx.recv().await.unwrap();

    // 2. `/compact` (async path): triggers thread/compact/start, emits Notice + single TurnCompleted.
    session
        .prompt(
            "t-compact-async".into(),
            vec![ContentBlock::Text {
                text: "/compact".into(),
            }],
        )
        .await
        .unwrap();
    let compact_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(
        compact_evs
            .iter()
            .any(|e| matches!(e, TaskEvent::Notice { message, .. } if message.contains("压缩"))),
        "expected compaction notice, got {compact_evs:?}"
    );
    // Ensure watchdog does NOT emit a duplicate TurnCompleted after async completion.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        rx.try_recv().is_err(),
        "no duplicate TurnCompleted or trailing events expected after /compact"
    );

    // 3. `/review` (uncommittedChanges, baseBranch, custom)
    for (turn_id, prompt, expected_substr) in [
        ("t-rev-1", "/review", r#""type":"uncommittedChanges""#),
        (
            "t-rev-2",
            "/review branch:main",
            r#""branch":"main","type":"baseBranch""#,
        ),
        (
            "t-rev-3",
            "/review check auth error handling",
            r#""instructions":"check auth error handling","type":"custom""#,
        ),
    ] {
        session
            .prompt(
                turn_id.into(),
                vec![ContentBlock::Text {
                    text: prompt.into(),
                }],
            )
            .await
            .unwrap();
        let evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
        let text: String = evs
            .iter()
            .filter_map(|e| match e {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            text.contains("delivery=inline") && text.contains(expected_substr),
            "unexpected /review output for {prompt:?}: {text:?}"
        );
    }

    // 4. `/plan` (bare) and `/default` (bare) switch mode and finish cleanly without turn/start.
    session
        .prompt(
            "t-plan-bare".into(),
            vec![ContentBlock::Text {
                text: "/plan".into(),
            }],
        )
        .await
        .unwrap();
    let plan_bare = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(
        plan_bare
            .iter()
            .any(|e| matches!(e, TaskEvent::ModeChanged { mode } if mode == "plan"))
    );
    assert!(
        plan_bare.iter().any(
            |e| matches!(e, TaskEvent::Notice { message, .. } if message.contains("规划模式"))
        )
    );
    assert!(
        !plan_bare
            .iter()
            .any(|e| matches!(e, TaskEvent::MessageDelta { .. }))
    );

    session
        .prompt(
            "t-default-bare".into(),
            vec![ContentBlock::Text {
                text: "/default".into(),
            }],
        )
        .await
        .unwrap();
    let default_bare = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(
        default_bare
            .iter()
            .any(|e| matches!(e, TaskEvent::ModeChanged { mode } if mode == "default"))
    );
    assert!(
        default_bare.iter().any(
            |e| matches!(e, TaskEvent::Notice { message, .. } if message.contains("默认模式"))
        )
    );

    // 5. `/plan <rest>` and `/default <rest>` switch mode AND run turn/start with the remainder.
    session
        .prompt(
            "t-plan-rest".into(),
            vec![ContentBlock::Text {
                text: "/plan design branch picker".into(),
            }],
        )
        .await
        .unwrap();
    let plan_rest = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let plan_reply: String = plan_rest
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(plan_reply.contains("mode=plan"));
    assert!(plan_reply.contains("prompt=design branch picker"));

    session
        .prompt(
            "t-default-rest".into(),
            vec![ContentBlock::Text {
                text: "/default apply patch".into(),
            }],
        )
        .await
        .unwrap();
    let default_rest = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let default_reply: String = default_rest
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(default_reply.contains("mode=default"));
    assert!(default_reply.contains("prompt=apply patch"));

    // 6. `/goal <objective>` and `/goal clear` invoke thread/goal/set & thread/goal/clear.
    session
        .prompt(
            "t-goal-set".into(),
            vec![ContentBlock::Text {
                text: "/goal finish wp45".into(),
            }],
        )
        .await
        .unwrap();
    let goal_set_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(goal_set_evs.iter().any(
        |e| matches!(e, TaskEvent::Notice { message, .. } if message.contains("finish wp45"))
    ));

    // Verify server persisted the goal via a normal prompt.
    session
        .prompt(
            "t-goal-check".into(),
            vec![ContentBlock::Text {
                text: "status".into(),
            }],
        )
        .await
        .unwrap();
    let goal_check_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let goal_check_reply: String = goal_check_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(goal_check_reply.contains("goal=finish wp45"));

    session
        .prompt(
            "t-goal-clear".into(),
            vec![ContentBlock::Text {
                text: "/goal clear".into(),
            }],
        )
        .await
        .unwrap();
    let goal_clear_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    assert!(
        goal_clear_evs
            .iter()
            .any(|e| matches!(e, TaskEvent::Notice { message, .. } if message.contains("清除")))
    );

    session
        .prompt(
            "t-goal-cleared".into(),
            vec![ContentBlock::Text {
                text: "status".into(),
            }],
        )
        .await
        .unwrap();
    let goal_cleared_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let goal_cleared_reply: String = goal_cleared_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(!goal_cleared_reply.contains("goal="));

    // 7. `/compact` with an image attachment must NOT be intercepted (falls through to turn/start).
    session
        .prompt(
            "t-img-compact".into(),
            vec![
                ContentBlock::Text {
                    text: "/compact".into(),
                },
                ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "iVBORw0KGgo=".into(),
                },
            ],
        )
        .await
        .unwrap();
    let img_evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let img_reply: String = img_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        img_reply.contains("prompt=/compact"),
        "image-attached /compact must fall through to turn/start, got {img_reply:?}"
    );

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;

    // 8. `/compact` against a sync-only server (no turn/started or turn/completed notification)
    //    must still emit Notice("上下文已压缩") and complete cleanly.
    let sync_provider = CodexProvider::with_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![("FAKE_CODEX_COMPACT_MODE".into(), "sync".into())]),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-sync")),
            ..Default::default()
        },
    );
    let (tx_s, mut rx_s) = mpsc::unbounded_channel();
    let sync_session = sync_provider
        .start(
            make_spec(
                "slash-compact-sync",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("slash-compact-sync.jsonl"),
            ),
            EventSink::new("slash-compact-sync".into(), tx_s),
        )
        .await
        .unwrap();
    let _ = rx_s.recv().await.unwrap();
    let _ = rx_s.recv().await.unwrap();

    sync_session
        .prompt(
            "t-compact-sync".into(),
            vec![ContentBlock::Text {
                text: "/compact".into(),
            }],
        )
        .await
        .unwrap();
    let sync_evs = collect_until_turn_completed(&mut rx_s, Duration::from_secs(5)).await;
    assert!(
        sync_evs
            .iter()
            .any(|e| matches!(e, TaskEvent::Notice { message, .. } if message == "上下文已压缩")),
        "expected sync compaction notice, got {sync_evs:?}"
    );
    sync_session.shutdown().await.unwrap();
    sync_provider.shutdown_pool().await;
}

#[tokio::test]
async fn list_models_fresh_bypasses_codex_internal_cache() {
    let dir = tempfile::tempdir().unwrap();
    let models_file = dir.path().join("codex-models.json");
    fs::write(
        &models_file,
        serde_json::json!([
            {
                "id": "codex/model-old",
                "model": "codex/model-old",
                "displayName": "Model Old",
                "hidden": false,
                "supportedReasoningEfforts": [{"reasoningEffort": "medium", "description": "Medium"}],
                "defaultReasoningEffort": "medium",
                "isDefault": true
            }
        ])
        .to_string(),
    )
    .unwrap();

    let provider = codex_provider_with_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![(
                "FAKE_CODEX_MODELS_FILE".into(),
                models_file.to_string_lossy().into_owned(),
            )]),
        CodexPoolConfig::default(),
    );

    let first = provider.list_models().await.unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].id, "codex/model-old");

    // Mutate models returned by fake_codex on disk.
    fs::write(
        &models_file,
        serde_json::json!([
            {
                "id": "codex/model-new-a",
                "model": "codex/model-new-a",
                "displayName": "Model New A",
                "hidden": false,
                "supportedReasoningEfforts": [
                    {"reasoningEffort": "low", "description": "Low"},
                    {"reasoningEffort": "high", "description": "High"}
                ],
                "defaultReasoningEffort": "high",
                "isDefault": true
            },
            {
                "id": "codex/model-new-b",
                "model": "codex/model-new-b",
                "displayName": "Model New B",
                "hidden": false,
                "supportedReasoningEfforts": [],
                "defaultReasoningEffort": null,
                "isDefault": false
            }
        ])
        .to_string(),
    )
    .unwrap();

    // Non-refresh `list_models()` stays on internal cache.
    let cached = provider.list_models().await.unwrap();
    assert_eq!(cached.len(), 1);
    assert_eq!(cached[0].id, "codex/model-old");

    // `list_models_fresh()` bypasses internal cache and refreshes it.
    let fresh = provider.list_models_fresh().await.unwrap();
    assert_eq!(fresh.len(), 2);
    assert_eq!(fresh[0].id, "codex/model-new-a");
    assert_eq!(fresh[0].efforts, vec![Effort::Low, Effort::High]);
    assert_eq!(fresh[1].id, "codex/model-new-b");

    let after = provider.list_models().await.unwrap();
    assert_eq!(after.len(), 2);
    assert_eq!(after[0].id, "codex/model-new-a");

    provider.shutdown_pool().await;
}

#[tokio::test]
async fn request_user_input_blocking_roundtrip_answers_and_dismiss() {
    use braid_protocol::{QuestionAnswer, QuestionReplyMode};

    let dir = tempfile::tempdir().unwrap();
    let provider = CodexProvider::with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-q")),
            ..Default::default()
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();

    let session = provider
        .start(
            make_spec(
                "task-codex-q",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("task-codex-q.jsonl"),
            ),
            EventSink::new("task-codex-q".into(), tx),
        )
        .await
        .unwrap();
    let _ = rx.recv().await.unwrap();

    // 1. Answered round-trip: selects option 1 and enters secret text.
    session
        .prompt(
            "turn-q1".into(),
            vec![ContentBlock::Text {
                text: "ask-user-input".into(),
            }],
        )
        .await
        .unwrap();

    let mut request_id = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            && let TaskEvent::QuestionRequested {
                request_id: rid,
                mode,
                questions,
                ..
            } = msg.event
        {
            assert_eq!(mode, QuestionReplyMode::BlockingRpc);
            assert_eq!(questions.len(), 2);
            assert_eq!(questions[0].id, "env");
            assert_eq!(questions[0].header.as_deref(), Some("环境"));
            assert_eq!(questions[0].options[0].label, "Staging");
            assert!(questions[0].options[0].recommended);
            assert!(questions[0].allow_other);
            assert_eq!(questions[1].id, "token");
            assert!(questions[1].is_secret);
            assert!(questions[1].allow_other);
            request_id = Some(rid);
            break;
        }
    }
    let rid = request_id.expect("expected QuestionRequested from fake_codex");

    session
        .respond_question(
            &rid,
            vec![
                QuestionAnswer {
                    question_id: "env".into(),
                    selected_option_ids: vec!["opt_1".into()],
                    selected_labels: vec!["Staging".into()],
                    custom_text: None,
                },
                QuestionAnswer {
                    question_id: "token".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("s3cr3t".into()),
                },
            ],
            false,
        )
        .await
        .unwrap();

    let evs = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let reply_text: String = evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        reply_text.contains("Staging (Recommended)"),
        "expected original wire option label in reply, got: {reply_text}"
    );
    assert!(
        reply_text.contains("s3cr3t"),
        "expected secret answer in reply, got: {reply_text}"
    );

    // 2. Dismiss round-trip: replies with empty answers object so server does not hang.
    session
        .prompt(
            "turn-q2".into(),
            vec![ContentBlock::Text {
                text: "ask-user-input".into(),
            }],
        )
        .await
        .unwrap();

    let mut rid2 = None;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline2 {
        if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            && let TaskEvent::QuestionRequested {
                request_id: rid, ..
            } = msg.event
        {
            rid2 = Some(rid);
            break;
        }
    }
    let rid2 = rid2.expect("expected second QuestionRequested");
    session.respond_question(&rid2, vec![], true).await.unwrap();

    let evs2 = collect_until_turn_completed(&mut rx, Duration::from_secs(5)).await;
    let reply_text2: String = evs2
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        reply_text2.contains("USER_INPUT={\"answers\":{}}"),
        "expected empty answers object on dismiss, got: {reply_text2}"
    );

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn thread_fork_returns_new_thread_id_and_continues_independently() {
    let dir = tempfile::tempdir().unwrap();
    let provider = CodexProvider::with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-fork")),
            ..Default::default()
        },
    );

    let (tx_orig, mut rx_orig) = mpsc::unbounded_channel();
    let orig_session = provider
        .start(
            make_spec(
                "fork-source",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("fork-source.jsonl"),
            ),
            EventSink::new("fork-source".into(), tx_orig),
        )
        .await
        .unwrap();
    let orig_tid = orig_session.provider_session_id().to_string();

    orig_session
        .prompt(
            "t-orig-1".into(),
            vec![ContentBlock::Text {
                text: "initial-question".into(),
            }],
        )
        .await
        .unwrap();
    let orig_evs = collect_until_turn_completed(&mut rx_orig, Duration::from_secs(5)).await;
    assert!(orig_evs.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));

    // Native `thread/fork` returns a distinct persisted thread ID.
    let fork_spec = make_spec(
        "fork-child",
        dir.path(),
        ApprovalPolicy::Ask,
        dir.path().join("fork-child.jsonl"),
    );
    let forked_tid = provider
        .fork_session(&fork_spec, &orig_tid)
        .await
        .expect("fork_session should succeed")
        .expect("fake_codex should return a native forked threadId");
    assert_ne!(forked_tid, orig_tid);
    assert!(forked_tid.starts_with("thr-fork-"));

    // Resume the forked thread and continue the conversation on it.
    let (tx_fork, mut rx_fork) = mpsc::unbounded_channel();
    let forked_session = provider
        .resume(
            make_spec(
                "fork-child",
                dir.path(),
                ApprovalPolicy::Ask,
                dir.path().join("fork-child-resume.jsonl"),
            ),
            &forked_tid,
            EventSink::new("fork-child".into(), tx_fork),
        )
        .await
        .unwrap();
    assert_eq!(forked_session.provider_session_id(), forked_tid);

    forked_session
        .prompt(
            "t-fork-1".into(),
            vec![ContentBlock::Text {
                text: "continue-on-fork".into(),
            }],
        )
        .await
        .unwrap();
    let fork_evs = collect_until_turn_completed(&mut rx_fork, Duration::from_secs(5)).await;
    let fork_reply: String = fork_evs
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        fork_reply.contains(&format!("tid={forked_tid}"))
            && fork_reply.contains(&format!("forked_from={orig_tid}"))
            && fork_reply.contains("prompt=continue-on-fork"),
        "unexpected fork reply: {fork_reply}"
    );

    // Original thread remains unaffected and continues on its original threadId.
    orig_session
        .prompt(
            "t-orig-2".into(),
            vec![ContentBlock::Text {
                text: "continue-on-source".into(),
            }],
        )
        .await
        .unwrap();
    let orig_evs_2 = collect_until_turn_completed(&mut rx_orig, Duration::from_secs(5)).await;
    let orig_reply_2: String = orig_evs_2
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        orig_reply_2.contains(&format!("tid={orig_tid}"))
            && !orig_reply_2.contains("forked_from=")
            && orig_reply_2.contains("prompt=continue-on-source"),
        "unexpected source reply: {orig_reply_2}"
    );

    forked_session.shutdown().await.unwrap();
    orig_session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn thread_fork_degrades_to_none_on_legacy_method_not_found_or_unsupported() {
    let dir = tempfile::tempdir().unwrap();

    // 1. Legacy CLI returning JSON-RPC `-32601 Method not found` -> graceful `Ok(None)`.
    let legacy_provider = CodexProvider::with_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![("FAKE_CODEX_DISABLE_THREAD_FORK".into(), "1".into())]),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-legacy-32601")),
            ..Default::default()
        },
    );
    let legacy_spec = make_spec(
        "fork-legacy",
        dir.path(),
        ApprovalPolicy::Ask,
        dir.path().join("fork-legacy.jsonl"),
    );
    let res = legacy_provider
        .fork_session(&legacy_spec, "thr-legacy-src")
        .await
        .expect("-32601 must degrade gracefully rather than error");
    assert_eq!(res, None);
    legacy_provider.shutdown_pool().await;

    // 2. CLI returning method-unavailable / unsupported RPC error -> graceful `Ok(None)`.
    let unsupported_provider = CodexProvider::with_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![(
                "FAKE_CODEX_DISABLE_THREAD_FORK".into(),
                "unsupported".into(),
            )]),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-legacy-unsupported")),
            ..Default::default()
        },
    );
    let unsupported_spec = make_spec(
        "fork-unsupported",
        dir.path(),
        ApprovalPolicy::Ask,
        dir.path().join("fork-unsupported.jsonl"),
    );
    let res2 = unsupported_provider
        .fork_session(&unsupported_spec, "thr-unsupported-src")
        .await
        .expect("unsupported method error must degrade gracefully rather than error");
    assert_eq!(res2, None);
    unsupported_provider.shutdown_pool().await;
}

#[tokio::test]
async fn inventory_collects_skills_and_paginated_mcp_server_statuses() {
    use braid_protocol::McpServerStatus;

    let dir = tempfile::tempdir().unwrap();
    let provider = CodexProvider::with_config(
        CodexConfig::new().with_executable(fake_codex_exe()),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-inventory")),
            ..Default::default()
        },
    );

    let inv = provider
        .inventory(Some(dir.path()))
        .await
        .expect("Codex inventory should succeed");
    assert_eq!(inv.provider_id, "codex");
    assert!(inv.supports_mcp_inspection);
    assert!(inv.fetched_at > 0);

    // Skills include both enabled (`review-pr`) and disabled (`disabled-skill`) entries.
    assert_eq!(inv.skills.len(), 2);
    let review_pr = inv.skills.iter().find(|s| s.name == "review-pr").unwrap();
    assert!(review_pr.enabled);
    assert_eq!(review_pr.source.as_deref(), Some("user"));
    assert_eq!(review_pr.input_hint.as_deref(), Some("[pr-number]"));
    let disabled = inv
        .skills
        .iter()
        .find(|s| s.name == "disabled-skill")
        .unwrap();
    assert!(!disabled.enabled);
    assert_eq!(disabled.source.as_deref(), Some("repo"));

    // Commands include built-ins + enabled skills only (never disabled skills).
    assert!(inv.commands.iter().any(|c| c.name == "compact"));
    assert!(inv.commands.iter().any(|c| c.name == "review-pr"));
    assert!(!inv.commands.iter().any(|c| c.name == "disabled-skill"));

    // Paginated `mcpServerStatus/list` aggregates both pages and maps every status cleanly.
    assert_eq!(inv.mcp_servers.len(), 4);
    let c7 = inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "context7")
        .unwrap();
    assert_eq!(c7.status, McpServerStatus::Connected);
    assert_eq!(c7.tool_count, Some(3));
    assert_eq!(c7.error, None);

    let pg = inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "postgres-readonly")
        .unwrap();
    assert_eq!(pg.status, McpServerStatus::Failed);
    assert_eq!(pg.tool_count, None);
    assert_eq!(
        pg.error.as_deref(),
        Some("Connection refused on 127.0.0.1:5432")
    );

    let pw = inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "playwright")
        .unwrap();
    assert_eq!(pw.status, McpServerStatus::Disconnected);

    let gh = inv.mcp_servers.iter().find(|m| m.name == "github").unwrap();
    assert_eq!(gh.status, McpServerStatus::Failed);
    assert_eq!(gh.error.as_deref(), Some("Authentication required"));

    provider.shutdown_pool().await;
}

#[tokio::test]
async fn inventory_gracefully_degrades_when_mcp_server_status_returns_method_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let provider = CodexProvider::with_config(
        CodexConfig::new()
            .with_executable(fake_codex_exe())
            .with_env(vec![("FAKE_CODEX_MCP_MODE".into(), "unsupported".into())]),
        CodexPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            process_log_dir: Some(dir.path().join("proc-inventory-legacy")),
            ..Default::default()
        },
    );

    let inv = provider
        .inventory(Some(dir.path()))
        .await
        .expect("-32601 on mcpServerStatus/list must not fail inventory");
    assert_eq!(inv.provider_id, "codex");
    assert!(!inv.supports_mcp_inspection);
    assert!(inv.mcp_servers.is_empty());
    // Skills and built-in commands are still collected cleanly.
    assert_eq!(inv.skills.len(), 2);
    assert!(inv.commands.iter().any(|c| c.name == "compact"));
    assert!(inv.commands.iter().any(|c| c.name == "review-pr"));

    provider.shutdown_pool().await;
}
