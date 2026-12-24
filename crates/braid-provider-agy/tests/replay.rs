//! Offline replay and contract verification tests for `braid-provider-agy`.
//!
//! Runs with zero network access and without requiring a local `agy` binary,
//! suitable for CI execution.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_acp::{
    AcpFlavor, AcpMapper, InitializeResult, JsonRpcId, PromptResult, RequestPermissionParams,
    SessionSetupResult, SessionUpdateNotification, build_session_started_event,
    map_permission_request, map_prompt_result,
};
use braid_core::provider::{EventSink, Provider, SessionSpec};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, FileChangeKind, PermissionKind, PlanStatus, ProviderStatus,
    StopReason, TaskEvent, ToolKind, ToolOutput, ToolStatus,
};
use braid_provider_agy::{AgyConfig, AgyFlavor, agy_provider_with_config};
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
    init: InitializeResult,
    setup: SessionSetupResult,
    events: Vec<TaskEvent>,
    permission_wire_ids: Vec<JsonRpcId>,
    total_lines: usize,
}

fn replay_raw_with_agy_flavor(filename: &str) -> ReplayOutput {
    let flavor = AgyFlavor::new();
    let raw = fs::read_to_string(fixtures_root().join("raw").join(filename))
        .unwrap_or_else(|e| panic!("read raw fixture {filename}: {e}"));

    let mut outbound_methods: HashMap<i64, String> = HashMap::new();
    let mut cwd = PathBuf::from(".");
    let mut init_result: Option<InitializeResult> = None;
    let mut setup_result: Option<SessionSetupResult> = None;
    let mut mapper: Option<AcpMapper> = None;
    let mut events = Vec::new();
    let mut permission_wire_ids = Vec::new();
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
                if method == "session/new"
                    && let Some(raw_cwd) = msg.pointer("/params/cwd").and_then(Value::as_str)
                {
                    cwd = PathBuf::from(raw_cwd);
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
                    let parsed: InitializeResult = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{filename}: initialize parse failed: {e}"));
                    init_result = Some(parsed);
                }
                "session/new" => {
                    let parsed: SessionSetupResult = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{filename}: session/new parse failed: {e}"));
                    let mut m = AcpMapper::new(&cwd);
                    m.seed_from_session_setup(&parsed);
                    let sid = parsed.session_id.clone().expect("sessionId");
                    events.push(build_session_started_event(sid, &parsed, None, None, None));
                    mapper = Some(m);
                    setup_result = Some(parsed);
                }
                "session/prompt" => {
                    turn_counter += 1;
                    let parsed: PromptResult = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{filename}: session/prompt parse failed: {e}"));
                    if let Some(m) = mapper.as_mut() {
                        events.extend(m.finish_turn());
                    }
                    events.push(map_prompt_result(
                        format!("turn-{turn_counter}"),
                        &parsed,
                        100,
                    ));
                }
                _ => {}
            }
        } else if has_id && let Some(method_str) = method {
            let wire_id: JsonRpcId = serde_json::from_value(msg["id"].clone())
                .unwrap_or_else(|e| panic!("{filename}: inbound request id parse failed: {e}"));
            if method_str == "session/request_permission" {
                permission_wire_ids.push(wire_id.clone());
                let params: RequestPermissionParams = serde_json::from_value(msg["params"].clone())
                    .unwrap_or_else(|e| {
                        panic!("{filename}: session/request_permission parse failed: {e}")
                    });
                events.push(map_permission_request(wire_id.to_string(), &params));
            }
        } else if let Some("session/update") = method {
            let notif: SessionUpdateNotification = serde_json::from_value(msg["params"].clone())
                .unwrap_or_else(|e| panic!("{filename}: session/update parse failed: {e}"));
            let m = mapper
                .as_mut()
                .expect("mapper initialized after session/new");
            let mapped = m.map_update_value(&notif.update).unwrap_or_else(|e| {
                panic!(
                    "{filename}:{}: session/update payload parse failed: {e}",
                    line_idx + 1
                )
            });
            events.extend(mapped);
            events.extend(flavor.extra_mapping(&notif.update));
        }
    }

    ReplayOutput {
        init: init_result.expect("initialize response present"),
        setup: setup_result.expect("session/new response present"),
        events,
        permission_wire_ids,
        total_lines,
    }
}

#[test]
fn replays_recorded_agy_qa_fixture() {
    let out = replay_raw_with_agy_flavor("agy-qa.jsonl");
    assert!(out.total_lines >= 20);
    assert_eq!(
        out.init.agent_info.as_ref().map(|i| i.version.as_str()),
        Some("1.5.24")
    );
    assert_eq!(out.setup.config_options.len(), 3);

    // Repeated available_commands_update notifications collapse into 1 CommandsAvailable.
    let cmd_count = out
        .events
        .iter()
        .filter(|e| matches!(e, TaskEvent::CommandsAvailable { .. }))
        .count();
    assert_eq!(cmd_count, 1);

    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ModelChanged { model } if model == "gemini-4-hydrogen"
    )));
    assert!(
        out.events
            .iter()
            .any(|e| matches!(e, TaskEvent::TitleSuggested { title } if !title.is_empty()))
    );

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
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            usage: Some(u),
            ..
        } if u.input > 0 && u.output > 0
    )));
}

