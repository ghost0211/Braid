//! Live integration tests against a locally installed `codex` CLI (and `agy` CLI
//! for the 3+3 parallel coexistence acceptance test).
//!
//! All tests are marked `#[ignore]` so offline `cargo test` and CI never require
//! network access or installed agent binaries.
//!
//! Run manually with:
//! ```powershell
//! cargo test -p braid-provider-codex -- --ignored --test-threads=1
//! ```
//!
//! Safeguards:
//! - Runs strictly inside disposable temporary git repositories under the OS temp dir.
//! - Uses `codex/gpt-6-luna` / `gemini-4-hydrogen` with `Effort::Low` to conserve quota.
//! - Disables user MCP servers (`-c mcp_servers={}`) and isolates `--gemini-dir` so
//!   personal MCP servers, settings, and user accounts are never touched.
//! - Always calls `shutdown_pool()` to reclaim every spawned child process tree.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, FileChangeKind, PermissionKind, ProviderStatus,
    StopReason, TaskEvent, ToolOutput, ToolStatus,
};
use braid_provider_agy::{AgyConfig, agy_provider_with_config};
use braid_provider_codex::pool::{CodexPoolConfig, ProcessMode};
use braid_provider_codex::probe::meets_minimum_version;
use braid_provider_codex::{
    CodexConfig, CodexProvider, codex_provider, codex_provider_with_config,
};
use serde_json::Value;
use tokio::sync::mpsc;

const CODEX_MODEL: &str = "codex/gpt-6-luna";
const AGY_MODEL: &str = "gemini-4-hydrogen";
const TURN_TIMEOUT: Duration = Duration::from_secs(120);

fn init_temp_git_repo(dir: &Path, files: &[(&str, &str)]) {
    fs::create_dir_all(dir).expect("create repo dir");
    for (rel, body) in files {
        let full = dir.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&full, body).expect("write repo file");
    }

    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git command should execute");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-q"]);
    run(&["config", "user.name", "Braid Test"]);
    run(&["config", "user.email", "test@braid.local"]);
    run(&["add", "-A"]);
    run(&["commit", "-q", "-m", "init"]);
}

fn make_codex_provider(base_dir: &Path, mode: ProcessMode) -> (CodexProvider, PathBuf) {
    let proc_log_dir = base_dir.join("codex-proc-raw");
    let config = CodexConfig::new().with_extra_args(vec!["-c".into(), "mcp_servers={}".into()]);
    let pool_config = CodexPoolConfig {
        process_mode: mode,
        idle_timeout: Duration::from_secs(30),
        request_timeout: Duration::from_secs(60),
        shutdown_grace: Duration::from_secs(3),
        process_log_dir: Some(proc_log_dir.clone()),
    };
    (
        codex_provider_with_config(config, pool_config),
        proc_log_dir,
    )
}

async fn drain_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut stop: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            panic!(
                "timed out waiting for event; collected {} messages",
                out.len()
            );
        }
        match tokio::time::timeout(rem, rx.recv()).await {
            Ok(Some(msg)) => {
                let done = stop(&msg.event);
                out.push(msg);
                if done {
                    return out;
                }
            }
            Ok(None) => panic!("event channel closed prematurely"),
            Err(_) => panic!(
                "timed out waiting for event; collected {} messages",
                out.len()
            ),
        }
    }
}

fn collect_message_text(msgs: &[SinkMessage]) -> String {
    msgs.iter()
        .filter_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
#[ignore = "Requires locally installed codex-cli >= 0.173.0"]
async fn live_probe_and_models() {
    let provider = codex_provider();
    let info = provider.probe().await;

    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "expected Codex Ready, got {:?} ({:?})",
        info.status,
        info.status_detail
    );
    let version = info.version.as_deref().expect("version present");
    assert!(
        meets_minimum_version(version),
        "expected codex >= 0.173.0, got {version}"
    );
    assert!(info.executable.is_some(), "executable path present");
    assert!(info.capabilities.load_session);
    assert!(info.capabilities.set_model);
    assert!(info.capabilities.set_mode);
    assert!(info.capabilities.plan);
    assert!(info.capabilities.usage);

    assert!(provider.cached_models().is_some());
    let models = provider.list_models().await.expect("list_models");
    assert!(!models.is_empty(), "expected non-empty Codex model list");
    assert!(
        models.iter().any(|m| m.is_default),
        "expected default model"
    );
    assert!(
        models.iter().any(|m| m.id == CODEX_MODEL),
        "expected {CODEX_MODEL} in model list: {:?}",
        models.iter().map(|m| &m.id).collect::<Vec<_>>()
    );

    // `usage()` must succeed (returning Some(usage) on OpenAI account or None on custom provider).
    let _ = provider.usage().await.expect("usage() should not error");
}

