//! Fault-injection, restart recovery, SSH unverified reconciliation, graceful shutdown,
//! and `bot_stop_all` ordinary-session isolation tests for WP-159 (covering `docs/07-bots-design.md` §7).

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::BraidCore;
use braid_core::bot_runner::{BotRunRecoveryAction, BotRunnerConfig, BotRunnerFaultHook};
use braid_core::error::Result;
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::ssh::SSH_DISCONNECT_NOTICE;
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BotAvatar, BotLimits, BotPlan, BotPlanConfirmInput,
    BotPlanConfirmItem, BotPlanItem, BotReasonCode, BotRun, BotRunMode, BotRunStartInput,
    BotRunStatus, BotSaveInput, BotStepKind, BotStepStatus, BotStopOutcome, BotTarget,
    ContentBlock, CreateTaskInput, ModelInfo, NoticeLevel, ProviderCapabilities, ProviderId,
    ProviderInfo, ProviderStatus, ProviderUsage, SshHostConfig, StopReason, Task, TaskEvent,
    TaskStatus, TokenUsage, TurnId, Workspace,
};
use braid_store::{
    CreateBotRunInput, ManualBotClock, MarkStepRunningInput, RecordPlanDraftInput, StepLaunchClaim,
    Store,
};
use parking_lot::Mutex;
use tokio::sync::{Notify, Semaphore};
use tokio::time::timeout;

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_git_repo(dir: &Path) -> String {
    fs::create_dir_all(dir).expect("create repo dir");
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Braid Recovery Test"]);
    run_git(dir, &["config", "user.email", "recovery@braid.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    run_git(dir, &["config", "commit.gpgsign", "false"]);
    fs::write(dir.join("README.md"), "# Recovery Repo\n").unwrap();
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

fn target(key: &str, provider: &str) -> BotTarget {
    BotTarget {
        key: key.to_owned(),
        label: Some(key.to_owned()),
        provider: provider.to_owned(),
        model: None,
        effort: None,
    }
}

#[derive(Clone)]
enum RecoveryBehavior {
    Reply {
        text: String,
        usage: Option<TokenUsage>,
    },
    HoldUntilCancelled {
        ignore_cancel: bool,
        started: Arc<Notify>,
    },
    HoldUntilReleased {
        started: Arc<Notify>,
        release: Arc<Semaphore>,
        reply: String,
    },
}

struct RecoveryProvider {
    id: ProviderId,
    behavior: Mutex<RecoveryBehavior>,
    launches: AtomicUsize,
}

impl RecoveryProvider {
    fn new(id: &str, behavior: RecoveryBehavior) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_owned(),
            behavior: Mutex::new(behavior),
            launches: AtomicUsize::new(0),
        })
    }

    fn launches(&self) -> usize {
        self.launches.load(Ordering::SeqCst)
    }
}

struct ArcRecoveryProvider(Arc<RecoveryProvider>);

struct RecoverySession {
    provider: Arc<RecoveryProvider>,
    session_id: String,
    sink: EventSink,
    cancel_tx: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

#[async_trait]
impl Provider for ArcRecoveryProvider {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.0.id
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.0.id.clone(),
            display_name: self.0.id.clone(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0".into()),
            executable: Some(self.0.id.clone()),
            capabilities: ProviderCapabilities {
                load_session: false,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: true,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(vec![])
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let session_id = format!("sess-{}-{}", self.0.id, spec.task_id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: session_id.clone(),
                models: vec![],
                modes: vec![],
                current_model: None,
                current_mode: None,
            },
        );
        Ok(Box::new(RecoverySession {
            provider: Arc::clone(&self.0),
            session_id,
            sink,
            cancel_tx: Mutex::new(None),
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        _provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.start(spec, sink).await
    }
}

#[async_trait]
impl ProviderSession for RecoverySession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, _content: Vec<ContentBlock>) -> Result<()> {
        self.provider.launches.fetch_add(1, Ordering::SeqCst);
        let behavior = self.provider.behavior.lock().clone();
        let sink = self.sink.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        *self.cancel_tx.lock() = Some(tx);

        match behavior {
            RecoveryBehavior::Reply { text, usage } => {
                tokio::spawn(async move {
                    let item_id = format!("msg-{turn_id}");
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDelta {
                            item_id: item_id.clone(),
                            text,
                        },
                    );
                    sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage,
                            duration_ms: 20,
                        },
                    );
                });
            }
            RecoveryBehavior::HoldUntilCancelled {
                ignore_cancel,
                started,
            } => {
                tokio::spawn(async move {
                    started.notify_waiters();
                    let _ = rx.await;
                    if !ignore_cancel {
                        sink.emit(
                            Some(turn_id.clone()),
                            TaskEvent::TurnCompleted {
                                turn_id,
                                stop_reason: StopReason::Cancelled,
                                usage: None,
                                duration_ms: 10,
                            },
                        );
                    }
                });
            }
            RecoveryBehavior::HoldUntilReleased {
                started,
                release,
                reply,
            } => {
                tokio::spawn(async move {
                    started.notify_waiters();
                    let _ = release.acquire_owned().await;
                    let item_id = format!("msg-{turn_id}");
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDelta {
                            item_id: item_id.clone(),
                            text: reply,
                        },
                    );
                    sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage: Some(TokenUsage {
                                input: 20,
                                output: 10,
                                cached: None,
                                reasoning: None,
                            }),
                            duration_ms: 20,
                        },
                    );
                });
            }
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if let Some(tx) = self.cancel_tx.lock().take() {
            let _ = tx.send(());
        }
        Ok(())
    }

    async fn set_model(&self, _model: &str) -> Result<()> {
        Ok(())
    }

    async fn set_mode(&self, _mode: &str) -> Result<()> {
        Ok(())
    }

    async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        if let Some(tx) = self.cancel_tx.lock().take() {
            let _ = tx.send(());
        }
        Ok(())
    }
}

struct ConfigurableFaultHook {
    spawn_coordinator: AtomicBool,
    finalize_coordinator: AtomicBool,
    spawn_workers: AtomicBool,
    finalize_workers: AtomicBool,
    coordinator_settled_notify: Arc<Notify>,
    workers_settled_notify: Arc<Notify>,
}

impl ConfigurableFaultHook {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            spawn_coordinator: AtomicBool::new(true),
            finalize_coordinator: AtomicBool::new(true),
            spawn_workers: AtomicBool::new(true),
            finalize_workers: AtomicBool::new(true),
            coordinator_settled_notify: Arc::new(Notify::new()),
            workers_settled_notify: Arc::new(Notify::new()),
        })
    }
}

impl BotRunnerFaultHook for ConfigurableFaultHook {
    fn should_spawn_coordinator(&self, _run: &BotRun) -> bool {
        self.spawn_coordinator.load(Ordering::SeqCst)
    }

    fn should_finalize_coordinator(&self, _run_id: &str) -> bool {
        let allow = self.finalize_coordinator.load(Ordering::SeqCst);
        self.coordinator_settled_notify.notify_waiters();
        allow
    }

    fn should_spawn_workers(&self, _run: &BotRun) -> bool {
        self.spawn_workers.load(Ordering::SeqCst)
    }

    fn should_finalize_workers(&self, _run_id: &str) -> bool {
        let allow = self.finalize_workers.load(Ordering::SeqCst);
        self.workers_settled_notify.notify_waiters();
        allow
    }
}

