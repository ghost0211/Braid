//! Offline end-to-end integration tests for `braid-provider-pi` using `fake_pi`.
//!
//! Zero dependency on a real `pi` CLI installation. Verifies:
//! - Probe (Ready / NotLoggedIn / NotInstalled) with async startup `extension_ui_request` interleaving
//! - `--no-session` enforced for probe/list_models/list_commands and omitted for real sessions
//! - Multi-provider model IDs containing `/` (`agy-router/codex/gpt-6-luna`) and `thinkingLevelMap`
//! - Full streaming turn (thinking, bash tool partialResult, U+2028 text, images, `@path` FileRef, usage & context stats)
//! - Extension UI dialogs (`confirm`, `select`, and safe auto-cancel for `input`)
//! - Extension `disposition: "handled"` immediate turn completion
//! - `cancel()` (`clear_queue` + `abort` -> `StopReason::Cancelled`)
//! - Session persistence, `--session` resume, native `clone` fork, and `set_mode("read-only")`
//! - Windows 8.3 short-path compatibility & 0 lingering child/grandchild processes after shutdown

use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, NoticeLevel, ProviderStatus, QuestionAnswer,
    QuestionReplyMode, StopReason, TaskEvent, TokenUsage, ToolKind, ToolOutput, ToolStatus,
};
use braid_provider_pi::PiProvider;
use braid_provider_pi::launch::PiConfig;
use serde_json::Value;
use tokio::sync::mpsc;

fn fake_pi_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake_pi"))
}

fn make_spec(task_id: &str, cwd: &Path, raw_log_path: PathBuf) -> SessionSpec {
    SessionSpec {
        task_id: task_id.into(),
        cwd: cwd.to_path_buf(),
        additional_dirs: Vec::new(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: Vec::new(),
        env: Vec::new(),
        raw_log_path,
    }
}

async fn recv_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    mut predicate: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut collected = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "timed out waiting for expected event; saw: {collected:?}"
        );
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("recv timeout")
            .expect("sink channel closed unexpectedly");
        let matched = predicate(&msg.event);
        collected.push(msg);
        if matched {
            return collected;
        }
    }
}

#[tokio::test]
async fn probe_models_and_commands_use_no_session_and_survive_async_ui_interleaving() {
    let dir = tempfile::tempdir().unwrap();
    let args_log = dir.path().join("invocations.jsonl");

    let cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![(
            "FAKE_PI_ARGS_LOG".into(),
            args_log.to_string_lossy().into_owned(),
        )]);
    let provider = PiProvider::with_config(cfg);

    let info = provider.probe().await;
    assert_eq!(info.id, "pi");
    assert_eq!(info.display_name, "Pi");
    assert_eq!(info.status, ProviderStatus::Ready);
    assert_eq!(info.version.as_deref(), Some("1.8.0"));
    assert!(info.capabilities.load_session);
    assert!(info.capabilities.set_model);
    assert!(info.capabilities.set_mode);
    assert!(info.capabilities.images);
    assert!(info.capabilities.slash_commands);
    assert!(info.capabilities.plan);
    assert!(!info.capabilities.usage);

    // list_models hits warm TTL cache from probe, returning slash-containing ID and thinkingLevelMap efforts.
    let models = provider.list_models().await.unwrap();
    assert_eq!(models.len(), 3);
    assert_eq!(models[0].id, "agy-router/codex/gpt-6-luna");
    assert!(models[0].is_default);
    assert_eq!(
        models[0].efforts,
        vec![
            Effort::Low,
            Effort::Medium,
            Effort::High,
            Effort::XHigh,
            Effort::Max
        ]
    );
    assert_eq!(models[2].id, "local/llama-fast");
    assert!(models[2].efforts.is_empty());

    // list_commands runs in target cwd and caches per cwd, preserving source tags and argument hints.
    let sub_cwd = dir.path().join("项目 空间");
    std::fs::create_dir_all(&sub_cwd).unwrap();
    let cmds = provider.list_commands(Some(&sub_cwd)).await.unwrap();
    assert!(cmds.iter().any(|c| {
        c.name == "ext-handled"
            && c.description.starts_with("[扩展]")
            && c.description.contains("项目 空间")
            && c.input_hint.as_deref() == Some("<target>")
    }));
    assert!(cmds.iter().any(|c| {
        c.name == "fix-tests"
            && c.description.starts_with("[模板]")
            && c.input_hint.as_deref() == Some("[filter]")
    }));
    assert!(
        cmds.iter()
            .any(|c| c.name == "skill:rust" && c.description.starts_with("[技能]"))
    );
    assert_eq!(cmds.iter().filter(|c| c.name == "reload").count(), 1);
    assert_eq!(cmds.iter().filter(|c| c.name == "compact").count(), 1);
    assert!(
        cmds.iter()
            .any(|c| c.name == "reload" && c.description.starts_with("[内置]"))
    );
    assert!(cmds.iter().any(|c| {
        c.name == "compact"
            && c.description.starts_with("[内置]")
            && c.input_hint.as_deref() == Some("[可选压缩指令]")
    }));

    // Verify every RPC metadata invocation passed `--mode rpc --no-session`.
    let log_text = std::fs::read_to_string(&args_log).unwrap();
    let rpc_invocations: Vec<Value> = log_text
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|v| {
            v["args"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|a| a == "rpc"))
        })
        .collect();
    assert!(
        rpc_invocations.len() >= 2,
        "expected probe + commands RPC invocations, got {rpc_invocations:?}"
    );
    for inv in rpc_invocations {
        let args = inv["args"].as_array().unwrap();
        assert!(
            args.iter().any(|a| a == "--no-session"),
            "metadata invocation must pass --no-session: {args:?}"
        );
    }

    // Empty model list reports NotLoggedIn with `pi auth` guidance.
    let unauth_cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![("FAKE_PI_AUTH".into(), "empty".into())]);
    let unauth_provider = PiProvider::with_config(unauth_cfg);
    let unauth_info = unauth_provider.probe().await;
    assert_eq!(unauth_info.status, ProviderStatus::NotLoggedIn);
    assert!(
        unauth_info
            .status_detail
            .as_deref()
            .unwrap_or("")
            .contains("`pi auth`")
    );
}