#[tokio::test]
#[ignore = "Requires locally installed codex-cli >= 0.173.0"]
async fn live_qa_switch_model_and_resume_thread() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    init_temp_git_repo(&repo, &[("README.md", "# Codex Resume Test\n")]);

    let (provider, _) = make_codex_provider(tmp.path(), ProcessMode::Shared);

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let raw_start = tmp.path().join("raw").join("start.jsonl");
    let spec1 = SessionSpec {
        task_id: "live-codex-qa-1".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CODEX_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_start.clone(),
    };

    let session1 = provider
        .start(spec1, EventSink::new("live-codex-qa-1".into(), tx1))
        .await
        .expect("start codex session");
    let thread_id = session1.provider_session_id().to_string();

    let startup1 = drain_until(&mut rx1, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::SessionStarted { .. })
    })
    .await;
    assert!(startup1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::SessionStarted {
            current_model: Some(model),
            current_mode: Some(mode),
            ..
        } if model == CODEX_MODEL && mode == "default"
    )));

    // Turn 1: Q&A remembering a code word for cross-process resume verification.
    session1
        .prompt(
            "t1".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Remember the code word MANGO and reply with only OK."
                    .into(),
            }],
        )
        .await
        .expect("prompt 1");
    let msgs1 = drain_until(&mut rx1, TURN_TIMEOUT, |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(msgs1.iter().any(|m| matches!(
        &m.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            usage: Some(u),
            ..
        } if u.input > 0 && u.output > 0
    )));
    assert!(
        collect_message_text(&msgs1)
            .to_ascii_uppercase()
            .contains("OK")
    );

    // Switch mode and model at runtime.
    session1
        .set_mode("plan")
        .await
        .expect("runtime set_mode(plan)");
    session1
        .set_mode("default")
        .await
        .expect("runtime set_mode(default)");
    session1
        .set_model(CODEX_MODEL)
        .await
        .expect("runtime set_model");

    // Shut down session AND entire pool so resume MUST spawn a fresh codex app-server process.
    session1.shutdown().await.expect("shutdown session 1");
    provider.shutdown_pool().await;
    assert_eq!(provider.active_process_count(), 0);

    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let raw_resume = tmp.path().join("raw").join("resume.jsonl");
    let spec2 = SessionSpec {
        task_id: "live-codex-qa-1".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CODEX_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::AutoEdit,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_resume.clone(),
    };

    let session2 = provider
        .resume(
            spec2,
            &thread_id,
            EventSink::new("live-codex-qa-1".into(), tx2),
        )
        .await
        .expect("resume codex thread in fresh process");
    assert_eq!(session2.provider_session_id(), thread_id);

    session2
        .prompt(
            "t2".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. What was the code word I asked you to remember? Reply with only that single word.".into(),
            }],
        )
        .await
        .expect("prompt 2 after resume");
    let msgs2 = drain_until(&mut rx2, TURN_TIMEOUT, |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    let text2 = collect_message_text(&msgs2);
    assert!(
        text2.to_ascii_uppercase().contains("MANGO"),
        "expected resumed Codex thread to remember MANGO, got: {text2}"
    );

    session2.shutdown().await.expect("shutdown session 2");
    provider.shutdown_pool().await;

    let raw_resume_text = fs::read_to_string(&raw_resume).expect("read resume raw log");
    assert!(
        raw_resume_text.contains("\"method\":\"thread/resume\""),
        "expected thread/resume in raw log"
    );
}

