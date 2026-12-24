//! End-to-end integration tests of [`AcpProvider`] against the scripted `fake_agent` binary.
//!
//! Covers: full turn lifecycle, tool edits with workspace-filtered unified diff,
//! string & integer inbound permission requests, unsupported `fs/*` & `terminal/*`
//! rejection (`-32601`), mid-turn cancellation, `session/resume` & `session/load`
//! fallback with replay suppression & config re-application, unexpected process
//! crash handling, and raw JSONL log verification.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use braid_acp::{AcpConnection, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProvider, ProcessMode};
use braid_core::error::Result;
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, FileChangeKind, ModelInfo, PlanEntry, PlanStatus,
    ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus, QuestionAnswer,
    QuestionReplyMode, StopReason, TaskEvent, TokenUsage, ToolOutput, ToolStatus,
};
use serde_json::Value;
use tokio::sync::mpsc;

struct FakeFlavor {
    id: String,
    extra_args: Vec<String>,
}

impl FakeFlavor {
    fn new(id: &str, extra_args: Vec<String>) -> Self {
        Self {
            id: id.to_string(),
            extra_args,
        }
    }
}

#[async_trait]
impl AcpFlavor for FakeFlavor {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        "Fake ACP"
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        let mut args = self.extra_args.clone();
        if spec.approval_policy == ApprovalPolicy::FullAuto {
            args.push("--tag".into());
            args.push("full-auto".into());
        }
        args.extend(spec.extra_args.clone());
        AcpLaunch {
            program: PathBuf::from(env!("CARGO_BIN_EXE_fake_agent")),
            args,
            env: spec.env.clone(),
        }
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id.clone(),
            display_name: "Fake ACP".into(),
            status: ProviderStatus::Ready,
            version: Some("0.1.0".into()),
            executable: Some(env!("CARGO_BIN_EXE_fake_agent").into()),
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: true,
                set_mode: true,
                images: true,
                slash_commands: true,
                plan: true,
                usage: false,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(vec![ModelInfo {
            id: "fake-fast".into(),
            display_name: "Fake Fast".into(),
            efforts: vec![],
            is_default: true,
        }])
    }

    async fn configure_session(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        spec: &SessionSpec,
    ) -> Result<()> {
        if let Some(model) = &spec.model {
            conn.set_config_option(session_id, "model", model.as_str())
                .await?;
        }
        if let Some(mode) = &spec.mode {
            conn.set_mode(session_id, mode).await?;
        }
        Ok(())
    }

    async fn set_effort(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        effort: Option<Effort>,
    ) -> Result<()> {
        let Some(effort) = effort else {
            return Ok(());
        };
        let value = match effort {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::XHigh => "xhigh",
            Effort::Max => "max",
        };
        conn.set_config_option(session_id, "thought_level", value)
            .await
            .map(|_| ())
    }

    fn extra_mapping(&self, update: &Value) -> Vec<TaskEvent> {
        if update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call")
            && update.get("name").and_then(Value::as_str) == Some("update_steps")
            && let Some(steps) = update.pointer("/rawInput/steps").and_then(Value::as_array)
        {
            let entries = steps
                .iter()
                .filter_map(|s| {
                    let content = s.get("title")?.as_str()?.to_string();
                    let status = match s.get("status").and_then(Value::as_str) {
                        Some("completed") => PlanStatus::Completed,
                        Some("in_progress") => PlanStatus::InProgress,
                        _ => PlanStatus::Pending,
                    };
                    Some(PlanEntry {
                        content,
                        status,
                        priority: None,
                    })
                })
                .collect();
            return vec![TaskEvent::PlanUpdated { entries }];
        }
        Vec::new()
    }
}

fn make_spec(dir: &Path, task_id: &str, model: Option<&str>, mode: Option<&str>) -> SessionSpec {
    SessionSpec {
        task_id: task_id.into(),
        cwd: dir.to_path_buf(),
        additional_dirs: Vec::new(),
        model: model.map(ToString::to_string),
        mode: mode.map(ToString::to_string),
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: dir.join("logs").join(format!("{task_id}.jsonl")),
    }
}