#[test]
fn replays_recorded_agy_file_edit_fixture() {
    let out = replay_raw_with_agy_flavor("agy-file-edit.jsonl");
    assert!(out.total_lines >= 25);

    // Mode change (AutoEdit -> accept-edits) deduplicated across current_mode_update & config_option_update.
    let modes: Vec<_> = out
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::ModeChanged { mode } => Some(mode.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(modes, vec!["accept-edits"]);

    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallStarted {
            kind: ToolKind::Read,
            ..
        }
    )));
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallStarted {
            kind: ToolKind::Edit,
            ..
        }
    )));

    // Windows leading `/C:/` locations must be normalized cleanly.
    for ev in &out.events {
        if let TaskEvent::ToolCallUpdated {
            locations: Some(locs),
            ..
        } = ev
        {
            for loc in locs {
                assert!(
                    !loc.path.starts_with("/C:"),
                    "unnormalized Windows path: {}",
                    loc.path
                );
            }
        }
    }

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

    // Context window updates emitted from `usage_update` and total input calibrated (`14504 + 16167`).
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ContextUpdated {
            used_tokens: 10482,
            context_window: 1048576,
            ..
        }
    )));
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            usage: Some(u),
            ..
        } if u.input == 30671 && u.cached == Some(16167) && u.cached.unwrap() <= u.input
    )));
}

#[test]
fn replays_recorded_agy_approval_fixture() {
    let out = replay_raw_with_agy_flavor("agy-approval.jsonl");
    assert!(out.total_lines >= 25);

    // agy sends string JSON-RPC IDs ("1") for inbound permission requests.
    assert_eq!(out.permission_wire_ids, vec![JsonRpcId::Str("1".into())]);

    let perm = out
        .events
        .iter()
        .find_map(|e| match e {
            TaskEvent::PermissionRequested { options, .. } => Some(options),
            _ => None,
        })
        .expect("PermissionRequested present");
    assert_eq!(perm.len(), 2);
    assert_eq!(perm[0].kind, PermissionKind::AllowOnce);
    assert_eq!(perm[1].kind, PermissionKind::RejectOnce);

    // Tool transitions: InProgress -> Pending -> InProgress -> Completed.
    let statuses: Vec<_> = out
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::ToolCallUpdated { status, .. } => Some(status.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        statuses,
        vec![
            ToolStatus::InProgress,
            ToolStatus::Pending,
            ToolStatus::InProgress,
            ToolStatus::Completed,
        ]
    );

    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Completed,
            output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
            ..
        } if output.contains("AGY_APPROVAL_OK")
    )));
    assert!(out.events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            usage: Some(u),
            ..
        } if u.input == 20278 && u.cached == Some(8022) && u.cached.unwrap() <= u.input
    )));
}

#[test]
fn agy_extra_mapping_replays_spike_plan_update_steps_once() {
    let out = replay_raw_with_agy_flavor("spike-agy-05-plan.jsonl");
    let plans: Vec<_> = out
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::PlanUpdated { entries } => Some(entries),
            _ => None,
        })
        .collect();
    assert_eq!(
        plans.len(),
        1,
        "update_steps should emit PlanUpdated once (not duplicated on tool_call_update)"
    );
    assert_eq!(plans[0].len(), 3);
    assert_eq!(plans[0][0].content, "Add multiply to calc.js");
    assert_eq!(plans[0][0].status, PlanStatus::Pending);

    // Artifact writes outside the repo workspace must remain filtered out of FileChanged.
    assert!(
        !out.events
            .iter()
            .any(|e| matches!(e, TaskEvent::FileChanged { .. }))
    );
}

#[tokio::test]
async fn recorded_session_fixtures_are_strictly_valid_and_replayable_via_mock_provider() {
    let sessions_dir = fixtures_root().join("sessions");
    for scenario in ["agy-qa", "agy-file-edit", "agy-approval"] {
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

    // Replay `/mock agy-approval` end-to-end through MockProvider to verify await-permission works.
    let mock = MockProvider::new().with_speed(1000.0);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "replay-mock-approval".into(),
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
        .start(spec, EventSink::new("replay-mock-approval".into(), tx))
        .await
        .unwrap();

    session
        .prompt(
            "t1".into(),
            vec![ContentBlock::Text {
                text: "/mock agy-approval".into(),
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
    let missing = dir.path().join("missing-agy-binary.exe");
    let provider = agy_provider_with_config(
        AgyConfig::new().with_executable(&missing),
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
    assert!(detail.contains("agy"));
    assert!(detail.contains("安装"));
}
