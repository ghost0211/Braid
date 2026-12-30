//! Offline integration tests for WP-158: isolated managed Bot task execution, turn-scoped
//! cancellation races, persisted outcome extraction, and regression coverage for ordinary tasks.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::bot_context::{
    BOT_REDACTED_SECRET_PLACEHOLDER, CoordinatorPromptInput, WorkerPromptInput,
    assemble_coordinator_prompt, assemble_worker_prompt, parse_coordinator_plan,
};
use braid_core::bot_execution::{
    BotExecutionError, BotExecutionRuntime, BotExecutionRuntimeConfig, BotStepExecutionResult,
    ExecuteBotStepRequest, ManagedCancelOutcome, ManagedTurnActivity, PersistedStepOutcome,
    verify_managed_session_isolation,
};
use braid_core::bot_runner::{RunSettlementDecision, classify_and_aggregate_run};
use braid_core::error::Result;
use braid_core::lifecycle::LifecycleConfig;
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::{BraidCore, CoreEvent};
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BOT_MAX_SUMMARY_BYTES, BotAvatar, BotLimits,
    BotPlanConfirmItem, BotPlanItem, BotReasonCode, BotRunMode, BotSaveInput, BotStepStatus,
    BotTarget, BotVerificationStatus, ContentBlock, CreateTaskInput, ModelInfo, PermissionKind,
    PermissionOption, ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus,
    ProviderUsage, QuestionAnswer, QuestionItem, QuestionOption, QuestionReplyMode, StopReason,
    Task, TaskEvent, TaskStatus, TokenUsage, ToolKind, ToolStatus, TurnId, WorkspacePatch,
};
use braid_provider_mock::MockProvider;
use braid_store::{
    ConfirmPlanInput, CreateBotRunInput, ManualBotClock, RecordPlanDraftInput, Store,
    TaskRuntimePatch,
};
use parking_lot::Mutex;
use tokio::sync::{Notify, Semaphore, broadcast, watch};
use tokio::time::timeout;

// ---------------------------------------------------------------------------
// Test helpers: Git repo setup & Bot store seeding
// ---------------------------------------------------------------------------

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_git_repo(dir: &Path) -> String {
    fs::create_dir_all(dir).expect("create repo dir");
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Braid Bot Test"]);
    run_git(dir, &["config", "user.email", "bot-test@braid.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    run_git(dir, &["config", "commit.gpgsign", "false"]);
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(dir.join("README.md"), "# Initial Baseline\n").unwrap();
    fs::write(dir.join("src/文档 说明.txt"), "base content\n").unwrap();
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

fn sample_target(key: &str, provider: &str) -> BotTarget {
    BotTarget {
        key: key.to_owned(),
        label: Some(key.to_owned()),
        provider: provider.to_owned(),
        model: Some("test-model".to_owned()),
        effort: None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn seed_bot_and_run(
    store: &Store,
    clock: &Arc<ManualBotClock>,
    workspace_id: &str,
    base_commit: &str,
    coordinator: BotTarget,
    workers: Vec<BotTarget>,
    mode: BotRunMode,
    request_id: &str,
) -> (braid_protocol::BotProfile, braid_protocol::BotRun) {
    let bots = store.bots().with_clock(Arc::clone(clock) as _);
    let profile = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "交接检查员".into(),
            avatar: BotAvatar::Shield,
            purpose: "核对交接证据".into(),
            rules: "禁止改写主目录".into(),
            workspace_id: workspace_id.to_owned(),
            coordinator,
            workers,
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .expect("save bot");

    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: profile.id.clone(),
            request_id: request_id.to_owned(),
            mode,
            goal: "检查交付与测试证据".into(),
            expected_profile_revision: profile.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: base_commit.to_owned(),
            base_branch: Some("main".into()),
            coordinator_step_title: "协调步骤".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .expect("create run")
        .run;
    (profile, run)
}

async fn confirm_two_workers(
    store: &Store,
    clock: &Arc<ManualBotClock>,
    run: &braid_protocol::BotRun,
    worker_a: &BotTarget,
    worker_b: &BotTarget,
) -> braid_protocol::BotRun {
    let bots = store.bots().with_clock(Arc::clone(clock) as _);
    let item1 = BotPlanItem {
        id: "item-1".into(),
        title: "核对任务卡".into(),
        target_key: worker_a.key.clone(),
        prompt: "检查任务卡验收项".into(),
        resolved_target: worker_a.clone(),
    };
    let item2 = BotPlanItem {
        id: "item-2".into(),
        title: "核对测试记录".into(),
        target_key: worker_b.key.clone(),
        prompt: "检查测试覆盖情况".into(),
        resolved_target: worker_b.clone(),
    };
    let awaiting = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            plan: braid_protocol::BotPlan {
                version: 1,
                items: vec![item1.clone(), item2.clone()],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .expect("record plan draft");

    bots.confirm_plan_and_reserve_workers(ConfirmPlanInput {
        run_id: awaiting.id.clone(),
        expected_revision: awaiting.revision,
        items: vec![
            BotPlanConfirmItem {
                id: item1.id,
                title: item1.title,
                target_key: item1.target_key,
                prompt: item1.prompt,
            },
            BotPlanConfirmItem {
                id: item2.id,
                title: item2.title,
                target_key: item2.target_key,
                prompt: item2.prompt,
            },
        ],
        preallocated_ids: None,
    })
    .await
    .expect("confirm plan")
    .run
}

// ---------------------------------------------------------------------------
// Deterministic Programmable Provider & Shared-Pool Provider
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum TurnBehavior {
    Complete {
        messages: Vec<(String, String)>,
        usage: Option<TokenUsage>,
        write_file: Option<(String, String)>,
        suggest_title: Option<String>,
        emit_reasoning_only: Option<String>,
    },
    StopWith {
        stop_reason: StopReason,
        text: Option<String>,
        usage: Option<TokenUsage>,
    },
    CrashWithError {
        message: String,
        recoverable: bool,
    },
    WaitPermission {
        request_id: String,
        then_text: String,
        usage: Option<TokenUsage>,
    },
    WaitBlockingQuestion {
        request_id: String,
        then_text: String,
        usage: Option<TokenUsage>,
    },
    HoldUntilCancelled {
        ignore_cancel: bool,
        started_notify: Arc<Notify>,
    },
    HoldUntilReleased {
        started_notify: Arc<Notify>,
        release_gate: Arc<Semaphore>,
        reply: String,
    },
}

struct CapturedSpec {
    task_id: String,
    cwd: PathBuf,
    additional_dirs: Vec<PathBuf>,
    approval_policy: ApprovalPolicy,
    model: Option<String>,
}

struct ScriptedProvider {
    id: String,
    probe_status: Mutex<ProviderStatus>,
    behavior: Mutex<TurnBehavior>,
    per_turn_behaviors: Mutex<HashMap<usize, TurnBehavior>>,
    captured_specs: Mutex<Vec<CapturedSpec>>,
    captured_prompts: Mutex<Vec<(String, TurnId, Vec<ContentBlock>)>>,
    start_count: AtomicUsize,
    prompt_count: AtomicUsize,
    cancel_count: AtomicUsize,
    start_gate: Mutex<Option<Arc<Semaphore>>>,
    start_entered: Arc<Notify>,
    /// Tracks active sessions in a single shared provider pool to verify isolation.
    pool_active_sessions: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl ScriptedProvider {
    fn new(id: &str, behavior: TurnBehavior) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_owned(),
            probe_status: Mutex::new(ProviderStatus::Ready),
            behavior: Mutex::new(behavior),
            per_turn_behaviors: Mutex::new(HashMap::new()),
            captured_specs: Mutex::new(Vec::new()),
            captured_prompts: Mutex::new(Vec::new()),
            start_count: AtomicUsize::new(0),
            prompt_count: AtomicUsize::new(0),
            cancel_count: AtomicUsize::new(0),
            start_gate: Mutex::new(None),
            start_entered: Arc::new(Notify::new()),
            pool_active_sessions: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    fn set_probe_status(&self, status: ProviderStatus) {
        *self.probe_status.lock() = status;
    }

    fn set_turn_behavior(&self, turn_number: usize, behavior: TurnBehavior) {
        self.per_turn_behaviors.lock().insert(turn_number, behavior);
    }

    fn set_start_gate(&self, gate: Option<Arc<Semaphore>>) {
        *self.start_gate.lock() = gate;
    }

    fn specs(&self) -> Vec<CapturedSpec> {
        self.captured_specs
            .lock()
            .iter()
            .map(|s| CapturedSpec {
                task_id: s.task_id.clone(),
                cwd: s.cwd.clone(),
                additional_dirs: s.additional_dirs.clone(),
                approval_policy: s.approval_policy.clone(),
                model: s.model.clone(),
            })
            .collect()
    }
}

type QuestionWaiter = Mutex<Option<tokio::sync::oneshot::Sender<(Vec<QuestionAnswer>, bool)>>>;

struct ScriptedSession {
    session_id: String,
    task_id: String,
    cwd: PathBuf,
    sink: EventSink,
    provider: Arc<ScriptedProvider>,
    active_cancel: Mutex<Option<(TurnId, watch::Sender<bool>, bool)>>,
    perm_waiter: Mutex<Option<tokio::sync::oneshot::Sender<String>>>,
    question_waiter: QuestionWaiter,
    alive: Arc<AtomicBool>,
}

#[async_trait]
impl Provider for ScriptedProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.id
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id.clone(),
            display_name: self.id.clone(),
            status: self.probe_status.lock().clone(),
            version: Some("1.0.0-test".into()),
            executable: Some("scripted://test".into()),
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: true,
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
        self.start_count.fetch_add(1, Ordering::SeqCst);
        self.start_entered.notify_waiters();
        let gate = self.start_gate.lock().clone();
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        self.captured_specs.lock().push(CapturedSpec {
            task_id: spec.task_id.clone(),
            cwd: spec.cwd.clone(),
            additional_dirs: spec.additional_dirs.clone(),
            approval_policy: spec.approval_policy.clone(),
            model: spec.model.clone(),
        });
        let session_id = format!("sess-{}-{}", self.id, spec.task_id);
        let alive = Arc::new(AtomicBool::new(true));
        self.pool_active_sessions
            .lock()
            .insert(spec.task_id.clone(), Arc::clone(&alive));
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: session_id.clone(),
                models: vec![],
                modes: vec![],
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        // SAFETY: tests always hold `Arc<ScriptedProvider>` via registry; pass a lightweight
        // clone through an internal Arc stored in `ScriptedProviderWrapper`.
        let _ = sink;
        unreachable!("use ScriptedProviderHandle via ProviderRegistry")
    }

    async fn resume(
        &self,
        _spec: SessionSpec,
        _provider_session_id: &str,
        _sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        unreachable!("use ScriptedProviderHandle via ProviderRegistry")
    }
}

/// Thin `Provider` wrapper holding `Arc<ScriptedProvider>` so spawned sessions share provider state.
struct ScriptedProviderHandle(Arc<ScriptedProvider>);

#[async_trait]
impl Provider for ScriptedProviderHandle {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.0.id
    }

    async fn probe(&self) -> ProviderInfo {
        self.0.probe().await
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(vec![])
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        self.0.start_count.fetch_add(1, Ordering::SeqCst);
        self.0.start_entered.notify_waiters();
        let gate = self.0.start_gate.lock().clone();
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        self.0.captured_specs.lock().push(CapturedSpec {
            task_id: spec.task_id.clone(),
            cwd: spec.cwd.clone(),
            additional_dirs: spec.additional_dirs.clone(),
            approval_policy: spec.approval_policy.clone(),
            model: spec.model.clone(),
        });
        let session_id = format!("sess-{}-{}", self.0.id, spec.task_id);
        let alive = Arc::new(AtomicBool::new(true));
        self.0
            .pool_active_sessions
            .lock()
            .insert(spec.task_id.clone(), Arc::clone(&alive));
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: session_id.clone(),
                models: vec![],
                modes: vec![],
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        Ok(Box::new(ScriptedSession {
            session_id,
            task_id: spec.task_id,
            cwd: spec.cwd,
            sink,
            provider: Arc::clone(&self.0),
            active_cancel: Mutex::new(None),
            perm_waiter: Mutex::new(None),
            question_waiter: Mutex::new(None),
            alive,
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.0.start_count.fetch_add(1, Ordering::SeqCst);
        let alive = Arc::new(AtomicBool::new(true));
        self.0
            .pool_active_sessions
            .lock()
            .insert(spec.task_id.clone(), Arc::clone(&alive));
        Ok(Box::new(ScriptedSession {
            session_id: provider_session_id.to_owned(),
            task_id: spec.task_id,
            cwd: spec.cwd,
            sink,
            provider: Arc::clone(&self.0),
            active_cancel: Mutex::new(None),
            perm_waiter: Mutex::new(None),
            question_waiter: Mutex::new(None),
            alive,
        }))
    }
}

#[async_trait]
impl ProviderSession for ScriptedSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let turn_num = self.provider.prompt_count.fetch_add(1, Ordering::SeqCst) + 1;
        self.provider.captured_prompts.lock().push((
            self.task_id.clone(),
            turn_id.clone(),
            content,
        ));

        let behavior = self
            .provider
            .per_turn_behaviors
            .lock()
            .get(&turn_num)
            .cloned()
            .unwrap_or_else(|| self.provider.behavior.lock().clone());

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let ignore_cancel = matches!(
            behavior,
            TurnBehavior::HoldUntilCancelled {
                ignore_cancel: true,
                ..
            }
        );
        *self.active_cancel.lock() = Some((turn_id.clone(), cancel_tx, ignore_cancel));

        let sink = self.sink.clone();
        let cwd = self.cwd.clone();
        let alive = Arc::clone(&self.alive);

        match behavior {
            TurnBehavior::Complete {
                messages,
                usage,
                write_file,
                suggest_title,
                emit_reasoning_only,
            } => {
                tokio::spawn(async move {
                    if let Some(title) = suggest_title {
                        sink.emit(None, TaskEvent::TitleSuggested { title });
                    }
                    if let Some((rel, body)) = write_file {
                        let target = cwd.join(rel);
                        if let Some(parent) = target.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        fs::write(target, body).expect("write file in worktree");
                    }
                    if let Some(thought) = emit_reasoning_only {
                        sink.emit(
                            Some(turn_id.clone()),
                            TaskEvent::ReasoningDelta {
                                item_id: "reason-1".into(),
                                text: thought,
                            },
                        );
                        sink.emit(
                            Some(turn_id.clone()),
                            TaskEvent::ReasoningDone {
                                item_id: "reason-1".into(),
                                duration_ms: Some(5),
                            },
                        );
                    }
                    for (idx, (item_id, text)) in messages.into_iter().enumerate() {
                        if idx > 0 {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::ToolCallStarted {
                                    item_id: format!("tool-{idx}"),
                                    parent_item_id: None,
                                    kind: ToolKind::Read,
                                    title: "Read file".into(),
                                    input: None,
                                    locations: vec![],
                                },
                            );
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::ToolCallUpdated {
                                    item_id: format!("tool-{idx}"),
                                    status: ToolStatus::Completed,
                                    title: None,
                                    output: None,
                                    locations: None,
                                },
                            );
                        }
                        sink.emit(
                            Some(turn_id.clone()),
                            TaskEvent::MessageDelta {
                                item_id: item_id.clone(),
                                text,
                            },
                        );
                        sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                    }
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage,
                            duration_ms: 15,
                        },
                    );
                });
            }
            TurnBehavior::StopWith {
                stop_reason,
                text,
                usage,
            } => {
                tokio::spawn(async move {
                    if let Some(body) = text {
                        sink.emit(
                            Some(turn_id.clone()),
                            TaskEvent::MessageDelta {
                                item_id: "m1".into(),
                                text: body,
                            },
                        );
                        sink.emit(
                            Some(turn_id.clone()),
                            TaskEvent::MessageDone {
                                item_id: "m1".into(),
                            },
                        );
                    }
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason,
                            usage,
                            duration_ms: 12,
                        },
                    );
                });
            }
            TurnBehavior::CrashWithError {
                message,
                recoverable,
            } => {
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id),
                        TaskEvent::Error {
                            message,
                            recoverable,
                            raw: None,
                        },
                    );
                });
            }
            TurnBehavior::WaitPermission {
                request_id,
                then_text,
                usage,
            } => {
                let (tx, rx) = tokio::sync::oneshot::channel();
                *self.perm_waiter.lock() = Some(tx);
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::PermissionRequested {
                            request_id,
                            item_id: Some("cmd-1".into()),
                            title: "Run cargo test".into(),
                            detail: Some("cargo test".into()),
                            options: vec![
                                PermissionOption {
                                    id: "allow_once".into(),
                                    label: "Allow once".into(),
                                    kind: PermissionKind::AllowOnce,
                                },
                                PermissionOption {
                                    id: "reject_once".into(),
                                    label: "Reject".into(),
                                    kind: PermissionKind::RejectOnce,
                                },
                            ],
                        },
                    );
                    tokio::select! {
                        biased;
                        res = cancel_rx.changed() => {
                            if res.is_ok() && *cancel_rx.borrow() {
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
                        }
                        res = rx => {
                            if res.is_ok() && alive.load(Ordering::Acquire) {
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: "m1".into(),
                                        text: then_text,
                                    },
                                );
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDone { item_id: "m1".into() },
                                );
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::TurnCompleted {
                                        turn_id,
                                        stop_reason: StopReason::EndTurn,
                                        usage,
                                        duration_ms: 20,
                                    },
                                );
                            }
                        }
                    }
                });
            }
            TurnBehavior::WaitBlockingQuestion {
                request_id,
                then_text,
                usage,
            } => {
                let (tx, rx) = tokio::sync::oneshot::channel();
                *self.question_waiter.lock() = Some(tx);
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::QuestionRequested {
                            request_id,
                            item_id: Some("ask-1".into()),
                            title: Some("需要确认".into()),
                            mode: QuestionReplyMode::BlockingRpc,
                            questions: vec![QuestionItem {
                                id: "q1".into(),
                                header: Some("范围".into()),
                                prompt: "是否检查文档？".into(),
                                options: vec![QuestionOption {
                                    id: "yes".into(),
                                    label: "是".into(),
                                    description: None,
                                    recommended: true,
                                }],
                                multi_select: false,
                                allow_other: false,
                                is_secret: false,
                            }],
                        },
                    );
                    tokio::select! {
                        biased;
                        res = cancel_rx.changed() => {
                            if res.is_ok() && *cancel_rx.borrow() {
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
                        }
                        res = rx => {
                            if res.is_ok() && alive.load(Ordering::Acquire) {
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: "m1".into(),
                                        text: then_text,
                                    },
                                );
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDone { item_id: "m1".into() },
                                );
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::TurnCompleted {
                                        turn_id,
                                        stop_reason: StopReason::EndTurn,
                                        usage,
                                        duration_ms: 20,
                                    },
                                );
                            }
                        }
                    }
                });
            }
            TurnBehavior::HoldUntilCancelled {
                ignore_cancel,
                started_notify,
            } => {
                tokio::spawn(async move {
                    started_notify.notify_waiters();
                    loop {
                        if cancel_rx.changed().await.is_err() {
                            break;
                        }
                        if *cancel_rx.borrow() {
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
                            break;
                        }
                    }
                });
            }
            TurnBehavior::HoldUntilReleased {
                started_notify,
                release_gate,
                reply,
            } => {
                tokio::spawn(async move {
                    started_notify.notify_waiters();
                    tokio::select! {
                        biased;
                        res = cancel_rx.changed() => {
                            if res.is_ok() && *cancel_rx.borrow() {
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
                        }
                        permit = release_gate.acquire() => {
                            if let Ok(permit) = permit {
                                permit.forget();
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: "m1".into(),
                                        text: reply,
                                    },
                                );
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDone { item_id: "m1".into() },
                                );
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
                                        duration_ms: 15,
                                    },
                                );
                            }
                        }
                    }
                });
            }
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        self.provider.cancel_count.fetch_add(1, Ordering::SeqCst);
        if let Some((_, tx, _)) = self.active_cancel.lock().as_ref() {
            let _ = tx.send(true);
        }
        Ok(())
    }

    async fn set_model(&self, _model: &str) -> Result<()> {
        Ok(())
    }

    async fn set_mode(&self, _mode: &str) -> Result<()> {
        Ok(())
    }

    async fn respond_permission(&self, _request_id: &str, option_id: &str) -> Result<()> {
        if let Some(tx) = self.perm_waiter.lock().take() {
            let _ = tx.send(option_id.to_owned());
        }
        Ok(())
    }

    async fn respond_question(
        &self,
        _request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        if let Some(tx) = self.question_waiter.lock().take() {
            let _ = tx.send((answers, dismissed));
        }
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        self.alive.store(false, Ordering::Release);
        self.provider
            .pool_active_sessions
            .lock()
            .remove(&self.task_id);
        Ok(())
    }
}