#[tokio::test]
async fn native_fork_returns_new_session_id_without_switching_source() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("agy", vec![]));
    let spec = make_spec(dir.path(), "source", Some("fake-smart"), None);
    let (tx, _rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(dir.path(), "source", Some("fake-smart"), None),
            EventSink::new(spec.task_id.clone(), tx),
        )
        .await
        .unwrap();
    let original = session.provider_session_id().to_owned();
    let fork = provider
        .fork_session(&spec, &original)
        .await
        .unwrap()
        .unwrap();
    assert!(fork.starts_with(&format!("fork-{original}-")));
    assert_eq!(session.provider_session_id(), original);
    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

async fn collect_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut predicate: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut out: Vec<SinkMessage> = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            panic!(
                "timed out waiting for expected event; collected: {:?}",
                out.iter().map(|m| &m.event).collect::<Vec<_>>()
            );
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Some(msg)) => {
                let done = predicate(&msg.event);
                out.push(msg);
                if done {
                    return out;
                }
            }
            Ok(None) => panic!("sink channel closed before predicate matched"),
            Err(_) => panic!(
                "timed out waiting for expected event; collected: {:?}",
                out.iter().map(|m| &m.event).collect::<Vec<_>>()
            ),
        }
    }
}

#[tokio::test]
async fn full_turn_tool_edit_extra_mapping_and_raw_logs() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::with_pool_config(
        FakeFlavor::new("fake", vec![]),
        AcpPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(5),
            request_timeout: Duration::from_secs(10),
            shutdown_grace: Duration::from_secs(2),
            process_log_dir: Some(dir.path().join("proc-logs")),
        },
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = make_spec(
        dir.path(),
        "task-1",
        Some("fake-smart"),
        Some("accept-edits"),
    );
    let log_path = spec.raw_log_path.clone();
    let session = provider
        .start(spec, EventSink::new("task-1".into(), tx))
        .await
        .unwrap();

    // SessionStarted must arrive first.
    let first = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        first.event,
        TaskEvent::SessionStarted {
            ref current_model,
            ref current_mode,
            ..
        } if current_model.as_deref() == Some("fake-smart")
            && current_mode.as_deref() == Some("accept-edits")
    ));

    // Turn 1: basic Q&A turn.
    session
        .prompt(
            "turn-1".into(),
            vec![ContentBlock::Text {
                text: "basic".into(),
            }],
        )
        .await
        .unwrap();
    let msgs = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;

    let events: Vec<&TaskEvent> = msgs.iter().map(|m| &m.event).collect();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, TaskEvent::TurnStarted { turn_id, .. } if turn_id == "turn-1"))
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, TaskEvent::CommandsAvailable { .. }))
            .count(),
        1,
        "identical available_commands_update should be deduplicated"
    );
    assert!(
        events.iter().any(
            |e| matches!(e, TaskEvent::TitleSuggested { title } if title == "Basic Fake Turn")
        )
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, TaskEvent::ReasoningDelta { text, .. } if text == "thinking"))
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, TaskEvent::ReasoningDone { .. }))
    );
    assert!(events.iter().any(|e| matches!(
        e,
        TaskEvent::MessageDelta { text, .. } if text.contains("model=fake-smart") && text.contains("mode=accept-edits")
    )));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, TaskEvent::MessageDone { .. }))
    );
    assert!(events.iter().any(|e| matches!(
        e,
        TaskEvent::ContextUpdated {
            used_tokens: 180,
            context_window: 1048576,
            ..
        }
    )));
    assert!(events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            usage: Some(TokenUsage { input: 120, output: 60, cached: Some(20), reasoning: Some(12) }),
            ..
        } if turn_id == "turn-1"
    )));

    // Runtime effort switch via AcpSession::set_effort -> session/set_config_option("thought_level").
    session.set_effort(Some(Effort::XHigh)).await.unwrap();
    session
        .prompt(
            "turn-effort".into(),
            vec![ContentBlock::Text {
                text: "basic".into(),
            }],
        )
        .await
        .unwrap();
    let effort_msgs = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(effort_msgs.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text.contains("thought=xhigh")
    )));
    session.set_effort(None).await.unwrap();

    // Turn 2: tool edit with in-workspace diff & external artifact diff + PlanUpdated.
    session
        .prompt(
            "turn-2".into(),
            vec![ContentBlock::Text {
                text: "tool_edit".into(),
            }],
        )
        .await
        .unwrap();
    let msgs2 = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    let file_changes: Vec<_> = msgs2
        .iter()
        .filter_map(|m| match &m.event {
            TaskEvent::FileChanged {
                path,
                change,
                unified_diff,
                ..
            } => Some((path.as_str(), change, unified_diff.as_deref())),
            _ => None,
        })
        .collect();
    assert_eq!(
        file_changes.len(),
        1,
        "external artifact diff must be filtered out"
    );
    assert_eq!(file_changes[0].0, "src/calc.js");
    assert_eq!(*file_changes[0].1, FileChangeKind::Modified);
    assert!(file_changes[0].2.unwrap().contains("+export const x = 2;"));
    assert!(msgs2.iter().any(|m| matches!(
        &m.event,
        TaskEvent::PlanUpdated { entries } if entries.len() == 2
    )));

    // Turn 3: extra_mapping hook (`update_steps` -> PlanUpdated).
    session
        .prompt(
            "turn-3".into(),
            vec![ContentBlock::Text {
                text: "extra_update_steps".into(),
            }],
        )
        .await
        .unwrap();
    let msgs3 = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(msgs3.iter().any(|m| matches!(
        &m.event,
        TaskEvent::PlanUpdated { entries } if entries.len() == 2 && entries[0].content == "Step A"
    )));

    // Turn 4: unsupported agent->client requests (`fs/*` & `terminal/*`) return -32601.
    session
        .prompt(
            "turn-4".into(),
            vec![ContentBlock::Text {
                text: "unsupported_client_calls".into(),
            }],
        )
        .await
        .unwrap();
    let msgs4 = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(msgs4.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "fs=-32601,terminal=-32601"
    )));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;

    // Verify raw JSONL task log and process log are valid line-delimited JSON.
    let task_lines: Vec<Value> = fs::read_to_string(&log_path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(task_lines.len() >= 10);
    assert!(task_lines.iter().all(|v| {
        matches!(v["dir"].as_str(), Some("in" | "out")) && v["ts"].is_i64() && v["msg"].is_object()
    }));
    // `initialize` must be in process log, NOT task log.
    assert!(
        !task_lines
            .iter()
            .any(|v| v["msg"]["method"].as_str() == Some("initialize"))
    );
    let proc_files: Vec<_> = fs::read_dir(dir.path().join("proc-logs"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(proc_files.len(), 1);
    let proc_lines: Vec<Value> = fs::read_to_string(&proc_files[0])
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(
        proc_lines
            .iter()
            .any(|v| v["msg"]["method"].as_str() == Some("initialize"))
    );
}

#[tokio::test]
async fn permission_round_trip_supports_both_string_and_integer_inbound_ids() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("fake-perm", vec![]));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(dir.path(), "task-perm", None, None),
            EventSink::new("task-perm".into(), tx),
        )
        .await
        .unwrap();

    // 1. String inbound request ID ("1") -> Allow.
    session
        .prompt(
            "turn-allow".into(),
            vec![ContentBlock::Text {
                text: "approval_str".into(),
            }],
        )
        .await
        .unwrap();

    let pre = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::PermissionRequested { .. })
    })
    .await;
    let req_id = pre
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::PermissionRequested { request_id, .. } => Some(request_id.clone()),
            _ => None,
        })
        .unwrap();
    session.respond_permission(&req_id, "allow").await.unwrap();

    let post = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(post.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Completed,
            output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
            ..
        } if output.contains("ALLOWED_OUTPUT")
    )));

    // 2. Integer inbound request ID (1, colliding with outbound ID 1) -> Deny.
    session
        .prompt(
            "turn-deny".into(),
            vec![ContentBlock::Text {
                text: "approval_int".into(),
            }],
        )
        .await
        .unwrap();

    let pre_deny = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::PermissionRequested { .. })
    })
    .await;
    let req_id_deny = pre_deny
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::PermissionRequested { request_id, .. } => Some(request_id.clone()),
            _ => None,
        })
        .unwrap();
    session
        .respond_permission(&req_id_deny, "deny")
        .await
        .unwrap();

    let post_deny = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(post_deny.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Failed,
            ..
        }
    )));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn steering_requires_known_flavor_handshake_and_injected_ack() {
    for (flavor, enabled, supported) in [
        ("kimi", true, true),
        ("opencode", true, true),
        ("ssh:dev:opencode", true, true),
        ("kimi", false, false),
        ("opencode", false, false),
        ("agy", true, false),
        ("acp:custom", true, false),
        ("ssh:dev:acp:opencode", true, false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let args = if enabled {
            vec!["--tag".into(), "steering".into()]
        } else {
            vec![]
        };
        let provider = AcpProvider::new(FakeFlavor::new(flavor, args));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(
                make_spec(dir.path(), "steer", None, None),
                EventSink::new("steer".into(), tx),
            )
            .await
            .unwrap();
        assert!(session.steering_turn().is_none());
        session
            .prompt(
                "active".into(),
                vec![ContentBlock::Text {
                    text: "cancel_stream".into(),
                }],
            )
            .await
            .unwrap();
        collect_until(&mut rx, Duration::from_secs(10), |e| {
            matches!(e, TaskEvent::MessageDelta { .. })
        })
        .await;
        assert_eq!(session.steering_turn().is_some(), supported);
        assert!(session.steer("stale", "只改前端").await.is_err());
        assert!(session.steer("active", "noRunningTurn").await.is_err());
        assert_eq!(session.steer("active", "只改前端").await.is_ok(), supported);
        session.cancel().await.unwrap();
        assert!(session.steering_turn().is_none());
        let _ = collect_until(&mut rx, Duration::from_secs(10), |e| {
            matches!(e, TaskEvent::TurnCompleted { .. })
        })
        .await;
        if flavor == "kimi" && enabled {
            session
                .prompt(
                    "perm-turn".into(),
                    vec![ContentBlock::Text {
                        text: "approval_int".into(),
                    }],
                )
                .await
                .unwrap();
            let pre = collect_until(&mut rx, Duration::from_secs(10), |e| {
                matches!(e, TaskEvent::PermissionRequested { .. })
            })
            .await;
            let req_id = pre
                .iter()
                .find_map(|m| match &m.event {
                    TaskEvent::PermissionRequested { request_id, .. } => Some(request_id.clone()),
                    _ => None,
                })
                .unwrap();
            assert!(session.steering_turn().is_none());
            assert!(session.steer("perm-turn", "只改前端").await.is_err());
            session.respond_permission(&req_id, "deny").await.unwrap();
            let _ = collect_until(&mut rx, Duration::from_secs(10), |e| {
                matches!(e, TaskEvent::TurnCompleted { .. })
            })
            .await;
        }
        session.shutdown().await.unwrap();
        provider.shutdown_pool().await;
    }
}

#[tokio::test]
async fn cancel_stops_streaming_turn_with_cancelled_stop_reason() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("fake-cancel", vec![]));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(dir.path(), "task-cancel", None, None),
            EventSink::new("task-cancel".into(), tx),
        )
        .await
        .unwrap();

    session
        .prompt(
            "turn-cancel".into(),
            vec![ContentBlock::Text {
                text: "cancel_stream".into(),
            }],
        )
        .await
        .unwrap();

    // Wait for the first message chunk, then cancel.
    let _ = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::MessageDelta { .. })
    })
    .await;

    session.cancel().await.unwrap();

    let tail = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(tail.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            usage: Some(_),
            ..
        }
    )));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn resume_prefers_session_resume_and_falls_back_to_session_load_without_replaying_history() {
    let dir = tempfile::tempdir().unwrap();

    // Case 1: agent supports session/resume -> re-applies configured model & mode.
    let provider_resume = AcpProvider::new(FakeFlavor::new("fake-resume", vec![]));
    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let resumed = provider_resume
        .resume(
            make_spec(
                dir.path(),
                "task-r1",
                Some("fake-smart"),
                Some("accept-edits"),
            ),
            "persisted-sess-1",
            EventSink::new("task-r1".into(), tx1),
        )
        .await
        .unwrap();
    resumed
        .prompt(
            "turn-r1".into(),
            vec![ContentBlock::Text {
                text: "basic".into(),
            }],
        )
        .await
        .unwrap();
    let msgs1 = collect_until(&mut rx1, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(msgs1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text.contains("model=fake-smart") && text.contains("mode=accept-edits")
    )));
    resumed.shutdown().await.unwrap();
    provider_resume.shutdown_pool().await;

    // Case 2: agent does NOT support session/resume (`--no-resume`) -> falls back to session/load,
    // suppresses replayed history chunks (`OLD_HISTORY_*`), and re-applies model & mode.
    let provider_load = AcpProvider::new(FakeFlavor::new("fake-load", vec!["--no-resume".into()]));
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let loaded = provider_load
        .resume(
            make_spec(
                dir.path(),
                "task-r2",
                Some("fake-smart"),
                Some("accept-edits"),
            ),
            "persisted-sess-2",
            EventSink::new("task-r2".into(), tx2),
        )
        .await
        .unwrap();
    loaded
        .prompt(
            "turn-r2".into(),
            vec![ContentBlock::Text {
                text: "basic".into(),
            }],
        )
        .await
        .unwrap();
    let msgs2 = collect_until(&mut rx2, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        !msgs2.iter().any(|m| matches!(
            &m.event,
            TaskEvent::MessageDelta { text, .. } if text.contains("OLD_HISTORY_")
        )),
        "session/load history replay must be suppressed"
    );
    assert!(msgs2.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text.contains("model=fake-smart") && text.contains("mode=accept-edits")
    )));
    loaded.shutdown().await.unwrap();
    provider_load.shutdown_pool().await;
}

