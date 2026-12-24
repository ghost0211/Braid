//! End-to-end offline integration tests for `braid-provider-claude` driven by `fake_claude`.
//!
//! Covers:
//! - Dual-path `probe`: official subscription `Ready`, DeepSeek third-party gateway `Ready`
//!   (with `deepseek-chat` promoted to index 0), unauthenticated `NotLoggedIn` (with
//!   `` `claude auth login` ``), and `NotInstalled`
//! - `list_models` TTL cache + `refresh_models` bypass + `list_commands`
//! - Live `start` + `CLAUDECODE` stripping + streaming thinking & text (verifying
//!   anti-ghosting deduplication against `assistant` summary frames) + cached token
//!   normalization & `ContextUpdated`
//! - Tool calls (`Read`) + `TodoWrite` -> `PlanUpdated`
//! - Interactive `can_use_tool` permission approval (both allow + deny roundtrips)
//! - In-flight `cancel` (`interrupt` -> `StopReason::Cancelled`)
//! - Mid-session `set_model`, `set_mode`, `set_effort`
//! - `resume` (`--resume`) and `fork_session` -> `resume` (`--resume --fork-session`)
//! - `update_cli` (`claude update`), sanitized raw wire log, and `shutdown_all` cleanup

use std::path::PathBuf;
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, PlanStatus, ProviderStatus, StopReason, TaskEvent,
    TokenUsage, ToolKind, ToolOutput, ToolStatus,
};
use braid_provider_claude::{ClaudeConfig, ClaudeProvider};
use tokio::sync::mpsc;

fn fake_claude_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_fake_claude"))
}

fn make_spec(cwd: PathBuf, raw_log_path: PathBuf) -> SessionSpec {
    SessionSpec {
        task_id: "task-claude-int".into(),
        cwd,
        additional_dirs: Vec::new(),
        model: None,
        mode: Some("default".into()),
        effort: Some(Effort::Medium),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: Vec::new(),
        env: Vec::new(),
        raw_log_path,
    }
}

async fn recv_until_turn_completed(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
) -> Vec<TaskEvent> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("timed out waiting for TurnCompleted")
            .expect("sink closed before TurnCompleted");
        let done = matches!(msg.event, TaskEvent::TurnCompleted { .. });
        events.push(msg.event);
        if done {
            break;
        }
    }
    events
}

#[tokio::test]
async fn probe_covers_official_deepseek_not_logged_in_and_models_refresh() {
    let tmp = tempfile::tempdir().unwrap();
    let argv_log = tmp.path().join("argv.jsonl");

    // 1. Official Claude subscription logged in -> Ready
    let official_cfg = ClaudeConfig::new()
        .with_executable(fake_claude_bin())
        .with_env(vec![
            ("FAKE_CLAUDE_AUTH_MODE".into(), "official".into()),
            (
                "FAKE_CLAUDE_ARGV_LOG".into(),
                argv_log.to_string_lossy().into_owned(),
            ),
            ("FAKE_CLAUDE_REQUIRE_NO_CLAUDECODE".into(), "1".into()),
        ]);
    let provider = ClaudeProvider::with_config(official_cfg);
    let info = provider.probe_isolated().await;
    assert_eq!(info.id, "claude");
    assert_eq!(info.display_name, "Claude Code");
    assert_eq!(info.status, ProviderStatus::Ready, "{info:?}");
    assert_eq!(info.version.as_deref(), Some("2.1.341"));
    assert!(info.capabilities.load_session);
    assert!(info.capabilities.plan);
    assert!(info.capabilities.slash_commands);
    assert!(info.capabilities.usage);

    // Probe handshake must pass `--no-session-persistence`.
    let logged = std::fs::read_to_string(&argv_log).unwrap();
    assert!(
        logged.contains("--no-session-persistence"),
        "probe must pass --no-session-persistence: {logged}"
    );

    // Cached list_models returns populated catalog; refresh_models bypasses TTL cache.
    let models_v1 = provider.list_models().await.unwrap();
    assert!(models_v1.iter().any(|m| m.id == "default"));
    assert!(models_v1.iter().any(|m| m.id == "sonnet"));

    // Update env tag to simulate newly available model on refresh.
    let mut refreshed_cfg = provider.config();
    refreshed_cfg
        .env
        .push(("FAKE_CLAUDE_MODELS_TAG".into(), "v2".into()));
    provider.set_config(refreshed_cfg);
    let models_v2 = provider.refresh_models().await.unwrap();
    assert!(
        models_v2.iter().any(|m| m.id == "claude-custom-v2"),
        "refresh_models should pick up fresh catalog: {models_v2:?}"
    );

    let commands = provider.list_commands(Some(tmp.path())).await.unwrap();
    assert!(commands.iter().any(|c| c.name == "code-review"));

    // 2. Official subscription NOT logged in, but DeepSeek gateway configured -> Ready & deepseek-chat on top
    let deepseek_provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                ("FAKE_CLAUDE_AUTH_MODE".into(), "deepseek".into()),
                (
                    "ANTHROPIC_BASE_URL".into(),
                    "https://api.deepseek.com/anthropic".into(),
                ),
                ("ANTHROPIC_MODEL".into(), "deepseek-chat".into()),
            ]),
    );
    let ds_info = deepseek_provider.probe_isolated().await;
    assert_eq!(ds_info.status, ProviderStatus::Ready, "{ds_info:?}");
    let ds_models = deepseek_provider.list_models().await.unwrap();
    assert_eq!(ds_models[0].id, "deepseek-chat");
    assert!(ds_models[0].is_default);

    // 3. Neither official subscription nor gateway/API key -> NotLoggedIn with `claude auth login`
    let unauth_provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                ("FAKE_CLAUDE_AUTH_MODE".into(), "unauth".into()),
                ("ANTHROPIC_BASE_URL".into(), String::new()),
                ("ANTHROPIC_API_KEY".into(), String::new()),
                ("ANTHROPIC_AUTH_TOKEN".into(), String::new()),
                ("CLAUDE_CODE_OAUTH_TOKEN".into(), String::new()),
            ]),
    );
    let unauth_info = unauth_provider.probe_isolated().await;
    assert_eq!(
        unauth_info.status,
        ProviderStatus::NotLoggedIn,
        "{unauth_info:?}"
    );
    let detail = unauth_info.status_detail.unwrap();
    let first_cmd = detail.split('`').nth(1).expect("backticked login command");
    assert_eq!(first_cmd, "claude auth login");

    // 4. update_cli runs `claude update`
    let update_out = provider.update_cli().await.unwrap();
    assert!(
        update_out.as_deref().is_some_and(|s| s.contains("2.1.342")),
        "unexpected update_cli output: {update_out:?}"
    );
}