// ===========================================================================
// 1. Worktree isolation, pinned base_commit, CJK/spaces, no FullAuto/copyFiles/additional_dirs
// ===========================================================================

#[tokio::test]
async fn bot_steps_pin_exact_base_commit_in_isolated_worktrees_without_inheriting_fullauto_copyfiles_or_additional_dirs()
 {
    let temp = tempfile::Builder::new()
        .prefix("bot 隔离 测试 ")
        .tempdir()
        .unwrap();
    let repo_dir = temp.path().join("中文 仓库 项目");
    let extra_dir = temp.path().join("额外 目录");
    let wt_root = temp.path().join("工作 树 根");
    let store_dir = temp.path().join("store");
    fs::create_dir_all(&extra_dir).unwrap();
    fs::write(extra_dir.join("outside.txt"), "do not expose").unwrap();

    let commit_a = init_git_repo(&repo_dir);

    // Add untracked secret file + braid.json worktree.copyFiles + uncommitted dirty edit in main repo.
    fs::write(repo_dir.join(".env"), "TOP_SECRET=do_not_copy").unwrap();
    fs::write(
        repo_dir.join("braid.json"),
        r#"{"worktree":{"copyFiles":[".env"]}}"#,
    )
    .unwrap();
    fs::write(repo_dir.join("README.md"), "# DIRTY MAIN WORKTREE EDIT\n").unwrap();

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.expect("detect git");
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));

    // Configure global FullAuto + workspace FullAuto + additional_paths to verify NONE propagate.
    let mut settings = store.settings().get().await.unwrap();
    settings.default_approval_policy = ApprovalPolicy::FullAuto;
    store.settings().set(&settings).await.unwrap();

    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root.clone()),
            liveness_poll_interval: Duration::from_millis(50),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );

    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    runtime
        .workspaces()
        .update(
            &ws.id,
            WorkspacePatch {
                default_approval_policy: Some(Some(ApprovalPolicy::FullAuto)),
                additional_paths: Some(vec![extra_dir.to_string_lossy().into_owned()]),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let head = runtime
        .executor()
        .resolve_workspace_git_head(&ws.id, None)
        .await
        .unwrap();
    assert_eq!(head.base_commit, commit_a);

    // Advance main repo HEAD to commit_B AFTER pinning commit_A, and keep main dirty edit!
    fs::write(repo_dir.join("later_commit.txt"), "commit B only\n").unwrap();
    run_git(&repo_dir, &["add", "later_commit.txt"]);
    run_git(&repo_dir, &["commit", "-m", "commit B"]);
    let commit_b = run_git(&repo_dir, &["rev-parse", "HEAD"]);
    assert_ne!(commit_a, commit_b);

    let coord_provider = ScriptedProvider::new(
        "codex",
        TurnBehavior::Complete {
            messages: vec![
                ("narration".into(), "正在查看目录...".into()),
                (
                    "final-plan".into(),
                    r#"{"version":1,"items":[{"title":"核对任务卡","targetKey":"reviewer","prompt":"检查任务卡"},{"title":"核对测试","targetKey":"tester","prompt":"检查测试"}]}"#
                        .into(),
                ),
            ],
            usage: Some(TokenUsage {
                input: 100,
                output: 50,
                cached: Some(20),
                reasoning: None,
            }),
            write_file: None,
            suggest_title: Some("AI 不应覆盖托管标题".into()),
            emit_reasoning_only: None,
        },
    );
    let worker_a_provider = ScriptedProvider::new(
        "claude",
        TurnBehavior::Complete {
            messages: vec![("w1".into(), "Worker A 完成核对，All tests passed!".into())],
            usage: Some(TokenUsage {
                input: 80,
                output: 30,
                cached: None,
                reasoning: None,
            }),
            write_file: Some(("worker_a_note.txt".into(), "edited by worker A\n".into())),
            suggest_title: Some("AI 不应覆盖 Worker A 标题".into()),
            emit_reasoning_only: None,
        },
    );
    let worker_b_provider = ScriptedProvider::new(
        "agy",
        TurnBehavior::Complete {
            messages: vec![("w2".into(), "Worker B 完成测试核对。".into())],
            usage: Some(TokenUsage {
                input: 60,
                output: 40,
                cached: None,
                reasoning: None,
            }),
            write_file: Some(("worker_b_note.txt".into(), "edited by worker B\n".into())),
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );

    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &coord_provider,
    ))));
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &worker_a_provider,
    ))));
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &worker_b_provider,
    ))));

    let coord_target = sample_target("coordinator", "codex");
    let worker_a_target = sample_target("reviewer", "claude");
    let worker_b_target = sample_target("tester", "agy");

    let (profile, run) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        coord_target.clone(),
        vec![worker_a_target.clone(), worker_b_target.clone()],
        BotRunMode::Plan,
        "req-iso-1",
    )
    .await;

    // 1. Run coordinator step using WP-156 assembled prompt.
    let coord_prompt = assemble_coordinator_prompt(&CoordinatorPromptInput {
        bot_id: &profile.id,
        bot_name: &profile.name,
        purpose: &profile.purpose,
        rules: &profile.rules,
        workspace_id: &ws.id,
        workspace_name: &ws.name,
        base_commit: &commit_a,
        memory_markdown: "",
        memory_revision: BOT_EMPTY_MEMORY_REVISION,
        mode: BotRunMode::Plan,
        goal: &run.goal,
        coordinator: &coord_target,
        allowed_workers: &profile.workers,
        max_workers: profile.limits.max_workers,
    })
    .unwrap();

    let coord_step = &run.steps[0];
    let coord_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            coord_step.id.clone(),
            run.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Bot · 交接检查员 · 协调".into(),
            coord_prompt.text,
        ))
        .await
        .unwrap();

    let coord_settled = match coord_res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled coordinator step, got {other:?}"),
    };
    assert_eq!(coord_settled.step.status, BotStepStatus::Completed);
    assert_eq!(
        coord_settled.verification_status,
        BotVerificationStatus::Unverified
    );
    assert!(coord_settled.step.usage_known);

    // Verify raw_assistant_text isolates final JSON message from pre-tool narration and parses cleanly via WP-156.
    let raw_plan = coord_settled
        .raw_assistant_text
        .as_deref()
        .expect("coordinator raw assistant text");
    let parsed_plan = parse_coordinator_plan(
        raw_plan,
        &profile.workers,
        profile.limits.max_workers as usize,
    )
    .expect("WP-156 parses coordinator final JSON cleanly");
    assert_eq!(parsed_plan.items.len(), 2);

    // 2. Confirm plan and run BOTH workers concurrently against the same pinned commit_A!
    let confirmed_run =
        confirm_two_workers(&store, &clock, &run, &worker_a_target, &worker_b_target).await;
    let w1_step = confirmed_run.steps[1].clone();
    let w2_step = confirmed_run.steps[2].clone();
    let plan_items = confirmed_run.plan.as_ref().unwrap().items.clone();

    let w1_prompt = assemble_worker_prompt(&WorkerPromptInput {
        bot_id: &profile.id,
        bot_name: &profile.name,
        purpose: &profile.purpose,
        rules: &profile.rules,
        workspace_id: &ws.id,
        workspace_name: &ws.name,
        base_commit: &commit_a,
        memory_markdown: "",
        memory_revision: BOT_EMPTY_MEMORY_REVISION,
        plan_item: &plan_items[0],
    })
    .unwrap();
    let w2_prompt = assemble_worker_prompt(&WorkerPromptInput {
        bot_id: &profile.id,
        bot_name: &profile.name,
        purpose: &profile.purpose,
        rules: &profile.rules,
        workspace_id: &ws.id,
        workspace_name: &ws.name,
        base_commit: &commit_a,
        memory_markdown: "",
        memory_revision: BOT_EMPTY_MEMORY_REVISION,
        plan_item: &plan_items[1],
    })
    .unwrap();

    let (w1_res, w2_res) = tokio::join!(
        runtime.executor().execute_step(ExecuteBotStepRequest::new(
            w1_step.id.clone(),
            confirmed_run.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Bot · Worker A".into(),
            w1_prompt.text,
        )),
        runtime.executor().execute_step(ExecuteBotStepRequest::new(
            w2_step.id.clone(),
            confirmed_run.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Bot · Worker B".into(),
            w2_prompt.text,
        )),
    );

    let w1_settled = match w1_res.unwrap() {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected w1 settled, got {other:?}"),
    };
    let w2_settled = match w2_res.unwrap() {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected w2 settled, got {other:?}"),
    };
    assert_eq!(w1_settled.step.status, BotStepStatus::Completed);
    assert_eq!(w2_settled.step.status, BotStepStatus::Completed);
    // Even though Worker A claimed "All tests passed!", verification remains Unverified!
    assert_eq!(
        w1_settled.verification_status,
        BotVerificationStatus::Unverified
    );
    assert_eq!(w1_settled.step.diff_stats.as_ref().unwrap().files, 1);
    assert_eq!(w2_settled.step.diff_stats.as_ref().unwrap().files, 1);

    // 3. Verify all 3 SessionSpecs enforced Ask + empty additional_dirs + distinct isolated worktrees!
    let all_specs: Vec<CapturedSpec> = coord_provider
        .specs()
        .into_iter()
        .chain(worker_a_provider.specs())
        .chain(worker_b_provider.specs())
        .collect();
    assert_eq!(all_specs.len(), 3);
    for spec in &all_specs {
        assert_eq!(spec.approval_policy, ApprovalPolicy::Ask);
        assert!(
            spec.additional_dirs.is_empty(),
            "additional_dirs leaked: {:?}",
            spec.additional_dirs
        );
        assert_ne!(spec.cwd, repo_dir);
        assert!(
            !spec.cwd.join(".env").exists(),
            "braid.json copyFiles leaked .env!"
        );
        assert!(
            !spec.cwd.join("later_commit.txt").exists(),
            "worktree was not pinned to commit_A!"
        );
        assert_eq!(
            fs::read_to_string(spec.cwd.join("README.md")).unwrap(),
            "# Initial Baseline\n",
            "uncommitted dirty main edit leaked into worktree!"
        );
        assert_eq!(run_git(&spec.cwd, &["rev-parse", "HEAD"]), commit_a);
    }

    // Distinct worktree directories & distinct branches across coordinator + worker A + worker B.
    let wt0 = coord_settled.step.worktree_path.as_deref().unwrap();
    let wt1 = w1_settled.step.worktree_path.as_deref().unwrap();
    let wt2 = w2_settled.step.worktree_path.as_deref().unwrap();
    assert_ne!(wt0, wt1);
    assert_ne!(wt1, wt2);
    assert_ne!(wt0, wt2);
    let br0 = coord_settled.step.worktree_branch.as_deref().unwrap();
    let br1 = w1_settled.step.worktree_branch.as_deref().unwrap();
    let br2 = w2_settled.step.worktree_branch.as_deref().unwrap();
    assert_ne!(br0, br1);
    assert_ne!(br1, br2);
    assert_ne!(br0, br2);

    // Worker A and Worker B do not see each other's uncommitted edits.
    assert!(Path::new(wt1).join("worker_a_note.txt").exists());
    assert!(!Path::new(wt1).join("worker_b_note.txt").exists());
    assert!(Path::new(wt2).join("worker_b_note.txt").exists());
    assert!(!Path::new(wt2).join("worker_a_note.txt").exists());

    // Main workspace working tree and HEAD remained completely untouched.
    assert_eq!(run_git(&repo_dir, &["rev-parse", "HEAD"]), commit_b);
    assert_eq!(
        fs::read_to_string(repo_dir.join("README.md")).unwrap(),
        "# DIRTY MAIN WORKTREE EDIT\n"
    );
    assert!(!repo_dir.join("worker_a_note.txt").exists());
    assert!(!repo_dir.join("worker_b_note.txt").exists());

    // Explicit non-prompt titles were preserved despite `TitleSuggested`.
    let coord_task = runtime
        .sessions()
        .get_task(coord_settled.step.task_id.as_deref().unwrap())
        .await
        .unwrap();
    assert_eq!(coord_task.title, "Bot · 交接检查员 · 协调");
    let w1_task = runtime
        .sessions()
        .get_task(w1_settled.step.task_id.as_deref().unwrap())
        .await
        .unwrap();
    assert_eq!(w1_task.title, "Bot · Worker A");

    runtime.shutdown().await;
}