#[tokio::test]
#[ignore = "Requires locally installed codex-cli >= 0.173.0"]
async fn live_file_edit_and_cancel() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    init_temp_git_repo(&repo, &[("hello.txt", "status=alpha\n")]);

    let (provider, _) = make_codex_provider(tmp.path(), ProcessMode::Shared);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "live-codex-edit-cancel".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CODEX_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::AutoEdit,
        extra_args: vec![],
        env: vec![],
        raw_log_path: tmp.path().join("raw").join("edit-cancel.jsonl"),
    };

    let session = provider
        .start(spec, EventSink::new("live-codex-edit-cancel".into(), tx))
        .await
        .expect("start codex session");

    // Turn 1: Real file modification.
    session
        .prompt(
            "t-edit".into(),
            vec![ContentBlock::Text {
                text: "Update hello.txt replacing status=alpha with status=beta using apply_patch."
                    .into(),
            }],
        )
        .await
        .expect("edit prompt");
    let edit_msgs = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;

    assert!(
        edit_msgs.iter().any(|m| matches!(
            &m.event,
            TaskEvent::FileChanged {
                path,
                change: FileChangeKind::Modified,
                unified_diff: Some(diff),
                ..
            } if path == "hello.txt" && diff.contains("status=beta")
        )),
        "expected FileChanged for hello.txt, got: {:?}",
        edit_msgs.iter().map(|m| &m.event).collect::<Vec<_>>()
    );
    let updated = fs::read_to_string(repo.join("hello.txt")).expect("read hello.txt");
    assert!(
        updated.contains("status=beta"),
        "expected hello.txt updated on disk, got: {updated}"
    );

    // Turn 2: Mid-stream cancellation.
    session
        .prompt(
            "t-cancel".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Write a detailed 60-item numbered glossary of algorithms, two full sentences per item.".into(),
            }],
        )
        .await
        .expect("cancel prompt");

    let _first_chunk = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(
            e,
            TaskEvent::MessageDelta { .. }
                | TaskEvent::ReasoningDelta { .. }
                | TaskEvent::TurnCompleted { .. }
        )
    })
    .await;
    session.cancel().await.expect("cancel turn");

    let cancel_msgs = drain_until(&mut rx, Duration::from_secs(30), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        cancel_msgs.iter().any(|m| matches!(
            &m.event,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::Cancelled,
                ..
            }
        )),
        "expected StopReason::Cancelled after cancel(), got: {:?}",
        cancel_msgs.iter().map(|m| &m.event).collect::<Vec<_>>()
    );

    session.shutdown().await.expect("shutdown session");
    provider.shutdown_pool().await;
}

