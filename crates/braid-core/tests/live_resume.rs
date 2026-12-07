//! Live `#[ignore]` integration tests for WP-34 against locally installed `agy` and `codex` CLIs.
//!
//! Run manually with:
//! ```powershell
//! cargo test -p braid-core --test live_resume -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! Safeguards:
//! - Runs strictly inside disposable temporary directories (`tempfile::tempdir()`).
//! - Never modifies the Braid repository, user settings, or logged-in accounts.
//! - Uses cheap models (`gemini-4-hydrogen` / `codex/gpt-6-luna`, `Effort::Low`) and minimal prompts.
//! - Isolates `agy` with `--gemini-dir <tmp>` and `--include-default-customizations=false`.
//! - Isolates `codex` with `-c mcp_servers={}`.
//! - Kills ONLY exact child PIDs spawned by this test's isolated pools and drains all pools on exit.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use braid_acp::{AcpPoolConfig, ProcessMode as AcpProcessMode};
use braid_core::lifecycle::INTERRUPTED_RECOVERY_NOTICE;
use braid_core::provider::Provider;
use braid_core::{BraidCore, CoreEvent};
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, Effort, NoticeLevel, StopReason, TaskEvent,
    TaskStatus,
};
use braid_provider_agy::{AgyConfig, AgyProvider, agy_provider_with_config};
use braid_provider_codex::pool::{CodexPoolConfig, ProcessMode as CodexProcessMode};
use braid_provider_codex::{CodexConfig, CodexProvider, codex_provider_with_config};
use braid_store::{Store, TaskRuntimePatch};
use tokio::sync::broadcast;
use tokio::time::timeout;

const AGY_MODEL: &str = "gemini-4-hydrogen";
const CODEX_MODEL: &str = "codex/gpt-6-luna";
const TURN_TIMEOUT: Duration = Duration::from_secs(120);

fn init_temp_git_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("create repo dir");
    fs::write(dir.join("README.md"), "# WP-34 Live Resume Test\n").expect("write README");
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

fn make_isolated_agy(base_dir: &Path, gemini_dir: &Path) -> (Arc<AgyProvider>, PathBuf) {
    let agy_log_dir = base_dir.join("agy-logs");
    let proc_log_dir = base_dir.join("agy-proc-raw");
    fs::create_dir_all(gemini_dir).expect("create gemini dir");
    fs::create_dir_all(&proc_log_dir).expect("create proc log dir");

    let config = AgyConfig::new()
        .with_log_dir(&agy_log_dir)
        .with_extra_args(vec![
            "--gemini-dir".to_string(),
            gemini_dir.to_string_lossy().into_owned(),
            "--include-default-customizations=false".to_string(),
        ]);
    let pool_config = AcpPoolConfig {
        process_mode: AcpProcessMode::Shared,
        idle_timeout: Duration::from_secs(30),
        request_timeout: Duration::from_secs(60),
        shutdown_grace: Duration::from_secs(3),
        process_log_dir: Some(proc_log_dir.clone()),
    };
    (
        Arc::new(agy_provider_with_config(config, pool_config)),
        proc_log_dir,
    )
}

fn make_isolated_codex(base_dir: &Path) -> Arc<CodexProvider> {
    let proc_log_dir = base_dir.join("codex-proc-raw");
    fs::create_dir_all(&proc_log_dir).expect("create codex proc log dir");
    let config = CodexConfig::new().with_extra_args(vec!["-c".into(), "mcp_servers={}".into()]);
    let pool_config = CodexPoolConfig {
        process_mode: CodexProcessMode::Shared,
        idle_timeout: Duration::from_secs(30),
        request_timeout: Duration::from_secs(60),
        shutdown_grace: Duration::from_secs(3),
        process_log_dir: Some(proc_log_dir),
    };
    Arc::new(codex_provider_with_config(config, pool_config))
}