// ---------------------------------------------------------------------------
// Fault Point 1: Crash after DB persist before launch -> restart NEVER re-dispatches
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fault_crash_after_persist_before_launch_never_redispatches_on_restart() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-fp1");
    let base_commit = init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_600_000_000));
    let hook = ConfigurableFaultHook::new();
    hook.spawn_coordinator.store(false, Ordering::SeqCst);
    hook.spawn_workers.store(false, Ordering::SeqCst);

    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(wt_dir.clone()),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            fault_hook: Some(Arc::clone(&hook) as _),
            ..BotRunnerConfig::default()
        },
    );
    let provider = RecoveryProvider::new(
        "p-fp1",
        RecoveryBehavior::Reply {
            text: "never called".into(),
            usage: None,
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&provider))));
    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // Bot 1: crashes after `create_or_reuse_run` before coordinator launch (`launch_claimed = false`).
    let bot1 = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Bot FP1 Coord".into(),
            avatar: BotAvatar::Bot,
            purpose: "测试落库后启动前崩溃".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-fp1"),
            workers: vec![target("w1", "p-fp1")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run1 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot1.id.clone(),
            request_id: "fp1-coord".into(),
            mode: BotRunMode::Answer,
            goal: "不应在重启后自动重发".into(),
            expected_profile_revision: bot1.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    assert_eq!(run1.status, BotRunStatus::Planning);

    // Bot 2: crashes right after `confirm_plan_and_reserve_workers` before launching 2 workers.
    let bot2 = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Bot FP1 Workers".into(),
            avatar: BotAvatar::Bot,
            purpose: "测试确认预留后启动前崩溃".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-fp1"),
            workers: vec![target("w1", "p-fp1")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let seeded_run2 = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot2.id.clone(),
            request_id: "fp1-workers".into(),
            mode: BotRunMode::Plan,
            goal: "确认后崩溃".into(),
            expected_profile_revision: bot2.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit,
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let awaiting2 = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .record_plan_draft(RecordPlanDraftInput {
            run_id: seeded_run2.id.clone(),
            expected_revision: seeded_run2.revision,
            plan: BotPlan {
                version: 1,
                items: vec![
                    BotPlanItem {
                        id: "it-1".into(),
                        title: "子项 1".into(),
                        target_key: "w1".into(),
                        prompt: "不重发 1".into(),
                        resolved_target: bot2.workers[0].clone(),
                    },
                    BotPlanItem {
                        id: "it-2".into(),
                        title: "子项 2".into(),
                        target_key: "w1".into(),
                        prompt: "不重发 2".into(),
                        resolved_target: bot2.workers[0].clone(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let run2 = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting2.id.clone(),
            expected_revision: awaiting2.revision,
            items: awaiting2
                .plan
                .as_ref()
                .unwrap()
                .items
                .iter()
                .map(|i| BotPlanConfirmItem {
                    id: i.id.clone(),
                    title: i.title.clone(),
                    target_key: i.target_key.clone(),
                    prompt: i.prompt.clone(),
                })
                .collect(),
        })
        .await
        .unwrap();
    assert_eq!(run2.status, BotRunStatus::Executing);
    assert_eq!(provider.launches(), 0);

    core.shutdown().await;

    // Restart fresh BraidCore -> run recover_interrupted_tasks THEN recover_bots_on_startup.
    let rebooted = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            ..BotRunnerConfig::default()
        },
    );
    rebooted.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&provider))));
    let _ = rebooted.recover_interrupted_tasks().await.unwrap();
    let report = rebooted.recover_bots_on_startup().await.unwrap();

    assert_eq!(report.scanned_runs, 2);
    assert_eq!(report.interrupted_runs, 2);
    assert_eq!(
        provider.launches(),
        0,
        "startup recovery must NEVER auto-redispatch unlaunched steps"
    );

    let r1_after = rebooted.bot_run_get(&run1.id).await.unwrap();
    assert_eq!(r1_after.status, BotRunStatus::Interrupted);
    assert_eq!(
        r1_after.reason_code,
        Some(BotReasonCode::InterruptedOnRestart)
    );
    assert_eq!(r1_after.steps[0].status, BotStepStatus::Interrupted);

    let r2_after = rebooted.bot_run_get(&run2.id).await.unwrap();
    assert_eq!(r2_after.status, BotRunStatus::Interrupted);
    for w in r2_after
        .steps
        .iter()
        .filter(|s| s.kind == BotStepKind::Worker)
    {
        assert_eq!(w.status, BotStepStatus::Interrupted);
    }

    // Unlaunched step reservations were released!
    let q1 = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot1.id)
        .await
        .unwrap();
    assert_eq!(q1.steps_used, 0);

    rebooted.shutdown().await;
}

// ---------------------------------------------------------------------------
// Fault Point 2 & 4: Crash after Task created (before completion) + graceful
//                    shutdown leaving unsettled items + SSH disconnect reconciling
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fault_crash_after_task_created_reconciles_local_interrupted_and_ssh_reconciling() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-fp2");
    let base_commit = init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_600_100_000));
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(wt_dir.clone()),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(25),
            shutdown_grace_timeout: Duration::from_millis(300),
            ..BotRunnerConfig::default()
        },
    );

    let started = Arc::new(Notify::new());
    let local_p = RecoveryProvider::new(
        "p-fp2",
        RecoveryBehavior::HoldUntilCancelled {
            ignore_cancel: true,
            started: Arc::clone(&started),
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&local_p))));
    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Local Crash Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "测试建 Task 后关停重启恢复".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-fp2"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let local_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "fp2-local".into(),
            mode: BotRunMode::Answer,
            goal: "执行中途退出".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("managed task must start");

    // Graceful shutdown must drain all BotRunner background tasks cleanly and leave run unsettled.
    core.shutdown().await;
    assert_eq!(core.bots().active_background_task_count().await, 0);
    let unsettled_after_shutdown = store.bots().get_run(&local_run.id).await.unwrap().unwrap();
    assert_eq!(unsettled_after_shutdown.status, BotRunStatus::Planning);

    // Seed a remote SSH Bot Run that suffered an SSH disconnect without TurnCompleted.
    store
        .ssh_hosts()
        .save(&SshHostConfig {
            id: "dev-ssh".into(),
            name: "Dev SSH".into(),
            host: "dev.invalid".into(),
            port: None,
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/dev".into()),
            agy_command: None,
            codex_command: None,
            claude_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
        })
        .await
        .unwrap();
    let remote_ws = Workspace {
        id: "ws-remote-fp2".into(),
        name: "Remote Repo".into(),
        path: "/home/dev/repo".into(),
        ssh_host_id: Some("dev-ssh".into()),
        is_git: true,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 1,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&remote_ws).await.unwrap();
    let remote_bot = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SSH Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "测试 SSH 断连待核实".into(),
            rules: "".into(),
            workspace_id: remote_ws.id.clone(),
            coordinator: target("coordinator", "ssh:dev-ssh:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let remote_run = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "fp2-ssh".into(),
            mode: BotRunMode::Answer,
            goal: "远端执行断连".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let r_step = &remote_run.steps[0];
    let claimed_step = store.bots().claim_step_launch(&r_step.id).await.unwrap();
    assert!(matches!(claimed_step, StepLaunchClaim::Claimed(_)));
    store
        .bots()
        .mark_step_running(MarkStepRunningInput {
            step_id: r_step.id.clone(),
            worktree_path: Some("/home/dev/.local/share/braid/worktrees/wt-1".into()),
            worktree_branch: Some("braid/bot-ssh".into()),
        })
        .await
        .unwrap();
    let r_task_id = r_step.task_id.clone().unwrap();
    let r_turn_id = r_step.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: r_task_id.clone(),
            workspace_id: remote_ws.id.clone(),
            title: "[Bot] SSH".into(),
            provider: "ssh:dev-ssh:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Running,
            unread: false,
            cwd: "/home/dev/.local/share/braid/worktrees/wt-1".into(),
            worktree: None,
            provider_session_id: Some("remote-sess".into()),
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1000,
            updated_at: 1000,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&r_task_id, &r_turn_id, 1000)
        .await
        .unwrap();
    store
        .events()
        .append(
            &r_task_id,
            vec![
                (
                    Some(r_turn_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: r_turn_id.clone(),
                        content: vec![ContentBlock::Text {
                            text: "remote prompt".into(),
                        }],
                    },
                    1000,
                ),
                (
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    1010,
                ),
            ],
        )
        .await
        .unwrap();

    // Restart fresh BraidCore: recover_interrupted_tasks FIRST, then recover_bots_on_startup!
    let rebooted = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            ..BotRunnerConfig::default()
        },
    );
    rebooted.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&local_p))));

    let recovered_tasks = rebooted.recover_interrupted_tasks().await.unwrap();
    assert!(!recovered_tasks.is_empty());

    let bot_report = rebooted.recover_bots_on_startup().await.unwrap();
    assert_eq!(bot_report.scanned_runs, 2);
    assert_eq!(bot_report.interrupted_runs, 1);
    assert_eq!(bot_report.reconciling_runs, 1);

    let local_after = rebooted.bot_run_get(&local_run.id).await.unwrap();
    assert_eq!(local_after.status, BotRunStatus::Interrupted);
    assert_eq!(
        local_p.launches(),
        1,
        "must not re-invoke local provider on restart"
    );

    let remote_after = rebooted.bot_run_get(&remote_run.id).await.unwrap();
    assert_eq!(
        remote_after.status,
        BotRunStatus::Reconciling,
        "SSH disconnect without TurnCompleted must stay Reconciling, never falsely Interrupted"
    );

    // Calling recovery a second time is idempotent (`KeptReconciling`).
    let second_report = rebooted.recover_bots_on_startup().await.unwrap();
    assert!(
        second_report
            .actions
            .iter()
            .any(|(id, a)| id == &remote_run.id && *a == BotRunRecoveryAction::KeptReconciling)
    );

    rebooted.shutdown().await;
}