// ===========================================================================
// 2. Pre-launch rejections without fallback & direct isolation violation guard
// ===========================================================================

#[tokio::test]
async fn rejects_missing_base_commit_non_git_unready_provider_and_isolation_violations_without_fallback()
 {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("repo");
    let wt_root = temp.path().join("wt");
    let store_dir = temp.path().join("store");
    let commit_a = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );

    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    let ready_provider = ScriptedProvider::new(
        "codex",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "ok".into())],
            usage: None,
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    let unready_provider = ScriptedProvider::new(
        "claude",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "should never run".into())],
            usage: None,
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    unready_provider.set_probe_status(ProviderStatus::NotLoggedIn);
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &ready_provider,
    ))));
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &unready_provider,
    ))));

    // 2a. Non-existent commit OID -> WorktreePrepareFailed, NO fallback, NO task created, 0 usage!
    let (_, run_bad_commit) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        sample_target("coord", "codex"),
        vec![],
        BotRunMode::Answer,
        "req-bad-commit",
    )
    .await;
    let res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_bad_commit.steps[0].id.clone(),
            run_bad_commit.id.clone(),
            ws.id.clone(),
            None,
            "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".into(),
            "Bad Commit".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    let settled = match res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed), got {other:?}"),
    };
    assert_eq!(settled.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled.step.reason_code,
        Some(BotReasonCode::WorktreePrepareFailed)
    );
    assert!(settled.step.usage_known);
    assert_eq!(settled.step.usage.as_ref().unwrap().input, 0);
    assert!(
        store
            .tasks()
            .get(settled.step.task_id.as_deref().unwrap())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(ready_provider.start_count.load(Ordering::SeqCst), 0);

    // 2b. Moving ref `"HEAD"` rejected as WorkspaceNoCommit (must be exact OID).
    let (_, run_head_ref) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        "HEAD",
        sample_target("coord", "codex"),
        vec![],
        BotRunMode::Answer,
        "req-head-ref",
    )
    .await;
    let res_head = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_head_ref.steps[0].id.clone(),
            run_head_ref.id.clone(),
            ws.id.clone(),
            None,
            "HEAD".into(),
            "Head Ref".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    let settled_head = match res_head {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed), got {other:?}"),
    };
    assert_eq!(settled_head.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled_head.step.reason_code,
        Some(BotReasonCode::WorkspaceNoCommit)
    );
    assert_eq!(ready_provider.start_count.load(Ordering::SeqCst), 0);

    // 2c. Unready target provider -> TargetUnavailable (never substitutes `codex`).
    let (_, run_unready) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "claude"),
        vec![],
        BotRunMode::Answer,
        "req-unready",
    )
    .await;
    let res_unready = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_unready.steps[0].id.clone(),
            run_unready.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Unready".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    let settled_unready = match res_unready {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed), got {other:?}"),
    };
    assert_eq!(settled_unready.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled_unready.step.reason_code,
        Some(BotReasonCode::TargetUnavailable)
    );
    assert_eq!(ready_provider.start_count.load(Ordering::SeqCst), 0);
    assert_eq!(unready_provider.start_count.load(Ordering::SeqCst), 0);

    // 2d. Non-Git directory (delete `.git` after registration) -> WorkspaceNotGit, NO fallback!
    let repo_non_git = temp.path().join("was_git_now_plain");
    let commit_ng = init_git_repo(&repo_non_git);
    let ws_ng = runtime
        .workspaces()
        .add(repo_non_git.to_str().unwrap())
        .await
        .unwrap();
    let (_, run_ng) = seed_bot_and_run(
        &store,
        &clock,
        &ws_ng.id,
        &commit_ng,
        sample_target("coord", "codex"),
        vec![],
        BotRunMode::Answer,
        "req-non-git",
    )
    .await;
    fs::remove_dir_all(repo_non_git.join(".git")).unwrap();
    let res_ng = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_ng.steps[0].id.clone(),
            run_ng.id.clone(),
            ws_ng.id.clone(),
            None,
            commit_ng,
            "Non Git".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    let settled_ng = match res_ng {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed), got {other:?}"),
    };
    assert_eq!(settled_ng.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled_ng.step.reason_code,
        Some(BotReasonCode::WorkspaceNotGit)
    );
    assert!(
        store
            .tasks()
            .get(settled_ng.step.task_id.as_deref().unwrap())
            .await
            .unwrap()
            .is_none()
    );

    // 2e. Empty Git repo (no commits yet) -> resolve_workspace_git_head returns WorkspaceNoCommit.
    let empty_repo = temp.path().join("empty_repo");
    fs::create_dir_all(&empty_repo).unwrap();
    run_git(&empty_repo, &["init"]);
    let ws_empty = runtime
        .workspaces()
        .add(empty_repo.to_str().unwrap())
        .await
        .unwrap();
    let err_empty = runtime
        .executor()
        .resolve_workspace_git_head(&ws_empty.id, None)
        .await
        .unwrap_err();
    assert_eq!(
        err_empty.reason_code(),
        Some(BotReasonCode::WorkspaceNoCommit)
    );

    // 2f. Direct isolation verifier rejects FullAuto, non-empty additional_dirs, missing worktree,
    //     mismatched base_commit, and cwd aliasing workspace root.
    let wt_dir = temp.path().join("wt-iso");
    let valid_task = Task {
        id: "t-iso".into(),
        workspace_id: ws.id.clone(),
        title: "Iso".into(),
        provider: "codex".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        status: TaskStatus::Starting,
        unread: false,
        cwd: wt_dir.to_string_lossy().into_owned(),
        worktree: Some(braid_protocol::WorktreeInfo {
            path: wt_dir.to_string_lossy().into_owned(),
            branch: "braid/bot-s0-t".into(),
            base_branch: "main".into(),
            base_commit: commit_a.clone(),
        }),
        provider_session_id: None,
        diff_stats: braid_protocol::DiffStats {
            files: 0,
            additions: 0,
            deletions: 0,
        },
        pinned: false,
        archived: false,
        created_at: 1,
        updated_at: 1,
        last_event_seq: 0,
        parent: None,
    };
    let valid_spec = SessionSpec {
        task_id: "t-iso".into(),
        cwd: wt_dir.clone(),
        additional_dirs: vec![],
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: temp.path().join("raw.jsonl"),
    };
    assert!(
        verify_managed_session_isolation(&valid_task, &valid_spec, &ws.path, &commit_a, false)
            .is_ok()
    );

    let mut bad_policy = valid_spec;
    bad_policy.approval_policy = ApprovalPolicy::FullAuto;
    assert_eq!(
        verify_managed_session_isolation(&valid_task, &bad_policy, &ws.path, &commit_a, false)
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::IsolationViolation)
    );

    bad_policy.approval_policy = ApprovalPolicy::Ask;
    bad_policy.additional_dirs = vec![PathBuf::from("/extra")];
    assert_eq!(
        verify_managed_session_isolation(&valid_task, &bad_policy, &ws.path, &commit_a, false)
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::IsolationViolation)
    );

    bad_policy.additional_dirs.clear();
    let mut no_wt_task = valid_task.clone();
    no_wt_task.worktree = None;
    assert_eq!(
        verify_managed_session_isolation(&no_wt_task, &bad_policy, &ws.path, &commit_a, false)
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::IsolationViolation)
    );

    let mut aliased_task = valid_task;
    aliased_task.cwd = ws.path.clone();
    bad_policy.cwd = PathBuf::from(&ws.path);
    assert_eq!(
        verify_managed_session_isolation(&aliased_task, &bad_policy, &ws.path, &commit_a, false)
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::IsolationViolation)
    );

    runtime.shutdown().await;
}

