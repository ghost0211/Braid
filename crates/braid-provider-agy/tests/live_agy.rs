//! Live integration tests against a locally installed and logged-in `agy` CLI.
//!
//! All tests are marked `#[ignore]` so offline `cargo test` and CI never require
//! network access or an installed `agy` binary.
//!
//! Run manually with:
//! ```powershell
//! cargo test -p braid-provider-agy -- --ignored --test-threads=1
//! ```
//!
//! Safeguards:
//! - Runs only inside disposable temporary git repositories under the OS temp dir.
//! - Uses `gemini-4-hydrogen` with `Effort::Low` and minimal prompts to conserve quota.
//! - Isolates `--gemini-dir` into a temp directory per test so user settings, skills,
//!   and conversation history are never modified (Windows keyring auth stays intact).
//! - Never logs out the user's account and always calls `shutdown_pool()` to reclaim
//!   every spawned `agy` process tree.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use braid_acp::{AcpPoolConfig, ProcessMode};
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, FileChangeKind, PermissionKind, ProviderStatus,
    StopReason, TaskEvent, ToolOutput, ToolStatus,
};
use braid_provider_agy::{AgyConfig, AgyProvider, agy_provider, agy_provider_with_config};
use serde_json::Value;
use tokio::sync::mpsc;

const CHEAP_MODEL: &str = "gemini-4-hydrogen";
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

fn make_isolated_provider(
    base_dir: &Path,
    gemini_dir: &Path,
    process_mode: ProcessMode,
) -> (AgyProvider, PathBuf) {
    let agy_log_dir = base_dir.join("agy-logs");
    let proc_log_dir = base_dir.join("proc-raw");
    fs::create_dir_all(gemini_dir).expect("create gemini dir");

    let config = AgyConfig::new()
        .with_log_dir(&agy_log_dir)
        .with_extra_args(vec![
            "--gemini-dir".to_string(),
            gemini_dir.to_string_lossy().into_owned(),
            "--include-default-customizations=false".to_string(),
        ]);
    let pool_config = AcpPoolConfig {
        process_mode,
        idle_timeout: Duration::from_secs(30),
        request_timeout: Duration::from_secs(60),
        shutdown_grace: Duration::from_secs(3),
        process_log_dir: Some(proc_log_dir.clone()),
    };

    (agy_provider_with_config(config, pool_config), proc_log_dir)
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

fn process_log_pids(proc_log_dir: &Path) -> HashSet<u32> {
    fs::read_dir(proc_log_dir)
        .expect("read process log dir")
        .filter_map(|entry| {
            let name = entry.ok()?.file_name().to_string_lossy().into_owned();
            let stem = name.strip_suffix(".jsonl")?;
            let pid_str = stem.rsplit('-').next()?;
            pid_str.parse::<u32>().ok()
        })
        .collect()
}

#[tokio::test]
#[ignore = "Requires locally installed and authenticated agy CLI"]
async fn live_probe_and_models() {
    let provider = agy_provider();
    let info = provider.probe().await;

    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "expected agy Ready, got {:?} ({:?})",
        info.status,
        info.status_detail
    );
    let version = info.version.as_deref().expect("version present");
    assert!(
        version.starts_with("1.5."),
        "expected agy 1.5.x, got {version}"
    );
    assert!(info.executable.is_some(), "executable path present");
    assert!(info.capabilities.load_session);
    assert!(info.capabilities.set_model);
    assert!(info.capabilities.set_mode);
    assert!(info.capabilities.plan);

    // Models should already be cached by `probe()`.
    assert!(provider.flavor().cached_models().is_some());
    let models = provider.list_models().await.expect("list_models");
    assert!(
        models.len() >= 5,
        "expected >= 5 aggregated model families, got {}",
        models.len()
    );
    assert!(
        models.iter().any(|m| m.is_default),
        "expected a default model family"
    );

    let hydrogen = models
        .iter()
        .find(|m| m.id == CHEAP_MODEL)
        .expect("gemini-4-hydrogen family present");
    assert!(hydrogen.efforts.contains(&Effort::Low));
    assert!(hydrogen.efforts.contains(&Effort::High));

    // Verify suffix-less Orchestrator model is preserved with empty efforts.
    let orchestrator = models
        .iter()
        .find(|m| m.id.starts_with("gemini-pro-orchestrator"))
        .expect("suffix-less orchestrator model present");
    assert!(
        orchestrator.efforts.is_empty(),
        "suffix-less model should have empty efforts, got {:?}",
        orchestrator.efforts
    );
}