// ---------------------------------------------------------------------------
// Fault Point 3: Crash after turn completion before aggregation/draft record
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fault_crash_after_turn_completed_before_aggregation_settles_on_restart() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-fp3");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_600_200_000));
    let hook = ConfigurableFaultHook::new();
    hook.finalize_coordinator.store(false, Ordering::SeqCst);
    hook.finalize_workers.store(false, Ordering::SeqCst);

    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(wt_dir.clone()),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(20),
            fault_hook: Some(Arc::clone(&hook) as _),
            ..BotRunnerConfig::default()
        },
    );

    let p_ans = RecoveryProvider::new(
        "p-fp3-ans",
        RecoveryBehavior::Reply {
            text: "已完成的直接答复，汇总前崩溃".into(),
            usage: Some(TokenUsage {
                input: 120,
                output: 80,
                cached: None,
                reasoning: None,
            }),
        },
    );
    let p_plan = RecoveryProvider::new(
        "p-fp3-plan",
        RecoveryBehavior::Reply {
            text: serde_json::json!({
                "version": 1,
                "items": [
                    {"title": "重启补录计划项", "targetKey": "w1", "prompt": "检查补录"}
                ]
            })
            .to_string(),
            usage: Some(TokenUsage {
                input: 150,
                output: 60,
                cached: None,
                reasoning: None,
            }),
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_ans))));
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_plan))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let bot_ans = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "FP3 Answer Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "汇总前崩溃恢复".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-fp3-ans"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bot_plan = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "FP3 Plan Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "草稿落盘前崩溃恢复".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-fp3-plan"),
            workers: vec![target("w1", "p-fp3-ans")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let run_ans = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_ans.id.clone(),
            request_id: "fp3-ans".into(),
            mode: BotRunMode::Answer,
            goal: "直接答复".into(),
            expected_profile_revision: bot_ans.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(10),
        hook.coordinator_settled_notify.notified(),
    )
    .await
    .unwrap();

    let run_plan = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_plan.id.clone(),
            request_id: "fp3-plan".into(),
            mode: BotRunMode::Plan,
            goal: "拆分计划".into(),
            expected_profile_revision: bot_plan.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(10),
        hook.coordinator_settled_notify.notified(),
    )
    .await
    .unwrap();

    // Both runs settled their steps but crashed before Run finalization / record_plan_draft!
    assert_eq!(
        core.bot_run_get(&run_ans.id).await.unwrap().status,
        BotRunStatus::Planning
    );
    assert_eq!(
        core.bot_run_get(&run_plan.id).await.unwrap().status,
        BotRunStatus::Planning
    );

    core.shutdown().await;

    // Restart and recover!
    let rebooted = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(wt_dir.clone()),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            fault_hook: Some(Arc::clone(&hook) as _),
            ..BotRunnerConfig::default()
        },
    );
    rebooted.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_ans))));
    rebooted.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_plan))));

    let _ = rebooted.recover_interrupted_tasks().await.unwrap();
    let report = rebooted.recover_bots_on_startup().await.unwrap();
    assert_eq!(report.scanned_runs, 2);
    assert_eq!(report.settled_runs, 1);
    assert_eq!(report.preserved_awaiting_plan, 1);

    let ans_after = rebooted.bot_run_get(&run_ans.id).await.unwrap();
    assert_eq!(ans_after.status, BotRunStatus::Review);
    assert_eq!(ans_after.result.as_ref().unwrap().usage.total_tokens, 200);

    let plan_after = rebooted.bot_run_get(&run_plan.id).await.unwrap();
    assert_eq!(plan_after.status, BotRunStatus::AwaitingPlan);
    assert_eq!(plan_after.plan.as_ref().unwrap().items.len(), 1);
    assert_eq!(plan_after.steps.len(), 1, "zero workers before confirm");

    // Now confirm the recovered plan, let worker complete and crash before workers finalize!
    let item = &plan_after.plan.as_ref().unwrap().items[0];
    let confirmed = rebooted
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: plan_after.id.clone(),
            expected_revision: plan_after.revision,
            items: vec![BotPlanConfirmItem {
                id: item.id.clone(),
                title: item.title.clone(),
                target_key: item.target_key.clone(),
                prompt: item.prompt.clone(),
            }],
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(10),
        hook.workers_settled_notify.notified(),
    )
    .await
    .unwrap();
    assert_eq!(
        rebooted.bot_run_get(&confirmed.id).await.unwrap().status,
        BotRunStatus::Executing
    );
    rebooted.shutdown().await;

    // Third restart finalizes the completed worker run into Review without re-running!
    let rebooted2 = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            ..BotRunnerConfig::default()
        },
    );
    let _ = rebooted2.recover_interrupted_tasks().await.unwrap();
    let report2 = rebooted2.recover_bots_on_startup().await.unwrap();
    assert_eq!(report2.settled_runs, 1);
    let final_plan = rebooted2.bot_run_get(&confirmed.id).await.unwrap();
    assert_eq!(final_plan.status, BotRunStatus::Review);
    assert_eq!(p_ans.launches(), 2); // 1 for bot_ans + 1 for worker w1 (never re-dispatched)

    rebooted2.shutdown().await;
}