#[tokio::test]
async fn process_crash_emits_recoverable_error_event() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("fake-crash", vec![]));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(dir.path(), "task-crash", None, None),
            EventSink::new("task-crash".into(), tx),
        )
        .await
        .unwrap();

    session
        .prompt(
            "turn-crash".into(),
            vec![ContentBlock::Text {
                text: "crash_now".into(),
            }],
        )
        .await
        .unwrap();

    let msgs = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::Error { .. })
    })
    .await;
    assert!(msgs.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Error {
            recoverable: true,
            ..
        }
    )));

    provider.shutdown_pool().await;
}

#[tokio::test]
async fn cancel_while_permission_pending_replies_cancelled_and_finishes_turn() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("fake-perm-cancel", vec![]));

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(dir.path(), "task-perm-cancel", None, None),
            EventSink::new("task-perm-cancel".into(), tx),
        )
        .await
        .unwrap();

    session
        .prompt(
            "turn-pc".into(),
            vec![ContentBlock::Text {
                text: "approval_str".into(),
            }],
        )
        .await
        .unwrap();

    let _ = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::PermissionRequested { .. })
    })
    .await;

    // Cancel without responding to the permission request; client MUST reply `cancelled`.
    session.cancel().await.unwrap();

    let tail = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(tail.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            ..
        }
    )));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn control_request_timeout_returns_internal_error() {
    let dir = tempfile::tempdir().unwrap();
    let pool = braid_acp::AcpProcessPool::new(AcpPoolConfig {
        process_mode: ProcessMode::Shared,
        idle_timeout: Duration::from_secs(5),
        request_timeout: Duration::from_millis(250),
        shutdown_grace: Duration::from_secs(2),
        process_log_dir: Some(dir.path().join("proc-timeout")),
    });

    let launch = AcpLaunch {
        program: PathBuf::from(env!("CARGO_BIN_EXE_fake_agent")),
        args: vec![],
        env: vec![],
    };
    let lease = pool
        .acquire(
            "fake-timeout",
            &launch,
            &[],
            "task-timeout",
            dir.path(),
            &dir.path().join("task-timeout.jsonl"),
        )
        .await
        .unwrap();

    let err = lease
        .connection()
        .request("test/hang", serde_json::json!({}))
        .await
        .expect_err("hanging RPC must time out");
    assert_eq!(err.code, braid_core::error::BraidError::INTERNAL);
    assert!(err.message.contains("timed out"), "unexpected error: {err}");

    lease.release();
    pool.shutdown_all().await;
}