fn process_log_pids(proc_log_dir: &Path) -> HashSet<u32> {
    fs::read_dir(proc_log_dir)
        .expect("read process log dir")
        .filter_map(|entry| {
            let name = entry.ok()?.file_name().to_string_lossy().into_owned();
            let stem = name.strip_suffix(".jsonl")?;
            let pid_str = stem.rsplit('-').next()?;
            pid_str.parse::<u32>().ok().filter(|&pid| pid > 0)
        })
        .collect()
}

fn force_kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F", "/T"])
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).output();
    }
}

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: text.to_owned(),
    }]
}

async fn wait_for_status(
    rx: &mut broadcast::Receiver<CoreEvent>,
    task_id: &str,
    target: TaskStatus,
) -> braid_protocol::Task {
    timeout(TURN_TIMEOUT, async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task)) if task.id == task_id && task.status == target => {
                    return task;
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("CoreEvent channel closed waiting for {task_id} -> {target:?}");
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("Timed out waiting for {task_id} -> {target:?}"))
}

async fn collect_assistant_text_after(core: &BraidCore, task_id: &str, after_seq: u64) -> String {
    let events = core
        .task_events(task_id, after_seq, 2_000)
        .await
        .expect("fetch task events");
    events
        .iter()
        .filter_map(|env| match &env.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
#[ignore = "Requires locally installed and logged-in agy and codex CLIs"]
async fn live_force_kill_restart_recovers_and_resumes_agy_and_codex() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("braid-data");
    let gemini_dir = tmp.path().join("gemini-isolated");
    let repo_agy = tmp.path().join("repo-agy");
    let repo_codex = tmp.path().join("repo-codex");
    init_temp_git_repo(&repo_agy);
    init_temp_git_repo(&repo_codex);

    let git = Git::detect().await.ok();

    // --- Phase 1: Establish agy & Codex tasks, remember code words, then simulate forced kill ---
    let (agy_task_id, agy_sid, codex_task_id, codex_sid) = {
        let store = Store::open_in(&data_dir).await.expect("open store 1");
        let core = BraidCore::with_git(store, git.clone());
        let (agy, agy_proc_dir) = make_isolated_agy(tmp.path(), &gemini_dir);
        let codex = make_isolated_codex(tmp.path());
        core.register_provider(Arc::clone(&agy) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex) as Arc<dyn Provider>);

        let ws_agy = core
            .workspace_add(repo_agy.to_str().unwrap())
            .await
            .expect("add agy workspace");
        let ws_codex = core
            .workspace_add(repo_codex.to_str().unwrap())
            .await
            .expect("add codex workspace");

        let mut rx_agy = core.subscribe();
        let mut rx_codex = core.subscribe();

        let (agy_task, codex_task) = tokio::join!(
            core.task_create(CreateTaskInput {
                workspace_id: ws_agy.id,
                provider: "agy".into(),
                model: Some(AGY_MODEL.into()),
                mode: None,
                effort: Some(Effort::Low),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("Live Resume agy".into()),
                initial_prompt: text_prompt(
                    "Do not use any tools. Remember the project tag ORBIT77 for this test and reply with only OK.",
                ),
            }),
            core.task_create(CreateTaskInput {
                workspace_id: ws_codex.id,
                provider: "codex".into(),
                model: Some(CODEX_MODEL.into()),
                mode: None,
                effort: Some(Effort::Low),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("Live Resume codex".into()),
                initial_prompt: text_prompt(
                    "Do not use any tools. Remember the project tag QUARTZ88 for this test and reply with only OK.",
                ),
            }),
        );
        let agy_task = agy_task.expect("create agy task");
        let codex_task = codex_task.expect("create codex task");

        let (agy_idle, codex_idle) = tokio::join!(
            wait_for_status(&mut rx_agy, &agy_task.id, TaskStatus::Idle),
            wait_for_status(&mut rx_codex, &codex_task.id, TaskStatus::Idle),
        );

        let agy_sid = agy_idle
            .provider_session_id
            .clone()
            .expect("agy session id");
        let codex_sid = codex_idle
            .provider_session_id
            .clone()
            .expect("codex session id");

        // Record exact child PIDs spawned by our isolated pools.
        let agy_pids = process_log_pids(&agy_proc_dir);
        let codex_pid = codex.pool().any_live_connection().and_then(|c| c.pid());
        assert!(!agy_pids.is_empty(), "expected live isolated agy PID");
        assert!(codex_pid.is_some(), "expected live isolated codex PID");

        // Simulate abrupt Braid process death mid-run: stop Phase 1's EventBus first so
        // its in-process tokio worker cannot process late `on_closed` errors after kill
        // (matching real OS process termination), leave both tasks persisted as `Running`,
        // then forcibly kill the isolated child PIDs.
        core.event_bus().shutdown().await;
        core.store()
            .tasks()
            .update_runtime(
                &agy_task.id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Running),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        core.store()
            .tasks()
            .update_runtime(
                &codex_task.id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Running),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        drop(rx_agy);
        drop(rx_codex);
        drop(core);

        for pid in agy_pids {
            force_kill_pid(pid);
        }
        if let Some(pid) = codex_pid {
            force_kill_pid(pid);
        }
        agy.shutdown_pool().await;
        codex.shutdown_pool().await;
        assert_eq!(agy.pool().active_process_count().await, 0);
        assert_eq!(codex.active_process_count(), 0);

        (agy_task.id, agy_sid, codex_task.id, codex_sid)
    };

    // --- Phase 2: Restart Braid on same SQLite Store, recover to Disconnected, resume both ---
    let store2 = Store::open_in(&data_dir).await.expect("open store 2");
    let core2 = BraidCore::with_git(store2, git);
    let (agy2, _) = make_isolated_agy(tmp.path(), &gemini_dir);
    let codex2 = make_isolated_codex(tmp.path());
    core2.register_provider(Arc::clone(&agy2) as Arc<dyn Provider>);
    core2.register_provider(Arc::clone(&codex2) as Arc<dyn Provider>);

    let recovered = core2
        .recover_interrupted_tasks()
        .await
        .expect("recover_interrupted_tasks");
    assert_eq!(recovered.len(), 2);

    for id in [&agy_task_id, &codex_task_id] {
        let task = core2.task_get(id).await.unwrap();
        assert_eq!(task.status, TaskStatus::Disconnected);
        let events = core2.task_events(id, 0, 2_000).await.unwrap();
        assert!(events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message
            } if message == INTERRUPTED_RECOVERY_NOTICE
        )));
    }

    let agy_seq_before = core2.task_get(&agy_task_id).await.unwrap().last_event_seq;
    let codex_seq_before = core2.task_get(&codex_task_id).await.unwrap().last_event_seq;

    let mut rx_agy2 = core2.subscribe();
    let mut rx_codex2 = core2.subscribe();

    let (p_agy, p_codex) = tokio::join!(
        core2.task_prompt(
            &agy_task_id,
            text_prompt(
                "Do not use any tools. What was the project tag I asked you to remember earlier? Reply with only that tag.",
            ),
        ),
        core2.task_prompt(
            &codex_task_id,
            text_prompt(
                "Do not use any tools. What was the project tag I asked you to remember earlier? Reply with only that tag.",
            ),
        ),
    );
    p_agy.expect("resume prompt agy");
    p_codex.expect("resume prompt codex");

    let (agy_done, codex_done) = tokio::join!(
        wait_for_status(&mut rx_agy2, &agy_task_id, TaskStatus::Idle),
        wait_for_status(&mut rx_codex2, &codex_task_id, TaskStatus::Idle),
    );

    core2.event_bus().flush().await;
    assert_eq!(
        agy_done.provider_session_id.as_deref(),
        Some(agy_sid.as_str()),
        "agy must resume original session ID"
    );
    assert_eq!(
        codex_done.provider_session_id.as_deref(),
        Some(codex_sid.as_str()),
        "codex must resume original thread ID"
    );

    let agy_reply = collect_assistant_text_after(&core2, &agy_task_id, agy_seq_before).await;
    let codex_reply = collect_assistant_text_after(&core2, &codex_task_id, codex_seq_before).await;
    assert!(
        agy_reply.to_ascii_uppercase().contains("ORBIT77"),
        "expected agy resumed reply to recall ORBIT77, got: {agy_reply:?}"
    );
    assert!(
        codex_reply.to_ascii_uppercase().contains("QUARTZ88"),
        "expected codex resumed reply to recall QUARTZ88, got: {codex_reply:?}"
    );

    core2.shutdown().await;
    agy2.shutdown_pool().await;
    codex2.shutdown_pool().await;
    assert_eq!(agy2.pool().active_process_count().await, 0);
    assert_eq!(codex2.active_process_count(), 0);
}