#[tokio::test]
async fn end_to_end_session_streaming_tools_dialogs_handled_cancel_resume_and_fork() {
    let dir = tempfile::tempdir().unwrap();
    let sessions_dir = dir.path().join("pi sessions");
    let args_log = dir.path().join("session-args.jsonl");
    let raw_log = dir.path().join("logs").join("task-1.jsonl");
    let cwd = dir.path().join("测试 仓库");
    std::fs::create_dir_all(&cwd).unwrap();

    let cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![
            (
                "FAKE_PI_SESSIONS_DIR".into(),
                sessions_dir.to_string_lossy().into_owned(),
            ),
            (
                "FAKE_PI_ARGS_LOG".into(),
                args_log.to_string_lossy().into_owned(),
            ),
        ]);
    let provider = PiProvider::with_config(cfg);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = EventSink::new("task-1".into(), tx);
    let mut spec = make_spec("task-1", &cwd, raw_log.clone());
    spec.model = Some("agy-router/codex/gpt-6-luna".into());
    spec.effort = Some(Effort::XHigh);

    let session = provider.start(spec, sink).await.unwrap();
    let session_file = session.provider_session_id().to_string();
    assert!(
        Path::new(&session_file).is_file(),
        "real session should persist sessionFile: {session_file}"
    );

    // 1. Verify SessionStarted + CommandsAvailable.
    let startup_events = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::CommandsAvailable { .. })
    })
    .await;
    assert!(startup_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::SessionStarted { current_model: Some(model), modes, .. }
            if model == "agy-router/codex/gpt-6-luna" && modes.len() == 2
    )));

    // 2. Prompt with Text + FileRef (non-existent file proving never read!) + Image.
    session
        .prompt(
            "turn-1".into(),
            vec![
                ContentBlock::Text {
                    text: "Review".into(),
                },
                ContentBlock::FileRef {
                    path: "does/not/exist.rs".into(),
                    range: Some((1, 20)),
                },
                ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "iVBORw0KGgo=".into(),
                },
            ],
        )
        .await
        .unwrap();

    let turn1 = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ReasoningDelta { text, .. } if text == "Analyzing request..."
    )));
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ToolCallStarted { item_id, kind: ToolKind::Execute, .. } if item_id == "tc-bash-1"
    )));
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ToolCallUpdated {
            item_id,
            status: ToolStatus::InProgress,
            output: Some(ToolOutput::Terminal { output, exit_code: None }),
            ..
        } if item_id == "tc-bash-1" && output == "chunk-1\n"
    )));
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ToolCallUpdated {
            item_id,
            status: ToolStatus::Completed,
            output: Some(ToolOutput::Terminal { exit_code: Some(0), .. }),
            ..
        } if item_id == "tc-bash-1"
    )));
    let assistant_text: String = turn1
        .iter()
        .filter_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(assistant_text.contains("model=agy-router/codex/gpt-6-luna"));
    assert!(assistant_text.contains("thinking=xhigh"));
    assert!(assistant_text.contains("images=1"));
    assert!(assistant_text.contains("@does/not/exist.rs:1-20"));
    assert!(
        assistant_text.contains('\u{2028}'),
        "U+2028 inside JSON string must not split frame: {assistant_text:?}"
    );
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ContextUpdated {
            used_tokens: 440,
            context_window: 200_000,
            ..
        }
    )));
    assert!(turn1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            usage: Some(TokenUsage {
                input: 400,
                output: 40,
                cached: Some(100),
                reasoning: None,
            }),
            ..
        }
    )));

    // 3. Extension command returning disposition == "handled" completes immediately.
    session
        .prompt(
            "turn-handled".into(),
            vec![ContentBlock::Text {
                text: "/ext-handled".into(),
            }],
        )
        .await
        .unwrap();
    let handled_events =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(handled_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice { level: NoticeLevel::Info, message }
            if message == "Handled directly by extension"
    )));
    assert!(handled_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == "turn-handled"
    )));

    // 4. Blocking extension `confirm` dialog bridged via PermissionRequested + respond_permission.
    session
        .prompt(
            "turn-confirm".into(),
            vec![ContentBlock::Text {
                text: "[confirm-test]".into(),
            }],
        )
        .await
        .unwrap();
    let confirm_wait = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::PermissionRequested { .. })
    })
    .await;
    let confirm_req_id = confirm_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::PermissionRequested {
                request_id,
                title,
                detail,
                ..
            } => {
                assert!(
                    title.contains("[Pi 扩展确认 · deploy-guard]"),
                    "confirm title should distinguish extension confirmation: {title}"
                );
                assert!(
                    detail
                        .as_deref()
                        .is_some_and(|d| d.contains("来源：Pi 扩展（deploy-guard）确认请求")),
                    "confirm detail should distinguish extension confirmation: {detail:?}"
                );
                Some(request_id.clone())
            }
            _ => None,
        })
        .unwrap();
    session
        .respond_permission(&confirm_req_id, "confirm")
        .await
        .unwrap();
    let confirm_done =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(confirm_done.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "confirmed=true"
    )));

    // 5. Blocking extension `select` dialog bridged via QuestionRequested + respond_question
    //    (so FullAuto approval policies never auto-click extension selectors).
    session
        .prompt(
            "turn-select".into(),
            vec![ContentBlock::Text {
                text: "[select-test]".into(),
            }],
        )
        .await
        .unwrap();
    let select_wait = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::QuestionRequested { .. })
    })
    .await;
    assert!(
        !select_wait
            .iter()
            .any(|m| matches!(m.event, TaskEvent::PermissionRequested { .. })),
        "Pi select must emit QuestionRequested rather than PermissionRequested"
    );
    let select_req_id = select_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::BlockingRpc,
                questions,
                ..
            } => {
                assert_eq!(questions.len(), 1);
                assert!(!questions[0].multi_select && !questions[0].allow_other);
                Some(request_id.clone())
            }
            _ => None,
        })
        .unwrap();
    session
        .respond_question(
            &select_req_id,
            vec![QuestionAnswer {
                question_id: "select".into(),
                selected_option_ids: vec!["opt:1".into()],
                selected_labels: vec!["Block".into()],
                custom_text: None,
            }],
            false,
        )
        .await
        .unwrap();
    let select_done = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(select_done.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "selected=Block"
    )));

    // 6. Blocking extension `input` dialog bridged via QuestionRequested (answer + dismiss) and `editor`.
    session
        .prompt(
            "turn-input-answer".into(),
            vec![ContentBlock::Text {
                text: "[input-test]".into(),
            }],
        )
        .await
        .unwrap();
    let input_wait = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::QuestionRequested { .. })
    })
    .await;
    let input_req_id = input_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::BlockingRpc,
                questions,
                ..
            } => {
                assert_eq!(questions.len(), 1);
                assert!(questions[0].options.is_empty());
                assert!(questions[0].allow_other);
                assert!(questions[0].is_secret);
                Some(request_id.clone())
            }
            _ => None,
        })
        .unwrap();
    session
        .respond_question(
            &input_req_id,
            vec![QuestionAnswer {
                question_id: "input".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("sk-live-42".into()),
            }],
            false,
        )
        .await
        .unwrap();
    let input_done = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(input_done.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "input_value=sk-live-42"
    )));

    // Dismissing `input` sends `cancelled: true` cleanly without hanging.
    session
        .prompt(
            "turn-input-dismiss".into(),
            vec![ContentBlock::Text {
                text: "[input-test]".into(),
            }],
        )
        .await
        .unwrap();
    let input_dismiss_wait = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::QuestionRequested { .. })
    })
    .await;
    let input_dismiss_id = input_dismiss_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::QuestionRequested { request_id, .. } => Some(request_id.clone()),
            _ => None,
        })
        .unwrap();
    session
        .respond_question(&input_dismiss_id, vec![], true)
        .await
        .unwrap();
    let input_dismiss_done =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(input_dismiss_done.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "input_cancelled=true"
    )));

    // Blocking extension `editor` dialog bridged via QuestionRequested.
    session
        .prompt(
            "turn-editor".into(),
            vec![ContentBlock::Text {
                text: "[editor-test]".into(),
            }],
        )
        .await
        .unwrap();
    let editor_wait = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::QuestionRequested { .. })
    })
    .await;
    let editor_req_id = editor_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::QuestionRequested {
                request_id,
                questions,
                ..
            } => {
                assert_eq!(questions.len(), 1);
                assert!(questions[0].options.is_empty() && questions[0].allow_other);
                Some(request_id.clone())
            }
            _ => None,
        })
        .unwrap();
    assert!(session.steering_turn().is_none());
    session
        .respond_question(
            &editor_req_id,
            vec![QuestionAnswer {
                question_id: "editor".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("Updated notes".into()),
            }],
            false,
        )
        .await
        .unwrap();
    let editor_done = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(editor_done.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "editor_value=Updated notes"
    )));

    // 7. Live `set_model` + `set_effort` + `set_mode("read-only")`.
    session
        .set_model("anthropic/claude-sonnet-4")
        .await
        .unwrap();
    let model_changed =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::ModelChanged { .. })).await;
    assert!(model_changed.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ModelChanged { model } if model == "anthropic/claude-sonnet-4"
    )));
    session.set_effort(Some(Effort::Low)).await.unwrap();
    session.set_mode("read-only").await.unwrap();
    let mode_changed = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::ModeChanged { .. })).await;
    assert!(mode_changed.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ModeChanged { mode } if mode == "read-only"
    )));

    session
        .prompt(
            "turn-after-switch".into(),
            vec![ContentBlock::Text {
                text: "check mode".into(),
            }],
        )
        .await
        .unwrap();
    let after_switch =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    let switch_text: String = after_switch
        .iter()
        .filter_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(switch_text.contains("model=anthropic/claude-sonnet-4"));
    assert!(switch_text.contains("thinking=low"));
    assert!(switch_text.contains("tools=read,grep,find,ls"));

    // 8. Cancel running turn -> StopReason::Cancelled.
    assert!(session.steering_turn().is_none());
    session
        .prompt(
            "turn-cancel".into(),
            vec![ContentBlock::Text {
                text: "[cancel-test]".into(),
            }],
        )
        .await
        .unwrap();
    let _ = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::MessageDelta { .. })).await;
    assert_eq!(session.steering_turn().as_deref(), Some("turn-cancel"));
    assert!(session.steer("stale", "只改前端").await.is_err());
    assert!(
        session
            .steer("turn-cancel", "unknown-disposition")
            .await
            .is_err()
    );
    assert!(session.steer("turn-cancel", "reject").await.is_err());
    session.steer("turn-cancel", "只改前端").await.unwrap();
    session.steer("turn-cancel", "handled-steer").await.unwrap();
    session.cancel().await.unwrap();
    assert!(session.steering_turn().is_none());
    assert!(session.steer("turn-cancel", "只改前端").await.is_err());
    let cancelled = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(cancelled.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::Cancelled,
            ..
        } if turn_id == "turn-cancel"
    )));

    session.shutdown().await.unwrap();

    // 9. Native fork via `clone` + `get_state` and `--session` resume.
    let fork_spec = make_spec(
        "task-fork",
        &cwd,
        dir.path().join("logs").join("fork.jsonl"),
    );
    let forked_session = provider
        .fork_session(&fork_spec, &session_file)
        .await
        .unwrap()
        .expect("fork_session should return cloned sessionFile");
    assert_ne!(forked_session, session_file);
    assert!(Path::new(&forked_session).is_file());

    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let resumed = provider
        .resume(
            make_spec(
                "task-resume",
                &cwd,
                dir.path().join("logs").join("resume.jsonl"),
            ),
            &forked_session,
            EventSink::new("task-resume".into(), tx2),
        )
        .await
        .unwrap();
    assert_eq!(resumed.provider_session_id(), forked_session);
    let _ = recv_until(&mut rx2, |ev| {
        matches!(ev, TaskEvent::SessionStarted { .. })
    })
    .await;
    resumed.shutdown().await.unwrap();

    // 10. Raw JSONL wire log exists and contains valid JSON lines, and real sessions omitted `--no-session`.
    let raw_contents = std::fs::read_to_string(&raw_log).unwrap();
    assert!(raw_contents.lines().count() >= 4);
    for line in raw_contents.lines() {
        let parsed: Value = serde_json::from_str(line).unwrap();
        assert!(parsed["dir"] == "in" || parsed["dir"] == "out");
    }

    let invocations_text = std::fs::read_to_string(&args_log).unwrap();
    for line in invocations_text.lines() {
        let parsed: Value = serde_json::from_str(line).unwrap();
        let args = parsed["args"].as_array().unwrap();
        assert!(
            !args.iter().any(|a| a == "--no-session"),
            "live session / fork / resume must NOT pass --no-session: {args:?}"
        );
    }
}