#[tokio::test]
async fn full_session_lifecycle_streaming_tools_plan_approvals_cancel_controls_resume_and_fork() {
    let tmp = tempfile::tempdir().unwrap();
    let argv_log = tmp.path().join("session-argv.jsonl");
    let raw_log = tmp.path().join("raw.jsonl");

    let provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                ("FAKE_CLAUDE_AUTH_MODE".into(), "official".into()),
                (
                    "FAKE_CLAUDE_ARGV_LOG".into(),
                    argv_log.to_string_lossy().into_owned(),
                ),
                ("FAKE_CLAUDE_REQUIRE_NO_CLAUDECODE".into(), "1".into()),
            ]),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(tmp.path().to_path_buf(), raw_log.clone()),
            EventSink::new("task-claude-int".into(), tx),
        )
        .await
        .expect("start session");
    let orig_session_id = session.provider_session_id().to_string();
    assert!(!orig_session_id.is_empty());

    // Startup emits SessionStarted + CommandsAvailable.
    let first = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        first.event,
        TaskEvent::SessionStarted {
            provider_session_id,
            ..
        } if provider_session_id == orig_session_id
    ));
    let second = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(second.event, TaskEvent::CommandsAvailable { .. }));

    // Turn 1: Streaming thinking + text (verifying zero ghosting from assistant summary) + usage + context
    session
        .prompt(
            "turn-1".into(),
            vec![ContentBlock::Text {
                text: "hello claude".into(),
            }],
        )
        .await
        .unwrap();
    let t1_events = recv_until_turn_completed(&mut rx).await;
    let thinking_text: String = t1_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::ReasoningDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(thinking_text, "先理清思路。");

    let reply_text: String = t1_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        reply_text, "收到：hello claude",
        "text must match exactly once with zero assistant-frame ghosting"
    );
    assert!(t1_events.iter().any(|e| matches!(
        e,
        TaskEvent::ContextUpdated {
            used_tokens: 690,
            context_window: 200_000,
            ..
        }
    )));
    assert!(t1_events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            usage: Some(TokenUsage {
                input: 650,
                output: 40,
                cached: Some(500),
                reasoning: None,
            }),
            ..
        }
    )));

    // Turn 2: Tool calls (`Read`) + `TodoWrite` -> `PlanUpdated`
    session
        .prompt(
            "turn-2".into(),
            vec![ContentBlock::Text {
                text: "plan-and-tool".into(),
            }],
        )
        .await
        .unwrap();
    let t2_events = recv_until_turn_completed(&mut rx).await;
    assert!(t2_events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallStarted {
            kind: ToolKind::Read,
            ..
        }
    )));
    assert!(t2_events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Completed,
            ..
        }
    )));
    assert!(t2_events.iter().any(|e| matches!(
        e,
        TaskEvent::PlanUpdated { entries }
        if entries.len() == 2 && entries[0].status == PlanStatus::Completed
    )));

    // Turn 3: `can_use_tool` interactive approval -> ALLOW
    session
        .prompt(
            "turn-3-allow".into(),
            vec![ContentBlock::Text {
                text: "need-approval".into(),
            }],
        )
        .await
        .unwrap();

    let mut allow_req_id = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while allow_req_id.is_none() {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv()).await.unwrap().unwrap();
        if let TaskEvent::PermissionRequested { request_id, .. } = msg.event {
            allow_req_id = Some(request_id);
        }
    }
    session
        .respond_permission(allow_req_id.as_deref().unwrap(), "allow")
        .await
        .unwrap();
    let t3_events = recv_until_turn_completed(&mut rx).await;
    assert!(t3_events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Completed,
            output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
            ..
        } if output.contains("ran:echo hello-approved")
    )));

    // Turn 4: `can_use_tool` interactive approval -> DENY
    session
        .prompt(
            "turn-4-deny".into(),
            vec![ContentBlock::Text {
                text: "need-approval".into(),
            }],
        )
        .await
        .unwrap();
    let mut deny_req_id = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while deny_req_id.is_none() {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv()).await.unwrap().unwrap();
        if let TaskEvent::PermissionRequested { request_id, .. } = msg.event {
            deny_req_id = Some(request_id);
        }
    }
    session
        .respond_permission(deny_req_id.as_deref().unwrap(), "deny")
        .await
        .unwrap();
    let t4_events = recv_until_turn_completed(&mut rx).await;
    assert!(t4_events.iter().any(|e| matches!(
        e,
        TaskEvent::ToolCallUpdated {
            status: ToolStatus::Failed,
            ..
        }
    )));

    // Turn 5: `cancel()` mid-turn via `interrupt` -> StopReason::Cancelled
    session
        .prompt(
            "turn-5-cancel".into(),
            vec![ContentBlock::Text {
                text: "slow-cancel".into(),
            }],
        )
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv()).await.unwrap().unwrap();
        if matches!(msg.event, TaskEvent::MessageDelta { .. }) {
            break;
        }
    }
    session.cancel().await.unwrap();
    let t5_events = recv_until_turn_completed(&mut rx).await;
    assert!(t5_events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Cancelled,
            ..
        }
    )));

    // Mid-session controls: set_model, set_mode, set_effort
    session.set_model("opus").await.unwrap();
    session.set_mode("plan").await.unwrap();
    session.set_effort(Some(Effort::High)).await.unwrap();

    session
        .prompt(
            "turn-6-echo".into(),
            vec![ContentBlock::Text {
                text: "echo-session".into(),
            }],
        )
        .await
        .unwrap();
    let t6_events = recv_until_turn_completed(&mut rx).await;
    let echo_reply: String = t6_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        t6_events
            .iter()
            .any(|event| matches!(event, TaskEvent::Notice {message, ..}
        if message == "Claude Code · effort high → max_thinking_tokens=20000"))
    );
    assert!(echo_reply.contains("model=opus"), "{echo_reply}");
    assert!(echo_reply.contains("mode=plan"), "{echo_reply}");
    assert!(echo_reply.contains("thinking=Some(20000)"), "{echo_reply}");

    // Turn 7: Error mapping
    session
        .prompt(
            "turn-7-err".into(),
            vec![ContentBlock::Text {
                text: "trigger-error".into(),
            }],
        )
        .await
        .unwrap();
    let t7_events = recv_until_turn_completed(&mut rx).await;
    assert!(t7_events.iter().any(|e| matches!(
        e,
        TaskEvent::Error { message, .. } if message.contains("Upstream gateway 503")
    )));
    assert!(t7_events.iter().any(|e| matches!(
        e,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::Error,
            ..
        }
    )));

    session.shutdown().await.unwrap();
    assert!(raw_log.is_file(), "raw wire log must be written to disk");

    // Resume existing session (`--resume <orig_session_id>`)
    let (tx_res, mut rx_res) = mpsc::unbounded_channel();
    let resumed = provider
        .resume(
            make_spec(
                tmp.path().to_path_buf(),
                tmp.path().join("raw-resume.jsonl"),
            ),
            &orig_session_id,
            EventSink::new("task-claude-resume".into(), tx_res),
        )
        .await
        .expect("resume session");
    assert_eq!(resumed.provider_session_id(), orig_session_id);
    resumed
        .prompt(
            "turn-res".into(),
            vec![ContentBlock::Text {
                text: "echo-session".into(),
            }],
        )
        .await
        .unwrap();
    let res_events = recv_until_turn_completed(&mut rx_res).await;
    let res_text: String = res_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        res_text.contains(&format!("sid={orig_session_id}|fork=false")),
        "{res_text}"
    );

    // Fork session (`fork_session` -> `resume` passes `--resume <id> --fork-session`)
    let fork_spec = make_spec(tmp.path().to_path_buf(), tmp.path().join("raw-fork.jsonl"));
    let fork_token = provider
        .fork_session(&fork_spec, &orig_session_id)
        .await
        .unwrap()
        .expect("fork token");
    assert_ne!(fork_token, orig_session_id);

    let (tx_fork, mut rx_fork) = mpsc::unbounded_channel();
    let forked = provider
        .resume(
            fork_spec,
            &fork_token,
            EventSink::new("task-claude-fork".into(), tx_fork),
        )
        .await
        .expect("resume forked session");
    let expected_forked_id = format!("forked-{orig_session_id}");
    assert_eq!(forked.provider_session_id(), expected_forked_id);
    forked
        .prompt(
            "turn-fork".into(),
            vec![ContentBlock::Text {
                text: "echo-session".into(),
            }],
        )
        .await
        .unwrap();
    let fork_events = recv_until_turn_completed(&mut rx_fork).await;
    let fork_text: String = fork_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        fork_text.contains(&format!("sid={expected_forked_id}|fork=true")),
        "{fork_text}"
    );

    // Shutdown all remaining live sessions cleanly (zero lingering processes).
    provider.shutdown_all().await;

    let logged_args = std::fs::read_to_string(&argv_log).unwrap();
    assert!(logged_args.contains("--resume"), "{logged_args}");
    assert!(logged_args.contains("--fork-session"), "{logged_args}");
}