#[tokio::test]
#[ignore = "Requires locally installed and logged-in codex CLI"]
async fn live_manual_kill_codex_process_marks_failed_and_retry_recovers_context() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let data_dir = tmp.path().join("braid-data");
    let repo = tmp.path().join("repo-kill");
    init_temp_git_repo(&repo);

    let git = Git::detect().await.ok();
    let store = Store::open_in(&data_dir).await.expect("open store");
    let core = BraidCore::with_git(store, git);
    let codex = make_isolated_codex(tmp.path());
    core.register_provider(Arc::clone(&codex) as Arc<dyn Provider>);

    let ws = core
        .workspace_add(repo.to_str().unwrap())
        .await
        .expect("add workspace");
    let mut rx = core.subscribe();

    // Turn 1: plant a code word in thread history.
    let task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id,
            provider: "codex".into(),
            model: Some(CODEX_MODEL.into()),
            mode: None,
            effort: Some(Effort::Low),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("Live Kill & Retry Codex".into()),
            initial_prompt: text_prompt(
                "Do not use any tools. Remember the project tag COBALT66 for this test and reply with only OK.",
            ),
        })
        .await
        .expect("create codex task");
    let idle = wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    let orig_sid = idle.provider_session_id.clone().expect("thread id");

    // Turn 2: start a longer reply and forcibly kill the exact codex child PID mid-turn.
    let pid = codex
        .pool()
        .any_live_connection()
        .and_then(|c| c.pid())
        .expect("live codex pid");
    core.task_prompt(
        &task.id,
        text_prompt(
            "Do not use any tools. Write a detailed 40-item numbered list explaining prime numbers one by one.",
        ),
    )
    .await
    .expect("start turn 2");
    wait_for_status(&mut rx, &task.id, TaskStatus::Running).await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    force_kill_pid(pid);

    // Core must mark task Failed with a recoverable Error and increment crash count to 1.
    let failed = wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    assert_eq!(failed.status, TaskStatus::Failed);
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 1);

    let after_crash_events = core.task_events(&task.id, 0, 2_000).await.unwrap();
    assert!(after_crash_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Error {
            recoverable: true,
            ..
        }
    )));

    // Retry recovers session cleanly into Idle.
    core.task_retry(&task.id).await.expect("task_retry");
    let retried = wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    assert_eq!(
        retried.provider_session_id.as_deref(),
        Some(orig_sid.as_str())
    );

    // Turn 3 verifies context survived kill + retry and resets consecutive crash counter to 0.
    let seq_before = core.task_get(&task.id).await.unwrap().last_event_seq;
    core.task_prompt(
        &task.id,
        text_prompt(
            "Do not use any tools. What was the project tag I asked you to remember earlier? Reply with only that tag.",
        ),
    )
    .await
    .expect("turn 3");
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    core.event_bus().flush().await;

    let reply = collect_assistant_text_after(&core, &task.id, seq_before).await;
    assert!(
        reply.to_ascii_uppercase().contains("COBALT66"),
        "expected reply after kill+retry to recall COBALT66, got: {reply:?}"
    );
    assert_eq!(
        core.lifecycle().consecutive_crashes(&task.id),
        0,
        "successful turn must reset crash counter"
    );
    let final_events = core.task_events(&task.id, seq_before, 2_000).await.unwrap();
    assert!(final_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));

    core.shutdown().await;
    codex.shutdown_pool().await;
    assert_eq!(codex.active_process_count(), 0);
}