#[cfg(windows)]
#[tokio::test]
async fn windows_short_path_wrapper_and_zero_lingering_processes_on_shutdown() {
    use std::process::Command as StdCommand;

    fn is_pid_alive(pid: u32) -> bool {
        let output = StdCommand::new("powershell.exe")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ 'ALIVE' }} else {{ 'DEAD' }}"
                ),
            ])
            .output()
            .expect("powershell query");
        String::from_utf8_lossy(&output.stdout).trim() == "ALIVE"
    }

    fn windows_short_path(path: &Path) -> PathBuf {
        let script = format!(
            "$fso = New-Object -ComObject Scripting.FileSystemObject; \
             if (Test-Path -LiteralPath '{}' -PathType Container) {{ $fso.GetFolder('{}').ShortPath }} \
             else {{ $fso.GetFile('{}').ShortPath }}",
            path.display(),
            path.display(),
            path.display(),
        );
        let output = StdCommand::new("powershell.exe")
            .args(["-NoProfile", "-Command", &script])
            .output()
            .expect("short path query");
        let short = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if short.is_empty() {
            path.to_path_buf()
        } else {
            PathBuf::from(short)
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let long_dir = dir.path().join("Long Directory Name With Spaces 12345");
    std::fs::create_dir_all(&long_dir).unwrap();

    // Create a `.cmd` wrapper inside a long-named directory and invoke it through its 8.3 short path.
    let wrapper_cmd = long_dir.join("pi-wrapper.cmd");
    std::fs::write(
        &wrapper_cmd,
        format!("@echo off\r\n\"{}\" %*\r\n", fake_pi_bin().display()),
    )
    .unwrap();
    let short_cmd = windows_short_path(&wrapper_cmd);
    let short_cwd = windows_short_path(&long_dir);
    let sleeper_pid_file = dir.path().join("sleeper.pid");

    let cfg = PiConfig::new().with_executable(&short_cmd).with_env(vec![
        ("FAKE_PI_SPAWN_SLEEPER".into(), "1".into()),
        (
            "FAKE_PI_SLEEPER_PID_FILE".into(),
            sleeper_pid_file.to_string_lossy().into_owned(),
        ),
        (
            "FAKE_PI_SESSIONS_DIR".into(),
            dir.path().join("sessions").to_string_lossy().into_owned(),
        ),
    ]);
    let provider = PiProvider::with_config(cfg);

    let probe = provider.probe().await;
    assert_eq!(probe.status, ProviderStatus::Ready);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(
                "task-win83",
                &short_cwd,
                dir.path().join("logs").join("win83.jsonl"),
            ),
            EventSink::new("task-win83".into(), tx),
        )
        .await
        .unwrap();
    let _ = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::SessionStarted { .. })).await;

    // Wait briefly for sleeper PID file to be written.
    let mut sleeper_pid = None;
    for _ in 0..30 {
        if let Ok(raw) = std::fs::read_to_string(&sleeper_pid_file)
            && let Ok(pid) = raw.trim().parse::<u32>()
        {
            sleeper_pid = Some(pid);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let sleeper_pid = sleeper_pid.expect("fake_pi should have recorded sleeper grandchild PID");
    assert!(
        is_pid_alive(sleeper_pid),
        "grandchild sleeper should be alive before shutdown"
    );

    session.shutdown().await.unwrap();

    // Job Object cleanup must leave zero lingering descendant processes.
    let mut gone = false;
    for _ in 0..25 {
        if !is_pid_alive(sleeper_pid) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        gone,
        "grandchild sleeper pid={sleeper_pid} survived PiSession::shutdown"
    );
}

fn build_eleven_pi_models_json() -> Value {
    let mut models = Vec::new();
    for idx in 1..=11 {
        let mut entry = serde_json::json!({
            "id": format!("model-{idx}"),
            "name": format!("Model {idx}"),
            "provider": if idx <= 6 { "agy-router" } else { "anthropic" },
            "api": "openai-responses",
            "reasoning": idx % 2 == 1,
            "input": ["text"],
            "contextWindow": 200_000,
            "maxTokens": 16_384,
        });
        if idx == 3 {
            entry["thinkingLevelMap"] = serde_json::json!({
                "minimal": null,
                "xhigh": "xhigh",
                "max": "max"
            });
        }
        models.push(entry);
    }
    Value::Array(models)
}

#[tokio::test]
async fn scoped_models_aligns_with_pi_enabled_models_and_falls_back_when_unscoped() {
    let dir = tempfile::tempdir().unwrap();
    let catalog_path = dir.path().join("eleven-models.json");
    std::fs::write(&catalog_path, build_eleven_pi_models_json().to_string()).unwrap();

    // 1. Unscoped (`isScoped: false`) -> returns all 11 models.
    let unscoped_provider = PiProvider::with_config(
        PiConfig::new()
            .with_executable(fake_pi_bin())
            .with_env(vec![(
                "FAKE_PI_MODELS_FILE".into(),
                catalog_path.to_string_lossy().into_owned(),
            )]),
    );
    let unscoped = unscoped_provider.list_models().await.unwrap();
    assert_eq!(unscoped.len(), 11);
    assert_eq!(unscoped[0].id, "agy-router/model-1");
    assert!(unscoped[0].is_default);

    // 2. Scoped (`isScoped: true`, 3 of 11 models in scope) -> returns only the 3 scoped models,
    //    preserving full `efforts` from `thinkingLevelMap` and marking the active default accurately.
    let scoped_provider = PiProvider::with_config(
        PiConfig::new()
            .with_executable(fake_pi_bin())
            .with_env(vec![
                (
                    "FAKE_PI_MODELS_FILE".into(),
                    catalog_path.to_string_lossy().into_owned(),
                ),
                (
                    "FAKE_PI_SCOPED_MODELS".into(),
                    "agy-router/model-3,anthropic/model-8,anthropic/model-11".into(),
                ),
                ("FAKE_PI_INITIAL_MODEL".into(), "anthropic/model-8".into()),
                (
                    "FAKE_PI_SESSIONS_DIR".into(),
                    dir.path().join("sessions").to_string_lossy().into_owned(),
                ),
            ]),
    );
    let scoped = scoped_provider.list_models().await.unwrap();
    let scoped_ids: Vec<&str> = scoped.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        scoped_ids,
        vec![
            "agy-router/model-3",
            "anthropic/model-8",
            "anthropic/model-11",
        ]
    );
    assert_eq!(
        scoped[0].efforts,
        vec![
            Effort::Low,
            Effort::Medium,
            Effort::High,
            Effort::XHigh,
            Effort::Max
        ]
    );
    assert!(!scoped[0].is_default);
    assert!(scoped[1].efforts.is_empty());
    assert!(scoped[1].is_default);
    assert_eq!(
        scoped[2].efforts,
        vec![Effort::Low, Effort::Medium, Effort::High]
    );
    assert!(!scoped[2].is_default);

    // Starting a live session must not overwrite the scoped cached model list with unscoped models.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = scoped_provider
        .start(
            make_spec(
                "task-scoped-live",
                dir.path(),
                dir.path().join("logs").join("scoped-live.jsonl"),
            ),
            EventSink::new("task-scoped-live".into(), tx),
        )
        .await
        .unwrap();
    let _ = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::SessionStarted { .. })).await;
    let cached_after_start = scoped_provider.list_models().await.unwrap();
    assert_eq!(cached_after_start.len(), 3);
    session.shutdown().await.unwrap();

    // 3. Single-model scope (`cycle_model` returns `null` while raw_models.len() > 1) -> only current model.
    let single_scope_provider = PiProvider::with_config(
        PiConfig::new()
            .with_executable(fake_pi_bin())
            .with_env(vec![
                (
                    "FAKE_PI_MODELS_FILE".into(),
                    catalog_path.to_string_lossy().into_owned(),
                ),
                ("FAKE_PI_SCOPED_MODELS".into(), "agy-router/model-3".into()),
            ]),
    );
    let single = single_scope_provider.list_models().await.unwrap();
    assert_eq!(single.len(), 1);
    assert_eq!(single[0].id, "agy-router/model-3");
    assert!(single[0].is_default);
    assert_eq!(
        single[0].efforts,
        vec![
            Effort::Low,
            Effort::Medium,
            Effort::High,
            Effort::XHigh,
            Effort::Max
        ]
    );
}