#[tokio::test]
#[ignore = "Requires locally installed codex-cli >= 0.173.0"]
async fn live_command_approval_allow_and_deny() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    init_temp_git_repo(&repo, &[("README.md", "# Approval Test\n")]);

    let (provider, _) = make_codex_provider(tmp.path(), ProcessMode::Shared);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "live-codex-approval".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CODEX_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: tmp.path().join("raw").join("approval.jsonl"),
    };

    let session = provider
        .start(spec, EventSink::new("live-codex-approval".into(), tx))
        .await
        .expect("start codex session");

    // Turn 1: Allow command execution.
    session
        .prompt(
            "t-allow".into(),
            vec![ContentBlock::Text {
                text: "Run the shell command `node -e \"console.log('CODEX_ALLOW_OK')\"` and report its output.".into(),
            }],
        )
        .await
        .expect("allow prompt");

    let allow_wait = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(
            e,
            TaskEvent::PermissionRequested { .. } | TaskEvent::TurnCompleted { .. }
        )
    })
    .await;
    let (allow_req_id, allow_opt_id) = allow_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::PermissionRequested {
                request_id,
                options,
                ..
            } => {
                let opt = options
                    .iter()
                    .find(|o| o.kind == PermissionKind::AllowOnce)
                    .expect("AllowOnce option present");
                Some((request_id.clone(), opt.id.clone()))
            }
            _ => None,
        })
        .expect("expected PermissionRequested for allowed command");

    session
        .respond_permission(&allow_req_id, &allow_opt_id)
        .await
        .expect("respond allow");

    let allow_done = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        allow_done.iter().any(|m| matches!(
            &m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
                ..
            } if output.contains("CODEX_ALLOW_OK")
        )),
        "expected completed terminal output containing CODEX_ALLOW_OK"
    );

    // Turn 2: Deny command execution and confirm side effect never happened.
    session
        .prompt(
            "t-deny".into(),
            vec![ContentBlock::Text {
                text: "Run the shell command `node -e \"require('fs').writeFileSync('denied.txt', 'NO')\"`.".into(),
            }],
        )
        .await
        .expect("deny prompt");

    let deny_wait = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(
            e,
            TaskEvent::PermissionRequested { .. } | TaskEvent::TurnCompleted { .. }
        )
    })
    .await;
    let (deny_req_id, deny_opt_id) = deny_wait
        .iter()
        .find_map(|m| match &m.event {
            TaskEvent::PermissionRequested {
                request_id,
                options,
                ..
            } => {
                let opt = options
                    .iter()
                    .find(|o| o.kind == PermissionKind::RejectOnce)
                    .expect("RejectOnce option present");
                Some((request_id.clone(), opt.id.clone()))
            }
            _ => None,
        })
        .expect("expected PermissionRequested for denied command");

    session
        .respond_permission(&deny_req_id, &deny_opt_id)
        .await
        .expect("respond deny");

    let deny_done = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert!(
        deny_done.iter().any(|m| matches!(
            &m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Failed,
                ..
            }
        )),
        "expected denied command to finish with ToolStatus::Failed"
    );
    assert!(
        !repo.join("denied.txt").exists(),
        "denied command must not have executed"
    );

    session.shutdown().await.expect("shutdown session");
    provider.shutdown_pool().await;
}

