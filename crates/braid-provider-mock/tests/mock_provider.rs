use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use braid_core::error::BraidError;
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, PermissionKind, ProviderStatus, StopReason, TaskEvent, ToolStatus,
};
use braid_provider_mock::MockProvider;
use braid_provider_mock::fixture::{DiffFixture, FixtureStep, parse_fixture_line};
use serde_json::Value;
use tempfile::tempdir;
use tokio::sync::mpsc;

fn fixtures_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures")
}

fn make_spec(task_id: &str) -> SessionSpec {
    SessionSpec {
        task_id: task_id.to_string(),
        cwd: PathBuf::from("D:\\proj\\Braid"),
        additional_dirs: Vec::new(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: PathBuf::from("raw.jsonl"),
    }
}

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: text.to_string(),
    }]
}

async fn recv_until<F>(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut predicate: F,
) -> Vec<SinkMessage>
where
    F: FnMut(&TaskEvent) -> bool,
{
    let mut collected = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("timed out waiting for expected mock event")
            .expect("event channel closed unexpectedly");
        let done = predicate(&msg.event);
        collected.push(msg);
        if done {
            return collected;
        }
    }
}

async fn drain_startup(rx: &mut mpsc::UnboundedReceiver<SinkMessage>) {
    let startup = recv_until(rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::CommandsAvailable { .. })
    })
    .await;
    assert!(
        startup
            .iter()
            .any(|m| matches!(m.event, TaskEvent::SessionStarted { .. })),
        "expected SessionStarted on session start"
    );
}

#[test]
fn all_fixtures_deserialize_strictly_with_braid_protocol() {
    let sessions_dir = fixtures_root().join("sessions");
    let mut session_files: Vec<PathBuf> = fs::read_dir(&sessions_dir)
        .expect("read fixtures/sessions")
        .map(|entry| entry.expect("dir entry").path())
        .filter(|path| path.extension().and_then(|s| s.to_str()) == Some("jsonl"))
        .collect();
    session_files.sort();

    assert!(
        session_files.len() >= 7,
        "expected at least 7 session fixtures, found {}",
        session_files.len()
    );

    let mut total_events = 0usize;
    for path in &session_files {
        let content = fs::read_to_string(path).expect("read fixture file");
        for (line_idx, raw_line) in content.lines().enumerate() {
            let line = raw_line.trim();
            if line.is_empty() {
                continue;
            }
            let step = parse_fixture_line(line).unwrap_or_else(|err| {
                panic!(
                    "failed to deserialize {}:{} -> {err}",
                    path.display(),
                    line_idx + 1
                )
            });
            if let FixtureStep::Event { event, .. } = step {
                total_events += 1;
                let wire: Value = serde_json::from_str(line).unwrap();
                let original_event = wire.get("event").expect("event field");
                let round_tripped = serde_json::to_value(&event).expect("re-serialize TaskEvent");
                assert_eq!(
                    &round_tripped,
                    original_event,
                    "round-trip mismatch at {}:{}",
                    path.display(),
                    line_idx + 1
                );
            }
        }
    }
    assert!(
        total_events > 5000,
        "expected > 5000 events across fixtures (including long.jsonl), got {total_events}"
    );

    let diffs_dir = fixtures_root().join("diffs");
    let mut diff_files: Vec<PathBuf> = fs::read_dir(&diffs_dir)
        .expect("read fixtures/diffs")
        .map(|entry| entry.expect("dir entry").path())
        .filter(|path| path.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    diff_files.sort();
    assert!(!diff_files.is_empty(), "expected diff fixtures");

    for path in &diff_files {
        let content = fs::read_to_string(path).expect("read diff fixture");
        let parsed: DiffFixture = serde_json::from_str(&content)
            .unwrap_or_else(|err| panic!("invalid diff fixture {}: {err}", path.display()));
        assert_eq!(
            parsed.summaries.len(),
            parsed.files.len(),
            "summary/file count mismatch in {}",
            path.display()
        );
        for summary in &parsed.summaries {
            let file = parsed
                .files
                .get(&summary.path)
                .unwrap_or_else(|| panic!("missing file entry for {}", summary.path));
            assert_eq!(file.path, summary.path);
        }
    }

    // Verify tool-heavy session FileChanged events align with tool-heavy diff fixture.
    let tool_heavy_diff: DiffFixture =
        serde_json::from_str(&fs::read_to_string(diffs_dir.join("tool-heavy.json")).unwrap())
            .unwrap();
    let tool_heavy_steps =
        braid_provider_mock::fixture::load_scenario(&sessions_dir, "tool-heavy").unwrap();
    let changed_files: Vec<(String, Option<String>)> = tool_heavy_steps
        .into_iter()
        .filter_map(|step| match step {
            FixtureStep::Event {
                event:
                    TaskEvent::FileChanged {
                        path, unified_diff, ..
                    },
                ..
            } => Some((path, unified_diff)),
            _ => None,
        })
        .collect();
    assert_eq!(changed_files.len(), 3);
    for (path, unified_diff) in changed_files {
        let diff = tool_heavy_diff
            .files
            .get(&path)
            .unwrap_or_else(|| panic!("tool-heavy diff missing {path}"));
        assert_eq!(unified_diff.as_deref(), Some(diff.unified.as_str()));
    }
}

#[tokio::test]
async fn probe_models_and_usage_return_ready_data() {
    let provider = MockProvider::new();
    assert_eq!(provider.id(), "mock");
    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::Ready);
    assert!(info.capabilities.load_session);
    assert!(info.capabilities.plan);

    let models = provider.list_models().await.unwrap();
    assert!(models.iter().any(|m| m.is_default));
    assert!(models.iter().any(|m| m.efforts.is_empty()));

    let usage = provider.usage().await.unwrap();
    assert!(usage.is_some());
}