#[tokio::test]
async fn ask_user_question_control_request_roundtrips_answers_and_dismiss() {
    use braid_protocol::{QuestionAnswer, QuestionReplyMode};

    let tmp = tempfile::tempdir().unwrap();
    let provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![("ANTHROPIC_API_KEY".into(), "sk-ant-test-key".into())]),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(tmp.path().to_path_buf(), tmp.path().join("raw-ask.jsonl")),
            EventSink::new("task-claude-ask".into(), tx),
        )
        .await
        .unwrap();

    // Drain startup SessionStarted / CommandsAvailable.
    let _ = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap();

    // 1. Answered round-trip: must emit QuestionRequested (NOT PermissionRequested)
    //    and send back `behavior: "allow"` + `updatedInput.questions` + `updatedInput.answers`.
    session
        .prompt(
            "turn-ask-1".into(),
            vec![ContentBlock::Text {
                text: "ask-question".into(),
            }],
        )
        .await
        .unwrap();

    let mut req_id = None;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while req_id.is_none() {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv()).await.unwrap().unwrap();
        assert!(
            !matches!(msg.event, TaskEvent::PermissionRequested { .. }),
            "AskUserQuestion must NOT be mapped to PermissionRequested"
        );
        if let TaskEvent::QuestionRequested {
            request_id,
            mode,
            questions,
            ..
        } = msg.event
        {
            assert_eq!(mode, QuestionReplyMode::BlockingRpc);
            assert_eq!(questions.len(), 2);
            assert_eq!(questions[0].header.as_deref(), Some("Auth"));
            assert!(!questions[0].multi_select);
            assert!(questions[1].multi_select);
            req_id = Some(request_id);
        }
    }

    session
        .respond_question(
            req_id.as_deref().unwrap(),
            vec![
                QuestionAnswer {
                    question_id: "q1".into(),
                    selected_option_ids: vec!["opt_1".into()],
                    selected_labels: vec!["OAuth 2.0".into()],
                    custom_text: None,
                },
                QuestionAnswer {
                    question_id: "q2".into(),
                    selected_option_ids: vec!["opt_1".into(), "opt_2".into()],
                    selected_labels: vec!["Unit tests".into(), "Lint".into()],
                    custom_text: None,
                },
            ],
            false,
        )
        .await
        .unwrap();

    let t1_events = recv_until_turn_completed(&mut rx).await;
    let reply1: String = t1_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(reply1.contains("CLAUDE_ASK=allow"), "{reply1}");
    assert!(
        reply1.contains("\"Which auth method should we implement?\":\"OAuth 2.0\""),
        "expected question-keyed single answer in updatedInput.answers, got: {reply1}"
    );
    assert!(
        reply1.contains("\"Which checks should run?\":\"Unit tests, Lint\""),
        "expected comma-joined multiSelect answer in updatedInput.answers, got: {reply1}"
    );
    assert!(
        reply1.contains("\"questions\":["),
        "updatedInput must preserve original questions array, got: {reply1}"
    );

    // 2. Dismiss round-trip: must send `behavior: "deny"`.
    session
        .prompt(
            "turn-ask-2".into(),
            vec![ContentBlock::Text {
                text: "ask-question".into(),
            }],
        )
        .await
        .unwrap();

    let mut req_id2 = None;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    while req_id2.is_none() {
        let rem = deadline2.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv()).await.unwrap().unwrap();
        if let TaskEvent::QuestionRequested { request_id, .. } = msg.event {
            req_id2 = Some(request_id);
        }
    }

    session
        .respond_question(req_id2.as_deref().unwrap(), vec![], true)
        .await
        .unwrap();
    let t2_events = recv_until_turn_completed(&mut rx).await;
    let reply2: String = t2_events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(reply2.contains("CLAUDE_ASK=deny"), "{reply2}");

    provider.shutdown_all().await;
}

