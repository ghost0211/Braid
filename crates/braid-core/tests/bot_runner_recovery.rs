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