#[tokio::test]
async fn replays_all_non_interactive_scenarios_to_completion() {
    let provider = MockProvider::new().with_speed(1000.0);

    for scenario in [
        "basic-chat",
        "tool-heavy",
        "markdown-showcase",
        "cjk-paths",
        "long",
    ] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sink = EventSink::new(format!("task-{scenario}"), tx);
        let session = provider
            .start(make_spec(&format!("task-{scenario}")), sink)
            .await
            .unwrap();
        drain_startup(&mut rx).await;

        let turn_id = format!("turn-{scenario}");
        session
            .prompt(turn_id.clone(), text_prompt(&format!("/mock {scenario}")))
            .await
            .unwrap();

        let events = recv_until(&mut rx, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;

        assert!(
            matches!(
                &events.first().unwrap().event,
                TaskEvent::TurnStarted { turn_id: tid, .. } if tid == &turn_id
            ),
            "{scenario} should begin with TurnStarted using runtime turn_id"
        );
        assert!(
            matches!(
                &events.last().unwrap().event,
                TaskEvent::TurnCompleted {
                    turn_id: tid,
                    stop_reason: StopReason::EndTurn,
                    ..
                } if tid == &turn_id
            ),
            "{scenario} should complete with EndTurn"
        );

        if scenario == "long" {
            assert!(
                events.len() > 8000,
                "long scenario should emit > 8000 events, got {}",
                events.len()
            );
        }

        session.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn permission_scenario_pauses_until_response_and_supports_allow_and_deny() {
    let provider = MockProvider::new().with_speed(1000.0);

    // 1. Allow branch + verify pause before response
    {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sink = EventSink::new("task-perm-allow".into(), tx);
        let session = provider
            .start(make_spec("task-perm-allow"), sink)
            .await
            .unwrap();
        drain_startup(&mut rx).await;

        session
            .prompt("turn-allow".into(), text_prompt("/mock permission"))
            .await
            .unwrap();

        let before_perm = recv_until(&mut rx, Duration::from_secs(2), |ev| {
            matches!(ev, TaskEvent::PermissionRequested { .. })
        })
        .await;

        // Verify agy-style transition: ToolCallStarted -> ToolCallUpdated(Pending) -> PermissionRequested (2 options)
        assert!(
            before_perm
                .iter()
                .any(|m| matches!(m.event, TaskEvent::ToolCallStarted { .. }))
        );
        assert!(before_perm.iter().any(|m| matches!(
            m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Pending,
                ..
            }
        )));
        let perm_ev = &before_perm.last().unwrap().event;
        match perm_ev {
            TaskEvent::PermissionRequested {
                request_id,
                options,
                ..
            } => {
                assert_eq!(request_id, "r1");
                assert_eq!(options.len(), 2);
                assert_eq!(options[0].kind, PermissionKind::AllowOnce);
                assert_eq!(options[1].kind, PermissionKind::RejectOnce);
            }
            other => panic!("expected PermissionRequested, got {other:?}"),
        }

        // Must remain paused with no further events until respond_permission is called.
        assert!(
            tokio::time::timeout(Duration::from_millis(80), rx.recv())
                .await
                .is_err(),
            "permission scenario must stay paused until approval response"
        );

        session.respond_permission("r1", "allow").await.unwrap();
        let after_allow = recv_until(&mut rx, Duration::from_secs(2), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;

        assert!(after_allow.iter().any(|m| matches!(
            m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::InProgress,
                ..
            }
        )));
        assert!(after_allow.iter().any(|m| matches!(
            m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                ..
            }
        )));
        assert!(!after_allow.iter().any(|m| matches!(
            m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Failed,
                ..
            }
        )));

        session.shutdown().await.unwrap();
    }

    // 2. Deny branch
    {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sink = EventSink::new("task-perm-deny".into(), tx);
        let session = provider
            .start(make_spec("task-perm-deny"), sink)
            .await
            .unwrap();
        drain_startup(&mut rx).await;

        session
            .prompt("turn-deny".into(), text_prompt("/mock permission"))
            .await
            .unwrap();

        recv_until(&mut rx, Duration::from_secs(2), |ev| {
            matches!(ev, TaskEvent::PermissionRequested { .. })
        })
        .await;

        session.respond_permission("r1", "deny").await.unwrap();
        let after_deny = recv_until(&mut rx, Duration::from_secs(2), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;

        assert!(after_deny.iter().any(|m| matches!(
            m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Failed,
                ..
            }
        )));
        assert!(!after_deny.iter().any(|m| matches!(
            m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                ..
            }
        )));

        session.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn cancel_stops_playback_with_cancelled_stop_reason() {
    // Use default speed so the turn is actively streaming when cancel() arrives.
    let provider = MockProvider::new().with_speed(1.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = EventSink::new("task-cancel".into(), tx);
    let session = provider
        .start(make_spec("task-cancel"), sink)
        .await
        .unwrap();
    drain_startup(&mut rx).await;

    session
        .prompt("turn-cancel".into(), text_prompt("/mock basic-chat"))
        .await
        .unwrap();

    // Wait for first messageDelta then cancel immediately.
    recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::MessageDelta { .. })
    })
    .await;
    session.cancel().await.unwrap();

    let tail = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;

    assert!(matches!(
        &tail.last().unwrap().event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::Cancelled,
            ..
        } if turn_id == "turn-cancel"
    ));
    assert!(
        !tail
            .iter()
            .any(|m| matches!(m.event, TaskEvent::MessageDone { .. })),
        "cancelled turn should stop before MessageDone"
    );

    // Also verify cancel while paused at permission wait.
    session
        .prompt("turn-cancel-perm".into(), text_prompt("/mock permission"))
        .await
        .unwrap();
    recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::PermissionRequested { .. })
    })
    .await;
    session.cancel().await.unwrap();
    let perm_tail = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(matches!(
        &perm_tail.last().unwrap().event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            ..
        }
    ));

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn crash_scenario_emits_error_and_marks_session_unavailable_until_resume() {
    let provider = MockProvider::new().with_speed(1000.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = EventSink::new("task-crash".into(), tx);
    let session = provider.start(make_spec("task-crash"), sink).await.unwrap();
    let original_session_id = session.provider_session_id().to_string();
    drain_startup(&mut rx).await;

    session
        .prompt("turn-crash".into(), text_prompt("/mock crash"))
        .await
        .unwrap();

    let events = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::Error { .. })
    })
    .await;

    assert!(matches!(
        &events.last().unwrap().event,
        TaskEvent::Error {
            recoverable: true,
            raw: Some(raw),
            ..
        } if raw == "{\"exit\":1}"
    ));

    // Subsequent calls on the crashed session must fail with PROVIDER_UNAVAILABLE.
    let prompt_err = session
        .prompt("turn-after-crash".into(), text_prompt("/mock basic-chat"))
        .await
        .expect_err("prompt after crash should fail");
    assert_eq!(prompt_err.code, BraidError::PROVIDER_UNAVAILABLE);

    let model_err = session
        .set_model("mock-pro")
        .await
        .expect_err("set_model after crash should fail");
    assert_eq!(model_err.code, BraidError::PROVIDER_UNAVAILABLE);

    // Shutdown still succeeds cleanly.
    session.shutdown().await.unwrap();

    // Resuming restores a healthy session with the same provider_session_id.
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let sink2 = EventSink::new("task-crash".into(), tx2);
    let resumed = provider
        .resume(make_spec("task-crash"), &original_session_id, sink2)
        .await
        .unwrap();
    assert_eq!(resumed.provider_session_id(), original_session_id);
    drain_startup(&mut rx2).await;

    resumed
        .prompt("turn-recovered".into(), text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    let recovered = recv_until(&mut rx2, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(matches!(
        &recovered.last().unwrap().event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    ));
    resumed.shutdown().await.unwrap();
}

#[tokio::test]
async fn rotates_scenarios_without_mock_prefix_and_handles_model_mode_changes() {
    let provider = MockProvider::new().with_speed(1000.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = EventSink::new("task-rotate".into(), tx);
    let session = provider
        .start(make_spec("task-rotate"), sink)
        .await
        .unwrap();
    drain_startup(&mut rx).await;

    session.set_model("mock-pro").await.unwrap();
    session.set_mode("accept-edits").await.unwrap();
    let prop_events = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::ModeChanged { .. })
    })
    .await;
    assert!(prop_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ModelChanged { model } if model == "mock-pro"
    )));
    assert!(prop_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ModeChanged { mode } if mode == "accept-edits"
    )));

    // 1st normal prompt -> basic-chat
    session
        .prompt("t1".into(), text_prompt("hello"))
        .await
        .unwrap();
    let turn1 = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TitleSuggested { title } if title.contains("事件流转")
    )));

    // 2nd normal prompt -> tool-heavy
    session
        .prompt("t2".into(), text_prompt("next"))
        .await
        .unwrap();
    let turn2 = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        turn2
            .iter()
            .any(|m| matches!(m.event, TaskEvent::PlanUpdated { .. }))
    );

    // Unknown /mock scenario returns NOT_FOUND; path traversal returns INVALID_PATH.
    let err = session
        .prompt("t3".into(), text_prompt("/mock does-not-exist"))
        .await
        .expect_err("unknown scenario should fail");
    assert_eq!(err.code, BraidError::NOT_FOUND);

    let traversal_err = session
        .prompt("t4".into(), text_prompt("/mock ../secret"))
        .await
        .expect_err("path traversal should fail");
    assert_eq!(traversal_err.code, BraidError::INVALID_PATH);

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn custom_fixture_cancel_point_stops_zero_delay_stream() {
    let dir = tempdir().unwrap();
    let fixture_path = dir.path().join("custom-cancel.jsonl");
    fs::write(
        &fixture_path,
        concat!(
            "{\"delayMs\":0,\"event\":{\"type\":\"turnStarted\",\"turnId\":\"t\",\"content\":[{\"text\":{\"text\":\"hi\"}}]}}\n",
            "{\"delayMs\":0,\"event\":{\"type\":\"permissionRequested\",\"requestId\":\"gate\",\"itemId\":null,\"title\":\"Gate\",\"detail\":null,\"options\":[{\"id\":\"allow\",\"label\":\"Allow\",\"kind\":\"allowOnce\"}]}}\n",
            "{\"await\":\"permission\",\"requestId\":\"gate\"}\n",
            "{\"await\":\"cancel-point\"}\n",
            "{\"delayMs\":0,\"event\":{\"type\":\"messageDelta\",\"itemId\":\"m1\",\"text\":\"should not emit\"}}\n",
            "{\"delayMs\":0,\"event\":{\"type\":\"turnCompleted\",\"turnId\":\"t\",\"stopReason\":\"endTurn\",\"usage\":null,\"durationMs\":1}}\n"
        ),
    )
    .unwrap();

    let provider = MockProvider::with_fixtures_dir(dir.path()).with_speed(1000.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = EventSink::new("task-custom".into(), tx);
    let session = provider
        .start(make_spec("task-custom"), sink)
        .await
        .unwrap();
    drain_startup(&mut rx).await;

    session
        .prompt("turn-1".into(), text_prompt("/mock custom-cancel"))
        .await
        .unwrap();
    recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::PermissionRequested { .. })
    })
    .await;

    session.cancel().await.unwrap();
    let tail = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(matches!(
        &tail.last().unwrap().event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            ..
        }
    ));
    assert!(
        !tail
            .iter()
            .any(|m| matches!(m.event, TaskEvent::MessageDelta { .. }))
    );

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn multi_turn_same_scenario_keeps_item_ids_unique() {
    let provider = MockProvider::new().with_speed(1000.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = EventSink::new("task-multi".into(), tx);
    let session = provider.start(make_spec("task-multi"), sink).await.unwrap();
    drain_startup(&mut rx).await;

    session
        .prompt("turn-1".into(), text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    let t1 = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;

    session
        .prompt("turn-2".into(), text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    let t2 = recv_until(&mut rx, Duration::from_secs(2), |ev| {
        matches!(ev, TaskEvent::TurnCompleted { .. })
    })
    .await;

    let id1 = t1.iter().find_map(|m| match &m.event {
        TaskEvent::MessageDone { item_id } => Some(item_id.clone()),
        _ => None,
    });
    let id2 = t2.iter().find_map(|m| match &m.event {
        TaskEvent::MessageDone { item_id } => Some(item_id.clone()),
        _ => None,
    });
    assert!(id1.is_some());
    assert!(id2.is_some());
    assert_ne!(
        id1, id2,
        "subsequent turns must disambiguate colliding item_ids"
    );

    session.shutdown().await.unwrap();
}