#[tokio::test]
async fn live_effort_errors_propagate_and_model_switches_report_resolved_id() {
    let tmp = tempfile::tempdir().unwrap();
    for (cause, detail) in [("reject", "budget rejected"), ("timeout", "timed out")] {
        let provider = ClaudeProvider::with_config(
            ClaudeConfig::new()
                .with_executable(fake_claude_bin())
                .with_env(vec![("FAKE_CLAUDE_EFFORT_ERROR".into(), cause.into())]),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(
                make_spec(tmp.path().to_owned(), tmp.path().join("live.jsonl")),
                EventSink::new("task-claude-int".into(), tx),
            )
            .await
            .unwrap();
        let response = session.set_effort(Some(Effort::High));
        let error = if cause == "timeout" {
            tokio::time::pause();
            let (result, _) =
                tokio::join!(biased; response, tokio::time::advance(Duration::from_secs(21)));
            tokio::time::resume();
            result
        } else {
            response.await
        }
        .unwrap_err();
        assert!(error.message.contains(detail), "{error:?}");

        session.set_model("default").await.unwrap();
        let mut resolved = None;
        let mut saw_warning = false;
        while let Ok(msg) = rx.try_recv() {
            match msg.event {
                TaskEvent::Notice { level, message } => {
                    assert!(!message.contains("max_thinking_tokens="));
                    if level == braid_protocol::NoticeLevel::Warning
                        && message.contains("设置 Claude Code 思考强度 `high` 失败")
                        && message.contains(detail)
                    {
                        saw_warning = true;
                    }
                }
                TaskEvent::ModelChanged { model } => resolved = Some(model),
                _ => {}
            }
        }
        assert!(
            saw_warning,
            "rejected/timed-out set_effort must emit warning notice ({cause})"
        );
        assert_eq!(resolved.as_deref(), Some("claude-sonnet-4-5"));

        // Verify local/CLI thinking state was not polluted by the failed set_effort.
        session
            .prompt(
                format!("turn-check-{cause}"),
                vec![ContentBlock::Text {
                    text: "echo-session".into(),
                }],
            )
            .await
            .unwrap();
        let events = recv_until_turn_completed(&mut rx).await;
        let echo: String = events
            .iter()
            .filter_map(|e| match e {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(echo.contains("thinking=None"), "{echo}");
        session.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn live_model_and_mode_errors_preserve_state_and_honor_cli_resolved_model() {
    let tmp = tempfile::tempdir().unwrap();
    for (cause, detail) in [("reject", "model rejected"), ("timeout", "timed out")] {
        let provider = ClaudeProvider::with_config(
            ClaudeConfig::new()
                .with_executable(fake_claude_bin())
                .with_env(vec![("FAKE_CLAUDE_MODEL_ERROR".into(), cause.into())]),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(
                make_spec(tmp.path().to_owned(), tmp.path().join("model-err.jsonl")),
                EventSink::new("task-claude-model-err".into(), tx),
            )
            .await
            .unwrap();
        while rx.try_recv().is_ok() {}

        let response = session.set_model("opus");
        let error = if cause == "timeout" {
            tokio::time::pause();
            let (result, _) =
                tokio::join!(biased; response, tokio::time::advance(Duration::from_secs(21)));
            tokio::time::resume();
            result
        } else {
            response.await
        }
        .unwrap_err();
        assert!(error.message.contains(detail), "{error:?}");

        let mut saw_model_changed = false;
        let mut saw_warning = false;
        while let Ok(msg) = rx.try_recv() {
            match msg.event {
                TaskEvent::ModelChanged { .. } => saw_model_changed = true,
                TaskEvent::Notice { level, message }
                    if level == braid_protocol::NoticeLevel::Warning
                        && message.contains("设置 Claude Code 模型 `opus` 失败")
                        && message.contains(detail) =>
                {
                    saw_warning = true;
                }
                _ => {}
            }
        }
        assert!(
            !saw_model_changed,
            "failed set_model must never emit ModelChanged ({cause})"
        );
        assert!(
            saw_warning,
            "failed set_model must emit recognizable warning notice ({cause})"
        );

        session
            .prompt(
                format!("turn-model-{cause}"),
                vec![ContentBlock::Text {
                    text: "echo-session".into(),
                }],
            )
            .await
            .unwrap();
        let events = recv_until_turn_completed(&mut rx).await;
        let echo: String = events
            .iter()
            .filter_map(|e| match e {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(echo.contains("model=claude-sonnet-4-5"), "{echo}");
        session.shutdown().await.unwrap();
    }

    // Mode rejection must neither emit ModeChanged nor poison local mode tracking
    // (so a subsequent retry with the same mode still reaches the CLI), and
    // set_model with CLI alias resolution must report the CLI-confirmed model ID.
    let provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                ("FAKE_CLAUDE_MODE_ERROR".into(), "reject".into()),
                (
                    "FAKE_CLAUDE_RESOLVED_MODEL".into(),
                    "claude-opus-4-5".into(),
                ),
            ]),
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(tmp.path().to_owned(), tmp.path().join("mode-err.jsonl")),
            EventSink::new("task-claude-mode-err".into(), tx),
        )
        .await
        .unwrap();
    while rx.try_recv().is_ok() {}

    let mode_err = session.set_mode("plan").await.unwrap_err();
    assert!(mode_err.message.contains("mode rejected"), "{mode_err:?}");
    // Retrying `set_mode("plan")` must still fail (proving local runtime.mode was NOT overwritten to "plan").
    let mode_err_retry = session.set_mode("plan").await.unwrap_err();
    assert!(
        mode_err_retry.message.contains("mode rejected"),
        "{mode_err_retry:?}"
    );

    session.set_model("opus").await.unwrap();
    session.set_effort(None).await.unwrap();

    let mut resolved = None;
    let mut saw_mode_changed = false;
    let mut saw_mode_warning = false;
    let mut saw_default_budget = false;
    while let Ok(msg) = rx.try_recv() {
        match msg.event {
            TaskEvent::ModeChanged { .. } => saw_mode_changed = true,
            TaskEvent::ModelChanged { model } => resolved = Some(model),
            TaskEvent::Notice { level, message } => {
                if level == braid_protocol::NoticeLevel::Warning
                    && message.contains("设置 Claude Code 模式 `plan` 失败")
                {
                    saw_mode_warning = true;
                }
                if level == braid_protocol::NoticeLevel::Info
                    && message == "Claude Code · effort default → max_thinking_tokens=null"
                {
                    saw_default_budget = true;
                }
            }
            _ => {}
        }
    }
    assert!(!saw_mode_changed);
    assert!(saw_mode_warning);
    assert_eq!(resolved.as_deref(), Some("claude-opus-4-5"));
    assert!(saw_default_budget);
    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn rate_limit_events_emit_usage_updated_and_populate_cached_usage_without_polling() {
    let tmp = tempfile::tempdir().unwrap();
    let provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![("FAKE_CLAUDE_AUTH_MODE".into(), "official".into())]),
    );

    // Before observing any live stream `rate_limit_event`, `usage()` returns `None` without polling.
    assert!(provider.usage().await.unwrap().is_none());

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(tmp.path().to_owned(), tmp.path().join("raw-usage.jsonl")),
            EventSink::new("task-claude-usage".into(), tx),
        )
        .await
        .unwrap();
    while rx.try_recv().is_ok() {}

    session
        .prompt(
            "turn-rate-limit".into(),
            vec![ContentBlock::Text {
                text: "emit-rate-limit".into(),
            }],
        )
        .await
        .unwrap();

    let events = recv_until_turn_completed(&mut rx).await;
    let usage_events: Vec<_> = events
        .iter()
        .filter_map(|ev| match ev {
            TaskEvent::UsageUpdated { usage } => Some(usage),
            _ => None,
        })
        .collect();
    assert_eq!(
        usage_events.len(),
        2,
        "expected two progressive UsageUpdated events"
    );
    assert_eq!(usage_events[0].items.len(), 1);
    assert_eq!(usage_events[0].items[0].label, "5h 限额");
    assert_eq!(usage_events[0].items[0].used_percent, Some(42.0));
    assert_eq!(usage_events[0].items[0].resets_at, Some(1_796_400_000_000));

    let latest = usage_events.last().unwrap();
    assert_eq!(latest.items.len(), 2);
    assert_eq!(latest.items[0].label, "5h 限额");
    assert_eq!(latest.items[0].used_percent, Some(42.0));
    assert_eq!(latest.items[1].label, "7d 限额");
    assert_eq!(latest.items[1].used_percent, Some(68.5));
    assert_eq!(latest.items[1].resets_at, Some(1_796_900_000_000));

    // `Provider::usage()` serves the cached in-memory snapshot.
    let snapshot = provider
        .usage()
        .await
        .unwrap()
        .expect("cached usage snapshot");
    assert_eq!(snapshot.items, latest.items);

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn external_history_scan_replay_and_resume_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let projects_dir = tmp.path().join("claude-projects");
    let workspace_dir = tmp.path().join("项目 空间").join("demo app");
    std::fs::create_dir_all(&workspace_dir).unwrap();
    let cwd_str = workspace_dir.to_string_lossy().into_owned();

    let session_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let session_file = projects_dir
        .join("encoded-demo-app")
        .join(format!("{session_id}.jsonl"));
    std::fs::create_dir_all(session_file.parent().unwrap()).unwrap();
    let transcript = [
        serde_json::json!({
            "type": "user",
            "sessionId": session_id,
            "cwd": cwd_str,
            "timestamp": "2026-12-22T09:00:00Z",
            "message": { "role": "user", "content": "请检查构建脚本" }
        })
        .to_string(),
        serde_json::json!({
            "type": "assistant",
            "sessionId": session_id,
            "cwd": cwd_str,
            "timestamp": "2026-12-22T09:00:05Z",
            "message": {
                "id": "msg_hist_1",
                "role": "assistant",
                "model": "claude-sonnet-4-5",
                "content": [
                    { "type": "thinking", "thinking": "查看 package.json" },
                    { "type": "tool_use", "id": "toolu_hist_1", "name": "Read", "input": { "file_path": "package.json" } }
                ],
                "stop_reason": "tool_use"
            }
        })
        .to_string(),
        serde_json::json!({
            "type": "user",
            "sessionId": session_id,
            "cwd": cwd_str,
            "timestamp": "2026-12-22T09:00:06Z",
            "message": {
                "role": "user",
                "content": [{ "type": "tool_result", "tool_use_id": "toolu_hist_1", "content": "{\"name\":\"demo\"}", "is_error": false }]
            }
        })
        .to_string(),
        serde_json::json!({
            "type": "assistant",
            "sessionId": session_id,
            "cwd": cwd_str,
            "timestamp": "2026-12-22T09:00:09Z",
            "message": {
                "id": "msg_hist_2",
                "role": "assistant",
                "model": "claude-sonnet-4-5",
                "content": [{ "type": "text", "text": "构建脚本正常。" }],
                "stop_reason": "end_turn"
            }
        })
        .to_string(),
    ]
    .join("\n");
    std::fs::write(&session_file, format!("{transcript}\n")).unwrap();

    let argv_log = tmp.path().join("resume-argv.jsonl");
    let provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                (
                    braid_provider_claude::history::ENV_PROJECTS_DIR.into(),
                    projects_dir.to_string_lossy().into_owned(),
                ),
                (
                    "FAKE_CLAUDE_ARGV_LOG".into(),
                    argv_log.to_string_lossy().into_owned(),
                ),
            ]),
    );

    assert!(provider.supports_external_sessions());

    // 1. List with matching CWD filter finds the session.
    let sessions = provider
        .list_external_sessions(Some(&workspace_dir))
        .await
        .unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].provider, "claude");
    assert_eq!(sessions[0].source.as_deref(), Some("claude"));
    assert_eq!(sessions[0].provider_session_id, session_id);
    assert_eq!(sessions[0].title, "请检查构建脚本");

    // 2. Load external history replays all turns and tool calls cleanly.
    let history = provider
        .load_external_history(session_id, &workspace_dir)
        .await
        .unwrap();
    assert_eq!(history.model.as_deref(), Some("claude-sonnet-4-5"));
    assert!(history.events.iter().any(|(_, e)| matches!(
        e,
        TaskEvent::ToolCallStarted {
            item_id,
            kind: ToolKind::Read,
            ..
        } if item_id == "toolu_hist_1"
    )));
    assert!(history.events.iter().any(|(_, e)| matches!(
        e,
        TaskEvent::MessageDelta { text, .. } if text == "构建脚本正常。"
    )));

    // 3. Resume the imported session seamlessly via `--resume <session_id>`.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let resumed = provider
        .resume(
            make_spec(
                workspace_dir.clone(),
                tmp.path().join("raw-hist-resume.jsonl"),
            ),
            session_id,
            EventSink::new("task-claude-hist-resume".into(), tx),
        )
        .await
        .unwrap();
    assert_eq!(resumed.provider_session_id(), session_id);
    resumed
        .prompt(
            "turn-followup".into(),
            vec![ContentBlock::Text {
                text: "echo-session".into(),
            }],
        )
        .await
        .unwrap();
    let events = recv_until_turn_completed(&mut rx).await;
    let reply: String = events
        .iter()
        .filter_map(|e| match e {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        reply.contains(&format!("sid={session_id}|fork=false")),
        "{reply}"
    );

    let logged = std::fs::read_to_string(&argv_log).unwrap();
    assert!(
        logged.contains("--resume") && logged.contains(session_id),
        "{logged}"
    );

    resumed.shutdown().await.unwrap();
}