// ===========================================================================
// 3. Cancellation races: Queued, Preparing, WaitingApproval, WaitingQuestion, Running, Unverified
// ===========================================================================

#[tokio::test]
async fn cancellation_across_queued_preparing_waiting_running_and_timeout_without_resurrection() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("cancel-repo");
    let wt_root = temp.path().join("cancel-wt");
    let store_dir = temp.path().join("cancel-store");
    let commit_a = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));

    // Set global concurrency limit to 1 to exercise scheduler FIFO queue cancellation!
    let mut settings = store.settings().get().await.unwrap();
    settings.max_concurrent_tasks = 1;
    store.settings().set(&settings).await.unwrap();

    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root.clone()),
            liveness_poll_interval: Duration::from_millis(40),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );
    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // 3a. Cancelled while QUEUED in TaskScheduler -> never dequeues or resurrects!
    let blocker_started = Arc::new(Notify::new());
    let blocker_release = Arc::new(Semaphore::new(0));
    let blocker_provider = ScriptedProvider::new(
        "blocker",
        TurnBehavior::HoldUntilReleased {
            started_notify: Arc::clone(&blocker_started),
            release_gate: Arc::clone(&blocker_release),
            reply: "blocker done".into(),
        },
    );
    let queued_bot_provider = ScriptedProvider::new(
        "codex",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "MUST NEVER RUN".into())],
            usage: None,
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &blocker_provider,
    ))));
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &queued_bot_provider,
    ))));

    let blocker_task = runtime
        .sessions()
        .create_task(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "blocker".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("Blocker".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "hold slot".into(),
            }],
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), blocker_started.notified())
        .await
        .unwrap();

    let (_, run_q) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "codex"),
        vec![],
        BotRunMode::Answer,
        "req-cancel-queued",
    )
    .await;
    let q_step = run_q.steps[0].clone();
    let q_task_id = q_step.task_id.clone().unwrap();
    let q_turn_id = q_step.turn_id.clone().unwrap();

    let exec_clone = runtime.executor().clone();
    let req_q = ExecuteBotStepRequest::new(
        q_step.id.clone(),
        run_q.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Queued Bot".into(),
        "queued prompt".into(),
    );
    let q_handle = tokio::spawn(async move { exec_clone.execute_step(req_q).await });

    // Wait until queued in TaskScheduler.
    timeout(Duration::from_secs(30), async {
        loop {
            if runtime
                .executor()
                .is_managed_turn_active(&q_task_id, &q_turn_id)
                .await
                .unwrap()
                == ManagedTurnActivity::Queued
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // Persist cancel intent and cancel queued managed turn.
    store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .request_run_cancel(&run_q.id, BotReasonCode::UserCancelled)
        .await
        .unwrap();
    let cancel_q = runtime
        .executor()
        .cancel_step(&q_step.id, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(matches!(cancel_q, ManagedCancelOutcome::Stopped { .. }));

    let q_res = timeout(Duration::from_secs(30), q_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let q_settled = match q_res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Cancelled), got {other:?}"),
    };
    assert_eq!(q_settled.step.status, BotStepStatus::Cancelled);
    assert_eq!(
        q_settled.step.reason_code,
        Some(BotReasonCode::UserCancelled)
    );
    assert!(q_settled.step.usage_known);
    assert_eq!(q_settled.step.usage.as_ref().unwrap().input, 0);

    // Release blocker and ensure cancelled queued step NEVER resurrects!
    blocker_release.add_permits(1);
    timeout(Duration::from_secs(30), async {
        loop {
            if runtime
                .sessions()
                .get_task(&blocker_task.id)
                .await
                .unwrap()
                .status
                == TaskStatus::Idle
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        queued_bot_provider.start_count.load(Ordering::SeqCst),
        0,
        "cancelled queued bot step resurrected after scheduler slot opened!"
    );

    // Raise concurrency cap back to unlimited for remaining sub-cases.
    settings.max_concurrent_tasks = 0;
    store.settings().set(&settings).await.unwrap();
    runtime.scheduler().notify_limits_changed();

    // 3b-pre. Persisted cancellation before launch claim -> claim_step_launch returns Blocked/Cancelled
    //         and never creates a worktree or Task!
    let (_, run_pre_cancel) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "codex"),
        vec![],
        BotRunMode::Answer,
        "req-pre-claim-cancel",
    )
    .await;
    store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .request_run_cancel(&run_pre_cancel.id, BotReasonCode::UserCancelled)
        .await
        .unwrap();
    let pre_cancel_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_pre_cancel.steps[0].id.clone(),
            run_pre_cancel.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Pre Cancelled".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        pre_cancel_res,
        BotStepExecutionResult::AlreadyClaimed { ref step } if step.status == BotStepStatus::Cancelled
    ));
    assert_eq!(queued_bot_provider.start_count.load(Ordering::SeqCst), 0);

    // 3b. Cancelled during Preparing (provider.start gated) -> aborts cleanly without prompt!
    let start_gate = Arc::new(Semaphore::new(0));
    queued_bot_provider.set_start_gate(Some(Arc::clone(&start_gate)));
    let (_, run_prep) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "codex"),
        vec![],
        BotRunMode::Answer,
        "req-cancel-prep",
    )
    .await;
    let prep_step = run_prep.steps[0].clone();
    let exec_clone = runtime.executor().clone();
    let req_prep = ExecuteBotStepRequest::new(
        prep_step.id.clone(),
        run_prep.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Prep Cancel".into(),
        "prep prompt".into(),
    );
    let prep_handle = tokio::spawn(async move { exec_clone.execute_step(req_prep).await });
    timeout(
        Duration::from_secs(30),
        queued_bot_provider.start_entered.notified(),
    )
    .await
    .unwrap();

    let prep_task_id = prep_step.task_id.clone().unwrap();
    let prep_turn_id = prep_step.turn_id.clone().unwrap();
    assert_eq!(
        runtime
            .executor()
            .is_managed_turn_active(&prep_task_id, &prep_turn_id)
            .await
            .unwrap(),
        ManagedTurnActivity::Preparing
    );

    // Request cancel while start_gate is held, then release gate -> session shuts down without prompt!
    let cancel_exec = runtime.executor().clone();
    let cancel_step_id = prep_step.id.clone();
    let cancel_fut = tokio::spawn(async move {
        cancel_exec
            .cancel_step(&cancel_step_id, Duration::from_secs(30))
            .await
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    start_gate.add_permits(1);
    let cancel_prep = timeout(Duration::from_secs(30), cancel_fut)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(cancel_prep, ManagedCancelOutcome::Stopped { .. }));

    let prep_res = timeout(Duration::from_secs(30), prep_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let prep_settled = match prep_res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Cancelled), got {other:?}"),
    };
    assert_eq!(prep_settled.step.status, BotStepStatus::Cancelled);
    assert_eq!(
        queued_bot_provider.prompt_count.load(Ordering::SeqCst),
        0,
        "session.prompt must never run after cancel during provider.start"
    );
    queued_bot_provider.set_start_gate(None);

    // 3c. Cancelled while WaitingApproval -> clears pending approval and settles Cancelled.
    let approval_provider = ScriptedProvider::new(
        "claude",
        TurnBehavior::WaitPermission {
            request_id: "perm-cancel-1".into(),
            then_text: "should not reach".into(),
            usage: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &approval_provider,
    ))));
    let (_, run_appr) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "claude"),
        vec![],
        BotRunMode::Answer,
        "req-cancel-approval",
    )
    .await;
    let appr_step = run_appr.steps[0].clone();
    let appr_task_id = appr_step.task_id.clone().unwrap();
    let appr_turn_id = appr_step.turn_id.clone().unwrap();

    let exec_clone = runtime.executor().clone();
    let req_appr = ExecuteBotStepRequest::new(
        appr_step.id.clone(),
        run_appr.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Approval Cancel".into(),
        "need permission".into(),
    );
    let appr_handle = tokio::spawn(async move { exec_clone.execute_step(req_appr).await });
    timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(Some(step)) = store.bots().get_step(&appr_step.id).await
                && step.status == BotStepStatus::WaitingApproval
            {
                assert_eq!(step.waiting_request_id.as_deref(), Some("perm-cancel-1"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        runtime
            .executor()
            .is_managed_turn_active(&appr_task_id, &appr_turn_id)
            .await
            .unwrap(),
        ManagedTurnActivity::WaitingApproval {
            request_id: Some("perm-cancel-1".into())
        }
    );

    let cancel_appr = runtime
        .executor()
        .cancel_step(&appr_step.id, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(matches!(cancel_appr, ManagedCancelOutcome::Stopped { .. }));
    assert!(!runtime.approvals().has_pending(&appr_task_id));
    let appr_settled = match timeout(Duration::from_secs(30), appr_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Cancelled), got {other:?}"),
    };
    assert_eq!(appr_settled.step.status, BotStepStatus::Cancelled);

    // 3d. Cancelled while WaitingQuestion (BlockingRpc) -> clears pending question and settles Cancelled.
    let q_provider = ScriptedProvider::new(
        "agy",
        TurnBehavior::WaitBlockingQuestion {
            request_id: "q-cancel-1".into(),
            then_text: "should not reach".into(),
            usage: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&q_provider))));
    let (_, run_quest) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "agy"),
        vec![],
        BotRunMode::Answer,
        "req-cancel-question",
    )
    .await;
    let quest_step = run_quest.steps[0].clone();
    let quest_task_id = quest_step.task_id.clone().unwrap();
    let quest_turn_id = quest_step.turn_id.clone().unwrap();
    let exec_clone = runtime.executor().clone();
    let req_quest = ExecuteBotStepRequest::new(
        quest_step.id.clone(),
        run_quest.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Question Cancel".into(),
        "ask question".into(),
    );
    let quest_handle = tokio::spawn(async move { exec_clone.execute_step(req_quest).await });
    timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(Some(step)) = store.bots().get_step(&quest_step.id).await
                && step.status == BotStepStatus::WaitingQuestion
            {
                assert_eq!(step.waiting_request_id.as_deref(), Some("q-cancel-1"));
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        runtime
            .executor()
            .is_managed_turn_active(&quest_task_id, &quest_turn_id)
            .await
            .unwrap(),
        ManagedTurnActivity::WaitingQuestion {
            request_id: Some("q-cancel-1".into())
        }
    );
    let cancel_quest = runtime
        .executor()
        .cancel_step(&quest_step.id, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(matches!(cancel_quest, ManagedCancelOutcome::Stopped { .. }));
    assert!(!runtime.questions().has_pending_blocking(&quest_task_id));
    let quest_settled = match timeout(Duration::from_secs(30), quest_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Cancelled), got {other:?}"),
    };
    assert_eq!(quest_settled.step.status, BotStepStatus::Cancelled);

    // 3e. Unresponsive provider ignores cancel -> returns Unverified (NEVER falsely Stopped)!
    let stuck_started = Arc::new(Notify::new());
    let stuck_provider = ScriptedProvider::new(
        "stuck-agent",
        TurnBehavior::HoldUntilCancelled {
            ignore_cancel: true,
            started_notify: Arc::clone(&stuck_started),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &stuck_provider,
    ))));
    let (_, run_stuck) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "stuck-agent"),
        vec![],
        BotRunMode::Answer,
        "req-stuck-timeout",
    )
    .await;
    let stuck_step = run_stuck.steps[0].clone();
    let mut req_stuck = ExecuteBotStepRequest::new(
        stuck_step.id.clone(),
        run_stuck.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Stuck Agent".into(),
        "hang forever".into(),
    );
    req_stuck.step_timeout = Some(Duration::from_millis(2500));
    req_stuck.cancel_confirm_timeout = Duration::from_millis(300);

    let stuck_res = timeout(
        Duration::from_secs(30),
        runtime.executor().execute_step(req_stuck),
    )
    .await
    .unwrap()
    .unwrap();
    match stuck_res {
        BotStepExecutionResult::NeedsReconciliation(rec) => {
            assert_eq!(rec.reason_code, BotReasonCode::StopUnverified);
            assert_eq!(rec.step_id, stuck_step.id);
        }
        other => panic!("expected NeedsReconciliation(StopUnverified), got {other:?}"),
    }
    // Verify cancel_managed_turn directly also reports Unverified rather than falsely Stopped.
    let direct_cancel = runtime
        .executor()
        .cancel_step(&stuck_step.id, Duration::from_millis(100))
        .await
        .unwrap();
    assert!(matches!(
        direct_cancel,
        ManagedCancelOutcome::Unverified {
            reason_code: BotReasonCode::StopUnverified,
            ..
        }
    ));

    runtime.shutdown().await;
}

