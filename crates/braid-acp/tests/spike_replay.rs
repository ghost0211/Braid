//! Replay tests for all 6 real SP-01 `agy` 1.5.24 JSONL captures in `fixtures/raw/spike-agy-*.jsonl`.
//!
//! Verifies zero deserialization failures across every recorded JSON-RPC frame
//! (`initialize`, `session/new`, `session/update`, `session/request_permission`,
//! `session/prompt`, `session/list`) and asserts exact semantic mapping outputs.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use braid_acp::{
    AcpMapper, InitializeResult, JsonRpcId, PromptResult, RequestPermissionParams,
    SessionListResult, SessionSetupResult, SessionUpdateNotification, build_session_started_event,
    map_permission_request, map_prompt_result,
};
use braid_protocol::{
    FileChangeKind, PermissionKind, PlanEntry, PlanStatus, StopReason, TaskEvent, TokenUsage,
    ToolKind, ToolOutput, ToolStatus,
};
use serde_json::Value;

struct ReplaySummary {
    init: InitializeResult,
    setup: SessionSetupResult,
    events: Vec<TaskEvent>,
    permission_wire_ids: Vec<JsonRpcId>,
    session_lists: Vec<SessionListResult>,
    total_lines: usize,
}

fn fixture_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
        .join("raw")
        .join(name)
}

type ExtraMapper<'a> = &'a dyn Fn(&Value) -> Vec<TaskEvent>;

fn replay_fixture(name: &str, extra_mapper: Option<ExtraMapper<'_>>) -> ReplaySummary {
    let raw = fs::read_to_string(fixture_path(name)).expect("read spike fixture");
    let mut outbound_methods: HashMap<i64, String> = HashMap::new();
    let mut cwd = PathBuf::from(".");
    let mut init_result: Option<InitializeResult> = None;
    let mut setup_result: Option<SessionSetupResult> = None;
    let mut mapper: Option<AcpMapper> = None;
    let mut events = Vec::new();
    let mut permission_wire_ids = Vec::new();
    let mut session_lists = Vec::new();
    let mut turn_counter = 0usize;
    let mut total_lines = 0usize;

    for (line_idx, line) in raw.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        total_lines += 1;
        let record: Value = serde_json::from_str(line)
            .unwrap_or_else(|e| panic!("{name}:{}: invalid JSON line: {e}", line_idx + 1));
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

        // Inbound message from agy.
        let has_id = msg.get("id").is_some_and(|v| !v.is_null());
        let method = msg.get("method").and_then(Value::as_str);

        if has_id && method.is_none() {
            let id = msg["id"].as_i64().expect("response id");
            let req_method = outbound_methods.get(&id).map(String::as_str).unwrap_or("");
            let result = &msg["result"];
            match req_method {
                "initialize" => {
                    let parsed: InitializeResult = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{name}: initialize parse failed: {e}"));
                    init_result = Some(parsed);
                }
                "session/new" => {
                    let parsed: SessionSetupResult = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{name}: session/new parse failed: {e}"));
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
                        .unwrap_or_else(|e| panic!("{name}: session/prompt parse failed: {e}"));
                    if let Some(m) = mapper.as_mut() {
                        events.extend(m.finish_turn());
                    }
                    events.push(map_prompt_result(
                        format!("turn-{turn_counter}"),
                        &parsed,
                        100,
                    ));
                }
                "session/list" => {
                    let parsed: SessionListResult = serde_json::from_value(result.clone())
                        .unwrap_or_else(|e| panic!("{name}: session/list parse failed: {e}"));
                    session_lists.push(parsed);
                }
                _ => {}
            }
        } else if has_id && let Some(method_str) = method {
            let wire_id: JsonRpcId = serde_json::from_value(msg["id"].clone())
                .unwrap_or_else(|e| panic!("{name}: inbound request id parse failed: {e}"));
            if method_str == "session/request_permission" {
                permission_wire_ids.push(wire_id.clone());
                let params: RequestPermissionParams = serde_json::from_value(msg["params"].clone())
                    .unwrap_or_else(|e| {
                        panic!("{name}: session/request_permission parse failed: {e}")
                    });
                events.push(map_permission_request(wire_id.to_string(), &params));
            }
        } else if let Some("session/update") = method {
            let notif: SessionUpdateNotification = serde_json::from_value(msg["params"].clone())
                .unwrap_or_else(|e| panic!("{name}: session/update envelope parse failed: {e}"));
            let m = mapper
                .as_mut()
                .expect("mapper initialized after session/new");
            let mapped = m.map_update_value(&notif.update).unwrap_or_else(|e| {
                panic!("{name}:{}: session/update parse failed: {e}", line_idx + 1)
            });
            events.extend(mapped);
            if let Some(extra) = extra_mapper {
                events.extend(extra(&notif.update));
            }
        }
    }

    ReplaySummary {
        init: init_result.expect("initialize response present"),
        setup: setup_result.expect("session/new response present"),
        events,
        permission_wire_ids,
        session_lists,
        total_lines,
    }
}