#[tokio::test]
async fn pending_question_32602_media_rejection_keeps_live_acp_session_intact() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("fake-q32602", vec![]));
    let (tx, mut rx) = mpsc::unbounded_channel();

    let session = provider
        .start(
            make_spec(dir.path(), "task-q32602", None, None),
            EventSink::new("task-q32602".into(), tx),
        )
        .await
        .unwrap();
    let sid = session.provider_session_id().to_string();

    // Trigger JSON-RPC -32602 media rejection for pending question.
    session
        .prompt(
            "turn-img".into(),
            vec![
                ContentBlock::Text {
                    text: "reject_media_question".into(),
                },
                ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "iVBORw0KGgo=".into(),
                },
            ],
        )
        .await
        .unwrap();

    let first_turn = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;

    assert!(
        !first_turn
            .iter()
            .any(|m| matches!(m.event, TaskEvent::Error { .. })),
        "recoverable -32602 pending question rejection must not emit fatal Error"
    );
    assert!(first_turn.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: braid_protocol::NoticeLevel::Warning,
            message
        } if message.contains("待回答问卷")
    )));
    assert!(first_turn.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));

    // Follow up immediately on the SAME live ACP session with plain text.
    session
        .prompt(
            "turn-text".into(),
            vec![ContentBlock::Text {
                text: "parallel:recovered".into(),
            }],
        )
        .await
        .unwrap();

    let second_turn = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert_eq!(session.provider_session_id(), sid);
    assert!(second_turn.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text.contains("recovered")
    )));
    assert!(second_turn.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}

