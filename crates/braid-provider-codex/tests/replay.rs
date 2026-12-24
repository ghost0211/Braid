//! Offline replay and contract verification tests for `braid-provider-codex`.
//!
//! Runs with zero network access and without requiring a local `codex` binary,
//! suitable for CI execution.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, FileChangeKind, PermissionKind, ProviderStatus, StopReason,
    TaskEvent, ToolKind, ToolOutput, ToolStatus,
};
use braid_provider_codex::mapper::CodexMapper;
use braid_provider_codex::types::{
    InitializeResponse, RequestId, ThreadSetupResponse, TurnLifecycleNotification,
};
use braid_provider_codex::{CodexConfig, codex_provider_with_config};
use braid_provider_mock::MockProvider;
use braid_provider_mock::fixture::{FixtureStep, parse_fixture_line};
use serde_json::Value;
use tokio::sync::mpsc;

fn fixtures_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
}

struct ReplayOutput {
    init: InitializeResponse,
    setup: ThreadSetupResponse,
    events: Vec<TaskEvent>,
    approval_wire_ids: Vec<RequestId>,
    total_lines: usize,
}

fn replay_raw_codex_fixture(filename: &str) -> ReplayOutput {
    let raw = fs::read_to_string(fixtures_root().join("raw").join(filename))
        .unwrap_or_else(|e| panic!("read raw fixture {filename}: {e}"));

    let mut outbound_methods: HashMap<i64, String> = HashMap::new();
    let mut cwd = PathBuf::from(".");
    let mut init_resp: Option<InitializeResponse> = None;
    let mut setup_resp: Option<ThreadSetupResponse> = None;
    let mut mapper: Option<CodexMapper> = None;
    let mut events = Vec::new();
    let mut approval_wire_ids = Vec::new();
    let mut turn_counter = 0usize;
    let mut total_lines = 0usize;

    for (line_idx, line) in raw.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        total_lines += 1;
        let record: Value = serde_json::from_str(line)
            .unwrap_or_else(|e| panic!("{filename}:{}: invalid JSON: {e}", line_idx + 1));
        let dir = record["dir"].as_str().expect("dir field");
        let msg = &record["msg"];

        if dir == "out" {
            if let (Some(id), Some(method)) = (msg["id"].as_i64(), msg["method"].as_str()) {
                outbound_methods.insert(id, method.to_string());
                if method == "thread/start"
                    && let Some(raw_cwd) = msg.pointer("/params/cwd").and_then(Value::as_str)
                {
                    cwd = PathBuf::from(raw_cwd);
                }
                if method == "turn/start" {
                    turn_counter += 1;
                    if let Some(m) = mapper.as_mut() {
                        m.begin_turn();
                    }
                }
            }
            continue;
        }

        let has_id = msg.get("id").is_some_and(|v| !v.is_null());
        let method = msg.get("method").and_then(Value::as_str);

        if has_id && method.is_none() {
            let id = msg["id"].as_i64().expect("response id");
            let req_method = outbound_methods.get(&id).map(String::as_str).unwrap_or("");
            let result = &msg["result"];
            match req_method {
                "initialize" => {
                    let parsed: InitializeResponse = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{filename}: initialize parse failed: {e}"));
                    init_resp = Some(parsed);
                }
                "thread/start" => {
                    let parsed: ThreadSetupResponse = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{filename}: thread/start parse failed: {e}"));
                    mapper = Some(CodexMapper::new(&cwd));
                    setup_resp = Some(parsed);
                }
                _ => {}
            }
        } else if has_id && let Some(method_str) = method {
            let wire_id: RequestId = serde_json::from_value(msg["id"].clone())
                .unwrap_or_else(|e| panic!("{filename}: inbound request id parse failed: {e}"));
            let m = mapper
                .as_mut()
                .expect("mapper initialized after thread/start");
            if let Some((_req_id, perm_evs, _meta)) =
                m.map_approval_request(wire_id.clone(), method_str, &msg["params"])
            {
                approval_wire_ids.push(wire_id);
                events.extend(perm_evs);
            }
        } else if let Some(method_str) = method {
            let Some(m) = mapper.as_mut() else {
                continue;
            };
            let params = &msg["params"];
            if method_str == "turn/completed" {
                let parsed: TurnLifecycleNotification = serde_json::from_value(params.clone())
                    .unwrap_or_else(|e| panic!("{filename}: turn/completed parse failed: {e}"));
                events.extend(m.map_turn_completed(format!("turn-{turn_counter}"), &parsed, 100));
            } else {
                events.extend(m.map_notification(method_str, params));
            }
        }
    }

    ReplayOutput {
        init: init_resp.expect("initialize response present"),
        setup: setup_resp.expect("thread/start response present"),
        events,
        approval_wire_ids,
        total_lines,
    }
}