#[tokio::test]
async fn list_models_fresh_bypasses_60s_cache_and_waits_for_dynamic_catalog_settle() {
    let dir = tempfile::tempdir().unwrap();
    let initial_file = dir.path().join("pi-v1.json");
    let delayed_file = dir.path().join("pi-v2-dynamic.json");

    std::fs::write(
        &initial_file,
        serde_json::json!([
            {
                "id": "old-model",
                "name": "Old Model",
                "provider": "anthropic",
                "reasoning": true
            }
        ])
        .to_string(),
    )
    .unwrap();
    std::fs::write(
        &delayed_file,
        serde_json::json!([
            {
                "id": "old-model",
                "name": "Old Model",
                "provider": "anthropic",
                "reasoning": true
            },
            {
                "id": "dynamic-router-model",
                "name": "Dynamic Router Model",
                "provider": "agy-router",
                "reasoning": true,
                "thinkingLevelMap": { "xhigh": "xhigh" }
            }
        ])
        .to_string(),
    )
    .unwrap();

    let provider = PiProvider::with_config(
        PiConfig::new()
            .with_executable(fake_pi_bin())
            .with_env(vec![
                (
                    "FAKE_PI_MODELS_FILE".into(),
                    initial_file.to_string_lossy().into_owned(),
                ),
                (
                    "FAKE_PI_DELAYED_MODELS_FILE".into(),
                    delayed_file.to_string_lossy().into_owned(),
                ),
                ("FAKE_PI_DELAYED_AFTER_MS".into(), "200".into()),
            ]),
    );

    // 1. Initial `list_models()` populates the 60s TTL cache immediately with v1 (fast path).
    let initial = provider.list_models().await.unwrap();
    assert_eq!(initial.len(), 1);
    assert_eq!(initial[0].id, "anthropic/old-model");

    // 2. Replace initial file; plain `list_models()` still returns cached v1 inside 60s TTL.
    std::fs::write(
        &initial_file,
        serde_json::json!([
            {
                "id": "mid-model",
                "name": "Mid Model",
                "provider": "anthropic",
                "reasoning": false
            }
        ])
        .to_string(),
    )
    .unwrap();
    let still_cached = provider.list_models().await.unwrap();
    assert_eq!(still_cached.len(), 1);
    assert_eq!(still_cached[0].id, "anthropic/old-model");

    // 3. `list_models_fresh()` bypasses the 60s cache AND waits for dynamic catalog settle (200ms).
    let fresh = provider.list_models_fresh().await.unwrap();
    assert_eq!(fresh.len(), 2);
    assert_eq!(fresh[0].id, "anthropic/old-model");
    assert_eq!(fresh[1].id, "agy-router/dynamic-router-model");
    assert_eq!(
        fresh[1].efforts,
        vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh]
    );

    // 4. Subsequent `list_models()` serves the refreshed cache.
    let after = provider.list_models().await.unwrap();
    assert_eq!(after.len(), 2);
    assert_eq!(after[1].id, "agy-router/dynamic-router-model");
}