#[tokio::test]
async fn elicitation_create_roundtrip_custom_dismiss_url_decline_and_cancel_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(FakeFlavor::new("fake-elicit", vec![]));
    let (tx, mut rx) = mpsc::unbounded_channel();

    let session = provider
        .start(
            make_spec(dir.path(), "task-elicit", None, None),
            EventSink::new("task-elicit".into(), tx),
        )
        .await
        .unwrap();

    // Unknown question request ID must return NOT_FOUND.
    let missing_err = session
        .respond_question("nonexistent-req", vec![], false)
        .await
        .expect_err("unknown elicitation request must return NOT_FOUND");
    assert_eq!(missing_err.code, braid_core::error::BraidError::NOT_FOUND);

    // 1. Form elicitation: accept with custom "Other" text + multi-select + integer + boolean.
    session
        .prompt(
            "turn-elicit-accept".into(),
            vec![ContentBlock::Text {
                text: "elicitation_form".into(),
            }],
        )
        .await
        .unwrap();

    let pre = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::QuestionRequested { .. })
    })
    .await;
    let (req_id, questions) = pre
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::QuestionRequested {
                request_id,
                item_id,
                title,
                mode,
                questions,
            } => {
                assert_eq!(item_id.as_deref(), Some("tc_elicit_1"));
                assert_eq!(title.as_deref(), Some("请确认发布配置"));
                assert_eq!(*mode, QuestionReplyMode::BlockingRpc);
                Some((request_id.clone(), questions.clone()))
            }
            _ => None,
        })
        .expect("QuestionRequested");

    // 6 raw properties minus 2 companion *_custom = 4 merged questions.
    assert_eq!(questions.len(), 4);
    let env_q = questions.iter().find(|q| q.id == "env").unwrap();
    assert!(env_q.allow_other && !env_q.multi_select);
    let checks_q = questions.iter().find(|q| q.id == "checks").unwrap();
    assert!(checks_q.allow_other && checks_q.multi_select);

    session
        .respond_question(
            &req_id,
            vec![
                QuestionAnswer {
                    question_id: "env".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("canary-cn".into()),
                },
                QuestionAnswer {
                    question_id: "checks".into(),
                    selected_option_ids: vec!["lint".into(), "test".into()],
                    selected_labels: vec![],
                    custom_text: Some("perf".into()),
                },
                QuestionAnswer {
                    question_id: "retries".into(),
                    selected_option_ids: vec![],
                    selected_labels: vec![],
                    custom_text: Some("3".into()),
                },
                QuestionAnswer {
                    question_id: "dry_run".into(),
                    selected_option_ids: vec!["false".into()],
                    selected_labels: vec!["否".into()],
                    custom_text: None,
                },
            ],
            false,
        )
        .await
        .unwrap();

    let post = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    let payload_text = post
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => text.strip_prefix("ELICIT_RESULT="),
            _ => None,
        })
        .expect("ELICIT_RESULT message");
    let parsed: Value = serde_json::from_str(payload_text).unwrap();
    assert_eq!(parsed["action"], "accept");
    assert!(parsed["content"].get("env").is_none());
    assert_eq!(parsed["content"]["env_custom"], "canary-cn");
    assert_eq!(
        parsed["content"]["checks"],
        serde_json::json!(["lint", "test"])
    );
    assert_eq!(parsed["content"]["checks_custom"], "perf");
    assert_eq!(parsed["content"]["retries"], 3);
    assert_eq!(parsed["content"]["dry_run"], false);

    // 2. Form elicitation dismissed -> replies `{ "action": "cancel" }` and keeps session alive.
    session
        .prompt(
            "turn-elicit-dismiss".into(),
            vec![ContentBlock::Text {
                text: "elicitation_form".into(),
            }],
        )
        .await
        .unwrap();
    let pre_dismiss = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::QuestionRequested { .. })
    })
    .await;
    let req_dismiss = pre_dismiss
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::QuestionRequested { request_id, .. } => Some(request_id.clone()),
            _ => None,
        })
        .unwrap();
    session
        .respond_question(&req_dismiss, vec![], true)
        .await
        .unwrap();
    let post_dismiss = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(post_dismiss.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == r#"ELICIT_RESULT={"action":"cancel"}"#
    )));

    // 3. `mode: "url"` elicitation immediately returns `{ "action": "decline" }` without prompting UI.
    session
        .prompt(
            "turn-elicit-url".into(),
            vec![ContentBlock::Text {
                text: "elicitation_url".into(),
            }],
        )
        .await
        .unwrap();
    let url_turn = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        !url_turn
            .iter()
            .any(|m| matches!(m.event, TaskEvent::QuestionRequested { .. })),
        "mode=url elicitation must decline immediately without emitting QuestionRequested"
    );
    assert!(url_turn.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == r#"URL_ELICIT_RESULT={"action":"decline"}"#
    )));

    // 4. Cancel while elicitation is pending automatically replies `{ "action": "cancel" }` to avoid deadlock.
    session
        .prompt(
            "turn-elicit-cancel".into(),
            vec![ContentBlock::Text {
                text: "elicitation_form".into(),
            }],
        )
        .await
        .unwrap();
    let _ = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::QuestionRequested { .. })
    })
    .await;
    session.cancel().await.unwrap();
    let cancel_turn = collect_until(&mut rx, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(cancel_turn.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            ..
        }
    )));

    session.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}