#[test]
fn replays_recorded_codex_qa_fixture() {
    let out = replay_raw_codex_fixture("codex-qa.jsonl");
    assert!(out.total_lines >= 20);
    assert!(
        out.init.user_agent.contains("0.173.0"),
        "expected codex 0.173.0 userAgent, got: {}",
        out.init.user_agent
    );
    assert!(!out.setup.thread.id.is_empty());

    let text: String = out
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(text.contains("100"), "expected 100 in Q&A reply: {text}");
    assert!(
        out.events
            .iter()
            .any(|e| matches!(e, TaskEvent::MessageDone { .. }))
    );
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ContextUpdated {
            used_tokens: 12866,
            context_window: 475000,
            last_usage: Some(u),
            ..
        } if u.input == 12861 && u.output == 5
    )));
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            usage: Some(u),
            ..
        } if u.input > 0 && u.output > 0
    )));
}

#[test]
fn replays_recorded_codex_file_edit_fixture() {
    let out = replay_raw_codex_fixture("codex-file-edit.jsonl");
    assert!(out.total_lines >= 40);

    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallStarted {
            kind: ToolKind::Edit,
            ..
        }
    )));

    let file_change = out
        .events
        .iter()
        .find_map(|e| match e {
            TaskEvent::FileChanged {
                path,
                change,
                unified_diff,
                ..
            } => Some((path.as_str(), change, unified_diff.as_deref())),
            _ => None,
        })
        .expect("FileChanged event present");
    assert_eq!(file_change.0, "src/math.js");
    assert_eq!(*file_change.1, FileChangeKind::Modified);
    let diff = file_change.2.expect("unified_diff present");
    assert!(
        diff.contains("+export function multiply(a, b)"),
        "unexpected diff: {diff}"
    );
}

#[test]
fn replays_recorded_codex_approval_fixture() {
    let out = replay_raw_codex_fixture("codex-approval.jsonl");
    assert!(out.total_lines >= 30);

    // Codex app-server emits 0-indexed integer server request IDs.
    assert_eq!(out.approval_wire_ids, vec![RequestId::Int(0)]);

    let perm = out
        .events
        .iter()
        .find_map(|e| match e {
            TaskEvent::PermissionRequested { options, .. } => Some(options),
            _ => None,
        })
        .expect("PermissionRequested present");
    assert_eq!(perm.len(), 4);
    assert_eq!(perm[0].kind, PermissionKind::AllowOnce);
    assert_eq!(perm[1].kind, PermissionKind::AllowAlways);
    assert_eq!(perm[2].kind, PermissionKind::RejectOnce);
    assert_eq!(perm[3].kind, PermissionKind::RejectAlways);

    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Completed,
            output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
            ..
        } if output.contains("CODEX_APPROVAL_OK")
    )));
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));
}

#[tokio::test]
async fn recorded_codex_session_fixtures_are_strictly_valid_and_replayable_via_mock_provider() {
    let sessions_dir = fixtures_root().join("sessions");
    for scenario in ["codex-qa", "codex-file-edit", "codex-approval"] {
        let path = sessions_dir.join(format!("{scenario}.jsonl"));
        let raw = fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("read session fixture {}: {e}", path.display()));
        let mut step_count = 0usize;
        for (idx, line) in raw.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            step_count += 1;
            let step = parse_fixture_line(trimmed)
                .unwrap_or_else(|err| panic!("{}:{} parse failed: {err}", path.display(), idx + 1));
            if let FixtureStep::Event { event, .. } = step {
                let wire: Value = serde_json::from_str(trimmed).unwrap();
                assert_eq!(
                    serde_json::to_value(&event).unwrap(),
                    wire["event"],
                    "round-trip mismatch at {}:{}",
                    path.display(),
                    idx + 1
                );
            }
        }
        assert!(step_count > 0, "fixture {scenario} should not be empty");
    }

    // End-to-end replay of `/mock codex-approval` through MockProvider.
    let mock = MockProvider::new().with_speed(1000.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "replay-mock-codex-approval".into(),
        cwd: PathBuf::from("."),
        additional_dirs: Vec::new(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: PathBuf::from("raw.jsonl"),
    };
    let session = mock
        .start(
            spec,
            EventSink::new("replay-mock-codex-approval".into(), tx),
        )
        .await
        .unwrap();

    session
        .prompt(
            "t1".into(),
            vec![ContentBlock::Text {
                text: "/mock codex-approval".into(),
            }],
        )
        .await
        .unwrap();

    let mut saw_permission = false;
    let mut saw_completed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("mock replay timeout")
            .expect("channel open");
        match msg.event {
            TaskEvent::PermissionRequested {
                request_id,
                options,
                ..
            } => {
                saw_permission = true;
                session
                    .respond_permission(&request_id, &options[0].id)
                    .await
                    .unwrap();
            }
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            } => {
                saw_completed = true;
                break;
            }
            _ => {}
        }
    }
    assert!(
        saw_permission,
        "mock replay should trigger permission pause"
    );
    assert!(
        saw_completed,
        "mock replay should complete after permission"
    );
    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn provider_probe_with_nonexistent_executable_returns_not_installed() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing-codex-binary.exe");
    let provider = codex_provider_with_config(
        CodexConfig::new().with_executable(&missing),
        Default::default(),
    );

    let info = provider.probe().await;
    assert_eq!(info.status, ProviderStatus::NotInstalled);
    assert!(info.executable.is_none());
    assert!(info.version.is_none());
    let detail = info
        .status_detail
        .as_deref()
        .expect("install guidance present");
    assert!(detail.contains("codex"));
    assert!(detail.contains("安装"));
}