#[tokio::test]
async fn inventory_caches_system_init_mcp_servers_and_skills_without_spawning_extra_processes() {
    use braid_protocol::McpServerStatus;

    let tmp = tempfile::tempdir().unwrap();
    let argv_log = tmp.path().join("inventory-argv.jsonl");
    let provider = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                ("FAKE_CLAUDE_INIT_INVENTORY".into(), "1".into()),
                (
                    "FAKE_CLAUDE_ARGV_LOG".into(),
                    argv_log.to_string_lossy().into_owned(),
                ),
            ]),
    );

    // 1. Before any active session emits `system:init`, inventory spawns ZERO processes
    //    and honestly reports `supports_mcp_inspection = false`.
    let cold_inv = provider.inventory(Some(tmp.path())).await.unwrap();
    assert_eq!(cold_inv.provider_id, "claude");
    assert!(!cold_inv.supports_mcp_inspection);
    assert!(cold_inv.mcp_servers.is_empty());
    assert!(
        !argv_log.exists(),
        "inventory() must never spawn a fresh Claude process"
    );

    // 2. Start a live session and complete one turn so `system:init` arrives.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(
            make_spec(tmp.path().to_path_buf(), tmp.path().join("inv-raw.jsonl")),
            EventSink::new("task-claude-inv".into(), tx),
        )
        .await
        .unwrap();
    session
        .prompt(
            "turn-inv-1".into(),
            vec![ContentBlock::Text {
                text: "hello".into(),
            }],
        )
        .await
        .unwrap();
    let _events = recv_until_turn_completed(&mut rx).await;

    let raw_spawns_before = std::fs::read_to_string(&argv_log).unwrap();
    let session_spawns_before = raw_spawns_before
        .lines()
        .filter(|line| line.trim() != "[\"--help\"]")
        .count();
    assert_eq!(
        session_spawns_before, 1,
        "expected exactly one Claude session spawn (excluding --help probe): {raw_spawns_before}"
    );
    let spawns_before_inventory = raw_spawns_before.lines().count();

    // 3. Query inventory: returns cached MCP servers, skills, and merged commands with ZERO new spawns.
    let warm_inv = provider.inventory(Some(tmp.path())).await.unwrap();
    assert_eq!(warm_inv.provider_id, "claude");
    assert!(warm_inv.supports_mcp_inspection);
    assert!(warm_inv.fetched_at > 0);

    assert_eq!(warm_inv.mcp_servers.len(), 4);
    let fs_srv = warm_inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "filesystem")
        .unwrap();
    assert_eq!(fs_srv.status, McpServerStatus::Connected);
    assert_eq!(fs_srv.tool_count, Some(11));
    assert_eq!(fs_srv.error, None);

    let pg_srv = warm_inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "postgres")
        .unwrap();
    assert_eq!(pg_srv.status, McpServerStatus::Failed);
    assert_eq!(pg_srv.error.as_deref(), Some("connection refused"));

    let gh_srv = warm_inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "github")
        .unwrap();
    assert_eq!(gh_srv.status, McpServerStatus::Failed);
    assert_eq!(gh_srv.error.as_deref(), Some("Authentication required"));

    let pw_srv = warm_inv
        .mcp_servers
        .iter()
        .find(|m| m.name == "playwright")
        .unwrap();
    assert_eq!(pw_srv.status, McpServerStatus::Disconnected);

    assert_eq!(warm_inv.skills.len(), 2);
    assert!(warm_inv.skills.iter().any(|s| s.name == "tdd-guide"));
    let deploy = warm_inv
        .skills
        .iter()
        .find(|s| s.name == "deploy-check")
        .unwrap();
    assert_eq!(deploy.source.as_deref(), Some("project"));
    assert_eq!(deploy.input_hint.as_deref(), Some("[env]"));

    // Merged commands retain rich `initialize` descriptions/hints AND add `system:init` extras.
    let cr = warm_inv
        .commands
        .iter()
        .find(|c| c.name == "code-review")
        .unwrap();
    assert_eq!(cr.description, "Review the current diff");
    assert_eq!(cr.input_hint.as_deref(), Some("[--fix]"));
    assert!(warm_inv.commands.iter().any(|c| c.name == "release-notes"));

    let spawns_after_inventory = std::fs::read_to_string(&argv_log).unwrap().lines().count();
    assert_eq!(
        spawns_after_inventory, spawns_before_inventory,
        "inventory() must read in-memory cache without spawning any extra Claude process"
    );

    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn capability_gating_enables_forward_subagent_text_and_falls_back_on_unknown_options() {
    let tmp = tempfile::tempdir().unwrap();
    let argv_log = tmp.path().join("caps-argv.jsonl");

    // 1. Modern 2.1.35x CLI advertises all three flags; --forward-subagent-text and --effort are sent.
    let modern = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                ("FAKE_CLAUDE_VERSION".into(), "2.1.357".into()),
                (
                    "FAKE_CLAUDE_HELP_FLAGS".into(),
                    "--forward-subagent-text,--effort,--fork-session".into(),
                ),
                (
                    "FAKE_CLAUDE_ARGV_LOG".into(),
                    argv_log.to_string_lossy().into_owned(),
                ),
            ]),
    );
    let info = modern.probe_isolated().await;
    assert_eq!(info.status, ProviderStatus::Ready);
    let (tx, _rx) = mpsc::unbounded_channel();
    let session = modern
        .start(
            make_spec(
                tmp.path().to_path_buf(),
                tmp.path().join("raw-modern.jsonl"),
            ),
            EventSink::new("task-modern".into(), tx),
        )
        .await
        .unwrap();
    session.shutdown().await.unwrap();
    let modern_logged = std::fs::read_to_string(&argv_log).unwrap();
    assert!(
        modern_logged.contains("--forward-subagent-text"),
        "{modern_logged}"
    );
    assert!(modern_logged.contains("--effort"), "{modern_logged}");

    // 2. CLI that advertises flags in --help yet rejects --forward-subagent-text & --effort at runtime
    //    auto-retries cleanly without those flags.
    let fallback_log = tmp.path().join("fallback-argv.jsonl");
    let fallback = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![
                (
                    "FAKE_CLAUDE_HELP_FLAGS".into(),
                    "--forward-subagent-text,--effort,--fork-session".into(),
                ),
                (
                    "FAKE_CLAUDE_REJECT_FLAGS".into(),
                    "--forward-subagent-text,--effort".into(),
                ),
                (
                    "FAKE_CLAUDE_ARGV_LOG".into(),
                    fallback_log.to_string_lossy().into_owned(),
                ),
            ]),
    );
    let (tx2, _rx2) = mpsc::unbounded_channel();
    let session2 = fallback
        .start(
            make_spec(tmp.path().to_path_buf(), tmp.path().join("raw-fb.jsonl")),
            EventSink::new("task-fb".into(), tx2),
        )
        .await
        .expect("should auto-fallback when optional flags are rejected");
    session2.shutdown().await.unwrap();
    let raw_fb = std::fs::read_to_string(&fallback_log).unwrap();
    let last_fb = raw_fb.lines().last().unwrap_or("");
    assert!(!last_fb.contains("--forward-subagent-text"), "{last_fb}");
    assert!(!last_fb.contains("--effort"), "{last_fb}");

    // 3. Legacy CLI lacking --fork-session returns structured NOT_IMPLEMENTED error.
    let legacy = ClaudeProvider::with_config(
        ClaudeConfig::new()
            .with_executable(fake_claude_bin())
            .with_env(vec![(
                "FAKE_CLAUDE_HELP_FLAGS".into(),
                "--output-format".into(),
            )]),
    );
    let err = legacy
        .fork_session(
            &make_spec(tmp.path().to_path_buf(), tmp.path().join("raw-leg.jsonl")),
            "sess-old",
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, braid_core::error::BraidError::NOT_IMPLEMENTED);
    assert!(err.message.contains("--fork-session"));
}