// ---------------------------------------------------------------------------
// Fault Point 5: Restart preserves valid awaitingPlan & cancels missing-workspace awaitingPlan
// ---------------------------------------------------------------------------

#[tokio::test]
async fn restart_preserves_valid_awaiting_plan_and_cancels_invalidated_awaiting_plan() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let repo_a = dir.path().join("repo-a");
    let repo_b = dir.path().join("repo-b");
    let commit_a = init_git_repo(&repo_a);
    let commit_b = init_git_repo(&repo_b);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::with_git(store.clone(), Some(git.clone()));
    let ws_a = core.workspace_add(repo_a.to_str().unwrap()).await.unwrap();
    let ws_b = core.workspace_add(repo_b.to_str().unwrap()).await.unwrap();

    let bot_a = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Valid Bot A".into(),
            avatar: BotAvatar::Bot,
            purpose: "保留待确认计划".into(),
            rules: "".into(),
            workspace_id: ws_a.id.clone(),
            coordinator: target("coordinator", "mock"),
            workers: vec![target("w", "mock")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bot_b = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Invalidated Bot B".into(),
            avatar: BotAvatar::Bot,
            purpose: "项目删除后安全取消".into(),
            rules: "".into(),
            workspace_id: ws_b.id.clone(),
            coordinator: target("coordinator", "mock"),
            workers: vec![target("w", "mock")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let mut run_ids = Vec::new();
    for (bot, commit, req) in [(&bot_a, commit_a, "req-a"), (&bot_b, commit_b, "req-b")] {
        let seeded = store
            .bots()
            .create_or_reuse_run(CreateBotRunInput {
                bot_id: bot.id.clone(),
                request_id: req.into(),
                mode: BotRunMode::Plan,
                goal: "等待确认".into(),
                expected_profile_revision: bot.revision,
                expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
                base_commit: commit,
                base_branch: Some("main".into()),
                coordinator_step_title: "[Bot] coord".into(),
                run_id: None,
                coordinator_step_id: None,
                coordinator_task_id: None,
                coordinator_turn_id: None,
            })
            .await
            .unwrap()
            .run;
        let awaiting = store
            .bots()
            .record_plan_draft(RecordPlanDraftInput {
                run_id: seeded.id.clone(),
                expected_revision: seeded.revision,
                plan: BotPlan {
                    version: 1,
                    items: vec![BotPlanItem {
                        id: format!("item-{req}"),
                        title: "项".into(),
                        target_key: "w".into(),
                        prompt: "执行".into(),
                        resolved_target: bot.workers[0].clone(),
                    }],
                    confirmed_digest: None,
                    confirmed_at: None,
                },
            })
            .await
            .unwrap();
        run_ids.push(awaiting.id);
    }

    // Delete workspace B before restart.
    core.workspace_remove(&ws_b.id).await.unwrap();
    core.shutdown().await;

    let rebooted = BraidCore::with_git(store, Some(git));
    let _ = rebooted.recover_interrupted_tasks().await.unwrap();
    let report = rebooted.recover_bots_on_startup().await.unwrap();
    assert_eq!(report.preserved_awaiting_plan, 1);
    assert_eq!(report.cancelled_runs, 1);

    assert_eq!(
        rebooted.bot_run_get(&run_ids[0]).await.unwrap().status,
        BotRunStatus::AwaitingPlan
    );
    let cancelled_b = rebooted.bot_run_get(&run_ids[1]).await.unwrap();
    assert_eq!(cancelled_b.status, BotRunStatus::Cancelled);
    assert_eq!(
        cancelled_b.reason_code,
        Some(BotReasonCode::WorkspaceMissing)
    );

    rebooted.shutdown().await;
}

// ---------------------------------------------------------------------------
// Fault Point 6: `bot_stop_all` handles Stopped vs Unverified (cancel timeout),
//                and NEVER touches ordinary non-Bot sessions; graceful exit leaks 0 tasks
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stop_all_reports_stopped_and_unverified_without_harming_ordinary_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-stop-all");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            cancel_confirm_timeout: Duration::from_millis(250),
            liveness_poll_interval: Duration::from_millis(25),
            shutdown_grace_timeout: Duration::from_millis(300),
            ..BotRunnerConfig::default()
        },
    );

    let ord_started = Arc::new(Notify::new());
    let ord_release = Arc::new(Semaphore::new(0));
    let p_ordinary = RecoveryProvider::new(
        "p-ordinary",
        RecoveryBehavior::HoldUntilReleased {
            started: Arc::clone(&ord_started),
            release: Arc::clone(&ord_release),
            reply: "ordinary task still alive and completed".into(),
        },
    );

    let b1_started = Arc::new(Notify::new());
    let p_cancellable = RecoveryProvider::new(
        "p-cancel-ok",
        RecoveryBehavior::HoldUntilCancelled {
            ignore_cancel: false,
            started: Arc::clone(&b1_started),
        },
    );

    let b2_started = Arc::new(Notify::new());
    let p_hung = RecoveryProvider::new(
        "p-cancel-hung",
        RecoveryBehavior::HoldUntilCancelled {
            ignore_cancel: true,
            started: Arc::clone(&b2_started),
        },
    );

    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_ordinary))));
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_cancellable))));
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_hung))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // 1. Start an ordinary non-Bot session.
    let ordinary_task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "p-ordinary".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("普通用户会话".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "不要被 bot_stop_all 停止".into(),
            }],
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(10), ord_started.notified())
        .await
        .unwrap();

    // 2. Start Bot 1 (cancellable) and Bot 2 (hung provider ignoring cancel).
    let bot1 = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Cancellable Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "可正常取消".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-cancel-ok"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bot2 = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Hung Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "取消超时标待核实".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-cancel-hung"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let run1 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot1.id.clone(),
            request_id: "stop-all-b1".into(),
            mode: BotRunMode::Answer,
            goal: "可取消任务".into(),
            expected_profile_revision: bot1.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let run2 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot2.id.clone(),
            request_id: "stop-all-b2".into(),
            mode: BotRunMode::Answer,
            goal: "卡死任务".into(),
            expected_profile_revision: bot2.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    timeout(Duration::from_secs(10), b1_started.notified())
        .await
        .unwrap();
    timeout(Duration::from_secs(10), b2_started.notified())
        .await
        .unwrap();

    // 3. Call `bot_stop_all()`!
    let report = core.bot_stop_all().await.unwrap();
    assert_eq!(report.requested_count, 2);
    assert_eq!(report.unverified_count, 1);

    let item1 = report.items.iter().find(|i| i.run_id == run1.id).unwrap();
    assert_eq!(item1.outcome, BotStopOutcome::Stopped);
    assert_eq!(item1.status, BotRunStatus::Cancelled);
    assert!(!item1.affected_task_ids.contains(&ordinary_task.id));

    let item2 = report.items.iter().find(|i| i.run_id == run2.id).unwrap();
    assert_eq!(item2.outcome, BotStopOutcome::Unverified);
    assert_eq!(item2.status, BotRunStatus::Reconciling);
    assert_eq!(item2.reason_code, Some(BotReasonCode::StopUnverified));
    assert!(!item2.affected_task_ids.contains(&ordinary_task.id));

    // 4. Ordinary task is completely untouched and completes cleanly once released!
    let ord_still_running = core.task_get(&ordinary_task.id).await.unwrap();
    assert_eq!(ord_still_running.status, TaskStatus::Running);

    ord_release.add_permits(1);
    timeout(Duration::from_secs(10), async {
        loop {
            let t = core.task_get(&ordinary_task.id).await.unwrap();
            if t.status == TaskStatus::Idle {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("ordinary task must complete cleanly after bot_stop_all");

    // 5. Graceful shutdown drains even hung Bot watchers with zero dangling background tasks.
    core.shutdown().await;
    assert_eq!(core.bots().active_background_task_count().await, 0);
}

// ---------------------------------------------------------------------------
// Fault Point 7: Single-step timeout (cancellable -> Failed(StepTimedOut);
//                hung cancel -> Reconciling(StopUnverified))
// ---------------------------------------------------------------------------

#[tokio::test]
async fn step_timeout_cancels_cleanly_or_marks_reconciling_when_unverified() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-timeout");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            step_timeout_override: Some(Duration::from_millis(120)),
            cancel_confirm_timeout: Duration::from_millis(200),
            liveness_poll_interval: Duration::from_millis(20),
            shutdown_grace_timeout: Duration::from_millis(300),
            ..BotRunnerConfig::default()
        },
    );

    let p_ok = RecoveryProvider::new(
        "p-to-ok",
        RecoveryBehavior::HoldUntilCancelled {
            ignore_cancel: false,
            started: Arc::new(Notify::new()),
        },
    );
    let p_hung = RecoveryProvider::new(
        "p-to-hung",
        RecoveryBehavior::HoldUntilCancelled {
            ignore_cancel: true,
            started: Arc::new(Notify::new()),
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_ok))));
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_hung))));
    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    let bot_ok = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Timeout OK Bot".into(),
            avatar: BotAvatar::Wrench,
            purpose: "超时可取消".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-to-ok"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bot_hung = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Timeout Hung Bot".into(),
            avatar: BotAvatar::Wrench,
            purpose: "超时取消无响应标待核实".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-to-hung"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let r_ok = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_ok.id.clone(),
            request_id: "to-ok".into(),
            mode: BotRunMode::Answer,
            goal: "触发单步超时".into(),
            expected_profile_revision: bot_ok.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let r_hung = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_hung.id.clone(),
            request_id: "to-hung".into(),
            mode: BotRunMode::Answer,
            goal: "触发超时且取消无响应".into(),
            expected_profile_revision: bot_hung.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    let ok_final = timeout(Duration::from_secs(10), async {
        loop {
            let cur = core.bot_run_get(&r_ok.id).await.unwrap();
            if cur.status.has_released_slot() {
                return cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(ok_final.status, BotRunStatus::Failed);
    assert_eq!(ok_final.reason_code, Some(BotReasonCode::StepTimedOut));

    let hung_final = timeout(Duration::from_secs(10), async {
        loop {
            let cur = core.bot_run_get(&r_hung.id).await.unwrap();
            if cur.status == BotRunStatus::Reconciling {
                return cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(hung_final.status, BotRunStatus::Reconciling);
    assert_eq!(hung_final.reason_code, Some(BotReasonCode::StopUnverified));

    core.shutdown().await;
    assert_eq!(core.bots().active_background_task_count().await, 0);
}

// ---------------------------------------------------------------------------
// WP-163 BUG-03 Regression: `max_parallel = 1` + 2 Workers + Worker 1 times out
//                           with hung cancel -> strictly 1 worker launch!
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp163_bug03_worker_timeout_unverified_never_exceeds_max_parallel() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-bug03");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_800_000_000));
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            step_timeout_override: Some(Duration::from_millis(120)),
            cancel_confirm_timeout: Duration::from_millis(200),
            liveness_poll_interval: Duration::from_millis(20),
            shutdown_grace_timeout: Duration::from_millis(300),
            ..BotRunnerConfig::default()
        },
    );

    let p_coord = RecoveryProvider::new(
        "p-bug03-coord",
        RecoveryBehavior::Reply {
            text: serde_json::json!({
                "version": 1,
                "items": [
                    {"title": "Worker 1 超时卡死", "targetKey": "w1", "prompt": "步骤 1"},
                    {"title": "Worker 2 严禁挤占启动", "targetKey": "w1", "prompt": "步骤 2"}
                ]
            })
            .to_string(),
            usage: Some(TokenUsage {
                input: 40,
                output: 20,
                cached: None,
                reasoning: None,
            }),
        },
    );
    let w1_started = Arc::new(Notify::new());
    let p_hung_worker = RecoveryProvider::new(
        "p-bug03-hung",
        RecoveryBehavior::HoldUntilCancelled {
            ignore_cancel: true,
            started: Arc::clone(&w1_started),
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_coord))));
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_hung_worker))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-03 并发上限 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "max_parallel=1 时待核实步骤绝不释放并发槽".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-bug03-coord"),
            workers: vec![target("w1", "p-bug03-hung")],
            limits: BotLimits {
                max_workers: 2,
                max_parallel: 1,
                timeout_minutes: 30,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "bug03-parallel-cap".into(),
            mode: BotRunMode::Plan,
            goal: "验证待核实不突破并发限制".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting = timeout(Duration::from_secs(10), async {
        loop {
            let cur = core.bot_run_get(&run.id).await.unwrap();
            if cur.status == BotRunStatus::AwaitingPlan {
                return cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let items: Vec<BotPlanConfirmItem> = awaiting
        .plan
        .as_ref()
        .unwrap()
        .items
        .iter()
        .map(|i| BotPlanConfirmItem {
            id: i.id.clone(),
            title: i.title.clone(),
            target_key: i.target_key.clone(),
            prompt: i.prompt.clone(),
        })
        .collect();

    let _ = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting.id.clone(),
            expected_revision: awaiting.revision,
            items,
        })
        .await
        .unwrap();

    let rec_run = timeout(Duration::from_secs(10), async {
        loop {
            let cur = core.bot_run_get(&awaiting.id).await.unwrap();
            if cur.status == BotRunStatus::Reconciling {
                return cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    // Give dispatcher extra time to prove Worker 2 will NEVER launch after Worker 1 enters Reconciling.
    tokio::time::sleep(Duration::from_millis(250)).await;
    let rec_stable = core.bot_run_get(&rec_run.id).await.unwrap();

    assert_eq!(
        p_hung_worker.launches(),
        1,
        "BUG-03: max_parallel=1 must launch STRICTLY 1 worker when Worker 1 enters Reconciling"
    );
    let coord = rec_stable.steps.iter().find(|s| s.ordinal == 0).unwrap();
    let w1 = rec_stable.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let w2 = rec_stable.steps.iter().find(|s| s.ordinal == 2).unwrap();
    assert_eq!(coord.status, BotStepStatus::Completed);
    assert_eq!(w1.status, BotStepStatus::Reconciling);
    assert_eq!(w1.reason_code, Some(BotReasonCode::StopUnverified));
    assert_eq!(w2.status, BotStepStatus::Blocked);
    assert_eq!(w2.reason_code, Some(BotReasonCode::ReconciliationPending));
    assert!(w2.started_at.is_none());

    // Unused daily step reservation for unstarted Worker 2 must have been released (coord + W1 = 2).
    let daily = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    assert_eq!(daily.steps_used, 2);

    // User can subsequently release the slot via `bot_run_reconcile(ConfirmStopped)`.
    let confirmed = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: rec_stable.id.clone(),
            expected_revision: rec_stable.revision,
            action: braid_protocol::BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(confirmed.status, BotRunStatus::Interrupted);
    assert!(confirmed.status.has_released_slot());

    core.shutdown().await;
    assert_eq!(core.bots().active_background_task_count().await, 0);
}

// ---------------------------------------------------------------------------
// WP-163 BUG-04 Regression: SSH disconnect -> Reconciling -> double cancel stays
//                           Reconciling -> ActiveRunExists -> Reprobe -> ConfirmStopped ->
//                           slot released & new run succeeds!
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp163_bug04_ssh_reconciling_reprobe_and_confirm_stopped_releases_slot() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-bug04");
    let base_commit = init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_810_000_000));

    // Seed an SSH host + remote workspace + remote Bot Run that suffered SSH disconnect.
    store
        .ssh_hosts()
        .save(&SshHostConfig {
            id: "bug04-ssh".into(),
            name: "BUG-04 SSH".into(),
            host: "bug04.invalid".into(),
            port: None,
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/dev".into()),
            agy_command: None,
            codex_command: None,
            claude_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
        })
        .await
        .unwrap();
    let remote_ws = Workspace {
        id: "ws-remote-bug04".into(),
        name: "Remote Repo BUG-04".into(),
        path: "/home/dev/repo".into(),
        ssh_host_id: Some("bug04-ssh".into()),
        is_git: true,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 1,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&remote_ws).await.unwrap();

    let remote_bot = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-04 SSH Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "验证 SSH 待核实可通过 bot_run_reconcile 解除占槽".into(),
            rules: "".into(),
            workspace_id: remote_ws.id.clone(),
            coordinator: target("coordinator", "ssh:bug04-ssh:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let remote_run = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "bug04-ssh-1".into(),
            mode: BotRunMode::Answer,
            goal: "远端 SSH 断连待核实".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let r_step = &remote_run.steps[0];
    assert!(matches!(
        store.bots().claim_step_launch(&r_step.id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    store
        .bots()
        .mark_step_running(MarkStepRunningInput {
            step_id: r_step.id.clone(),
            worktree_path: Some("/home/dev/.local/share/braid/worktrees/wt-bug04".into()),
            worktree_branch: Some("braid/bot-bug04".into()),
        })
        .await
        .unwrap();
    let r_task_id = r_step.task_id.clone().unwrap();
    let r_turn_id = r_step.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: r_task_id.clone(),
            workspace_id: remote_ws.id.clone(),
            title: "[Bot] SSH".into(),
            provider: "ssh:bug04-ssh:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Running,
            unread: false,
            cwd: "/home/dev/.local/share/braid/worktrees/wt-bug04".into(),
            worktree: None,
            provider_session_id: Some("remote-sess-bug04".into()),
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1000,
            updated_at: 1000,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&r_task_id, &r_turn_id, 1000)
        .await
        .unwrap();
    store
        .events()
        .append(
            &r_task_id,
            vec![
                (
                    Some(r_turn_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: r_turn_id.clone(),
                        content: vec![ContentBlock::Text {
                            text: "remote prompt".into(),
                        }],
                    },
                    1000,
                ),
                (
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    1010,
                ),
            ],
        )
        .await
        .unwrap();

    // 1. Restart recovery puts the SSH run into `Reconciling`.
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(wt_dir.clone()),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            cancel_confirm_timeout: Duration::from_millis(200),
            ..BotRunnerConfig::default()
        },
    );
    let _ = core.recover_interrupted_tasks().await.unwrap();
    let report = core.recover_bots_on_startup().await.unwrap();
    assert_eq!(report.reconciling_runs, 1);

    // 2. Two `bot_run_cancel` calls MUST keep the run in `Reconciling` (`StopUnverified`).
    let cancel1 = core.bot_run_cancel(&remote_run.id).await.unwrap();
    assert_eq!(cancel1.status, BotRunStatus::Reconciling);
    assert_eq!(cancel1.reason_code, Some(BotReasonCode::StopUnverified));

    let cancel2 = core.bot_run_cancel(&remote_run.id).await.unwrap();
    assert_eq!(cancel2.status, BotRunStatus::Reconciling);
    assert_eq!(cancel2.reason_code, Some(BotReasonCode::StopUnverified));

    // 3. New `bot_run_start` MUST fail with `ActiveRunExists`.
    let blocked_err = core
        .bot_run_start(BotRunStartInput {
            bot_id: remote_bot.id.clone(),
            request_id: "bug04-ssh-blocked".into(),
            mode: BotRunMode::Answer,
            goal: "占槽期间发起新委托".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert_eq!(blocked_err.code, "conflict");
    assert!(blocked_err.message.contains("[activeRunExists]"));

    // 4. `bot_run_reconcile(Reprobe)` with stale revision fails with `RevisionMismatch`.
    let stale_err = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: cancel2.id.clone(),
            expected_revision: cancel2.revision + 7,
            action: braid_protocol::BotReconcileAction::Reprobe,
        })
        .await
        .unwrap_err();
    assert_eq!(stale_err.code, "conflict");
    assert!(stale_err.message.contains("[revisionMismatch]"));

    // 5. `bot_run_reconcile(Reprobe)` while still unverified keeps `Reconciling`, bumps revision,
    //    and writes a redacted `RunReconciled` audit.
    let reprobed = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: cancel2.id.clone(),
            expected_revision: cancel2.revision,
            action: braid_protocol::BotReconcileAction::Reprobe,
        })
        .await
        .unwrap();
    assert_eq!(reprobed.status, BotRunStatus::Reconciling);
    assert_eq!(reprobed.revision, cancel2.revision + 1);

    // 6. `bot_run_reconcile(ConfirmStopped)` transitions to `Interrupted`, releases slot,
    //    and writes redacted `RunReconciled` + `RunInterrupted` audits!
    let settled = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: reprobed.id.clone(),
            expected_revision: reprobed.revision,
            action: braid_protocol::BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(settled.status, BotRunStatus::Interrupted);
    assert!(settled.status.has_released_slot());
    let settled_res = settled.result.as_ref().unwrap();
    assert_eq!(
        settled_res.verification_status,
        braid_protocol::BotVerificationStatus::Unverified
    );
    assert!(!settled_res.has_verification_evidence);

    let ssh_audits = store
        .bots()
        .list_audit(braid_store::BotAuditQuery {
            bot_id: Some(remote_bot.id.clone()),
            run_id: Some(settled.id.clone()),
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(
        ssh_audits
            .iter()
            .any(|a| a.action == braid_protocol::BotAuditAction::RunReconciled)
    );
    assert!(
        ssh_audits
            .iter()
            .any(|a| a.action == braid_protocol::BotAuditAction::RunInterrupted)
    );

    // 7. Reprobe when persisted `TurnCompleted` arrives later -> automatically settles to `Review`
    //    and releases slot!
    let remote_run2 = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "bug04-ssh-reprobe-settle".into(),
            mode: BotRunMode::Answer,
            goal: "补齐持久化终态后 Reprobe 自动结算".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH 2".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .expect("slot must be free after ConfirmStopped")
        .run;
    let s2 = &remote_run2.steps[0];
    store.bots().claim_step_launch(&s2.id).await.unwrap();
    store
        .bots()
        .mark_step_running(MarkStepRunningInput {
            step_id: s2.id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let t2_id = s2.task_id.clone().unwrap();
    let turn2_id = s2.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: t2_id.clone(),
            workspace_id: remote_ws.id.clone(),
            title: "[Bot] SSH 2".into(),
            provider: "ssh:bug04-ssh:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: "/home/dev/repo".into(),
            worktree: None,
            provider_session_id: Some("remote-sess-2".into()),
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 2000,
            updated_at: 2000,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store.turns().insert(&t2_id, &turn2_id, 2000).await.unwrap();
    store
        .events()
        .append(
            &t2_id,
            vec![
                (
                    Some(turn2_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn2_id.clone(),
                        content: vec![ContentBlock::Text { text: "go".into() }],
                    },
                    2000,
                ),
                (
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    2010,
                ),
            ],
        )
        .await
        .unwrap();
    let rec2 = store
        .bots()
        .mark_run_reconciling(braid_store::MarkRunReconcilingInput {
            run_id: remote_run2.id.clone(),
            expected_revision: None,
            step_ids: vec![s2.id.clone()],
            reason_code: BotReasonCode::ReconciliationPending,
            error: Some("断连待核实".into()),
        })
        .await
        .unwrap();

    // Persist authoritative assistant output + TurnCompleted event.
    store
        .events()
        .append(
            &t2_id,
            vec![
                (
                    Some(turn2_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: "msg-ssh-2".into(),
                        text: "远端补齐的最终答复".into(),
                    },
                    2020,
                ),
                (
                    Some(turn2_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id: turn2_id.clone(),
                        stop_reason: StopReason::EndTurn,
                        usage: Some(TokenUsage {
                            input: 90,
                            output: 40,
                            cached: None,
                            reasoning: None,
                        }),
                        duration_ms: 20,
                    },
                    2030,
                ),
            ],
        )
        .await
        .unwrap();

    let reprobe_settled = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: rec2.id.clone(),
            expected_revision: rec2.revision,
            action: braid_protocol::BotReconcileAction::Reprobe,
        })
        .await
        .unwrap();
    assert_eq!(reprobe_settled.status, BotRunStatus::Review);
    assert_eq!(reprobe_settled.steps[0].status, BotStepStatus::Completed);
    assert_eq!(
        reprobe_settled.steps[0].summary.as_deref(),
        Some("远端补齐的最终答复")
    );

    // 8. End-to-end local Bot: Reconciling -> ConfirmStopped -> fresh `bot_run_start` succeeds!
    let p_local = RecoveryProvider::new(
        "p-bug04-local",
        RecoveryBehavior::Reply {
            text: "解除占槽后新委托顺利完成".into(),
            usage: Some(TokenUsage {
                input: 30,
                output: 15,
                cached: None,
                reasoning: None,
            }),
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_local))));
    let local_ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let local_bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-04 Local Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "核实解除占槽后重新发起新委托".into(),
            rules: "".into(),
            workspace_id: local_ws.id.clone(),
            coordinator: target("coordinator", "p-bug04-local"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let stuck_local = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: local_bot.id.clone(),
            request_id: "bug04-local-stuck".into(),
            mode: BotRunMode::Answer,
            goal: "卡在待核实".into(),
            expected_profile_revision: local_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit,
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] stuck".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    store
        .bots()
        .claim_step_launch(&stuck_local.steps[0].id)
        .await
        .unwrap();
    let stuck_rec = store
        .bots()
        .mark_run_reconciling(braid_store::MarkRunReconcilingInput {
            run_id: stuck_local.id.clone(),
            expected_revision: None,
            step_ids: vec![stuck_local.steps[0].id.clone()],
            reason_code: BotReasonCode::StopUnverified,
            error: Some("超时未确认停止".into()),
        })
        .await
        .unwrap();

    // Blocked while Reconciling.
    let err_active = core
        .bot_run_start(BotRunStartInput {
            bot_id: local_bot.id.clone(),
            request_id: "bug04-local-new".into(),
            mode: BotRunMode::Answer,
            goal: "此时应被占槽阻拦".into(),
            expected_profile_revision: local_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(err_active.message.contains("[activeRunExists]"));

    // ConfirmStopped frees slot -> `bot_run_start` succeeds immediately!
    let freed = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: stuck_rec.id.clone(),
            expected_revision: stuck_rec.revision,
            action: braid_protocol::BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(freed.status, BotRunStatus::Interrupted);

    let fresh_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: local_bot.id.clone(),
            request_id: "bug04-local-after-reconcile".into(),
            mode: BotRunMode::Answer,
            goal: "核实解除占槽后的全新委托".into(),
            expected_profile_revision: local_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let fresh_done = timeout(Duration::from_secs(10), async {
        loop {
            let cur = core.bot_run_get(&fresh_run.id).await.unwrap();
            if cur.status.has_released_slot() {
                return cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(fresh_done.status, BotRunStatus::Review);

    // 9. Multi-worker Reconciling (W1 Completed + W2 Reconciling) -> `bot_run_reconcile(ConfirmStopped)`
    //    preserves W1 Completed evidence and settles Run to `Partial` (not `Interrupted`)!
    let local_bot_workers = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-04 Partial Reconcile Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "核实确认停止时保留已完成 Worker 结为 Partial".into(),
            rules: "".into(),
            workspace_id: local_ws.id.clone(),
            coordinator: target("coordinator", "p-bug04-local"),
            workers: vec![target("w", "p-bug04-local")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bots_clock = store.bots().with_clock(Arc::clone(&clock) as _);
    let partial_base = bots_clock
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: local_bot_workers.id.clone(),
            request_id: "bug04-partial-reconcile".into(),
            mode: BotRunMode::Plan,
            goal: "W1 已完成 + W2 待核实人工确认停止".into(),
            expected_profile_revision: local_bot_workers.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: fresh_done.base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let pc_id = partial_base.steps[0].id.clone();
    bots_clock.claim_step_launch(&pc_id).await.unwrap();
    bots_clock
        .mark_step_running(MarkStepRunningInput {
            step_id: pc_id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_clock
        .settle_and_finish_step(braid_store::SettleStepInput {
            step_id: pc_id,
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(1),
            usage: Some(TokenUsage {
                input: 10,
                output: 5,
                cached: None,
                reasoning: None,
            }),
            summary: Some("plan ok".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let p_awaiting = bots_clock
        .record_plan_draft(RecordPlanDraftInput {
            run_id: partial_base.id.clone(),
            expected_revision: partial_base.revision,
            plan: BotPlan {
                version: 1,
                items: vec![
                    BotPlanItem {
                        id: "01JPLN04P00000000000000001".into(),
                        title: "W1 已完成".into(),
                        target_key: "w".into(),
                        prompt: "步骤 1".into(),
                        resolved_target: local_bot_workers.workers[0].clone(),
                    },
                    BotPlanItem {
                        id: "01JPLN04P00000000000000002".into(),
                        title: "W2 待核实".into(),
                        target_key: "w".into(),
                        prompt: "步骤 2".into(),
                        resolved_target: local_bot_workers.workers[0].clone(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let p_exec = bots_clock
        .confirm_plan_and_reserve_workers(braid_store::ConfirmPlanInput {
            run_id: p_awaiting.id.clone(),
            expected_revision: p_awaiting.revision,
            items: p_awaiting
                .plan
                .as_ref()
                .unwrap()
                .items
                .iter()
                .map(|i| BotPlanConfirmItem {
                    id: i.id.clone(),
                    title: i.title.clone(),
                    target_key: i.target_key.clone(),
                    prompt: i.prompt.clone(),
                })
                .collect(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    let pw1 = p_exec.steps[1].id.clone();
    let pw2 = p_exec.steps[2].id.clone();
    bots_clock.claim_step_launch(&pw1).await.unwrap();
    bots_clock
        .mark_step_running(MarkStepRunningInput {
            step_id: pw1.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_clock
        .settle_and_finish_step(braid_store::SettleStepInput {
            step_id: pw1.clone(),
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(3),
            usage: Some(TokenUsage {
                input: 110,
                output: 40,
                cached: None,
                reasoning: None,
            }),
            summary: Some("W1 保留产出".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_clock.claim_step_launch(&pw2).await.unwrap();
    let p_rec = bots_clock
        .mark_run_reconciling(braid_store::MarkRunReconcilingInput {
            run_id: p_exec.id.clone(),
            expected_revision: None,
            step_ids: vec![pw2.clone()],
            reason_code: BotReasonCode::StopUnverified,
            error: Some("W2 待核实".into()),
        })
        .await
        .unwrap();

    let p_settled = core
        .bot_run_reconcile(braid_protocol::BotRunReconcileInput {
            run_id: p_rec.id.clone(),
            expected_revision: p_rec.revision,
            action: braid_protocol::BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(p_settled.status, BotRunStatus::Partial);
    assert_eq!(
        p_settled.steps.iter().find(|s| s.id == pw1).unwrap().status,
        BotStepStatus::Completed
    );
    assert_eq!(
        p_settled
            .steps
            .iter()
            .find(|s| s.id == pw1)
            .unwrap()
            .summary
            .as_deref(),
        Some("W1 保留产出")
    );
    assert_eq!(
        p_settled.steps.iter().find(|s| s.id == pw2).unwrap().status,
        BotStepStatus::Interrupted
    );

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-163 BUG-06 Regression: Late `bot_run_cancel` after step(s) Completed before
//                           `finalize_run` / `record_plan_draft` MUST NOT overwrite to Cancelled!
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp163_bug06_late_cancel_after_step_completed_before_finalize_preserves_outcome() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-bug06");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_820_000_000));
    let hook = ConfigurableFaultHook::new();
    hook.finalize_coordinator.store(false, Ordering::SeqCst);
    hook.finalize_workers.store(false, Ordering::SeqCst);

    let core = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(20),
            fault_hook: Some(Arc::clone(&hook) as _),
            ..BotRunnerConfig::default()
        },
    );

    let p_ans = RecoveryProvider::new(
        "p-bug06-ans",
        RecoveryBehavior::Reply {
            text: "已完成但尚未 finalize 的直接答复".into(),
            usage: Some(TokenUsage {
                input: 120,
                output: 80,
                cached: None,
                reasoning: None,
            }),
        },
    );
    let p_plan = RecoveryProvider::new(
        "p-bug06-plan",
        RecoveryBehavior::Reply {
            text: serde_json::json!({
                "version": 1,
                "items": [
                    {"title": "迟到取消不应抹掉草稿", "targetKey": "w1", "prompt": "执行"}
                ]
            })
            .to_string(),
            usage: Some(TokenUsage {
                input: 100,
                output: 50,
                cached: None,
                reasoning: None,
            }),
        },
    );
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_ans))));
    core.register_provider(Arc::new(ArcRecoveryProvider(Arc::clone(&p_plan))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let bot_ans = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-06 Answer Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "验证直接答复迟到取消不覆盖 Review".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-bug06-ans"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bot_plan = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-06 Plan Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "验证计划与 Worker 迟到取消不覆盖已完成结果".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-bug06-plan"),
            workers: vec![target("w1", "p-bug06-ans")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // 1. Answer mode: coordinator step Completed, finalize_run blocked by fault hook ->
    //    `bot_run_cancel` MUST settle to `Review` (NEVER `Cancelled`)!
    let run_ans = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_ans.id.clone(),
            request_id: "bug06-ans".into(),
            mode: BotRunMode::Answer,
            goal: "直接答复迟到取消保护".into(),
            expected_profile_revision: bot_ans.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(10),
        hook.coordinator_settled_notify.notified(),
    )
    .await
    .unwrap();
    let pre_cancel_ans = core.bot_run_get(&run_ans.id).await.unwrap();
    assert_eq!(pre_cancel_ans.status, BotRunStatus::Planning);
    assert_eq!(pre_cancel_ans.steps[0].status, BotStepStatus::Completed);

    let after_late_cancel = core.bot_run_cancel(&run_ans.id).await.unwrap();
    assert_eq!(
        after_late_cancel.status,
        BotRunStatus::Review,
        "BUG-06: late cancel after coordinator Completed must settle to Review, NEVER Cancelled"
    );
    assert_eq!(after_late_cancel.steps[0].status, BotStepStatus::Completed);
    assert_eq!(
        after_late_cancel
            .result
            .as_ref()
            .unwrap()
            .usage
            .total_tokens,
        200
    );

    // 2. Plan mode: coordinator step Completed before `record_plan_draft` ->
    //    late `bot_run_cancel` parses valid draft into `AwaitingPlan` instead of wiping to Cancelled!
    let run_plan = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_plan.id.clone(),
            request_id: "bug06-plan".into(),
            mode: BotRunMode::Plan,
            goal: "规划阶段迟到取消保护".into(),
            expected_profile_revision: bot_plan.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(10),
        hook.coordinator_settled_notify.notified(),
    )
    .await
    .unwrap();
    let plan_after_late_cancel = core.bot_run_cancel(&run_plan.id).await.unwrap();
    assert_eq!(plan_after_late_cancel.status, BotRunStatus::AwaitingPlan);
    assert_eq!(plan_after_late_cancel.plan.as_ref().unwrap().items.len(), 1);

    // Confirm plan -> Worker completes before `finalize_run` (`finalize_workers = false`) ->
    // late `bot_run_cancel` settles to `Review` preserving completed worker!
    let item = &plan_after_late_cancel.plan.as_ref().unwrap().items[0];
    let confirmed = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: plan_after_late_cancel.id.clone(),
            expected_revision: plan_after_late_cancel.revision,
            items: vec![BotPlanConfirmItem {
                id: item.id.clone(),
                title: item.title.clone(),
                target_key: item.target_key.clone(),
                prompt: item.prompt.clone(),
            }],
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(10),
        hook.workers_settled_notify.notified(),
    )
    .await
    .unwrap();
    let pre_cancel_exec = core.bot_run_get(&confirmed.id).await.unwrap();
    assert_eq!(pre_cancel_exec.status, BotRunStatus::Executing);
    assert_eq!(pre_cancel_exec.steps[1].status, BotStepStatus::Completed);

    let workers_after_late_cancel = core.bot_run_cancel(&confirmed.id).await.unwrap();
    assert_eq!(
        workers_after_late_cancel.status,
        BotRunStatus::Review,
        "BUG-06: late cancel after all workers Completed must settle to Review, NEVER Cancelled"
    );
    assert_eq!(
        workers_after_late_cancel.steps[1].status,
        BotStepStatus::Completed
    );

    core.shutdown().await;
}

/// Optional manual smoke test requiring a real locally logged-in Agent CLI (never run in CI).
#[tokio::test]
#[ignore = "requires a real installed and logged-in local Agent CLI"]
async fn real_agent_cli_bot_runner_manual_smoke() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("manual-repo");
    init_git_repo(&repo_dir);
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::new(store).await;
    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    assert!(ws.is_git);
    core.shutdown().await;
}