// ===========================================================================
// 4. Non-interference: user takeover Turn 2, ordinary task, shared pool sibling, parallel approval
// ===========================================================================

#[tokio::test]
async fn stale_cancel_never_harms_takeover_turn_ordinary_task_or_shared_pool_siblings() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("isolation-repo");
    let wt_root = temp.path().join("isolation-wt");
    let store_dir = temp.path().join("isolation-store");
    let commit_a = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root),
            liveness_poll_interval: Duration::from_millis(40),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );
    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // 4a. User takeover on the SAME Task (Turn 2): stale cancel for Turn 1 must NOT cancel Turn 2!
    let turn2_started = Arc::new(Notify::new());
    let turn2_release = Arc::new(Semaphore::new(0));
    let takeover_provider = ScriptedProvider::new(
        "takeover-codex",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "Bot managed Turn 1 output".into())],
            usage: Some(TokenUsage {
                input: 33,
                output: 12,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    takeover_provider.set_turn_behavior(
        2,
        TurnBehavior::HoldUntilReleased {
            started_notify: Arc::clone(&turn2_started),
            release_gate: Arc::clone(&turn2_release),
            reply: "User Turn 2 takeover answer".into(),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &takeover_provider,
    ))));

    let (_, run_to) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "takeover-codex"),
        vec![],
        BotRunMode::Answer,
        "req-takeover",
    )
    .await;
    let step_to = run_to.steps[0].clone();
    let task_id_to = step_to.task_id.clone().unwrap();
    let turn1_id = step_to.turn_id.clone().unwrap();

    let res1 = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            step_to.id.clone(),
            run_to.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Takeover Test".into(),
            "turn 1".into(),
        ))
        .await
        .unwrap();
    assert!(matches!(res1, BotStepExecutionResult::Settled(_)));

    // User takes over and sends Turn 2 on the exact same task!
    let turn2_id = runtime
        .sessions()
        .prompt(
            &task_id_to,
            vec![ContentBlock::Text {
                text: "user follow-up turn 2".into(),
            }],
        )
        .await
        .unwrap();
    assert_ne!(turn2_id, turn1_id);
    timeout(Duration::from_secs(30), turn2_started.notified())
        .await
        .unwrap();

    // Stale cancellation targeting managed Turn 1 MUST NOT touch active user Turn 2!
    let stale_cancel = runtime
        .executor()
        .cancel_managed_turn(&task_id_to, &turn1_id, Duration::from_secs(2))
        .await
        .unwrap();
    assert_eq!(
        stale_cancel,
        ManagedCancelOutcome::TurnNotOwned {
            task_id: task_id_to.clone(),
            turn_id: turn1_id.clone(),
            taken_over: true,
            managed_turn_stop_reason: Some(StopReason::EndTurn),
        }
    );
    assert_eq!(
        takeover_provider.cancel_count.load(Ordering::SeqCst),
        0,
        "stale Turn 1 cancel must NEVER invoke session.cancel() on user's Turn 2"
    );

    // User Turn 2 finishes normally.
    turn2_release.add_permits(1);
    timeout(Duration::from_secs(30), async {
        loop {
            if runtime
                .sessions()
                .get_task(&task_id_to)
                .await
                .unwrap()
                .status
                == TaskStatus::Idle
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // Persisted outcome extraction for Turn 1 still reports Turn 1's output with taken_over = true.
    let extracted = runtime
        .executor()
        .extract_persisted_step_outcome(&task_id_to, &turn1_id, None)
        .await
        .unwrap();
    match extracted {
        PersistedStepOutcome::Settled(out) => {
            assert_eq!(out.status, BotStepStatus::Completed);
            assert_eq!(
                out.raw_assistant_text.as_deref(),
                Some("Bot managed Turn 1 output")
            );
            assert!(out.taken_over);
            assert_eq!(out.usage.as_ref().unwrap().input, 33);
        }
        other => panic!("expected Settled(Completed), got {other:?}"),
    }

    // 4a-queued. Stale cancel for Turn 1 while user's Turn 3 is QUEUED in TaskScheduler
    //            must NOT dequeue Turn 3!
    let mut settings_q = store.settings().get().await.unwrap();
    settings_q.max_concurrent_tasks = 1;
    store.settings().set(&settings_q).await.unwrap();

    let q_blocker_started = Arc::new(Notify::new());
    let q_blocker_release = Arc::new(Semaphore::new(0));
    let q_blocker_p = ScriptedProvider::new(
        "takeover-blocker",
        TurnBehavior::HoldUntilReleased {
            started_notify: Arc::clone(&q_blocker_started),
            release_gate: Arc::clone(&q_blocker_release),
            reply: "blocker done".into(),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&q_blocker_p))));
    let q_blocker = runtime
        .sessions()
        .create_task(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "takeover-blocker".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("Takeover Blocker".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "occupy slot".into(),
            }],
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), q_blocker_started.notified())
        .await
        .unwrap();

    // User sends Turn 3 on the taken-over Bot task -> enters TaskScheduler queue!
    let turn3_id = runtime
        .sessions()
        .prompt(
            &task_id_to,
            vec![ContentBlock::Text {
                text: "user queued turn 3".into(),
            }],
        )
        .await
        .unwrap();
    assert!(runtime.scheduler().is_queued_turn(&task_id_to, &turn3_id));

    // Stale cancel for managed Turn 1 must NOT dequeue user's Turn 3!
    let stale_q_cancel = runtime
        .executor()
        .cancel_managed_turn(&task_id_to, &turn1_id, Duration::from_secs(2))
        .await
        .unwrap();
    assert!(matches!(
        stale_q_cancel,
        ManagedCancelOutcome::TurnNotOwned {
            taken_over: true,
            ..
        }
    ));
    assert!(
        runtime.scheduler().is_queued_turn(&task_id_to, &turn3_id),
        "stale Turn 1 cancel must NEVER dequeue user's queued Turn 3!"
    );

    // Release blocker -> user's Turn 3 dequeues and completes cleanly!
    q_blocker_release.add_permits(1);
    timeout(Duration::from_secs(30), async {
        loop {
            let b_done = runtime
                .sessions()
                .get_task(&q_blocker.id)
                .await
                .unwrap()
                .status
                == TaskStatus::Idle;
            let t3_done = runtime
                .sessions()
                .get_task(&task_id_to)
                .await
                .unwrap()
                .status
                == TaskStatus::Idle
                && !runtime.scheduler().is_queued(&task_id_to);
            if b_done && t3_done {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    settings_q.max_concurrent_tasks = 0;
    store.settings().set(&settings_q).await.unwrap();
    runtime.scheduler().notify_limits_changed();

    // 4b. Shared process pool: cancelling Bot Step A leaves sibling Bot Step B & ordinary Task C untouched!
    let pool_started = Arc::new(Notify::new());
    let pool_release = Arc::new(Semaphore::new(0));
    let shared_pool_provider = ScriptedProvider::new(
        "shared-pool",
        TurnBehavior::HoldUntilReleased {
            started_notify: Arc::clone(&pool_started),
            release_gate: Arc::clone(&pool_release),
            reply: "shared sibling completed".into(),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(
        &shared_pool_provider,
    ))));

    let ordinary_task = runtime
        .sessions()
        .create_task(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "shared-pool".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("Ordinary Task".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "ordinary work".into(),
            }],
        })
        .await
        .unwrap();

    let worker_a = sample_target("wa", "shared-pool");
    let worker_b = sample_target("wb", "shared-pool");
    let (_, run_pool) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "shared-pool"),
        vec![worker_a.clone(), worker_b.clone()],
        BotRunMode::Plan,
        "req-shared-pool",
    )
    .await;
    let confirmed_pool = confirm_two_workers(&store, &clock, &run_pool, &worker_a, &worker_b).await;
    let step_a = confirmed_pool.steps[1].clone();
    let step_b = confirmed_pool.steps[2].clone();

    let exec_a = runtime.executor().clone();
    let req_a = ExecuteBotStepRequest::new(
        step_a.id.clone(),
        confirmed_pool.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Bot A".into(),
        "task a".into(),
    );
    let handle_a = tokio::spawn(async move { exec_a.execute_step(req_a).await });

    let exec_b = runtime.executor().clone();
    let req_b = ExecuteBotStepRequest::new(
        step_b.id.clone(),
        confirmed_pool.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Bot B".into(),
        "task b".into(),
    );
    let handle_b = tokio::spawn(async move { exec_b.execute_step(req_b).await });

    // Wait until all 3 sessions (ordinary + Bot A + Bot B) are active inside the SAME shared pool!
    timeout(Duration::from_secs(30), async {
        loop {
            if shared_pool_provider.prompt_count.load(Ordering::SeqCst) >= 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(shared_pool_provider.pool_active_sessions.lock().len(), 3);

    // Cancel ONLY Bot Step A.
    let cancel_a = runtime
        .executor()
        .cancel_step(&step_a.id, Duration::from_secs(30))
        .await
        .unwrap();
    assert!(matches!(cancel_a, ManagedCancelOutcome::Stopped { .. }));
    let res_a = timeout(Duration::from_secs(30), handle_a)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        res_a,
        BotStepExecutionResult::Settled(ref s) if s.step.status == BotStepStatus::Cancelled
    ));

    // Ordinary task & Bot Step B remain alive and running!
    assert_eq!(
        runtime
            .sessions()
            .get_task(&ordinary_task.id)
            .await
            .unwrap()
            .status,
        TaskStatus::Running
    );
    assert_eq!(
        runtime
            .executor()
            .is_managed_turn_active(
                step_b.task_id.as_deref().unwrap(),
                step_b.turn_id.as_deref().unwrap()
            )
            .await
            .unwrap(),
        ManagedTurnActivity::Running
    );

    // Release ordinary task & Bot Step B -> both complete cleanly!
    pool_release.add_permits(2);
    let res_b = timeout(Duration::from_secs(30), handle_b)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        res_b,
        BotStepExecutionResult::Settled(ref s) if s.step.status == BotStepStatus::Completed
    ));
    timeout(Duration::from_secs(30), async {
        loop {
            if runtime
                .sessions()
                .get_task(&ordinary_task.id)
                .await
                .unwrap()
                .status
                == TaskStatus::Idle
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // 4c. Parallel Workers: Worker 1 pauses on WaitingApproval while Worker 2 completes unblocked!
    let wait_p = ScriptedProvider::new(
        "wait-worker",
        TurnBehavior::WaitPermission {
            request_id: "perm-parallel".into(),
            then_text: "worker 1 approved and done".into(),
            usage: Some(TokenUsage {
                input: 15,
                output: 10,
                cached: None,
                reasoning: None,
            }),
        },
    );
    let fast_p = ScriptedProvider::new(
        "fast-worker",
        TurnBehavior::Complete {
            messages: vec![("m2".into(), "worker 2 done immediately".into())],
            usage: Some(TokenUsage {
                input: 10,
                output: 5,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&wait_p))));
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&fast_p))));

    let tw1 = sample_target("w1", "wait-worker");
    let tw2 = sample_target("w2", "fast-worker");
    let (_, run_par) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("coord", "fast-worker"),
        vec![tw1.clone(), tw2.clone()],
        BotRunMode::Plan,
        "req-par-approval",
    )
    .await;
    let confirmed_par = confirm_two_workers(&store, &clock, &run_par, &tw1, &tw2).await;
    let s1 = confirmed_par.steps[1].clone();
    let s2 = confirmed_par.steps[2].clone();

    let exec_1 = runtime.executor().clone();
    let req_par_1 = ExecuteBotStepRequest::new(
        s1.id.clone(),
        confirmed_par.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Par Worker 1".into(),
        "p1".into(),
    );
    let h1 = tokio::spawn(async move { exec_1.execute_step(req_par_1).await });
    // Worker 2 finishes completely while Worker 1 is waiting for approval!
    let res2 = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            s2.id.clone(),
            run_par.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Par Worker 2".into(),
            "p2".into(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        res2,
        BotStepExecutionResult::Settled(ref s) if s.step.status == BotStepStatus::Completed
    ));

    let s1_id = confirmed_par.steps[1].id.clone();
    let s1_task_id = confirmed_par.steps[1].task_id.clone().unwrap();
    timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(Some(step)) = store.bots().get_step(&s1_id).await
                && step.status == BotStepStatus::WaitingApproval
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // Approve Worker 1 -> transitions WaitingApproval -> Running -> Completed!
    runtime
        .sessions()
        .respond_approval(&s1_task_id, "perm-parallel", "allow_once")
        .await
        .unwrap();
    let res1 = timeout(Duration::from_secs(30), h1)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        res1,
        BotStepExecutionResult::Settled(ref s) if s.step.status == BotStepStatus::Completed
    ));

    runtime.shutdown().await;
}

// ===========================================================================
// 5. All StopReasons, empty reply vs diff-only, truncation, missing usage, no auto-retry
// ===========================================================================