#[tokio::test]
#[ignore = "Requires locally installed and authenticated agy CLI"]
async fn live_qa_switch_model_and_resume_reapplies_config() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let gemini_dir = tmp.path().join("gemini");
    init_temp_git_repo(&repo, &[("README.md", "# Resume Test\n")]);

    let (provider, _) = make_isolated_provider(tmp.path(), &gemini_dir, ProcessMode::Shared);

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let raw_start = tmp.path().join("raw").join("start.jsonl");
    let spec1 = SessionSpec {
        task_id: "live-qa-1".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CHEAP_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_start.clone(),
    };

    let session1 = provider
        .start(spec1, EventSink::new("live-qa-1".into(), tx1))
        .await
        .expect("start session");
    let sid = session1.provider_session_id().to_string();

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
        } if model == CHEAP_MODEL && mode == "default"
    )));

    // Turn 1: Q&A with a code word so we can verify context survives cross-process resume.
    session1
        .prompt(
            "t1".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Remember the code word PAPAYA and reply with only OK."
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
            usage: Some(_),
            ..
        }
    )));
    let text1 = collect_message_text(&msgs1);
    assert!(
        text1.to_ascii_uppercase().contains("OK"),
        "expected OK reply, got: {text1}"
    );

    // Switch both model family and thought_level at runtime via flat ID, and switch mode.
    session1
        .set_model("gemini-4-carbon-medium")
        .await
        .expect("runtime set_model with effort suffix");
    session1
        .set_mode("accept-edits")
        .await
        .expect("runtime set_mode");

    session1.shutdown().await.expect("shutdown session 1");
    // Shut down the pool completely so `resume` MUST spawn a fresh agy process,
    // exercising cross-process config replay (agy resets model/mode to default on fresh resume).
    provider.shutdown_pool().await;

    // Verify wire log recorded both `model` and `thought_level` set_config_option calls.
    let raw_start_text = fs::read_to_string(&raw_start).expect("read start raw log");
    assert!(
        raw_start_text.contains("\"configId\":\"model\"")
            && raw_start_text.contains("\"value\":\"gemini-4-carbon\""),
        "expected model switch in raw log"
    );
    assert!(
        raw_start_text.contains("\"configId\":\"thought_level\"")
            && raw_start_text.contains("\"value\":\"medium\""),
        "expected thought_level switch in raw log"
    );

    // Resume on a fresh process with persisted task config (hydrogen + low + AutoEdit -> accept-edits).
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let raw_resume = tmp.path().join("raw").join("resume.jsonl");
    let spec2 = SessionSpec {
        task_id: "live-qa-1".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CHEAP_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::AutoEdit,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_resume.clone(),
    };

    let session2 = provider
        .resume(spec2, &sid, EventSink::new("live-qa-1".into(), tx2))
        .await
        .expect("resume session on fresh process");
    assert_eq!(session2.provider_session_id(), sid);

    let startup2 = drain_until(&mut rx2, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::SessionStarted { .. })
    })
    .await;
    assert!(
        startup2.iter().any(|m| matches!(
            &m.event,
            TaskEvent::SessionStarted {
                current_model: Some(model),
                current_mode: Some(mode),
                ..
            } if model == CHEAP_MODEL && mode == "accept-edits"
        )),
        "expected re-applied model/mode after cross-process resume, got: {:?}",
        startup2.iter().map(|m| &m.event).collect::<Vec<_>>()
    );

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
        text2.to_ascii_uppercase().contains("PAPAYA"),
        "expected resumed session to remember PAPAYA, got: {text2}"
    );

    session2.shutdown().await.expect("shutdown session 2");
    provider.shutdown_pool().await;

    let raw_resume_text = fs::read_to_string(&raw_resume).expect("read resume raw log");
    assert!(
        raw_resume_text.contains("\"method\":\"session/resume\""),
        "expected session/resume in raw log"
    );
    assert!(
        raw_resume_text.contains("\"configId\":\"model\"")
            && raw_resume_text.contains("\"configId\":\"thought_level\"")
            && raw_resume_text.contains("\"configId\":\"mode\""),
        "expected model, thought_level, and mode re-applied after resume"
    );
}