#[tokio::test]
async fn cancel_breaks_select_loop_immediately_and_prioritizes_abort_over_slow_clear_queue() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![
            (
                "FAKE_PI_SESSIONS_DIR".into(),
                dir.path().join("sessions").to_string_lossy().into_owned(),
            ),
            ("FAKE_PI_SLOW_CLEAR_QUEUE".into(), "1".into()),
        ]);
    let provider = PiProvider::with_config(cfg);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut spec = make_spec("task-loop-cancel", dir.path(), dir.path().join("raw.jsonl"));
    spec.approval_policy = ApprovalPolicy::FullAuto;
    let session = provider
        .start(spec, EventSink::new("task-loop-cancel".into(), tx))
        .await
        .unwrap();
    let _ = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::SessionStarted { .. })).await;

    session
        .prompt(
            "turn-loop".into(),
            vec![ContentBlock::Text {
                text: "[select-loop-cancel-test]".into(),
            }],
        )
        .await
        .unwrap();

    // First select triggers exactly one QuestionRequested and waits (never auto-clicked).
    let first = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::QuestionRequested { .. })
    })
    .await;
    assert!(
        !first
            .iter()
            .any(|m| matches!(m.event, TaskEvent::PermissionRequested { .. }))
    );

    let cancel_started = std::time::Instant::now();
    session.cancel().await.unwrap();
    let tail = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;

    // Abort must finish promptly without waiting for the 5s slow `clear_queue`.
    assert!(
        cancel_started.elapsed() < Duration::from_secs(4),
        "cancel took too long: {:?}",
        cancel_started.elapsed()
    );
    // Subsequent 3 loop selects arriving while `cancel_requested == true` must be immediately
    // replied `cancelled: true` without emitting any extra QuestionRequested events!
    assert!(
        !tail
            .iter()
            .any(|m| matches!(m.event, TaskEvent::QuestionRequested { .. })),
        "follow-up select dialogs during cancel must not emit QuestionRequested: {tail:?}"
    );
    assert!(tail.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "loop_all_cancelled=true"
    )));
    assert!(tail.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::Cancelled,
            ..
        } if turn_id == "turn-loop"
    )));

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn builtin_compact_and_reload_hot_restart_preserving_session_file_and_settings() {
    let dir = tempfile::tempdir().unwrap();
    let sessions_dir = dir.path().join("sessions");
    let args_log = dir.path().join("reload-args.jsonl");
    let extra_cmds_file = dir.path().join("extra-cmds.json");

    let cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![
            (
                "FAKE_PI_SESSIONS_DIR".into(),
                sessions_dir.to_string_lossy().into_owned(),
            ),
            (
                "FAKE_PI_ARGS_LOG".into(),
                args_log.to_string_lossy().into_owned(),
            ),
            (
                "FAKE_PI_EXTRA_COMMANDS_FILE".into(),
                extra_cmds_file.to_string_lossy().into_owned(),
            ),
        ]);
    let provider = PiProvider::with_config(cfg);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut spec = make_spec("task-builtin", dir.path(), dir.path().join("builtin.jsonl"));
    spec.model = Some("anthropic/claude-sonnet-4".into());
    spec.effort = Some(Effort::Low);
    spec.mode = Some("read-only".into());

    let session = provider
        .start(spec, EventSink::new("task-builtin".into(), tx))
        .await
        .unwrap();
    let session_file = session.provider_session_id().to_string();
    assert!(Path::new(&session_file).is_file());

    let startup = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::CommandsAvailable { .. })
    })
    .await;
    assert!(startup.iter().any(|m| matches!(
        &m.event,
        TaskEvent::CommandsAvailable { commands }
            if commands.iter().any(|c| c.name == "reload")
                && commands.iter().any(|c| c.name == "compact")
                && !commands.iter().any(|c| c.name == "fresh-ext")
    )));

    // 1. `/compact` executes native Pi RPC `compact` and finishes cleanly.
    session
        .prompt(
            "turn-compact-ok".into(),
            vec![ContentBlock::Text {
                text: "/compact 保留关键决策".into(),
            }],
        )
        .await
        .unwrap();
    let compact_ok = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(compact_ok.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Info,
            message
        } if message == "上下文已压缩"
    )));
    assert!(compact_ok.iter().any(|m| matches!(
        &m.event,
        TaskEvent::ContextUpdated {
            used_tokens: 120,
            ..
        }
    )));
    assert!(compact_ok.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == "turn-compact-ok"
    )));

    // 1b. `/compact` error emits error Notice and still finishes the turn cleanly.
    session
        .prompt(
            "turn-compact-err".into(),
            vec![ContentBlock::Text {
                text: "/compact [fail]".into(),
            }],
        )
        .await
        .unwrap();
    let compact_err = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(compact_err.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Error,
            message
        } if message.contains("Nothing to compact")
    )));
    assert!(compact_err.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == "turn-compact-err"
    )));

    // 2. Install a new extension command on disk, then run `/reload` to hot-restart the process.
    std::fs::write(
        &extra_cmds_file,
        serde_json::json!([
            {
                "name": "fresh-ext",
                "description": "Newly installed Pi extension command",
                "source": "extension"
            }
        ])
        .to_string(),
    )
    .unwrap();

    session
        .prompt(
            "turn-reload".into(),
            vec![ContentBlock::Text {
                text: "/reload".into(),
            }],
        )
        .await
        .unwrap();
    let reload_events =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(
        !reload_events
            .iter()
            .any(|m| matches!(m.event, TaskEvent::Error { .. })),
        "old process shutdown during /reload must not emit Error: {reload_events:?}"
    );
    assert!(reload_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::CommandsAvailable { commands }
            if commands.iter().any(|c| c.name == "fresh-ext")
                && commands.iter().any(|c| c.name == "reload")
                && commands.iter().any(|c| c.name == "compact")
    )));
    assert!(reload_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Info,
            message
        } if message.contains("已重新加载 Pi 扩展、技能与命令")
    )));
    assert!(reload_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == "turn-reload"
    )));

    // Verify provider cache was cleared so `list_commands` picks up `fresh-ext`.
    let listed = provider.list_commands(Some(dir.path())).await.unwrap();
    assert!(listed.iter().any(|c| c.name == "fresh-ext"));

    // Verify the hot-restarted process preserved `--session <session_file>`, model, effort, and read-only tools.
    let invocations: Vec<Value> = std::fs::read_to_string(&args_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .collect();
    assert!(
        invocations.iter().any(|inv| {
            let args = inv["args"].as_array().unwrap();
            args.windows(2)
                .any(|pair| pair[0] == "--session" && pair[1] == session_file)
                && args
                    .windows(2)
                    .any(|pair| pair[0] == "--tools" && pair[1] == "read,grep,find,ls")
        }),
        "expected /reload child process to receive --session {session_file} and --tools read,grep,find,ls: {invocations:?}"
    );

    session
        .prompt(
            "turn-after-reload".into(),
            vec![ContentBlock::Text {
                text: "verify preserved settings".into(),
            }],
        )
        .await
        .unwrap();
    let after_reload =
        recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    let reply_text: String = after_reload
        .iter()
        .filter_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(reply_text.contains("model=anthropic/claude-sonnet-4"));
    assert!(reply_text.contains("thinking=low"));
    assert!(reply_text.contains("tools=read,grep,find,ls"));

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn chinese_utf8_prompt_and_idle_abort_watchdog_recover_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let sessions_dir = dir.path().join("sessions");
    let cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![(
            "FAKE_PI_SESSIONS_DIR".into(),
            sessions_dir.to_string_lossy().into_owned(),
        )]);
    let provider = PiProvider::with_config(cfg);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = make_spec("task-utf8-cancel", dir.path(), dir.path().join("raw.jsonl"));
    let session = provider
        .start(spec, EventSink::new("task-utf8-cancel".into(), tx))
        .await
        .unwrap();
    let _ = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::CommandsAvailable { .. })
    })
    .await;
    assert!(!session.has_active_turn());

    // 1. Multi-byte Chinese prompt (including context summary header where byte 8 is inside '恢')
    // must dispatch and settle without panicking.
    session
        .prompt(
            "turn-zh".into(),
            vec![
                ContentBlock::Text {
                    text: "[会话恢复上下文摘要]\n以下为本任务此前最近 5 条对话摘要".into(),
                },
                ContentBlock::Text {
                    text: "你为啥是通过前台的界面来录入的，直接写数据库不就好了吗？".into(),
                },
            ],
        )
        .await
        .unwrap();
    let zh_events = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(zh_events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == "turn-zh"
    )));
    assert!(!session.has_active_turn());

    // 2. When Pi stops streaming on `abort` without ever emitting `agent_settled`,
    // `PiSession::cancel` must synthesize `TurnCompleted(Cancelled)` via `get_state` probe.
    session
        .prompt(
            "turn-silent-drop".into(),
            vec![ContentBlock::Text {
                text: "[silent-drop-cancel-test]".into(),
            }],
        )
        .await
        .unwrap();
    let _ = recv_until(
        &mut rx,
        |ev| matches!(ev, TaskEvent::MessageDelta { text, .. } if text.contains("hanging")),
    )
    .await;
    assert!(session.has_active_turn());

    session.cancel().await.unwrap();
    let dropped = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(dropped.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::Cancelled,
            ..
        } if turn_id == "turn-silent-drop"
    )));
    assert!(!session.has_active_turn());

    // 3. Cancelling an already-idle session succeeds cleanly and leaves it usable for follow-ups.
    session.cancel().await.unwrap();
    session
        .prompt(
            "turn-after-idle-cancel".into(),
            vec![ContentBlock::Text {
                text: "先录入这3条测试下".into(),
            }],
        )
        .await
        .unwrap();
    let follow = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
    assert!(follow.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == "turn-after-idle-cancel"
    )));

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn retry_countdown_compaction_summary_and_command_consistency_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let sessions_dir = dir.path().join("sessions");
    let cfg = PiConfig::new()
        .with_executable(fake_pi_bin())
        .with_env(vec![(
            "FAKE_PI_SESSIONS_DIR".into(),
            sessions_dir.to_string_lossy().into_owned(),
        )]);
    let provider = PiProvider::with_config(cfg);

    let cold_cmds = provider.list_commands(Some(dir.path())).await.unwrap();

    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = make_spec(
        "task-retry-compact",
        dir.path(),
        dir.path().join("retry-compact.jsonl"),
    );
    let session = provider
        .start(spec, EventSink::new("task-retry-compact".into(), tx))
        .await
        .unwrap();

    let startup = recv_until(&mut rx, |ev| {
        matches!(ev, TaskEvent::CommandsAvailable { .. })
    })
    .await;
    let hot_cmds = startup
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::CommandsAvailable { commands } => Some(commands.clone()),
            _ => None,
        })
        .expect("hot session should emit CommandsAvailable");

    // Cold probe and hot session must produce identical command metadata (source tags & hints)
    // without duplicating `/reload` or `/compact`.
    assert_eq!(hot_cmds, cold_cmds);
    assert_eq!(hot_cmds.iter().filter(|c| c.name == "reload").count(), 1);
    assert_eq!(hot_cmds.iter().filter(|c| c.name == "compact").count(), 1);

    session
        .prompt(
            "turn-retry-compact".into(),
            vec![ContentBlock::Text {
                text: "[retry-compaction-test]".into(),
            }],
        )
        .await
        .unwrap();
    let events = recv_until(&mut rx, |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;

    assert!(events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message
        } if message.contains("第 2/3 次")
            && message.contains("3s 后重试")
            && message.contains("429 rate limited")
    )));
    assert!(events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Info,
            message
        } if message.contains("自动重试成功") && message.contains("第 2 次")
    )));
    assert!(events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Info,
            message
        } if message.contains("上下文超限") && message.contains("180000")
    )));
    assert!(events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::Notice {
            level: NoticeLevel::Info,
            message
        } if message.contains("180000")
            && message.contains("42000")
            && message.contains("Retained key architecture decisions")
    )));
    assert!(events.iter().any(|m| matches!(
        &m.event,
        TaskEvent::MessageDelta { text, .. } if text == "recovered-after-retry"
    )));

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn native_fork_flag_creates_forked_session_and_falls_back_to_rpc_clone_on_error() {
    let dir = tempfile::tempdir().unwrap();
    let sessions_dir = dir.path().join("sessions");
    std::fs::create_dir_all(&sessions_dir).unwrap();
    let src_file = sessions_dir.join("orig.jsonl");
    std::fs::write(&src_file, "{\"type\":\"session\",\"version\":3}\n").unwrap();
    let argv_log = dir.path().join("fork-argv.jsonl");

    // 1. Pi 1.11+ advertising `--fork` uses `--mode rpc --fork <src>`.
    let provider = PiProvider::with_config(
        PiConfig::new()
            .with_executable(fake_pi_bin())
            .with_env(vec![
                ("FAKE_PI_VERSION".into(), "1.11.0".into()),
                ("FAKE_PI_SUPPORTS_FORK".into(), "1".into()),
                (
                    "FAKE_PI_SESSIONS_DIR".into(),
                    sessions_dir.to_string_lossy().into_owned(),
                ),
                (
                    "FAKE_PI_ARGS_LOG".into(),
                    argv_log.to_string_lossy().into_owned(),
                ),
            ]),
    );

    let spec = make_spec("task-pi-fork", dir.path(), dir.path().join("fork.jsonl"));
    let src_str = src_file.to_string_lossy().into_owned();
    let forked = provider
        .fork_session(&spec, &src_str)
        .await
        .unwrap()
        .expect("native --fork should return new sessionFile");
    assert_ne!(forked, src_str);
    assert!(Path::new(&forked).is_file());
    let logged = std::fs::read_to_string(&argv_log).unwrap();
    assert!(logged.contains("\"--fork\""), "{logged}");

    // 2. If `--fork` fails at runtime, seamlessly fall back to `--session <src>` + RPC `clone`.
    let fb_log = dir.path().join("fork-fb-argv.jsonl");
    let fallback = PiProvider::with_config(
        PiConfig::new()
            .with_executable(fake_pi_bin())
            .with_env(vec![
                ("FAKE_PI_SUPPORTS_FORK".into(), "1".into()),
                ("FAKE_PI_REJECT_FORK".into(), "1".into()),
                (
                    "FAKE_PI_SESSIONS_DIR".into(),
                    sessions_dir.to_string_lossy().into_owned(),
                ),
                (
                    "FAKE_PI_ARGS_LOG".into(),
                    fb_log.to_string_lossy().into_owned(),
                ),
            ]),
    );
    let cloned = fallback
        .fork_session(&spec, &src_str)
        .await
        .unwrap()
        .expect("RPC clone fallback should return cloned sessionFile");
    assert_ne!(cloned, src_str);
    let fb_logged = std::fs::read_to_string(&fb_log).unwrap();
    assert!(fb_logged.contains("\"--session\""), "{fb_logged}");
}