#[tokio::test]
async fn covers_all_stop_reasons_empty_reply_diff_only_usage_and_disables_auto_retry() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("outcomes-repo");
    let wt_root = temp.path().join("outcomes-wt");
    let store_dir = temp.path().join("outcomes-store");
    let commit_a = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));

    // Explicitly enable `auto_retry_on_crash: true` to prove managed Bot first turns NEVER auto-retry!
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root),
            lifecycle_config: LifecycleConfig {
                auto_retry_on_crash: true,
                ..Default::default()
            },
            liveness_poll_interval: Duration::from_millis(40),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );
    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // 5a. EndTurn with long CJK reply (> 2 KiB) & missing usage -> Completed, raw full, summary truncated, usage_known == false.
    let long_cjk = "交接检查结论：".to_owned() + &"核对通过。".repeat(300);
    assert!(long_cjk.len() > BOT_MAX_SUMMARY_BYTES);
    let p_long = ScriptedProvider::new(
        "p-long",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), long_cjk.clone())],
            usage: None,
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_long))));
    let (_, run_long) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-long"),
        vec![],
        BotRunMode::Answer,
        "req-long",
    )
    .await;
    let settled_long = match runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_long.steps[0].id.clone(),
            run_long.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Long Reply".into(),
            "prompt".into(),
        ))
        .await
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled, got {other:?}"),
    };
    assert_eq!(settled_long.step.status, BotStepStatus::Completed);
    assert_eq!(
        settled_long.raw_assistant_text.as_deref(),
        Some(long_cjk.as_str())
    );
    let summary = settled_long.step.summary.as_deref().unwrap();
    assert!(summary.len() <= BOT_MAX_SUMMARY_BYTES);
    assert!(summary.ends_with("..."));
    assert!(
        !settled_long.step.usage_known,
        "missing usage must NEVER be fabricated as 0"
    );
    assert!(settled_long.step.usage.is_none());

    // 5b. EndTurn with EMPTY reply BUT uncommitted worktree diff -> Completed!
    let p_diff_only = ScriptedProvider::new(
        "p-diff-only",
        TurnBehavior::Complete {
            messages: vec![],
            usage: Some(TokenUsage {
                input: 40,
                output: 5,
                cached: None,
                reasoning: None,
            }),
            write_file: Some(("uncommitted_change.rs".into(), "pub fn ok() {}\n".into())),
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_diff_only))));
    let (_, run_diff) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-diff-only"),
        vec![],
        BotRunMode::Answer,
        "req-diff-only",
    )
    .await;
    let settled_diff = match runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_diff.steps[0].id.clone(),
            run_diff.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Diff Only".into(),
            "prompt".into(),
        ))
        .await
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled, got {other:?}"),
    };
    assert_eq!(settled_diff.step.status, BotStepStatus::Completed);
    assert!(settled_diff.raw_assistant_text.is_none());
    assert_eq!(settled_diff.step.diff_stats.as_ref().unwrap().files, 1);
    assert!(
        settled_diff
            .step
            .summary
            .as_deref()
            .unwrap()
            .contains("1 个文件改动")
    );

    // 5c. EndTurn with EMPTY reply (reasoning-only / whitespace) AND ZERO diff -> Incomplete + EmptyResponse!
    let p_empty = ScriptedProvider::new(
        "p-empty",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "   \n\t  ".into())],
            usage: Some(TokenUsage {
                input: 10,
                output: 0,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: Some("internal thinking must not count as reply".into()),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_empty))));
    let (_, run_empty) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-empty"),
        vec![],
        BotRunMode::Answer,
        "req-empty",
    )
    .await;
    let settled_empty = match runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_empty.steps[0].id.clone(),
            run_empty.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Empty Reply".into(),
            "prompt".into(),
        ))
        .await
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled, got {other:?}"),
    };
    assert_eq!(settled_empty.step.status, BotStepStatus::Incomplete);
    assert_eq!(settled_empty.step.stop_reason, Some(StopReason::EndTurn));
    assert_eq!(
        settled_empty.step.reason_code,
        Some(BotReasonCode::EmptyResponse)
    );

    // 5d. MaxTokens -> Incomplete + TurnMaxTokens; Refusal -> Incomplete + TurnRefusal;
    //     Error -> Failed + TurnError; Cancelled -> Cancelled + UserCancelled.
    let stop_cases = [
        (
            "p-max",
            StopReason::MaxTokens,
            Some("截断前部分输出".to_owned()),
            BotStepStatus::Incomplete,
            BotReasonCode::TurnMaxTokens,
        ),
        (
            "p-refusal",
            StopReason::Refusal,
            Some("无法完成该请求".to_owned()),
            BotStepStatus::Incomplete,
            BotReasonCode::TurnRefusal,
        ),
        (
            "p-err-stop",
            StopReason::Error,
            None,
            BotStepStatus::Failed,
            BotReasonCode::TurnError,
        ),
        (
            "p-cancel-stop",
            StopReason::Cancelled,
            None,
            BotStepStatus::Cancelled,
            BotReasonCode::UserCancelled,
        ),
    ];

    for (provider_id, stop_reason, text, expected_status, expected_reason) in stop_cases {
        let p = ScriptedProvider::new(
            provider_id,
            TurnBehavior::StopWith {
                stop_reason: stop_reason.clone(),
                text,
                usage: Some(TokenUsage {
                    input: 25,
                    output: 10,
                    cached: None,
                    reasoning: None,
                }),
            },
        );
        runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p))));
        let (_, run_case) = seed_bot_and_run(
            &store,
            &clock,
            &ws.id,
            &commit_a,
            sample_target("c", provider_id),
            vec![],
            BotRunMode::Answer,
            &format!("req-{provider_id}"),
        )
        .await;
        let settled = match runtime
            .executor()
            .execute_step(ExecuteBotStepRequest::new(
                run_case.steps[0].id.clone(),
                run_case.id.clone(),
                ws.id.clone(),
                None,
                commit_a.clone(),
                format!("Case {provider_id}"),
                "prompt".into(),
            ))
            .await
            .unwrap()
        {
            BotStepExecutionResult::Settled(s) => s,
            other => panic!("expected Settled for {provider_id}, got {other:?}"),
        };
        assert_eq!(settled.step.status, expected_status, "case {provider_id}");
        assert_eq!(
            settled.step.stop_reason,
            Some(stop_reason),
            "case {provider_id}"
        );
        assert_eq!(
            settled.step.reason_code,
            Some(expected_reason),
            "case {provider_id}"
        );
        assert_eq!(
            settled.verification_status,
            BotVerificationStatus::Unverified
        );
    }

    // 5e. Recoverable provider crash with `auto_retry_on_crash = true` MUST NOT auto-retry managed Bot turn!
    let p_crash = ScriptedProvider::new(
        "p-crash",
        TurnBehavior::CrashWithError {
            message: "Simulated provider crash".into(),
            recoverable: true,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_crash))));
    let (_, run_crash) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-crash"),
        vec![],
        BotRunMode::Answer,
        "req-crash-no-retry",
    )
    .await;
    let crash_task_id = run_crash.steps[0].task_id.clone().unwrap();
    let settled_crash = match runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_crash.steps[0].id.clone(),
            run_crash.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Crash No Retry".into(),
            "prompt".into(),
        ))
        .await
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed), got {other:?}"),
    };
    assert_eq!(settled_crash.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled_crash.step.reason_code,
        Some(BotReasonCode::TurnError)
    );

    // Give background auto-retry loop time to fire if it were mistakenly triggered.
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        p_crash.start_count.load(Ordering::SeqCst),
        1,
        "managed bot first turn must NEVER trigger implicit auto-retry"
    );
    assert!(
        !runtime
            .sessions()
            .try_auto_retry(&crash_task_id)
            .await
            .unwrap(),
        "direct try_auto_retry must also refuse managed bot first turn"
    );

    // 5f. Step timeout cleanly cancels responsive provider and settles Failed + StepTimedOut.
    let timeout_started = Arc::new(Notify::new());
    let p_timeout = ScriptedProvider::new(
        "p-timeout",
        TurnBehavior::HoldUntilCancelled {
            ignore_cancel: false,
            started_notify: Arc::clone(&timeout_started),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_timeout))));
    let (_, run_timeout) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-timeout"),
        vec![],
        BotRunMode::Answer,
        "req-step-timeout",
    )
    .await;
    let mut req_to = ExecuteBotStepRequest::new(
        run_timeout.steps[0].id.clone(),
        run_timeout.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Step Timeout".into(),
        "slow".into(),
    );
    req_to.step_timeout = Some(Duration::from_millis(1000));
    let settled_to = match runtime.executor().execute_step(req_to).await.unwrap() {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed/StepTimedOut), got {other:?}"),
    };
    assert_eq!(settled_to.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled_to.step.reason_code,
        Some(BotReasonCode::StepTimedOut)
    );
    assert_eq!(settled_to.step.stop_reason, Some(StopReason::Cancelled));

    runtime.shutdown().await;
}

// ===========================================================================
// 6. Task deletion, duplicate launch race, DB insert failure rollback, Lagged/replay, recovery, MockProvider
// ===========================================================================