#[tokio::test]
#[ignore = "Requires locally installed codex-cli >= 0.173.0 and authenticated agy CLI"]
async fn live_parallel_three_agy_and_three_codex_tasks() {
    let tmp = tempfile::tempdir().unwrap();
    let gemini_dir = tmp.path().join("agy-gemini");
    let agy_log_dir = tmp.path().join("agy-logs");
    fs::create_dir_all(&gemini_dir).unwrap();

    let agy = agy_provider_with_config(
        AgyConfig::new()
            .with_log_dir(&agy_log_dir)
            .with_extra_args(vec![
                "--gemini-dir".into(),
                gemini_dir.to_string_lossy().into_owned(),
                "--include-default-customizations=false".into(),
            ]),
        Default::default(),
    );
    let (codex, _) = make_codex_provider(tmp.path(), ProcessMode::Shared);

    let make_spec = |prefix: &str, idx: usize, model: &str| {
        let repo = tmp.path().join(format!("{prefix}-repo-{idx}"));
        init_temp_git_repo(&repo, &[("README.md", &format!("# {prefix}-{idx}\n"))]);
        SessionSpec {
            task_id: format!("{prefix}-task-{idx}"),
            cwd: repo,
            additional_dirs: Vec::new(),
            model: Some(model.to_string()),
            mode: None,
            effort: Some(Effort::Low),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: tmp.path().join("raw").join(format!("{prefix}-{idx}.jsonl")),
        }
    };

    let (atx1, mut arx1) = mpsc::unbounded_channel();
    let (atx2, mut arx2) = mpsc::unbounded_channel();
    let (atx3, mut arx3) = mpsc::unbounded_channel();
    let (ctx1, mut crx1) = mpsc::unbounded_channel();
    let (ctx2, mut crx2) = mpsc::unbounded_channel();
    let (ctx3, mut crx3) = mpsc::unbounded_channel();

    // Launch all 6 sessions (3 agy + 3 Codex) concurrently.
    let (ar1, ar2, ar3, cr1, cr2, cr3) = tokio::join!(
        agy.start(
            make_spec("agy", 1, AGY_MODEL),
            EventSink::new("agy-task-1".into(), atx1),
        ),
        agy.start(
            make_spec("agy", 2, AGY_MODEL),
            EventSink::new("agy-task-2".into(), atx2),
        ),
        agy.start(
            make_spec("agy", 3, AGY_MODEL),
            EventSink::new("agy-task-3".into(), atx3),
        ),
        codex.start(
            make_spec("codex", 1, CODEX_MODEL),
            EventSink::new("codex-task-1".into(), ctx1),
        ),
        codex.start(
            make_spec("codex", 2, CODEX_MODEL),
            EventSink::new("codex-task-2".into(), ctx2),
        ),
        codex.start(
            make_spec("codex", 3, CODEX_MODEL),
            EventSink::new("codex-task-3".into(), ctx3),
        ),
    );
    let (as1, as2, as3) = (ar1.unwrap(), ar2.unwrap(), ar3.unwrap());
    let (cs1, cs2, cs3) = (cr1.unwrap(), cr2.unwrap(), cr3.unwrap());

    assert_eq!(
        agy.pool().active_process_count().await,
        1,
        "3 agy Ask tasks must share 1 pooled process"
    );
    assert_eq!(
        codex.active_process_count(),
        1,
        "3 Codex Ask tasks must share 1 pooled process"
    );

    // Dispatch all 6 prompts in parallel with unique tokens to prove zero cross-talk.
    let (p1, p2, p3, p4, p5, p6) = tokio::join!(
        as1.prompt(
            "at1".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only AGY_ONE.".into(),
            }],
        ),
        as2.prompt(
            "at2".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only AGY_TWO.".into(),
            }],
        ),
        as3.prompt(
            "at3".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only AGY_THREE.".into(),
            }],
        ),
        cs1.prompt(
            "ct1".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only CODEX_ONE.".into(),
            }],
        ),
        cs2.prompt(
            "ct2".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only CODEX_TWO.".into(),
            }],
        ),
        cs3.prompt(
            "ct3".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only CODEX_THREE.".into(),
            }],
        ),
    );
    p1.unwrap();
    p2.unwrap();
    p3.unwrap();
    p4.unwrap();
    p5.unwrap();
    p6.unwrap();

    let (am1, am2, am3, cm1, cm2, cm3) = tokio::join!(
        drain_until(&mut arx1, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut arx2, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut arx3, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut crx1, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut crx2, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut crx3, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
    );

    assert!(collect_message_text(&am1).contains("AGY_ONE"));
    assert!(collect_message_text(&am2).contains("AGY_TWO"));
    assert!(collect_message_text(&am3).contains("AGY_THREE"));
    assert!(collect_message_text(&cm1).contains("CODEX_ONE"));
    assert!(collect_message_text(&cm2).contains("CODEX_TWO"));
    assert!(collect_message_text(&cm3).contains("CODEX_THREE"));

    // Verify all 6 per-task raw JSONL logs are valid and isolated.
    for (prefix, idx) in [
        ("agy", 1),
        ("agy", 2),
        ("agy", 3),
        ("codex", 1),
        ("codex", 2),
        ("codex", 3),
    ] {
        let log_path = tmp.path().join("raw").join(format!("{prefix}-{idx}.jsonl"));
        let content = fs::read_to_string(&log_path).expect("task raw log exists");
        let lines: Vec<Value> = content
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str::<Value>(l).expect("valid JSONL line"))
            .collect();
        assert!(
            !lines.is_empty(),
            "{prefix}-{idx} raw log must be non-empty"
        );
    }

    as1.shutdown().await.unwrap();
    as2.shutdown().await.unwrap();
    as3.shutdown().await.unwrap();
    cs1.shutdown().await.unwrap();
    cs2.shutdown().await.unwrap();
    cs3.shutdown().await.unwrap();

    agy.shutdown_pool().await;
    codex.shutdown_pool().await;
    assert_eq!(agy.pool().active_process_count().await, 0);
    assert_eq!(codex.active_process_count(), 0);
}