#[test]
fn replays_spike_01_qa_cleanly() {
    let summary = replay_fixture("spike-agy-01-qa.jsonl", None);
    assert_eq!(summary.total_lines, 19);
    assert!(summary.init.agent_capabilities.supports_load_session());
    assert!(summary.init.agent_capabilities.supports_resume_session());
    assert!(summary.init.agent_capabilities.supports_close_session());
    assert_eq!(summary.setup.config_options.len(), 3);

    // available_commands_update appears twice identically -> deduplicated to 1 CommandsAvailable.
    let cmd_events = summary
        .events
        .iter()
        .filter(|e| matches!(e, TaskEvent::CommandsAvailable { .. }))
        .count();
    assert_eq!(cmd_events, 1);

    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::TitleSuggested { title } if title == "Step-By-Step Math Calculation"
    )));
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::ModelChanged { model } if model == "gemini-4-hydrogen"
    )));

    let full_text: String = summary
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(full_text.contains("410"), "unexpected message: {full_text}");

    let completed = summary
        .events
        .iter()
        .find_map(|e| match e {
            TaskEvent::TurnCompleted {
                stop_reason, usage, ..
            } => Some((stop_reason, usage)),
            _ => None,
        })
        .expect("TurnCompleted");
    assert_eq!(*completed.0, StopReason::EndTurn);
    assert_eq!(
        *completed.1,
        Some(TokenUsage {
            input: 13674,
            output: 338,
            cached: Some(0),
            reasoning: Some(249),
        })
    );
}

#[test]
fn replays_spike_02_file_edit_with_normalized_paths_and_diffs() {
    let summary = replay_fixture("spike-agy-02-file-edit.jsonl", None);
    assert_eq!(summary.total_lines, 39);

    // Ensure no ToolCallStarted/ToolCallUpdated location still has a leading `/C:/` slash.
    for ev in &summary.events {
        match ev {
            TaskEvent::ToolCallStarted { locations, .. } => {
                for loc in locations {
                    assert!(
                        !loc.path.starts_with("/C:"),
                        "unnormalized location path: {}",
                        loc.path
                    );
                }
            }
            TaskEvent::ToolCallUpdated {
                locations: Some(locations),
                ..
            } => {
                for loc in locations {
                    assert!(
                        !loc.path.starts_with("/C:"),
                        "unnormalized updated location path: {}",
                        loc.path
                    );
                }
            }
            _ => {}
        }
    }

    let file_changes: Vec<_> = summary
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::FileChanged {
                path,
                change,
                unified_diff,
                ..
            } => Some((path.as_str(), change, unified_diff.as_deref())),
            _ => None,
        })
        .collect();
    assert_eq!(file_changes.len(), 2);
    assert_eq!(file_changes[0].0, "src/calc.js");
    assert_eq!(*file_changes[0].1, FileChangeKind::Modified);
    assert!(
        file_changes[0]
            .2
            .unwrap()
            .contains("+export function subtract(a, b)")
    );
    assert_eq!(file_changes[1].0, "notes.txt");
    assert!(file_changes[1].2.unwrap().contains("+status=done"));

    // current_mode_update + config_option_update with accept-edits should emit ModeChanged once.
    let mode_changes: Vec<_> = summary
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::ModeChanged { mode } => Some(mode.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(mode_changes, vec!["accept-edits"]);
}