#[tokio::test]
async fn covers_task_delete_duplicate_claim_db_failure_lagged_replay_reconciliation_and_mock_provider()
 {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("edge-repo");
    let wt_root = temp.path().join("edge-wt");
    let store_dir = temp.path().join("edge-store");
    let commit_a = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));

    // Small broadcast capacity (16) so we can deterministically trigger RecvError::Lagged!
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git.clone()),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root.clone()),
            broadcast_capacity: 16,
            liveness_poll_interval: Duration::from_millis(40),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );
    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // 6a. Task deleted mid-execution -> immediate wakeup & settles Failed + TaskDeleted.
    let del_started = Arc::new(Notify::new());
    let p_del = ScriptedProvider::new(
        "p-del",
        TurnBehavior::HoldUntilCancelled {
            ignore_cancel: false,
            started_notify: Arc::clone(&del_started),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_del))));
    let (_, run_del) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-del"),
        vec![],
        BotRunMode::Answer,
        "req-delete-task",
    )
    .await;
    let del_step = run_del.steps[0].clone();
    let del_task_id = del_step.task_id.clone().unwrap();
    let exec_del = runtime.executor().clone();
    let req_del = ExecuteBotStepRequest::new(
        del_step.id.clone(),
        run_del.id.clone(),
        ws.id.clone(),
        None,
        commit_a.clone(),
        "Delete Mid Run".into(),
        "run".into(),
    );
    let del_handle = tokio::spawn(async move { exec_del.execute_step(req_del).await });
    timeout(Duration::from_secs(30), del_started.notified())
        .await
        .unwrap();
    runtime.sessions().delete_task(&del_task_id).await.unwrap();
    let del_settled = match timeout(Duration::from_secs(30), del_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(TaskDeleted), got {other:?}"),
    };
    assert_eq!(del_settled.step.status, BotStepStatus::Failed);
    assert_eq!(
        del_settled.step.reason_code,
        Some(BotReasonCode::TaskDeleted)
    );
    assert!(del_settled.step.task_missing);

    // 6b. Concurrent duplicate launch race (4 callers) -> exactly 1 wins & runs, 3 get AlreadyClaimed!
    let p_race = ScriptedProvider::new(
        "p-race",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "won the launch race".into())],
            usage: Some(TokenUsage {
                input: 12,
                output: 8,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_race))));
    let (_, run_race) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-race"),
        vec![],
        BotRunMode::Answer,
        "req-dup-launch",
    )
    .await;
    let race_step_id = run_race.steps[0].id.clone();
    let barrier = Arc::new(tokio::sync::Barrier::new(4));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let b = Arc::clone(&barrier);
        let ex = runtime.executor().clone();
        let req = ExecuteBotStepRequest::new(
            race_step_id.clone(),
            run_race.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "Race Step".into(),
            "race".into(),
        );
        handles.push(tokio::spawn(async move {
            b.wait().await;
            ex.execute_step(req).await.unwrap()
        }));
    }
    let mut settled_count = 0usize;
    let mut already_claimed_count = 0usize;
    for h in handles {
        match h.await.unwrap() {
            BotStepExecutionResult::Settled(s) => {
                assert_eq!(s.step.status, BotStepStatus::Completed);
                settled_count += 1;
            }
            BotStepExecutionResult::AlreadyClaimed { .. } => {
                already_claimed_count += 1;
            }
            other => panic!("unexpected race outcome: {other:?}"),
        }
    }
    assert_eq!(settled_count, 1);
    assert_eq!(already_claimed_count, 3);
    assert_eq!(p_race.start_count.load(Ordering::SeqCst), 1);

    // 6c. DB insert failure rollback (pre-existing conflicting task_id) -> cleans up prepared worktree & branch!
    let (_, run_dbfail) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-race"),
        vec![],
        BotRunMode::Answer,
        "req-db-insert-fail",
    )
    .await;
    let dbfail_step = run_dbfail.steps[0].clone();
    let colliding_task_id = dbfail_step.task_id.clone().unwrap();
    let wt_count_before = git.worktree_list(&repo_dir).await.unwrap().len();
    // Pre-insert a conflicting Task with the exact pre-allocated task_id so `tasks().insert` fails!
    store
        .tasks()
        .insert(&Task {
            id: colliding_task_id.clone(),
            workspace_id: ws.id.clone(),
            title: "Pre-existing Colliding Task".into(),
            provider: "p-race".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: ws.path.clone(),
            worktree: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    let res_dbfail = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            dbfail_step.id.clone(),
            run_dbfail.id.clone(),
            ws.id.clone(),
            None,
            commit_a.clone(),
            "DB Fail".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    let settled_dbfail = match res_dbfail {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled(Failed), got {other:?}"),
    };
    assert_eq!(settled_dbfail.step.status, BotStepStatus::Failed);
    assert_eq!(
        settled_dbfail.step.reason_code,
        Some(BotReasonCode::IdempotencyConflict)
    );
    assert!(settled_dbfail.step.usage_known);
    assert_eq!(settled_dbfail.step.usage.as_ref().unwrap().input, 0);
    // Worktree & branch must be completely rolled back!
    assert_eq!(
        git.worktree_list(&repo_dir).await.unwrap().len(),
        wt_count_before
    );

    // 6d. Broadcast RecvError::Lagged catch-up & idempotent replay!
    let lag_started = Arc::new(Notify::new());
    let lag_release = Arc::new(Semaphore::new(0));
    let p_lag = ScriptedProvider::new(
        "p-lag",
        TurnBehavior::HoldUntilReleased {
            started_notify: Arc::clone(&lag_started),
            release_gate: Arc::clone(&lag_release),
            reply: "recovered after broadcast lag".into(),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_lag))));
    let (_, run_lag) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &commit_a,
        sample_target("c", "p-lag"),
        vec![],
        BotRunMode::Answer,
        "req-lagged",
    )
    .await;
    let lag_step = run_lag.steps[0].clone();
    let exec_lag = runtime.executor().clone();
    let lag_step_id = lag_step.id.clone();
    let lag_handle = tokio::spawn(async move {
        exec_lag
            .execute_step(ExecuteBotStepRequest::new(
                lag_step.id,
                run_lag.id,
                ws.id,
                None,
                commit_a,
                "Lagged Recovery".into(),
                "prompt".into(),
            ))
            .await
    });
    timeout(Duration::from_secs(30), lag_started.notified())
        .await
        .unwrap();

    // Flood the 16-slot broadcast channel with 64 unrelated notifications while releasing the Bot step!
    lag_release.add_permits(1);
    for idx in 0..64 {
        let _ = runtime
            .store()
            .events()
            .append(
                &colliding_task_id,
                vec![(
                    None,
                    TaskEvent::Notice {
                        level: braid_protocol::NoticeLevel::Info,
                        message: format!("noise-{idx}"),
                    },
                    100 + idx,
                )],
            )
            .await;
        // Broadcast via task_update on colliding task to overflow broadcast_capacity=16.
        let _ = runtime
            .sessions()
            .update_task(
                &colliding_task_id,
                braid_protocol::TaskPatch {
                    title: Some(format!("Noise {idx}")),
                    pinned: None,
                    archived: None,
                    unread: None,
                    approval_policy: None,
                },
            )
            .await;
    }

    let lag_settled = match timeout(Duration::from_secs(30), lag_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
    {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled after lag catch-up, got {other:?}"),
    };
    assert_eq!(lag_settled.step.status, BotStepStatus::Completed);
    assert_eq!(
        lag_settled.raw_assistant_text.as_deref(),
        Some("recovered after broadcast lag")
    );
    assert!(lag_settled.step.after_seq > 1);

    // Replay reconciliation on an already-settled step is strictly idempotent.
    let replayed = runtime
        .executor()
        .reconcile_step_from_store(&lag_step_id)
        .await
        .unwrap();
    assert!(matches!(
        replayed,
        PersistedStepOutcome::AlreadySettled { .. }
    ));

    // 6e. Startup recovery & unknown-state reconciliation matrix!
    let ws2 = runtime
        .workspaces()
        .list()
        .await
        .unwrap()
        .into_iter()
        .next()
        .unwrap();
    let head = runtime
        .executor()
        .resolve_workspace_git_head(&ws2.id, None)
        .await
        .unwrap();

    // (i) Unlaunched Reserved step -> NotLaunched (never auto-dispatched on restart!).
    let (_, run_unlaunched) = seed_bot_and_run(
        &store,
        &clock,
        &ws2.id,
        &head.base_commit,
        sample_target("c", "p-race"),
        vec![],
        BotRunMode::Answer,
        "req-rec-unlaunched",
    )
    .await;
    assert!(matches!(
        runtime
            .executor()
            .reconcile_step_from_store(&run_unlaunched.steps[0].id)
            .await
            .unwrap(),
        PersistedStepOutcome::NotLaunched { .. }
    ));

    // (ii) Crash during Preparing before Task was ever created -> MissingTerminal (task_never_created = true, NOT TaskDeleted!).
    let (_, run_pre_task_crash) = seed_bot_and_run(
        &store,
        &clock,
        &ws2.id,
        &head.base_commit,
        sample_target("c", "p-race"),
        vec![],
        BotRunMode::Answer,
        "req-rec-pre-task",
    )
    .await;
    let pre_step = &run_pre_task_crash.steps[0];
    store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .claim_step_launch(&pre_step.id)
        .await
        .unwrap();
    match runtime
        .executor()
        .reconcile_step_from_store(&pre_step.id)
        .await
        .unwrap()
    {
        PersistedStepOutcome::MissingTerminal {
            task_never_created,
            transport_unverified,
            reason_code,
            ..
        } => {
            assert!(task_never_created);
            assert!(!transport_unverified);
            assert_eq!(reason_code, BotReasonCode::InterruptedOnRestart);
        }
        other => panic!("expected MissingTerminal(task_never_created), got {other:?}"),
    }

    // (iii) Local task marked Disconnected on restart without TurnCompleted -> MissingTerminal(transport_unverified = false, InterruptedOnRestart).
    let (_, run_local_disc) = seed_bot_and_run(
        &store,
        &clock,
        &ws2.id,
        &head.base_commit,
        sample_target("c", "p-race"),
        vec![],
        BotRunMode::Answer,
        "req-rec-local-disc",
    )
    .await;
    let ld_step = &run_local_disc.steps[0];
    store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .claim_step_launch(&ld_step.id)
        .await
        .unwrap();
    store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .mark_step_running(braid_store::MarkStepRunningInput {
            step_id: ld_step.id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let ld_tid = ld_step.task_id.clone().unwrap();
    let ld_turn = ld_step.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: ld_tid.clone(),
            workspace_id: ws2.id.clone(),
            title: "Interrupted Local".into(),
            provider: "p-race".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Disconnected,
            unread: false,
            cwd: ws2.path.clone(),
            worktree: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .events()
        .append_history(
            &ld_tid,
            vec![(
                Some(ld_turn.clone()),
                TaskEvent::TurnStarted {
                    turn_id: ld_turn.clone(),
                    content: vec![ContentBlock::Text { text: "hi".into() }],
                },
                10,
            )],
        )
        .await
        .unwrap();
    match runtime
        .executor()
        .reconcile_step_from_store(&ld_step.id)
        .await
        .unwrap()
    {
        PersistedStepOutcome::MissingTerminal {
            transport_unverified,
            reason_code,
            ..
        } => {
            assert!(!transport_unverified);
            assert_eq!(reason_code, BotReasonCode::InterruptedOnRestart);
        }
        other => panic!("expected MissingTerminal(InterruptedOnRestart), got {other:?}"),
    }

    // (iv) Task still marked Running in DB with NO live in-memory session -> MissingTerminal(transport_unverified = true, ReconciliationPending)!
    store
        .tasks()
        .update_runtime(
            &ld_tid,
            TaskRuntimePatch {
                status: Some(TaskStatus::Running),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    match runtime
        .executor()
        .reconcile_step_from_store(&ld_step.id)
        .await
        .unwrap()
    {
        PersistedStepOutcome::MissingTerminal {
            transport_unverified,
            reason_code,
            ..
        } => {
            assert!(transport_unverified);
            assert_eq!(reason_code, BotReasonCode::ReconciliationPending);
        }
        other => panic!("expected MissingTerminal(ReconciliationPending), got {other:?}"),
    }

    // 6g. Graceful shutdown_rx stops watching without forging a terminal step status!
    let shut_started = Arc::new(Notify::new());
    let p_shut = ScriptedProvider::new(
        "p-shut",
        TurnBehavior::HoldUntilCancelled {
            ignore_cancel: false,
            started_notify: Arc::clone(&shut_started),
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&p_shut))));
    let (_, run_shut) = seed_bot_and_run(
        &store,
        &clock,
        &ws2.id,
        &head.base_commit,
        sample_target("c", "p-shut"),
        vec![],
        BotRunMode::Answer,
        "req-shutdown-watch",
    )
    .await;
    let shut_step = run_shut.steps[0].clone();
    let (shut_tx, shut_rx) = watch::channel(false);
    let mut req_shut = ExecuteBotStepRequest::new(
        shut_step.id.clone(),
        run_shut.id.clone(),
        ws2.id.clone(),
        None,
        head.base_commit.clone(),
        "Shutdown Watch".into(),
        "long".into(),
    );
    req_shut.shutdown_rx = Some(shut_rx);
    let exec_shut = runtime.executor().clone();
    let shut_handle = tokio::spawn(async move { exec_shut.execute_step(req_shut).await });
    timeout(Duration::from_secs(30), shut_started.notified())
        .await
        .unwrap();
    let _ = shut_tx.send(true);
    let shut_res = timeout(Duration::from_secs(30), shut_handle)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(
        shut_res,
        BotStepExecutionResult::NeedsReconciliation(_)
    ));
    let persisted_shut = store.bots().get_step(&shut_step.id).await.unwrap().unwrap();
    assert_eq!(persisted_shut.status, BotStepStatus::Running);

    // 6f. End-to-end with real offline `MockProvider` (replaying workspace fixtures)!
    runtime.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));
    let (_, run_mock) = seed_bot_and_run(
        &store,
        &clock,
        &ws2.id,
        &head.base_commit,
        sample_target("c", "mock"),
        vec![],
        BotRunMode::Answer,
        "req-real-mock-provider",
    )
    .await;
    let mock_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_mock.steps[0].id.clone(),
            run_mock.id.clone(),
            ws2.id.clone(),
            None,
            head.base_commit,
            "Mock Provider Bot".into(),
            "simple summary request".into(),
        ))
        .await
        .unwrap();
    let mock_settled = match mock_res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled from MockProvider, got {other:?}"),
    };
    assert_eq!(mock_settled.step.status, BotStepStatus::Completed);
    assert!(
        mock_settled
            .raw_assistant_text
            .as_deref()
            .is_some_and(|t| !t.trim().is_empty())
    );

    runtime.shutdown().await;
}

// ===========================================================================
// 7. Ordinary BraidCore regressions: create_task, worktree copyFiles, additional_paths, auto-retry
// ===========================================================================