#[tokio::test]
#[ignore = "Requires locally installed and authenticated agy CLI"]
async fn live_file_edit_and_cancel() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let gemini_dir = tmp.path().join("gemini");
    init_temp_git_repo(&repo, &[("hello.txt", "status=alpha\n")]);

    let (provider, _) = make_isolated_provider(tmp.path(), &gemini_dir, ProcessMode::Shared);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "live-edit-cancel".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CHEAP_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::AutoEdit,
        extra_args: vec![],
        env: vec![],
        raw_log_path: tmp.path().join("raw").join("edit-cancel.jsonl"),
    };

    let session = provider
        .start(spec, EventSink::new("live-edit-cancel".into(), tx))
        .await
        .expect("start session");

    // Turn 1: File modification.
    session
        .prompt(
            "t-edit".into(),
            vec![ContentBlock::Text {
                text: "Read hello.txt and replace status=alpha with status=beta. Do not run shell commands.".into(),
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
            } if path == "hello.txt" && diff.contains("-status=alpha") && diff.contains("+status=beta")
        )),
        "expected FileChanged for hello.txt, got: {:?}",
        edit_msgs.iter().map(|m| &m.event).collect::<Vec<_>>()
    );
    let updated_content = fs::read_to_string(repo.join("hello.txt")).expect("read hello.txt");
    assert!(
        updated_content.contains("status=beta"),
        "expected hello.txt to be updated on disk, got: {updated_content}"
    );

    // Turn 2: Mid-stream cancellation.
    session
        .prompt(
            "t-cancel".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Write a detailed 50-item numbered glossary of data structures, two full sentences per item.".into(),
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
#[ignore = "Requires locally installed and authenticated agy CLI"]
async fn live_command_approval_allow_and_deny() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    let gemini_dir = tmp.path().join("gemini");
    init_temp_git_repo(&repo, &[("README.md", "# Approval Test\n")]);

    let (provider, _) = make_isolated_provider(tmp.path(), &gemini_dir, ProcessMode::Shared);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "live-approval".into(),
        cwd: repo.clone(),
        additional_dirs: Vec::new(),
        model: Some(CHEAP_MODEL.into()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: tmp.path().join("raw").join("approval.jsonl"),
    };

    let session = provider
        .start(spec, EventSink::new("live-approval".into(), tx))
        .await
        .expect("start session");

    // Turn 1: Allow command execution.
    session
        .prompt(
            "t-allow".into(),
            vec![ContentBlock::Text {
                text: "Run the shell command `node -e \"console.log('LIVE_ALLOW_OK')\"` and report its output.".into(),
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
                assert!(
                    options.iter().any(|o| o.kind == PermissionKind::AllowOnce),
                    "expected AllowOnce option"
                );
                assert!(
                    options.iter().any(|o| o.kind == PermissionKind::RejectOnce),
                    "expected RejectOnce option"
                );
                let opt = options
                    .iter()
                    .find(|o| o.kind == PermissionKind::AllowOnce)
                    .unwrap();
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
            } if output.contains("LIVE_ALLOW_OK")
        )),
        "expected completed terminal output containing LIVE_ALLOW_OK"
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
                    .unwrap();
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
#[ignore = "Requires locally installed and authenticated agy CLI"]
async fn live_process_pool_shares_three_ask_and_isolates_full_auto() {
    let tmp = tempfile::tempdir().unwrap();
    let gemini_dir = tmp.path().join("gemini");
    let (provider, proc_log_dir) =
        make_isolated_provider(tmp.path(), &gemini_dir, ProcessMode::Shared);

    let make_spec = |idx: usize, policy: ApprovalPolicy| {
        let repo = tmp.path().join(format!("repo-{idx}"));
        init_temp_git_repo(&repo, &[("id.txt", &format!("TASK_TOKEN_{idx}\n"))]);
        SessionSpec {
            task_id: format!("pool-task-{idx}"),
            cwd: repo,
            additional_dirs: Vec::new(),
            model: Some(CHEAP_MODEL.into()),
            mode: None,
            effort: Some(Effort::Low),
            approval_policy: policy,
            extra_args: vec![],
            env: vec![],
            raw_log_path: tmp.path().join("raw").join(format!("pool-{idx}.jsonl")),
        }
    };

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let (tx3, mut rx3) = mpsc::unbounded_channel();
    let (tx4, mut rx4) = mpsc::unbounded_channel();

    // Start 3 Ask tasks concurrently: all 3 MUST share 1 agy process.
    let (r1, r2, r3) = tokio::join!(
        provider.start(
            make_spec(1, ApprovalPolicy::Ask),
            EventSink::new("pool-task-1".into(), tx1),
        ),
        provider.start(
            make_spec(2, ApprovalPolicy::Ask),
            EventSink::new("pool-task-2".into(), tx2),
        ),
        provider.start(
            make_spec(3, ApprovalPolicy::Ask),
            EventSink::new("pool-task-3".into(), tx3),
        ),
    );
    let (s1, s2, s3) = (r1.unwrap(), r2.unwrap(), r3.unwrap());

    assert_eq!(
        provider.pool().active_process_count().await,
        1,
        "3 Ask tasks must share exactly 1 pooled agy process"
    );
    let ask_pids = process_log_pids(&proc_log_dir);
    assert_eq!(
        ask_pids.len(),
        1,
        "expected exactly 1 process log PID for 3 Ask tasks, found {ask_pids:?}"
    );

    // Start 1 FullAuto task: MUST spawn a second isolated agy process.
    let s4 = provider
        .start(
            make_spec(4, ApprovalPolicy::FullAuto),
            EventSink::new("pool-task-4".into(), tx4),
        )
        .await
        .expect("start FullAuto task");

    assert_eq!(
        provider.pool().active_process_count().await,
        2,
        "FullAuto task must run in a second isolated agy process"
    );
    let all_pids = process_log_pids(&proc_log_dir);
    assert_eq!(
        all_pids.len(),
        2,
        "expected 2 distinct agy process PIDs (Ask pool + FullAuto pool), found {all_pids:?}"
    );

    // Verify parallel prompts across all 4 tasks stay strictly isolated (zero cross-talk).
    s1.prompt(
        "t1".into(),
        vec![ContentBlock::Text {
            text: "Do not use any tools. Reply with only TOKEN_ONE.".into(),
        }],
    )
    .await
    .unwrap();
    s2.prompt(
        "t2".into(),
        vec![ContentBlock::Text {
            text: "Do not use any tools. Reply with only TOKEN_TWO.".into(),
        }],
    )
    .await
    .unwrap();
    s3.prompt(
        "t3".into(),
        vec![ContentBlock::Text {
            text: "Do not use any tools. Reply with only TOKEN_THREE.".into(),
        }],
    )
    .await
    .unwrap();
    s4.prompt(
        "t4".into(),
        vec![ContentBlock::Text {
            text: "Run `node -e \"console.log('FULLAUTO_SKIP_OK')\"` and report the output.".into(),
        }],
    )
    .await
    .unwrap();

    let (m1, m2, m3, m4) = tokio::join!(
        drain_until(&mut rx1, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut rx2, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut rx3, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut rx4, TURN_TIMEOUT, |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
    );

    assert!(collect_message_text(&m1).contains("TOKEN_ONE"));
    assert!(collect_message_text(&m2).contains("TOKEN_TWO"));
    assert!(collect_message_text(&m3).contains("TOKEN_THREE"));
    // FullAuto must NOT have emitted any PermissionRequested and command must have succeeded.
    assert!(
        !m4.iter()
            .any(|m| matches!(m.event, TaskEvent::PermissionRequested { .. })),
        "FullAuto task must not trigger PermissionRequested"
    );
    assert!(
        m4.iter().any(|m| matches!(
            &m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
                ..
            } if output.contains("FULLAUTO_SKIP_OK")
        )),
        "expected FullAuto command to execute cleanly without approval"
    );

    // Confirm raw logs are split cleanly per task.
    for idx in 1..=4 {
        let log_path = tmp.path().join("raw").join(format!("pool-{idx}.jsonl"));
        let content = fs::read_to_string(&log_path).expect("task raw log exists");
        for line in content.lines().filter(|l| !l.trim().is_empty()) {
            let _: Value = serde_json::from_str(line).expect("valid JSONL line");
        }
    }

    s1.shutdown().await.unwrap();
    s2.shutdown().await.unwrap();
    s3.shutdown().await.unwrap();
    s4.shutdown().await.unwrap();
    provider.shutdown_pool().await;
    assert_eq!(provider.pool().active_process_count().await, 0);
}