#[test]
fn replays_spike_03_approval_string_ids_and_status_transitions() {
    let summary = replay_fixture("spike-agy-03-approval.jsonl", None);
    assert_eq!(summary.total_lines, 40);
    assert_eq!(
        summary.permission_wire_ids,
        vec![JsonRpcId::Str("1".into()), JsonRpcId::Str("2".into())]
    );

    let perms: Vec<_> = summary
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::PermissionRequested { options, .. } => Some(options),
            _ => None,
        })
        .collect();
    assert_eq!(perms.len(), 2);
    assert_eq!(perms[0][0].kind, PermissionKind::AllowOnce);
    assert_eq!(perms[0][1].kind, PermissionKind::RejectOnce);

    // Check tool status lifecycle for the allowed command: InProgress -> Pending -> InProgress -> Completed.
    let allow_statuses: Vec<_> = summary
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::ToolCallUpdated {
                item_id, status, ..
            } if item_id == "call_13507492732914501234" => Some(status.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        allow_statuses,
        vec![
            ToolStatus::InProgress,
            ToolStatus::Pending,
            ToolStatus::InProgress,
            ToolStatus::Completed,
        ]
    );

    // Check Terminal output with exit_code=0 on allowed command.
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            item_id,
            output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
            ..
        } if item_id == "call_13507492732914501234" && output.contains("SPIKE_ALLOW_OK")
    )));

    // Check denied command ends in Failed.
    let deny_statuses: Vec<_> = summary
        .events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::ToolCallUpdated {
                item_id, status, ..
            } if item_id == "call_14063312968799840951" => Some(status.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        deny_statuses,
        vec![
            ToolStatus::InProgress,
            ToolStatus::Pending,
            ToolStatus::InProgress,
            ToolStatus::Failed,
        ]
    );
}

#[test]
fn replays_spike_04_cancel_cleanly() {
    let summary = replay_fixture("spike-agy-04-cancel.jsonl", None);
    assert_eq!(summary.total_lines, 17);
    assert!(
        summary
            .events
            .iter()
            .any(|e| matches!(e, TaskEvent::ReasoningDelta { .. }))
    );
    assert!(
        summary
            .events
            .iter()
            .any(|e| matches!(e, TaskEvent::ReasoningDone { .. }))
    );
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            usage: Some(_),
            ..
        }
    )));
}

#[test]
fn replays_spike_05_plan_filters_external_artifact_and_supports_extra_mapping() {
    let agy_extra = |raw: &Value| -> Vec<TaskEvent> {
        if raw.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call")
            && raw.get("name").and_then(Value::as_str) == Some("update_steps")
            && let Some(steps) = raw.pointer("/rawInput/steps").and_then(Value::as_array)
        {
            let entries = steps
                .iter()
                .filter_map(|s| {
                    let content = s.get("title")?.as_str()?.to_string();
                    let status = match s.get("status").and_then(Value::as_str) {
                        Some("in_progress") => PlanStatus::InProgress,
                        Some("completed") => PlanStatus::Completed,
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
    };

    let summary = replay_fixture("spike-agy-05-plan.jsonl", Some(&agy_extra));
    assert_eq!(summary.total_lines, 40);

    // Artifact write under `.gemini/antigravity-cli/brain/...` MUST be filtered out of FileChanged.
    let file_changes: Vec<_> = summary
        .events
        .iter()
        .filter(|e| matches!(e, TaskEvent::FileChanged { .. }))
        .collect();
    assert!(
        file_changes.is_empty(),
        "external artifact write should not produce FileChanged: {file_changes:?}"
    );

    // Flavor extra_mapping translated agy's `update_steps` into PlanUpdated.
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::PlanUpdated { entries } if entries.len() == 3 && entries[0].content == "Add multiply to calc.js"
    )));
}

#[test]
fn replays_spike_06_windows_cjk_paths_and_utf8_output() {
    let summary = replay_fixture("spike-agy-06-windows-cjk.jsonl", None);
    assert_eq!(summary.total_lines, 38);

    // FileChanged path should be workspace-relative CJK filename with spaces.
    let fc = summary
        .events
        .iter()
        .find_map(|e| match e {
            TaskEvent::FileChanged {
                path,
                unified_diff,
                change,
                ..
            } => Some((path, change, unified_diff)),
            _ => None,
        })
        .expect("FileChanged for 说明 文档.txt");
    assert_eq!(fc.0, "说明 文档.txt");
    assert_eq!(*fc.1, FileChangeKind::Modified);
    let diff = fc.2.as_deref().unwrap();
    assert!(diff.contains("-状态=草稿"));
    assert!(diff.contains("+状态=已完成"));

    // Command output preserves CJK + emoji.
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
            ..
        } if output.contains("中文输出验证_OK_🚀")
    )));

    // session/list percent-encoded cwd normalizes cleanly to local Windows path.
    assert_eq!(summary.session_lists.len(), 1);
    let normalized = summary.session_lists[0].sessions[0].normalized_cwd();
    assert_eq!(
        normalized,
        r"C:\Users\chentao\AppData\Local\Temp\braid-spike-win-KiSr1p\braid 测试 空间\项目 一 alpha"
    );

    // Sanity check ToolCallStarted kind mapping on read_file & run_command.
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallStarted {
            kind: ToolKind::Read,
            ..
        }
    )));
    assert!(summary.events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallStarted {
            kind: ToolKind::Execute,
            ..
        }
    )));
}