#[tokio::test]
async fn ordinary_create_task_worktree_copyfiles_additional_paths_and_auto_retry_regressions_pass()
{
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("ordinary-repo");
    let extra_dir = temp.path().join("ordinary-extra");
    let wt_root = temp.path().join("ordinary-wt");
    let store_dir = temp.path().join("ordinary-store");
    fs::create_dir_all(&extra_dir).unwrap();
    init_git_repo(&repo_dir);
    fs::write(repo_dir.join(".env"), "ORDINARY_ENV=1").unwrap();
    fs::write(
        repo_dir.join("braid.json"),
        r#"{"worktree":{"copyFiles":[".env"]}}"#,
    )
    .unwrap();

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let core = BraidCore::with_worktree_root(store.clone(), Some(git), wt_root);
    let provider = ScriptedProvider::new(
        "codex",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), "ordinary done".into())],
            usage: None,
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    core.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&provider))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    core.workspace_update(
        &ws.id,
        WorkspacePatch {
            additional_paths: Some(vec![extra_dir.to_string_lossy().into_owned()]),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let mut rx = core.subscribe();
    let task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::FullAuto,
            use_worktree: true,
            base_branch: None,
            title: Some("Ordinary Task".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "ordinary work".into(),
            }],
        })
        .await
        .unwrap();

    timeout(Duration::from_secs(30), async {
        if core.task_get(&task.id).await.unwrap().status == TaskStatus::Idle {
            return;
        }
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(t))
                    if t.id == task.id && t.status == TaskStatus::Idle =>
                {
                    break;
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if core.task_get(&task.id).await.unwrap().status == TaskStatus::Idle {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => panic!("bus closed"),
            }
        }
    })
    .await
    .unwrap();

    // Ordinary create_task STILL honors FullAuto, additional_paths, and braid.json copyFiles!
    let specs = provider.specs();
    assert_eq!(specs.len(), 1);
    assert_eq!(specs[0].approval_policy, ApprovalPolicy::FullAuto);
    assert_eq!(specs[0].additional_dirs.len(), 1);
    assert_eq!(
        fs::canonicalize(&specs[0].additional_dirs[0]).unwrap(),
        fs::canonicalize(&extra_dir).unwrap()
    );
    assert_eq!(
        fs::read_to_string(Path::new(&task.cwd).join(".env")).unwrap(),
        "ORDINARY_ENV=1"
    );

    // Ordinary crashed task STILL allows auto-retry when `auto_retry_on_crash = true`!
    let store2 = Store::open_in(temp.path().join("retry-store"))
        .await
        .unwrap();
    let core_retry = BraidCore::with_lifecycle_config(
        store2,
        None,
        LifecycleConfig {
            auto_retry_on_crash: true,
            ..Default::default()
        },
    );
    let crash_then_ok = ScriptedProvider::new(
        "retry-codex",
        TurnBehavior::CrashWithError {
            message: "transient error".into(),
            recoverable: true,
        },
    );
    core_retry.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&crash_then_ok))));
    let ws_plain = core_retry
        .workspace_add(temp.path().to_str().unwrap())
        .await
        .unwrap();
    let ordinary_crash = core_retry
        .task_create(CreateTaskInput {
            workspace_id: ws_plain.id,
            provider: "retry-codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("Ordinary Crash".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "crash once".into(),
            }],
        })
        .await
        .unwrap();

    // Wait for automatic retry to restart the ordinary session (start_count reaches >= 2).
    timeout(Duration::from_secs(30), async {
        loop {
            if crash_then_ok.start_count.load(Ordering::SeqCst) >= 2
                && core_retry
                    .task_get(&ordinary_crash.id)
                    .await
                    .unwrap()
                    .status
                    == TaskStatus::Idle
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    core.shutdown().await;
    core_retry.shutdown().await;
}

/// Placeholder for manual live-agent validation; always ignored in CI / offline runs.
#[tokio::test]
#[ignore = "requires a real logged-in local agent CLI (manual verification only)"]
async fn real_agent_cli_bot_step_manual_smoke() {
    let err = BotExecutionError::TargetUnavailable {
        detail: "manual real-agent smoke test placeholder".into(),
    };
    assert_eq!(err.reason_code(), Some(BotReasonCode::TargetUnavailable));
}

#[tokio::test]
async fn bug02_assistant_reply_and_coordinator_plan_secrets_never_persist_to_sqlite() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("repo-bug02-a");
    let wt_root = temp.path().join("wt-bug02-a");
    let store_dir = temp.path().join("store-bug02-a");
    let base_commit = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_560_000_000));
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git.clone()),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root.clone()),
            liveness_poll_interval: Duration::from_millis(50),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );

    let leaked_plan_key = "sk-ant-api03-CANARYSECRET998877665544332211";
    let leaked_tail_token = "api_key=tail_secret_past_4k_boundary_99887766";
    let coord_plan_json = serde_json::json!({
        "version": 1,
        "items": [
            {
                "title": "含密钥计划",
                "targetKey": "worker",
                "prompt": format!("use {leaked_plan_key}")
            }
        ]
    })
    .to_string();

    // Turn 1: coordinator plan JSON carrying a simulated Anthropic key.
    // Turn 2: long answer reply with a secret placed PAST BOT_MAX_SUMMARY_BYTES to prove
    //         redaction executes BEFORE truncation.
    let provider = ScriptedProvider::new(
        "secret-coord",
        TurnBehavior::Complete {
            messages: vec![("m1".into(), coord_plan_json.clone())],
            usage: Some(TokenUsage {
                input: 40,
                output: 25,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    let long_tail_reply = format!(
        "{} {leaked_tail_token}",
        "a".repeat(BOT_MAX_SUMMARY_BYTES + 64)
    );
    provider.set_turn_behavior(
        2,
        TurnBehavior::Complete {
            messages: vec![("m2".into(), long_tail_reply)],
            usage: Some(TokenUsage {
                input: 50,
                output: 30,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&provider))));

    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let coord_target = sample_target("coordinator", "secret-coord");
    let worker_target = sample_target("worker", "secret-coord");

    // --- Part A1: Direct executor run in Plan mode ---
    let (_profile, plan_run) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &base_commit,
        coord_target.clone(),
        vec![worker_target.clone()],
        BotRunMode::Plan,
        "bug02-plan-step",
    )
    .await;
    let plan_step = &plan_run.steps[0];
    let exec_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            plan_step.id.clone(),
            plan_run.id.clone(),
            ws.id.clone(),
            None,
            base_commit.clone(),
            "协调计划步骤".into(),
            "生成计划".into(),
        ))
        .await
        .unwrap();

    let settled = match exec_res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled, got {other:?}"),
    };
    assert_eq!(settled.step.status, BotStepStatus::Completed);
    assert_eq!(
        settled.step.summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert!(settled.step.error.is_none());

    // In-memory `raw_assistant_text` is preserved so strict plan parsing detects and rejects the secret!
    let raw_plan = settled
        .raw_assistant_text
        .as_deref()
        .expect("raw_assistant_text kept in memory for coordinator plan parsing");
    let parse_err =
        parse_coordinator_plan(raw_plan, std::slice::from_ref(&worker_target), 3).unwrap_err();
    assert_eq!(parse_err.reason_code(), Some(BotReasonCode::SecretDetected));

    // Direct SQLite reads MUST contain ZERO simulated secret plaintext!
    let db_step = store
        .bots()
        .get_step(&plan_step.id)
        .await
        .unwrap()
        .expect("persisted step");
    let db_run = store
        .bots()
        .get_run(&plan_run.id)
        .await
        .unwrap()
        .expect("persisted run");
    assert_eq!(
        db_step.summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert!(
        !serde_json::to_string(&db_step)
            .unwrap()
            .contains(leaked_plan_key),
        "SQLite bot_steps row must never store secret plaintext"
    );
    assert!(
        !serde_json::to_string(&db_run)
            .unwrap()
            .contains(leaked_plan_key),
        "SQLite BotRun row must never store secret plaintext"
    );

    // --- Part A2: Long reply with secret past 4 KiB truncation boundary ---
    let (_profile2, ans_run) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &base_commit,
        coord_target.clone(),
        vec![worker_target.clone()],
        BotRunMode::Answer,
        "bug02-long-reply",
    )
    .await;
    let ans_step = &ans_run.steps[0];
    let ans_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            ans_step.id.clone(),
            ans_run.id.clone(),
            ws.id.clone(),
            None,
            base_commit,
            "长回复脱敏步骤".into(),
            "回答问题".into(),
        ))
        .await
        .unwrap();
    let settled_ans = match ans_res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled, got {other:?}"),
    };
    assert_eq!(
        settled_ans.step.summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    let db_ans_step = store.bots().get_step(&ans_step.id).await.unwrap().unwrap();
    assert_eq!(
        db_ans_step.summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert!(
        !serde_json::to_string(&db_ans_step)
            .unwrap()
            .contains("tail_secret_past_4k_boundary_99887766")
    );

    runtime.shutdown().await;

    // --- Part A3: Full BraidCore Plan-mode flow (Astra BUG-02 repro) ---
    let core = BraidCore::with_worktree_root(store.clone(), Some(git), wt_root);
    let plan_provider = ScriptedProvider::new(
        "secret-coord-core",
        TurnBehavior::Complete {
            messages: vec![("m3".into(), coord_plan_json)],
            usage: Some(TokenUsage {
                input: 40,
                output: 25,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
            suggest_title: None,
            emit_reasoning_only: None,
        },
    );
    core.register_provider(Arc::new(ScriptedProviderHandle(plan_provider)));
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "计划密钥脱敏 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核对计划密钥不落盘".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: sample_target("coordinator", "secret-coord-core"),
            workers: vec![sample_target("worker", "secret-coord-core")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let started = core
        .bot_run_start(braid_protocol::BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "bug02-plan-core".into(),
            mode: BotRunMode::Plan,
            goal: "测试计划密钥拦截与落盘脱敏".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let finished = timeout(Duration::from_secs(30), async {
        loop {
            let cur = core.bot_run_get(&started.id).await.unwrap();
            if cur.status.has_released_slot() {
                break cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished.status, braid_protocol::BotRunStatus::Failed);
    assert_eq!(finished.reason_code, Some(BotReasonCode::SecretDetected));
    assert!(finished.raw_plan_output.is_none());
    let raw_stored = store.bots().get_run(&started.id).await.unwrap().unwrap();
    assert!(
        !serde_json::to_string(&raw_stored)
            .unwrap()
            .contains(leaked_plan_key),
        "raw SQLite BotRun must never contain leaked coordinator plan key"
    );
    assert!(
        !serde_json::to_string(&finished)
            .unwrap()
            .contains(leaked_plan_key),
        "IPC bot_run_get must never contain leaked coordinator plan key"
    );
    core.shutdown().await;
}

#[tokio::test]
async fn bug02_provider_turn_error_and_bot_execution_error_redact_secrets_in_sqlite_and_ipc() {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("repo-bug02-b");
    let wt_root = temp.path().join("wt-bug02-b");
    let store_dir = temp.path().join("store-bug02-b");
    let base_commit = init_git_repo(&repo_dir);

    let store = Store::open_in(&store_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_561_000_000));

    let leaked_err_key = "sk-ant-api03-CANARYSECRET998877665544332211";
    let leaked_exec_key = "ghp_CANARYEXECERROR1234567890abcdefgh";

    // 1. Verify BotExecutionError::safe_error_text() & to_braid_error() redact secrets first.
    let exec_err = BotExecutionError::Internal {
        detail: format!("provider auth failed for {leaked_exec_key}"),
    };
    assert_eq!(exec_err.safe_error_text(), BOT_REDACTED_SECRET_PLACEHOLDER);
    assert!(!exec_err.to_braid_error().message.contains(leaked_exec_key));

    // 2. Provider throws TaskEvent::Error containing simulated key.
    let err_provider = ScriptedProvider::new(
        "err-provider",
        TurnBehavior::CrashWithError {
            message: format!("provider error {leaked_err_key}"),
            recoverable: false,
        },
    );

    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git.clone()),
        BotExecutionRuntimeConfig {
            worktree_root: Some(wt_root.clone()),
            liveness_poll_interval: Duration::from_millis(50),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );
    runtime.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&err_provider))));

    let ws = runtime
        .workspaces()
        .add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let coord_target = sample_target("coordinator", "err-provider");
    let worker_target = sample_target("worker", "err-provider");

    // --- Part B1: Direct executor settlement + direct SQLite & aggregation check ---
    let (_profile, run) = seed_bot_and_run(
        &store,
        &clock,
        &ws.id,
        &base_commit,
        coord_target.clone(),
        vec![worker_target.clone()],
        BotRunMode::Answer,
        "bug02-err-direct",
    )
    .await;
    let step = &run.steps[0];
    let res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            step.id.clone(),
            run.id.clone(),
            ws.id.clone(),
            None,
            base_commit,
            "错误脱敏步骤".into(),
            "触发错误".into(),
        ))
        .await
        .unwrap();
    let settled = match res {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected Settled, got {other:?}"),
    };
    assert_eq!(settled.step.status, BotStepStatus::Failed);
    assert_eq!(settled.step.reason_code, Some(BotReasonCode::TurnError));
    assert_eq!(
        settled.step.error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );

    let db_step = store.bots().get_step(&step.id).await.unwrap().unwrap();
    assert_eq!(
        db_step.error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert!(
        !serde_json::to_string(&db_step)
            .unwrap()
            .contains(leaked_err_key),
        "SQLite bot_steps.error must never store secret plaintext"
    );

    let db_run = store.bots().get_run(&run.id).await.unwrap().unwrap();
    assert!(
        !serde_json::to_string(&db_run)
            .unwrap()
            .contains(leaked_err_key),
        "SQLite BotRun must never store secret plaintext"
    );

    match classify_and_aggregate_run(&db_run, 1_798_561_005_000) {
        RunSettlementDecision::Finalize { error, result, .. } => {
            assert_eq!(error.as_deref(), Some(BOT_REDACTED_SECRET_PLACEHOLDER));
            assert_eq!(
                result.items[0].error.as_deref(),
                Some(BOT_REDACTED_SECRET_PLACEHOLDER)
            );
            assert!(
                !serde_json::to_string(&result)
                    .unwrap()
                    .contains(leaked_err_key)
            );
        }
        other => panic!("expected Finalize(Failed), got {other:?}"),
    }
    runtime.shutdown().await;

    // --- Part B2: Full BraidCore BotRunner flow -> bot_run_get (redact_bot_run_secrets) ---
    let core = BraidCore::with_worktree_root(store.clone(), Some(git), wt_root);
    core.register_provider(Arc::new(ScriptedProviderHandle(Arc::clone(&err_provider))));
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "错误脱敏 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "测试错误全链路脱敏".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: coord_target,
            workers: vec![worker_target],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let started = core
        .bot_run_start(braid_protocol::BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "bug02-ipc-err".into(),
            mode: BotRunMode::Answer,
            goal: "触发 provider 报错".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    let finished = timeout(Duration::from_secs(30), async {
        loop {
            let cur = core.bot_run_get(&started.id).await.unwrap();
            if cur.status.has_released_slot() {
                break cur;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    assert_eq!(finished.status, braid_protocol::BotRunStatus::Failed);
    assert_eq!(
        finished.error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    let result = finished.result.as_ref().expect("result aggregated");
    assert_eq!(
        result.items[0].error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert!(
        !serde_json::to_string(&finished)
            .unwrap()
            .contains(leaked_err_key),
        "bot_run_get IPC DTO must never leak secret plaintext"
    );

    let raw_stored_run = store.bots().get_run(&started.id).await.unwrap().unwrap();
    assert!(
        !serde_json::to_string(&raw_stored_run)
            .unwrap()
            .contains(leaked_err_key),
        "raw SQLite BotRun must never contain secret plaintext"
    );

    core.shutdown().await;
}
