//! Comprehensive offline integration tests for WP-159 `BotRunner` & `BraidCore` Bot facade:
//! - End-to-end lifecycle: Bot CRUD, memory CRUD/conflicts, direct answer, plan draft (0 workers
//!   before confirm), plan edit/delete, parallel workers (approval wait never blocks siblings),
//!   partial failure, invalid plan rejection (no auto-retry), explicit accept, archive/restore &
//!   missing-workspace handling.
//! - Idempotency & concurrency: client timeout `requestId` replay/conflict, double-click confirm,
//!   replaced-plan conflict, stale profile/memory revisions, concurrent confirm vs cancel race,
//!   disabling an active Bot, `max_parallel` cap, UTC cross-day Step/Token limits & unknown-usage
//!   dispatch blocking, and at-most-once step launch guarantees.
//! - Redacted audit & zero secret / zero plaintext memory leakage canary verification.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::BraidCore;
use braid_core::bot_runner::BotRunnerConfig;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_git::Git;
use braid_protocol::{
    BOT_EMPTY_MEMORY_REVISION, BotAuditAction, BotAvatar, BotExecutionOutcome, BotLimits,
    BotMemorySaveInput, BotPendingKind, BotPlanConfirmInput, BotPlanConfirmItem, BotReasonCode,
    BotRunAcceptInput, BotRunMode, BotRunStartInput, BotRunStatus, BotSaveInput, BotStepKind,
    BotStepStatus, BotTarget, BotUsageCompleteness, BotVerificationStatus, ContentBlock, ModelInfo,
    PermissionKind, PermissionOption, ProviderCapabilities, ProviderId, ProviderInfo,
    ProviderStatus, ProviderUsage, StopReason, TaskEvent, TaskStatus, TokenUsage, TurnId,
};
use braid_store::{BotAuditQuery, ManualBotClock, Store};
use parking_lot::Mutex;
use tokio::sync::{Notify, Semaphore};
use tokio::time::timeout;

// ---------------------------------------------------------------------------
// Helpers: Temp Git Repo & Programmable Scripted Provider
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
    run_git(dir, &["config", "user.name", "Braid Bot Runner Test"]);
    run_git(dir, &["config", "user.email", "bot-runner@braid.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    run_git(dir, &["config", "commit.gpgsign", "false"]);
    fs::write(dir.join("README.md"), "# Bot Runner Repo\n").unwrap();
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

#[derive(Clone)]
enum ScriptedBehavior {
    Reply {
        text: String,
        usage: Option<TokenUsage>,
        write_file: Option<(String, String)>,
    },
    FailError {
        message: String,
    },
    WaitPermission {
        request_id: String,
        reply_after: String,
        usage: Option<TokenUsage>,
        permission_emitted: Arc<Notify>,
    },
    WaitQuestion {
        request_id: String,
        reply_after: String,
        question_emitted: Arc<Notify>,
    },
    HoldGate {
        started: Arc<Notify>,
        release: Arc<Semaphore>,
        reply: String,
        usage: Option<TokenUsage>,
    },
}

struct ScriptedProvider {
    id: ProviderId,
    display_name: String,
    queue: Mutex<VecDeque<ScriptedBehavior>>,
    default_behavior: Mutex<Option<ScriptedBehavior>>,
    launch_count: AtomicUsize,
    in_flight: AtomicUsize,
    max_concurrent: AtomicUsize,
    captured_prompts: Mutex<Vec<String>>,
}

impl ScriptedProvider {
    fn new(id: &str, display_name: &str) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_owned(),
            display_name: display_name.to_owned(),
            queue: Mutex::new(VecDeque::new()),
            default_behavior: Mutex::new(None),
            launch_count: AtomicUsize::new(0),
            in_flight: AtomicUsize::new(0),
            max_concurrent: AtomicUsize::new(0),
            captured_prompts: Mutex::new(Vec::new()),
        })
    }

    fn enqueue(&self, behavior: ScriptedBehavior) {
        self.queue.lock().push_back(behavior);
    }

    fn set_default(&self, behavior: ScriptedBehavior) {
        *self.default_behavior.lock() = Some(behavior);
    }

    fn launches(&self) -> usize {
        self.launch_count.load(Ordering::SeqCst)
    }

    fn max_concurrent_observed(&self) -> usize {
        self.max_concurrent.load(Ordering::SeqCst)
    }

    fn captured_prompts(&self) -> Vec<String> {
        self.captured_prompts.lock().clone()
    }

    fn next_behavior(&self) -> ScriptedBehavior {
        if let Some(b) = self.queue.lock().pop_front() {
            return b;
        }
        self.default_behavior
            .lock()
            .clone()
            .unwrap_or(ScriptedBehavior::Reply {
                text: "default ok".into(),
                usage: Some(TokenUsage {
                    input: 100,
                    output: 50,
                    cached: None,
                    reasoning: None,
                }),
                write_file: None,
            })
    }
}

struct ScriptedSession {
    provider: Arc<ScriptedProvider>,
    session_id: String,
    spec: SessionSpec,
    sink: EventSink,
    pending_perms: Mutex<HashMap<String, tokio::sync::oneshot::Sender<String>>>,
    pending_questions: Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
    active_cancel: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

/// Wrapper implementing `Provider` cleanly around `Arc<ScriptedProvider>` so sessions can update counters.
struct ArcScriptedProvider(Arc<ScriptedProvider>);

#[async_trait]
impl Provider for ArcScriptedProvider {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.0.display_name
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.0.id.clone(),
            display_name: self.0.display_name.clone(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0-test".into()),
            executable: Some(self.0.id.clone()),
            capabilities: ProviderCapabilities {
                load_session: false,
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
        let session_id = format!("sess-{}-{}", self.0.id, spec.task_id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: session_id.clone(),
                models: vec![],
                modes: vec![],
                current_model: spec.model.clone(),
                current_mode: spec.mode.clone(),
            },
        );
        Ok(Box::new(ScriptedSession {
            provider: Arc::clone(&self.0),
            session_id,
            spec,
            sink,
            pending_perms: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            active_cancel: Mutex::new(None),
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
impl ProviderSession for ScriptedSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let prompt_text = content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        self.provider.captured_prompts.lock().push(prompt_text);
        self.provider.launch_count.fetch_add(1, Ordering::SeqCst);

        let cur = self.provider.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self
            .provider
            .max_concurrent
            .fetch_max(cur, Ordering::SeqCst);

        let behavior = self.provider.next_behavior();
        let sink = self.sink.clone();
        let cwd = self.spec.cwd.clone();
        let provider = Arc::clone(&self.provider);
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
        *self.active_cancel.lock() = Some(cancel_tx);

        match behavior {
            ScriptedBehavior::Reply {
                text,
                usage,
                write_file,
            } => {
                tokio::spawn(async move {
                    if let Some((rel, body)) = write_file {
                        let path = cwd.join(rel);
                        if let Some(parent) = path.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        let _ = fs::write(path, body);
                    }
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
                            duration_ms: 25,
                        },
                    );
                    provider.in_flight.fetch_sub(1, Ordering::SeqCst);
                });
            }
            ScriptedBehavior::FailError { message } => {
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::Error {
                            message,
                            recoverable: false,
                            raw: None,
                        },
                    );
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::Error,
                            usage: Some(TokenUsage {
                                input: 40,
                                output: 10,
                                cached: None,
                                reasoning: None,
                            }),
                            duration_ms: 20,
                        },
                    );
                    provider.in_flight.fetch_sub(1, Ordering::SeqCst);
                });
            }
            ScriptedBehavior::WaitPermission {
                request_id,
                reply_after,
                usage,
                permission_emitted,
            } => {
                let (perm_tx, perm_rx) = tokio::sync::oneshot::channel();
                self.pending_perms
                    .lock()
                    .insert(request_id.clone(), perm_tx);
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::PermissionRequested {
                            request_id: request_id.clone(),
                            item_id: None,
                            title: "Run read-only verification".into(),
                            detail: None,
                            options: vec![
                                PermissionOption {
                                    id: "allow".into(),
                                    label: "Allow".into(),
                                    kind: PermissionKind::AllowOnce,
                                },
                                PermissionOption {
                                    id: "deny".into(),
                                    label: "Deny".into(),
                                    kind: PermissionKind::RejectOnce,
                                },
                            ],
                        },
                    );
                    permission_emitted.notify_waiters();

                    tokio::select! {
                        _ = &mut cancel_rx => {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::Cancelled,
                                    usage: None,
                                    duration_ms: 15,
                                },
                            );
                        }
                        res = perm_rx => {
                            if res.is_ok() {
                                let item_id = format!("msg-{turn_id}");
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: item_id.clone(),
                                        text: reply_after,
                                    },
                                );
                                sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::TurnCompleted {
                                        turn_id,
                                        stop_reason: StopReason::EndTurn,
                                        usage,
                                        duration_ms: 40,
                                    },
                                );
                            }
                        }
                    }
                    provider.in_flight.fetch_sub(1, Ordering::SeqCst);
                });
            }
            ScriptedBehavior::WaitQuestion {
                request_id,
                reply_after,
                question_emitted,
            } => {
                let (q_tx, q_rx) = tokio::sync::oneshot::channel();
                self.pending_questions
                    .lock()
                    .insert(request_id.clone(), q_tx);
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::QuestionRequested {
                            request_id: request_id.clone(),
                            item_id: None,
                            title: Some("请确认范围".into()),
                            mode: braid_protocol::QuestionReplyMode::BlockingRpc,
                            questions: vec![braid_protocol::QuestionItem {
                                id: "q1".into(),
                                header: Some("范围".into()),
                                prompt: "是否包含历史提交？".into(),
                                options: vec![braid_protocol::QuestionOption {
                                    id: "opt-base".into(),
                                    label: "仅当前基线".into(),
                                    description: None,
                                    recommended: true,
                                }],
                                multi_select: false,
                                allow_other: false,
                                is_secret: false,
                            }],
                        },
                    );
                    question_emitted.notify_waiters();

                    tokio::select! {
                        _ = &mut cancel_rx => {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::Cancelled,
                                    usage: None,
                                    duration_ms: 15,
                                },
                            );
                        }
                        res = q_rx => {
                            if res.is_ok() {
                                let item_id = format!("msg-{turn_id}");
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: item_id.clone(),
                                        text: reply_after,
                                    },
                                );
                                sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::TurnCompleted {
                                        turn_id,
                                        stop_reason: StopReason::EndTurn,
                                        usage: Some(TokenUsage {
                                            input: 70,
                                            output: 30,
                                            cached: None,
                                            reasoning: None,
                                        }),
                                        duration_ms: 30,
                                    },
                                );
                            }
                        }
                    }
                    provider.in_flight.fetch_sub(1, Ordering::SeqCst);
                });
            }
            ScriptedBehavior::HoldGate {
                started,
                release,
                reply,
                usage,
            } => {
                tokio::spawn(async move {
                    started.notify_waiters();
                    tokio::select! {
                        _ = &mut cancel_rx => {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::Cancelled,
                                    usage: None,
                                    duration_ms: 15,
                                },
                            );
                        }
                        permit = release.acquire_owned() => {
                            let _ = permit;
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
                                    usage,
                                    duration_ms: 35,
                                },
                            );
                        }
                    }
                    provider.in_flight.fetch_sub(1, Ordering::SeqCst);
                });
            }
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if let Some(tx) = self.active_cancel.lock().take() {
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

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        if let Some(tx) = self.pending_perms.lock().remove(request_id) {
            let _ = tx.send(option_id.to_owned());
        }
        Ok(())
    }

    async fn respond_question(
        &self,
        request_id: &str,
        _answers: Vec<braid_protocol::QuestionAnswer>,
        _dismissed: bool,
    ) -> Result<()> {
        if let Some(tx) = self.pending_questions.lock().remove(request_id) {
            let _ = tx.send(());
        }
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        if let Some(tx) = self.active_cancel.lock().take() {
            let _ = tx.send(());
        }
        Ok(())
    }
}

async fn wait_for_run_status(
    core: &BraidCore,
    run_id: &str,
    predicate: impl Fn(BotRunStatus) -> bool,
) -> braid_protocol::BotRun {
    timeout(Duration::from_secs(30), async {
        loop {
            let run = core.bot_run_get(&run_id.to_owned()).await.unwrap();
            if predicate(run.status) {
                return run;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("timed out waiting for BotRun status")
}

fn target(key: &str, provider: &str) -> BotTarget {
    BotTarget {
        key: key.to_owned(),
        label: Some(key.to_owned()),
        provider: provider.to_owned(),
        model: Some("test-model".to_owned()),
        effort: None,
    }
}

// ---------------------------------------------------------------------------
// Test 1: Full Lifecycle (CRUD, Memory, Answer, Plan, Edit/Delete, Parallel
//         Workers with Non-Blocking Approval, Partial Failure, Invalid Plan,
//         Explicit Accept, Archive/Restore & Missing Workspace)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn full_lifecycle_memory_answer_plan_edit_parallel_workers_partial_accept_and_archive_restore()
 {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("项目 alpha");
    let non_git_dir = dir.path().join("not-a-git-repo");
    fs::create_dir_all(&non_git_dir).unwrap();
    let base_commit = init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git must be installed");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_500_000_000));
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(30),
            cancel_confirm_timeout: Duration::from_secs(10),
            ..BotRunnerConfig::default()
        },
    );

    let coord_p = ScriptedProvider::new("coord-prov", "Coordinator CLI");
    let worker_a = ScriptedProvider::new("worker-a-prov", "Worker A CLI");
    let worker_b = ScriptedProvider::new("worker-b-prov", "Worker B CLI");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&coord_p))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&worker_a))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&worker_b))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let non_git_ws = core
        .workspace_add(non_git_dir.to_str().unwrap())
        .await
        .unwrap();

    // 1. Validation反例 on bot_save: non-git, host mismatch, duplicate key, secret, bad limits.
    let err_non_git = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Bad".into(),
            avatar: BotAvatar::Bot,
            purpose: "Check".into(),
            rules: "".into(),
            workspace_id: non_git_ws.id.clone(),
            coordinator: target("coordinator", "coord-prov"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap_err();
    assert_eq!(err_non_git.code, BraidError::CONFLICT);
    assert!(err_non_git.message.contains("[workspaceNotGit]"));

    let err_host = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "HostBad".into(),
            avatar: BotAvatar::Bot,
            purpose: "Check".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "ssh:remote-box:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap_err();
    assert!(err_host.message.contains("[targetHostMismatch]"));

    let secret_canary = "sk-proj-SECRETVALUE1234567890ABCDEF";
    let err_secret = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SecretBad".into(),
            avatar: BotAvatar::Bot,
            purpose: "Check".into(),
            rules: format!("Never leak {secret_canary}"),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "coord-prov"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap_err();
    assert!(err_secret.message.contains("[secretDetected]"));
    assert!(
        !err_secret.message.contains(secret_canary),
        "secret value must never appear in error message"
    );

    // 2. Create valid Bot.
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "交接检查员".into(),
            avatar: BotAvatar::ClipboardCheck,
            purpose: "检查工作包交接与测试覆盖".into(),
            rules: "禁止改动 STATUS.md".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "coord-prov"),
            workers: vec![
                target("reviewer", "worker-a-prov"),
                target("tester", "worker-b-prov"),
            ],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    assert_eq!(bot.revision, 1);

    // Reject mutating workspace_id on edit.
    let err_immutable = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(bot.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: non_git_ws.id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap_err();
    assert!(err_immutable.message.contains("[workspaceImmutable]"));

    // 3. Memory read/save/conflict & verify bot_list / bot_get NEVER expose MEMORY.md body.
    let mem_canary = "MEMORY_BODY_PRIVATE_ALPHA_7733";
    let empty_mem = core.bot_memory_get(&bot.id).await.unwrap();
    assert_eq!(empty_mem.revision, BOT_EMPTY_MEMORY_REVISION);

    let saved_mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: format!("经验：{mem_canary}\n"),
            expected_revision: empty_mem.revision,
        })
        .await
        .unwrap();
    assert_ne!(saved_mem.revision, BOT_EMPTY_MEMORY_REVISION);

    // Stale revision save fails with MemoryConflict.
    let err_mem_conflict = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: "overwrite attempt".into(),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(err_mem_conflict.message.contains("[memoryConflict]"));

    let summaries = core.bot_list(false).await.unwrap();
    let summaries_json = serde_json::to_string(&summaries).unwrap();
    assert!(!summaries_json.contains(mem_canary));
    assert!(!summaries_json.contains("禁止改动 STATUS.md"));
    assert_eq!(summaries[0].memory_revision, saved_mem.revision);

    let fetched_profile = core.bot_get(&bot.id).await.unwrap();
    let profile_json = serde_json::to_string(&fetched_profile).unwrap();
    assert!(!profile_json.contains(mem_canary));

    // 4. Direct Answer mode: even JSON-looking reply is NEVER parsed as plan!
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: r#"{"version":1,"items":[{"title":"not a plan","targetKey":"reviewer","prompt":"nope"}]}"#.into(),
        usage: Some(TokenUsage {
            input: 200,
            output: 80,
            cached: Some(50),
            reasoning: None,
        }),
        write_file: None,
    });
    let answer_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-answer-1".into(),
            mode: BotRunMode::Answer,
            goal: "直接汇报交接状态".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: saved_mem.revision.clone(),
        })
        .await
        .unwrap();
    assert_eq!(answer_run.base_commit, base_commit);

    let finished_answer =
        wait_for_run_status(&core, &answer_run.id, |s| s.has_released_slot()).await;
    assert_eq!(finished_answer.status, BotRunStatus::Review);
    assert!(finished_answer.plan.is_none());
    assert!(finished_answer.accepted_at.is_none());
    let answer_res = finished_answer.result.as_ref().unwrap();
    assert_eq!(answer_res.outcome, BotExecutionOutcome::Succeeded);
    assert_eq!(
        answer_res.verification_status,
        BotVerificationStatus::Unverified
    );
    assert!(!answer_res.has_verification_evidence);
    assert_eq!(answer_res.usage.total_tokens, 280);
    assert_eq!(
        answer_res.usage.completeness,
        BotUsageCompleteness::Complete
    );
    assert_eq!(worker_a.launches(), 0);
    assert_eq!(worker_b.launches(), 0);

    // Explicit user acceptance keeps verification_status = Unverified.
    let accepted_answer = core
        .bot_run_accept(BotRunAcceptInput {
            run_id: finished_answer.id.clone(),
            expected_revision: finished_answer.revision,
        })
        .await
        .unwrap();
    assert_eq!(accepted_answer.status, BotRunStatus::Accepted);
    assert!(accepted_answer.accepted_at.is_some());
    assert_eq!(
        accepted_answer.result.as_ref().unwrap().verification_status,
        BotVerificationStatus::Unverified
    );
    assert!(
        !accepted_answer
            .result
            .as_ref()
            .unwrap()
            .has_verification_evidence
    );

    // 5. Plan mode: 3-item draft -> 0 workers before confirm -> user deletes 1 & edits 1 ->
    //    2 parallel workers where Worker 1 waits on approval while Worker 2 finishes unblocked!
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "核对任务卡", "targetKey": "reviewer", "prompt": "检查任务卡验收项"},
                {"title": "核对测试记录", "targetKey": "tester", "prompt": "检查测试覆盖率"},
                {"title": "冗余项待删", "targetKey": "tester", "prompt": "将被用户删除"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 300,
            output: 120,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let plan_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-plan-1".into(),
            mode: BotRunMode::Plan,
            goal: "拆分核对交付物与测试记录".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: saved_mem.revision.clone(),
        })
        .await
        .unwrap();

    let awaiting =
        wait_for_run_status(&core, &plan_run.id, |s| s == BotRunStatus::AwaitingPlan).await;
    assert_eq!(
        awaiting.steps.len(),
        1,
        "zero worker steps may exist before confirmation"
    );
    assert_eq!(worker_a.launches(), 0);
    assert_eq!(worker_b.launches(), 0);

    // bot_list surfaces PlanConfirm pending action.
    let list_awaiting = core.bot_list(false).await.unwrap();
    assert!(
        list_awaiting[0]
            .pending_actions
            .iter()
            .any(|a| a.kind == BotPendingKind::PlanConfirm && a.run_id == awaiting.id)
    );

    // Memory modification forbidden while active run exists.
    let err_mem_active = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: "should fail while active".into(),
            expected_revision: saved_mem.revision.clone(),
        })
        .await
        .unwrap_err();
    assert!(err_mem_active.message.contains("[activeRunExists]"));

    let draft_items = &awaiting.plan.as_ref().unwrap().items;
    assert_eq!(draft_items.len(), 3);

    // Configure Worker A to wait on interactive approval; Worker B finishes immediately!
    let perm_emitted = Arc::new(Notify::new());
    worker_a.enqueue(ScriptedBehavior::WaitPermission {
        request_id: "req-perm-w1".into(),
        reply_after: "任务卡核对完成：全部证据匹配。".into(),
        usage: Some(TokenUsage {
            input: 400,
            output: 150,
            cached: None,
            reasoning: None,
        }),
        permission_emitted: Arc::clone(&perm_emitted),
    });
    worker_b.enqueue(ScriptedBehavior::Reply {
        text: "测试覆盖核对完成：新增 12 项测试。".into(),
        usage: Some(TokenUsage {
            input: 350,
            output: 110,
            cached: None,
            reasoning: None,
        }),
        write_file: Some(("worker-b-note.txt".into(), "verified\n".into())),
    });

    // User edits item 0 prompt and deletes item 2 before confirming!
    let confirmed = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting.id.clone(),
            expected_revision: awaiting.revision,
            items: vec![
                BotPlanConfirmItem {
                    id: draft_items[0].id.clone(),
                    title: "核对任务卡（已编辑）".into(),
                    target_key: "reviewer".into(),
                    prompt: "重点核对每一条验收证据与命令输出。".into(),
                },
                BotPlanConfirmItem {
                    id: draft_items[1].id.clone(),
                    title: draft_items[1].title.clone(),
                    target_key: "tester".into(),
                    prompt: draft_items[1].prompt.clone(),
                },
            ],
        })
        .await
        .unwrap();
    assert_eq!(confirmed.status, BotRunStatus::Executing);
    assert_eq!(confirmed.steps.len(), 3); // 1 coordinator + 2 confirmed workers

    // Wait for Worker A to emit PermissionRequested AND verify Worker B completes while Worker A is STILL waiting!
    timeout(Duration::from_secs(30), perm_emitted.notified())
        .await
        .expect("worker A should emit permission request");

    let (w1_task_id, w1_turn_id) = timeout(Duration::from_secs(30), async {
        loop {
            let latest = core.bot_run_get(&confirmed.id).await.unwrap();
            let w1 = latest
                .steps
                .iter()
                .find(|s| s.kind == BotStepKind::Worker && s.ordinal == 1)
                .unwrap();
            let w2 = latest
                .steps
                .iter()
                .find(|s| s.kind == BotStepKind::Worker && s.ordinal == 2)
                .unwrap();
            if w1.status == BotStepStatus::WaitingApproval && w2.status == BotStepStatus::Completed
            {
                return (w1.task_id.clone().unwrap(), w1.turn_id.clone().unwrap());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Worker B must finish while Worker A is blocked on approval");

    // Verify bot_list pendingActions carries exact (taskId, turnId, requestId) for deduplication.
    let list_waiting = core.bot_list(false).await.unwrap();
    let approval_action = list_waiting[0]
        .pending_actions
        .iter()
        .find(|a| a.kind == BotPendingKind::Approval)
        .expect("expected Approval pending action in bot_list");
    assert_eq!(
        approval_action.task_id.as_deref(),
        Some(w1_task_id.as_str())
    );
    assert_eq!(
        approval_action.turn_id.as_deref(),
        Some(w1_turn_id.as_str())
    );
    assert_eq!(approval_action.request_id.as_deref(), Some("req-perm-w1"));

    // Resolve Worker A's approval -> Run completes to Review!
    core.approval_respond(&w1_task_id, "req-perm-w1", "allow")
        .await
        .unwrap();

    let finished_plan = wait_for_run_status(&core, &confirmed.id, |s| s.has_released_slot()).await;
    assert_eq!(finished_plan.status, BotRunStatus::Review);
    assert!(finished_plan.accepted_at.is_none());
    let plan_res = finished_plan.result.as_ref().unwrap();
    assert_eq!(plan_res.outcome, BotExecutionOutcome::Succeeded);
    assert_eq!(plan_res.items.len(), 2);
    assert_eq!(plan_res.usage.total_tokens, 420 + 550 + 460);
    assert_eq!(plan_res.diff_stats.files, 1);
    assert!(
        !repo_dir.join("worker-b-note.txt").exists(),
        "source repo must remain untouched"
    );
    // Verify edited prompt and memory reached Worker A.
    assert!(
        worker_a
            .captured_prompts()
            .last()
            .unwrap()
            .contains("重点核对每一条验收证据与命令输出")
    );
    assert!(
        worker_a
            .captured_prompts()
            .last()
            .unwrap()
            .contains(mem_canary)
    );

    let accepted_plan = core
        .bot_run_accept(BotRunAcceptInput {
            run_id: finished_plan.id.clone(),
            expected_revision: finished_plan.revision,
        })
        .await
        .unwrap();
    assert_eq!(accepted_plan.status, BotRunStatus::Accepted);

    // 6. Partial failure: Worker 1 succeeds, Worker 2 errors -> Run status = Partial, accept rejected.
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "成功项", "targetKey": "reviewer", "prompt": "执行成功"},
                {"title": "失败项", "targetKey": "tester", "prompt": "触发错误"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 100,
            output: 50,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let partial_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-partial-1".into(),
            mode: BotRunMode::Plan,
            goal: "验证部分失败".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: saved_mem.revision.clone(),
        })
        .await
        .unwrap();
    let awaiting_partial =
        wait_for_run_status(&core, &partial_run.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let p_items = &awaiting_partial.plan.as_ref().unwrap().items;

    worker_a.enqueue(ScriptedBehavior::Reply {
        text: "子任务 1 正常完成".into(),
        usage: Some(TokenUsage {
            input: 90,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    worker_b.enqueue(ScriptedBehavior::FailError {
        message: "simulated provider failure".into(),
    });
    let _ = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_partial.id.clone(),
            expected_revision: awaiting_partial.revision,
            items: p_items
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
    let finished_partial =
        wait_for_run_status(&core, &partial_run.id, |s| s.has_released_slot()).await;
    assert_eq!(finished_partial.status, BotRunStatus::Partial);
    assert_eq!(
        finished_partial.result.as_ref().unwrap().outcome,
        BotExecutionOutcome::Partial
    );
    let err_accept_partial = core
        .bot_run_accept(BotRunAcceptInput {
            run_id: finished_partial.id.clone(),
            expected_revision: finished_partial.revision,
        })
        .await
        .unwrap_err();
    assert!(
        err_accept_partial
            .message
            .contains("[invalidStateTransition]")
    );

    // 7. Malformed plan JSON: fails with PlanParseFailed, bounded raw_plan_output, PlanRejected audit, NO auto-retry!
    let coord_launches_before = coord_p.launches();
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: "Here is my plan: ```json\n{\"version\":1,\"items\":[]}\n```".into(),
        usage: Some(TokenUsage {
            input: 80,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let bad_plan_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-bad-plan-1".into(),
            mode: BotRunMode::Plan,
            goal: "测试畸形计划拒绝".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: saved_mem.revision.clone(),
        })
        .await
        .unwrap();
    let failed_bad_plan =
        wait_for_run_status(&core, &bad_plan_run.id, |s| s.has_released_slot()).await;
    assert_eq!(failed_bad_plan.status, BotRunStatus::Failed);
    assert_eq!(
        failed_bad_plan.reason_code,
        Some(BotReasonCode::PlanParseFailed)
    );
    assert!(failed_bad_plan.raw_plan_output.is_some());
    assert_eq!(
        coord_p.launches(),
        coord_launches_before + 1,
        "plan parse failure must never auto-retry"
    );
    let audits = store
        .bots()
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            run_id: Some(bad_plan_run.id.clone()),
            limit: Some(20),
        })
        .await
        .unwrap();
    assert!(
        audits
            .iter()
            .any(|a| a.action == BotAuditAction::PlanRejected)
    );

    // 8. Archive, restore, and missing workspace archive-only enforcement.
    let archived = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(bot.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: false,
            archived: true,
        })
        .await
        .unwrap();
    assert!(archived.archived && !archived.enabled);
    assert!(core.bot_list(false).await.unwrap().is_empty());
    assert_eq!(core.bot_list(true).await.unwrap().len(), 1);

    let restored = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(archived.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    assert!(!restored.archived && restored.enabled);

    // Delete workspace -> Bot becomes workspace_missing, history preserved, ONLY archiving permitted.
    core.workspace_remove(&ws.id).await.unwrap();
    let missing_bot = core.bot_get(&bot.id).await.unwrap();
    assert!(missing_bot.workspace_missing);

    let err_edit_missing = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(restored.revision),
            name: "Renamed".into(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: false,
            archived: true,
        })
        .await
        .unwrap_err();
    assert!(err_edit_missing.message.contains("[workspaceMissing]"));

    let archived_missing = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(restored.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: false,
            archived: true,
        })
        .await
        .unwrap();
    assert!(archived_missing.archived && archived_missing.workspace_missing);

    // Historical runs remain queryable even after workspace deletion.
    let history = core.bot_run_list(&bot.id, None, Some(20)).await.unwrap();
    assert_eq!(history.items.len(), 4);

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// Test 2: Idempotency, Double-Click Confirm, Concurrent Confirm/Cancel Race,
//         Disable Active Bot, max_parallel Cap, UTC Cross-Day & Unknown Usage
// ---------------------------------------------------------------------------

#[tokio::test]
async fn idempotency_concurrency_disable_parallel_cap_utc_quotas_and_unknown_usage_blocking() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-concurrency");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git must be installed");
    let store = Store::open_in(&data_dir).await.unwrap();
    // 2026-12-29T23:55:00Z
    let day1_ms = 1_798_588_500_000i64;
    let clock = Arc::new(ManualBotClock::new(day1_ms));
    let core = Arc::new(BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(25),
            cancel_confirm_timeout: Duration::from_secs(10),
            ..BotRunnerConfig::default()
        },
    ));

    let coord_p = ScriptedProvider::new("coord-c", "Coord");
    let worker_p = ScriptedProvider::new("worker-c", "Worker");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&coord_p))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&worker_p))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "并发与限额检查员".into(),
            avatar: BotAvatar::Shield,
            purpose: "测试并发、幂等与配额".into(),
            rules: "严守限额".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "coord-c"),
            workers: vec![target("worker", "worker-c")],
            limits: BotLimits {
                max_workers: 3,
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

    // 1. Client timeout retry with same requestId -> exact replay, zero duplicate launch;
    //    same requestId with different goal -> IdempotencyConflict!
    let coord_started = Arc::new(Notify::new());
    let coord_release = Arc::new(Semaphore::new(0));
    coord_p.enqueue(ScriptedBehavior::HoldGate {
        started: Arc::clone(&coord_started),
        release: Arc::clone(&coord_release),
        reply: "idempotent reply".into(),
        usage: Some(TokenUsage {
            input: 50,
            output: 50,
            cached: None,
            reasoning: None,
        }),
    });
    let r1 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-timeout-retry".into(),
            mode: BotRunMode::Answer,
            goal: "幂等目标".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), coord_started.notified())
        .await
        .unwrap();

    // Same requestId + same payload replays the exact same Run ID even while active.
    let r1_replay = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-timeout-retry".into(),
            mode: BotRunMode::Answer,
            goal: "幂等目标".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    assert_eq!(r1_replay.id, r1.id);

    // Same requestId + different goal fails with IdempotencyConflict.
    let err_conflict = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-timeout-retry".into(),
            mode: BotRunMode::Answer,
            goal: "被篡改的目标".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(err_conflict.message.contains("[idempotencyConflict]"));

    coord_release.add_permits(1);
    let _ = wait_for_run_status(&core, &r1.id, |s| s.has_released_slot()).await;
    assert_eq!(coord_p.launches(), 1);

    // 2. Double-click confirm (6 concurrent calls) + replaced-plan conflict + max_parallel == 1!
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "任务 1", "targetKey": "worker", "prompt": "执行 1"},
                {"title": "任务 2", "targetKey": "worker", "prompt": "执行 2"},
                {"title": "任务 3", "targetKey": "worker", "prompt": "执行 3"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 60,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r2 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-double-confirm".into(),
            mode: BotRunMode::Plan,
            goal: "测试双击确认与串行并行度".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting2 = wait_for_run_status(&core, &r2.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let items2: Vec<BotPlanConfirmItem> = awaiting2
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

    let w_gate = Arc::new(Semaphore::new(0));
    for idx in 1..=3 {
        worker_p.enqueue(ScriptedBehavior::HoldGate {
            started: Arc::new(Notify::new()),
            release: Arc::clone(&w_gate),
            reply: format!("worker {idx} ok"),
            usage: Some(TokenUsage {
                input: 30,
                output: 20,
                cached: None,
                reasoning: None,
            }),
        });
    }

    // Fire 6 concurrent identical confirm requests.
    let mut confirm_futs = Vec::new();
    for _ in 0..6 {
        let core_ref = Arc::clone(&core);
        let input = BotPlanConfirmInput {
            run_id: awaiting2.id.clone(),
            expected_revision: awaiting2.revision,
            items: items2.clone(),
        };
        confirm_futs.push(tokio::spawn(async move {
            core_ref.bot_plan_confirm(input).await
        }));
    }
    let mut confirmed_ids = Vec::new();
    for h in confirm_futs {
        let res = h
            .await
            .unwrap()
            .expect("identical double-click must succeed idempotently");
        confirmed_ids.push(res.id);
    }
    assert!(confirmed_ids.iter().all(|id| id == &awaiting2.id));

    // Replaced-plan confirm on already-confirmed Run MUST fail with IdempotencyConflict!
    let mut altered_items = items2.clone();
    altered_items[0].prompt = "篡改后的计划提示".into();
    let err_replaced = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting2.id.clone(),
            expected_revision: awaiting2.revision,
            items: altered_items,
        })
        .await
        .unwrap_err();
    assert!(err_replaced.message.contains("[idempotencyConflict]"));

    // Release workers one by one and confirm max_parallel == 1 was strictly honored.
    w_gate.add_permits(3);
    let done2 = wait_for_run_status(&core, &awaiting2.id, |s| s.has_released_slot()).await;
    assert_eq!(done2.status, BotRunStatus::Review);
    assert_eq!(
        worker_p.launches(),
        3,
        "each confirmed item must start at most once"
    );
    assert_eq!(
        worker_p.max_concurrent_observed(),
        1,
        "max_parallel = 1 must strictly cap concurrent workers"
    );

    // 3. Disable active Bot: running Worker 1 finishes naturally while unstarted Worker 2 is cancelled!
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "已启动项", "targetKey": "worker", "prompt": "继续收尾"},
                {"title": "未启动项", "targetKey": "worker", "prompt": "停用时取消"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 50,
            output: 25,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r3 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-disable-active".into(),
            mode: BotRunMode::Plan,
            goal: "测试活动期间停用 Bot".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting3 = wait_for_run_status(&core, &r3.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let items3: Vec<BotPlanConfirmItem> = awaiting3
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

    let w1_started = Arc::new(Notify::new());
    let w1_release = Arc::new(Semaphore::new(0));
    worker_p.enqueue(ScriptedBehavior::HoldGate {
        started: Arc::clone(&w1_started),
        release: Arc::clone(&w1_release),
        reply: "Worker 1 finished cleanly after disable".into(),
        usage: Some(TokenUsage {
            input: 40,
            output: 20,
            cached: None,
            reasoning: None,
        }),
    });
    let launches_before_disable = worker_p.launches();

    let _ = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting3.id.clone(),
            expected_revision: awaiting3.revision,
            items: items3,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), w1_started.notified())
        .await
        .unwrap();

    // Attempt to archive while active -> rejected!
    let err_archive_active = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(bot.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: false,
            archived: true,
        })
        .await
        .unwrap_err();
    assert!(err_archive_active.message.contains("[activeRunExists]"));

    // Disabling (`enabled = false`, unchanged config) succeeds immediately!
    let disabled_bot = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(bot.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: bot.limits.clone(),
            enabled: false,
            archived: false,
        })
        .await
        .unwrap();
    assert!(!disabled_bot.enabled);

    // Release Worker 1 -> finishes cleanly; Worker 2 was cancelled without launching -> Run = Partial!
    w1_release.add_permits(1);
    let done3 = wait_for_run_status(&core, &r3.id, |s| s.has_released_slot()).await;
    assert_eq!(done3.status, BotRunStatus::Partial);
    assert_eq!(
        worker_p.launches(),
        launches_before_disable + 1,
        "unstarted Worker 2 must NOT launch after Bot disable"
    );
    let w2 = done3
        .steps
        .iter()
        .find(|s| s.kind == BotStepKind::Worker && s.ordinal == 2)
        .unwrap();
    assert_eq!(w2.status, BotStepStatus::Cancelled);
    assert_eq!(w2.reason_code, Some(BotReasonCode::BotDisabledCancelled));

    // 4. Re-enable with tight UTC daily quotas (`daily_steps = 2`, `daily_tokens = Some(1000)`),
    //    test concurrent confirm vs cancel race, UTC cross-day rollover, and unknown-usage blocking!
    let reenabled = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(disabled_bot.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: BotLimits {
                max_workers: 2,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 2,
                daily_tokens: Some(1_000),
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // Same UTC day already used > 2 steps from earlier runs -> immediately blocked by DailyStepLimitReached!
    let err_daily_steps = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-day1-blocked".into(),
            mode: BotRunMode::Answer,
            goal: "当日超步数限制".into(),
            expected_profile_revision: reenabled.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(err_daily_steps.message.contains("[dailyStepLimitReached]"));

    // Advance clock across UTC midnight -> Day 2 (`2026-12-30T00:05:00Z`)! Quota resets!
    clock.advance_ms(10 * 60 * 1_000);
    let quota_day2 = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    assert_eq!(quota_day2.steps_used, 0);
    assert_eq!(quota_day2.tokens_used, 0);

    // Run 1 on Day 2 returns `usage: None` (unknown usage) -> completes, then blocks next dispatch!
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: "答复成功但未上报用量".into(),
        usage: None,
        write_file: None,
    });
    let r_unknown = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-day2-unknown-usage".into(),
            mode: BotRunMode::Answer,
            goal: "未知用量步骤".into(),
            expected_profile_revision: reenabled.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let done_unknown = wait_for_run_status(&core, &r_unknown.id, |s| s.has_released_slot()).await;
    assert_eq!(done_unknown.status, BotRunStatus::Review);
    assert!(!done_unknown.steps[0].usage_known);

    // Next dispatch on Day 2 MUST be blocked with TokenUsageIncomplete because `daily_tokens` is set!
    let err_unknown_usage = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-day2-after-unknown".into(),
            mode: BotRunMode::Answer,
            goal: "未知用量后应阻止新派发".into(),
            expected_profile_revision: reenabled.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(err_unknown_usage.message.contains("[tokenUsageIncomplete]"));

    // Advance to Day 3 (`2026-12-31`) to test concurrent `bot_plan_confirm` vs `bot_run_cancel` race!
    clock.advance_ms(24 * 3600 * 1_000);
    let bot_day3 = core
        .bot_save(BotSaveInput {
            id: Some(bot.id.clone()),
            expected_revision: Some(reenabled.revision),
            name: bot.name.clone(),
            avatar: bot.avatar,
            purpose: bot.purpose.clone(),
            rules: bot.rules.clone(),
            workspace_id: bot.workspace_id.clone(),
            coordinator: bot.coordinator.clone(),
            workers: bot.workers.clone(),
            limits: BotLimits {
                max_workers: 2,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "竞态子任务", "targetKey": "worker", "prompt": "测试确认取消并发"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 20,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_race = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-day3-race".into(),
            mode: BotRunMode::Plan,
            goal: "并发确认与取消竞态".into(),
            expected_profile_revision: bot_day3.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_race =
        wait_for_run_status(&core, &r_race.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let race_items: Vec<BotPlanConfirmItem> = awaiting_race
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
    worker_p.set_default(ScriptedBehavior::Reply {
        text: "race worker done".into(),
        usage: Some(TokenUsage {
            input: 10,
            output: 10,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let c1 = Arc::clone(&core);
    let c2 = Arc::clone(&core);
    let run_id_1 = awaiting_race.id.clone();
    let run_id_2 = awaiting_race.id.clone();
    let rev = awaiting_race.revision;
    let (confirm_res, cancel_res) = tokio::join!(
        async move {
            c1.bot_plan_confirm(BotPlanConfirmInput {
                run_id: run_id_1,
                expected_revision: rev,
                items: race_items,
            })
            .await
        },
        async move { c2.bot_run_cancel(&run_id_2).await }
    );
    // Cancel is always idempotent and succeeds.
    assert!(cancel_res.is_ok());
    let final_race = wait_for_run_status(&core, &awaiting_race.id, |s| s.has_released_slot()).await;
    if confirm_res.is_err() {
        assert_eq!(final_race.status, BotRunStatus::Cancelled);
        assert_eq!(final_race.steps.len(), 1);
    } else {
        assert!(matches!(
            final_race.status,
            BotRunStatus::Cancelled | BotRunStatus::Review | BotRunStatus::Partial
        ));
    }

    // Verify all audit entries across the entire test are strictly redacted (zero plaintext/secret text).
    let all_audits = store
        .bots()
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            run_id: None,
            limit: Some(500),
        })
        .await
        .unwrap();
    let audits_json = serde_json::to_string(&all_audits).unwrap();
    assert!(!audits_json.contains("幂等目标"));
    assert!(!audits_json.contains("严守限额"));
    assert!(!audits_json.contains("Worker 1 finished"));
    assert!(!all_audits.is_empty());

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// Test 3: Stale revisions, external MEMORY.md edit mid-awaitingPlan, secret
//         withheld from raw_plan_output, live Question pendingAction & keyset paging
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stale_revisions_external_memory_edit_secret_plan_redaction_and_question_pending_action() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-edges");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git must be installed");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_550_000_000));
    let core = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(25),
            ..BotRunnerConfig::default()
        },
    );

    let p_coord = ScriptedProvider::new("p-edge-coord", "Edge Coord");
    let p_worker = ScriptedProvider::new("p-edge-worker", "Edge Worker");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&p_coord))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&p_worker))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "边界检查员".into(),
            avatar: BotAvatar::Search,
            purpose: "校验过期版本、外部记忆编辑、密钥脱敏和问卷待办".into(),
            rules: "禁止泄露凭据".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p-edge-coord"),
            workers: vec![target("worker", "p-edge-worker")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // 1. Stale profile revision & stale memory revision on bot_run_start.
    let err_stale_profile = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "edge-stale-profile".into(),
            mode: BotRunMode::Answer,
            goal: "过期配置测试".into(),
            expected_profile_revision: 99,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(err_stale_profile.message.contains("[revisionMismatch]"));

    let err_stale_mem = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "edge-stale-mem".into(),
            mode: BotRunMode::Answer,
            goal: "过期记忆测试".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: "0".repeat(64),
        })
        .await
        .unwrap_err();
    assert!(err_stale_mem.message.contains("[memoryConflict]"));

    // 2. Coordinator outputs malformed plan containing a secret -> rejected & raw_plan_output withheld!
    let leaked_key = "sk-ant-api03-CANARYSECRET998877665544332211";
    p_coord.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "含密钥计划", "targetKey": "worker", "prompt": format!("use {leaked_key}")}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage { input: 30, output: 20, cached: None, reasoning: None }),
        write_file: None,
    });
    let secret_plan_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "edge-secret-plan".into(),
            mode: BotRunMode::Plan,
            goal: "测试计划密钥拦截".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let secret_plan_done =
        wait_for_run_status(&core, &secret_plan_run.id, |s| s.has_released_slot()).await;
    assert_eq!(secret_plan_done.status, BotRunStatus::Failed);
    assert_eq!(
        secret_plan_done.reason_code,
        Some(BotReasonCode::SecretDetected)
    );
    assert!(
        secret_plan_done.raw_plan_output.is_none(),
        "raw_plan_output must be withheld when secrets are detected"
    );
    assert!(
        !serde_json::to_string(&secret_plan_done)
            .unwrap()
            .contains(leaked_key),
        "secret value must never be persisted on BotRun"
    );

    // 3. External MEMORY.md modification while in awaitingPlan blocks bot_plan_confirm with MemoryConflict!
    clock.advance_ms(1_000);
    p_coord.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "核查项", "targetKey": "worker", "prompt": "检查变更"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 30,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_ext_mem = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "edge-ext-mem".into(),
            mode: BotRunMode::Plan,
            goal: "外部修改记忆冲突".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_ext =
        wait_for_run_status(&core, &r_ext_mem.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let mem_path = core
        .bots()
        .memory_store()
        .resolved_memory_path(&bot.id)
        .unwrap();
    fs::create_dir_all(mem_path.parent().unwrap()).unwrap();
    fs::write(&mem_path, "外部进程写入的新经验\n").unwrap();

    let ext_item = &awaiting_ext.plan.as_ref().unwrap().items[0];
    let err_confirm_mem = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_ext.id.clone(),
            expected_revision: awaiting_ext.revision,
            items: vec![BotPlanConfirmItem {
                id: ext_item.id.clone(),
                title: ext_item.title.clone(),
                target_key: ext_item.target_key.clone(),
                prompt: ext_item.prompt.clone(),
            }],
        })
        .await
        .unwrap_err();
    assert!(err_confirm_mem.message.contains("[memoryConflict]"));
    let _ = core.bot_run_cancel(&awaiting_ext.id).await.unwrap();

    // 4. Live QuestionRequested pendingAction in bot_list + keyset pagination across runs.
    let updated_mem = core.bot_memory_get(&bot.id).await.unwrap();
    clock.advance_ms(1_000);
    p_coord.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "问卷子任务", "targetKey": "worker", "prompt": "提出问卷"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 30,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_q = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "edge-question".into(),
            mode: BotRunMode::Plan,
            goal: "验证问卷待办去重".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: updated_mem.revision.clone(),
        })
        .await
        .unwrap();
    let awaiting_q = wait_for_run_status(&core, &r_q.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let q_emitted = Arc::new(Notify::new());
    p_worker.enqueue(ScriptedBehavior::WaitQuestion {
        request_id: "req-question-1".into(),
        reply_after: "问卷回答后完成".into(),
        question_emitted: Arc::clone(&q_emitted),
    });
    let q_item = &awaiting_q.plan.as_ref().unwrap().items[0];
    let confirmed_q = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_q.id.clone(),
            expected_revision: awaiting_q.revision,
            items: vec![BotPlanConfirmItem {
                id: q_item.id.clone(),
                title: q_item.title.clone(),
                target_key: q_item.target_key.clone(),
                prompt: q_item.prompt.clone(),
            }],
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), q_emitted.notified())
        .await
        .unwrap();

    let (q_task_id, q_turn_id) = timeout(Duration::from_secs(30), async {
        loop {
            let list = core.bot_list(false).await.unwrap();
            if let Some(action) = list[0].pending_actions.iter().find(|a| {
                a.kind == BotPendingKind::Question
                    && a.request_id.as_deref() == Some("req-question-1")
            }) {
                return (
                    action.task_id.clone().unwrap(),
                    action.turn_id.clone().unwrap(),
                );
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("bot_list must surface exact Question pendingAction");
    assert!(!q_turn_id.is_empty());

    core.question_respond(
        &q_task_id,
        "req-question-1",
        vec![braid_protocol::QuestionAnswer {
            question_id: "q1".into(),
            selected_option_ids: vec!["opt-base".into()],
            selected_labels: vec!["仅当前基线".into()],
            custom_text: None,
        }],
        false,
    )
    .await
    .unwrap();
    let done_q = wait_for_run_status(&core, &confirmed_q.id, |s| s.has_released_slot()).await;
    assert_eq!(done_q.status, BotRunStatus::Review);

    // Keyset pagination over all 3 runs (`limit = 2` -> page 1 of 2, page 2 of 1).
    let page1 = core.bot_run_list(&bot.id, None, Some(2)).await.unwrap();
    assert_eq!(page1.items.len(), 2);
    assert!(page1.has_more);
    let page2 = core
        .bot_run_list(&bot.id, page1.next_cursor, Some(2))
        .await
        .unwrap();
    assert_eq!(page2.items.len(), 1);
    assert!(!page2.has_more);

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// Test 4: Daily token limit (known usage), confirm-time step budget block,
//         disabling while awaitingPlan, late/partial cancel preserving finished
//         steps, and two-project memory isolation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn token_limit_confirm_budget_disable_awaiting_plan_partial_cancel_and_project_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_alpha = dir.path().join("project-alpha");
    let repo_beta = dir.path().join("project-beta");
    init_git_repo(&repo_alpha);
    init_git_repo(&repo_beta);

    let git = Git::detect().await.expect("git must be installed");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_700_000_000));
    let core = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(20),
            cancel_confirm_timeout: Duration::from_secs(10),
            ..BotRunnerConfig::default()
        },
    );

    let p_coord = ScriptedProvider::new("p-iso-coord", "Iso Coord");
    let p_w1 = ScriptedProvider::new("p-iso-w1", "Iso W1");
    let p_w2 = ScriptedProvider::new("p-iso-w2", "Iso W2");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&p_coord))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&p_w1))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&p_w2))));

    let ws_a = core
        .workspace_add(repo_alpha.to_str().unwrap())
        .await
        .unwrap();
    let ws_b = core
        .workspace_add(repo_beta.to_str().unwrap())
        .await
        .unwrap();

    // 1. Two Bots on two separate projects with distinct memories -> zero cross-project leakage!
    let bot_a = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Alpha Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "负责 Alpha 项目".into(),
            rules: "ALPHA_RULE_ONLY".into(),
            workspace_id: ws_a.id.clone(),
            coordinator: target("coordinator", "p-iso-coord"),
            workers: vec![target("w1", "p-iso-w1"), target("w2", "p-iso-w2")],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 2,
                daily_tokens: Some(500),
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let bot_b = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Beta Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "负责 Beta 项目".into(),
            rules: "BETA_RULE_ONLY".into(),
            workspace_id: ws_b.id.clone(),
            coordinator: target("coordinator", "p-iso-coord"),
            workers: vec![target("w1", "p-iso-w1")],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let mem_a = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot_a.id.clone(),
            markdown: "ALPHA_MEM_MARKER_1111\n".into(),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let mem_b = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot_b.id.clone(),
            markdown: "BETA_MEM_MARKER_2222\n".into(),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    // Bot A starts a Plan run (consumes 1 of 2 daily_steps, 200 of 500 daily_tokens) proposing 2 workers.
    p_coord.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "A-1", "targetKey": "w1", "prompt": "alpha task 1"},
                {"title": "A-2", "targetKey": "w2", "prompt": "alpha task 2"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 120,
            output: 80,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let run_a1 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_a.id.clone(),
            request_id: "iso-a1".into(),
            mode: BotRunMode::Plan,
            goal: "验证确认时步数预算不足".into(),
            expected_profile_revision: bot_a.revision,
            expected_memory_revision: mem_a.revision.clone(),
        })
        .await
        .unwrap();
    let awaiting_a1 =
        wait_for_run_status(&core, &run_a1.id, |s| s == BotRunStatus::AwaitingPlan).await;
    assert!(
        p_coord
            .captured_prompts()
            .last()
            .unwrap()
            .contains("ALPHA_MEM_MARKER_1111")
    );
    assert!(
        !p_coord
            .captured_prompts()
            .last()
            .unwrap()
            .contains("BETA_MEM_MARKER_2222")
    );

    // Confirming BOTH workers requires 2 steps, but only 1 step remains today -> DailyStepLimitReached!
    let a1_items: Vec<BotPlanConfirmItem> = awaiting_a1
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
    let err_confirm_steps = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_a1.id.clone(),
            expected_revision: awaiting_a1.revision,
            items: a1_items,
        })
        .await
        .unwrap_err();
    assert!(
        err_confirm_steps
            .message
            .contains("[dailyStepLimitReached]")
    );

    // Disabling Bot A while in `awaitingPlan` cancels the pending plan immediately!
    let disabled_a = core
        .bot_save(BotSaveInput {
            id: Some(bot_a.id.clone()),
            expected_revision: Some(bot_a.revision),
            name: bot_a.name.clone(),
            avatar: bot_a.avatar,
            purpose: bot_a.purpose.clone(),
            rules: bot_a.rules.clone(),
            workspace_id: bot_a.workspace_id.clone(),
            coordinator: bot_a.coordinator.clone(),
            workers: bot_a.workers.clone(),
            limits: bot_a.limits.clone(),
            enabled: false,
            archived: false,
        })
        .await
        .unwrap();
    let cancelled_a1 = core.bot_run_get(&awaiting_a1.id).await.unwrap();
    assert_eq!(cancelled_a1.status, BotRunStatus::Cancelled);
    assert_eq!(
        cancelled_a1.reason_code,
        Some(BotReasonCode::BotDisabledCancelled)
    );

    // Re-enable Bot A with higher daily_steps (10) but still daily_tokens = 500; consume 600 tokens on next Answer run!
    let reenabled_a = core
        .bot_save(BotSaveInput {
            id: Some(bot_a.id.clone()),
            expected_revision: Some(disabled_a.revision),
            name: bot_a.name.clone(),
            avatar: bot_a.avatar,
            purpose: bot_a.purpose.clone(),
            rules: bot_a.rules.clone(),
            workspace_id: bot_a.workspace_id.clone(),
            coordinator: bot_a.coordinator.clone(),
            workers: bot_a.workers.clone(),
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 10,
                daily_tokens: Some(500),
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    p_coord.enqueue(ScriptedBehavior::Reply {
        text: "消耗 400 tokens（累计 600 >= 500）".into(),
        usage: Some(TokenUsage {
            input: 250,
            output: 150,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let run_a2 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_a.id.clone(),
            request_id: "iso-a2-tokens".into(),
            mode: BotRunMode::Answer,
            goal: "达到每日 Token 上限".into(),
            expected_profile_revision: reenabled_a.revision,
            expected_memory_revision: mem_a.revision.clone(),
        })
        .await
        .unwrap();
    let done_a2 = wait_for_run_status(&core, &run_a2.id, |s| s.has_released_slot()).await;
    assert_eq!(done_a2.status, BotRunStatus::Review);

    // Late cancel on already-finished Review Run MUST preserve Review untouched!
    let late_cancel = core.bot_run_cancel(&done_a2.id).await.unwrap();
    assert_eq!(late_cancel.status, BotRunStatus::Review);
    assert_eq!(late_cancel.revision, done_a2.revision);

    // Next Run on Bot A is blocked by known-usage DailyTokenLimitReached!
    let err_daily_tokens = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_a.id.clone(),
            request_id: "iso-a3-blocked-tokens".into(),
            mode: BotRunMode::Answer,
            goal: "超 Token 阈值后应阻止".into(),
            expected_profile_revision: reenabled_a.revision,
            expected_memory_revision: mem_a.revision.clone(),
        })
        .await
        .unwrap_err();
    assert!(
        err_daily_tokens
            .message
            .contains("[dailyTokenLimitReached]")
    );

    // 2. Bot B runs independently (Beta memory only, zero Alpha contamination!) AND tests partial cancel:
    //    Worker 1 completes BEFORE cancel, Worker 2 is still running when cancelled -> Run = Partial
    //    preserving Worker 1's Completed result!
    let bot_b_two = core
        .bot_save(BotSaveInput {
            id: Some(bot_b.id.clone()),
            expected_revision: Some(bot_b.revision),
            name: bot_b.name.clone(),
            avatar: bot_b.avatar,
            purpose: bot_b.purpose.clone(),
            rules: bot_b.rules.clone(),
            workspace_id: bot_b.workspace_id.clone(),
            coordinator: bot_b.coordinator.clone(),
            workers: vec![target("w1", "p-iso-w1"), target("w2", "p-iso-w2")],
            limits: bot_b.limits.clone(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    p_coord.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "快速完成项", "targetKey": "w1", "prompt": "立刻完成"},
                {"title": "慢速取消项", "targetKey": "w2", "prompt": "等待后被取消"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 40,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let run_b = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_b_two.id.clone(),
            request_id: "iso-b1-partial-cancel".into(),
            mode: BotRunMode::Plan,
            goal: "验证部分完成后取消不覆盖已完成步骤".into(),
            expected_profile_revision: bot_b_two.revision,
            expected_memory_revision: mem_b.revision.clone(),
        })
        .await
        .unwrap();
    let awaiting_b =
        wait_for_run_status(&core, &run_b.id, |s| s == BotRunStatus::AwaitingPlan).await;
    assert!(
        p_coord
            .captured_prompts()
            .last()
            .unwrap()
            .contains("BETA_MEM_MARKER_2222")
    );
    assert!(
        !p_coord
            .captured_prompts()
            .last()
            .unwrap()
            .contains("ALPHA_MEM_MARKER_1111")
    );

    p_w1.enqueue(ScriptedBehavior::Reply {
        text: "Worker 1 已提前完成".into(),
        usage: Some(TokenUsage {
            input: 50,
            output: 25,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let w2_started = Arc::new(Notify::new());
    let w2_gate = Arc::new(Semaphore::new(0));
    p_w2.enqueue(ScriptedBehavior::HoldGate {
        started: Arc::clone(&w2_started),
        release: Arc::clone(&w2_gate),
        reply: "never reached".into(),
        usage: None,
    });

    let b_items: Vec<BotPlanConfirmItem> = awaiting_b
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
            run_id: awaiting_b.id.clone(),
            expected_revision: awaiting_b.revision,
            items: b_items,
        })
        .await
        .unwrap();

    // Wait until Worker 1 has settled Completed AND Worker 2 has started running.
    timeout(Duration::from_secs(30), w2_started.notified())
        .await
        .unwrap();
    timeout(Duration::from_secs(30), async {
        loop {
            let cur = core.bot_run_get(&awaiting_b.id).await.unwrap();
            let w1 = cur.steps.iter().find(|s| s.ordinal == 1).unwrap();
            if w1.status == BotStepStatus::Completed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    let after_cancel = core.bot_run_cancel(&awaiting_b.id).await.unwrap();
    assert_eq!(after_cancel.status, BotRunStatus::Partial);
    let w1_final = after_cancel.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let w2_final = after_cancel.steps.iter().find(|s| s.ordinal == 2).unwrap();
    assert_eq!(
        w1_final.status,
        BotStepStatus::Completed,
        "completed worker must NOT be overwritten by late cancel"
    );
    assert_eq!(w2_final.status, BotStepStatus::Cancelled);

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// Test 5 (WP-163): BUG-05 (task delete & user takeover halt remaining unstarted
//                  workers) & BUG-06 (cancel after W1 completed with W2 unstarted -> Partial)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp163_bug05_delete_and_takeover_halt_unstarted_workers_and_bug06_partial_cancel() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_dir = dir.path().join("worktrees");
    let repo_dir = dir.path().join("repo-wp163");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_798_700_000_000));
    let core = Arc::new(BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            cancel_confirm_timeout: Duration::from_secs(10),
            liveness_poll_interval: Duration::from_millis(20),
            ..BotRunnerConfig::default()
        },
    ));

    let coord_p = ScriptedProvider::new("p163-coord", "Coord 163");
    let worker_p = ScriptedProvider::new("p163-worker", "Worker 163");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&coord_p))));
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&worker_p))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG05/06 护栏验证 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "验证删除任务和接管时立即中止未启动步骤".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p163-coord"),
            workers: vec![target("worker", "p163-worker")],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 1,
                timeout_minutes: 30,
                daily_steps: 50,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // -------------------------------------------------------------------------
    // Part A (BUG-05): 3 serial workers (`max_parallel = 1`); delete active Worker 1's Task ->
    //                  actual worker launches STRICTLY == 1, W2 & W3 Blocked(TaskDeleted) with
    //                  daily step quota released!
    // -------------------------------------------------------------------------
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "串行项 1", "targetKey": "worker", "prompt": "执行项 1"},
                {"title": "串行项 2", "targetKey": "worker", "prompt": "执行项 2"},
                {"title": "串行项 3", "targetKey": "worker", "prompt": "执行项 3"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 40,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let r_del = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "req-wp163-bug05-delete".into(),
            mode: BotRunMode::Plan,
            goal: "删除首个活动 Worker 任务后中止剩余未启动项".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_del =
        wait_for_run_status(&core, &r_del.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let items_del: Vec<BotPlanConfirmItem> = awaiting_del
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

    let w1_started = Arc::new(Notify::new());
    let w1_gate = Arc::new(Semaphore::new(0));
    worker_p.enqueue(ScriptedBehavior::HoldGate {
        started: Arc::clone(&w1_started),
        release: Arc::clone(&w1_gate),
        reply: "never reached because deleted".into(),
        usage: None,
    });
    // Enqueue replies for W2/W3 so if BUG-05 regresses they would happily execute.
    for idx in 2..=3 {
        worker_p.enqueue(ScriptedBehavior::Reply {
            text: format!("BUG-05 regression: worker {idx} should never start"),
            usage: Some(TokenUsage {
                input: 10,
                output: 10,
                cached: None,
                reasoning: None,
            }),
            write_file: None,
        });
    }

    let confirmed_del = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_del.id.clone(),
            expected_revision: awaiting_del.revision,
            items: items_del,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), w1_started.notified())
        .await
        .expect("worker 1 must start");

    let w1_task_id = confirmed_del
        .steps
        .iter()
        .find(|s| s.ordinal == 1)
        .unwrap()
        .task_id
        .clone()
        .unwrap();
    core.task_delete(&w1_task_id).await.unwrap();

    let done_del = wait_for_run_status(&core, &confirmed_del.id, |s| s.has_released_slot()).await;
    assert_eq!(
        worker_p.launches(),
        1,
        "BUG-05: deleting active Worker 1 must halt W2 & W3 (strictly 1 launch, not 3)"
    );
    assert_eq!(done_del.status, BotRunStatus::Failed);
    assert_eq!(done_del.reason_code, Some(BotReasonCode::TaskDeleted));
    let del_w1 = done_del.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let del_w2 = done_del.steps.iter().find(|s| s.ordinal == 2).unwrap();
    let del_w3 = done_del.steps.iter().find(|s| s.ordinal == 3).unwrap();
    assert_eq!(del_w1.status, BotStepStatus::Failed);
    assert_eq!(del_w1.reason_code, Some(BotReasonCode::TaskDeleted));
    assert!(del_w1.task_missing);
    assert_eq!(del_w2.status, BotStepStatus::Blocked);
    assert_eq!(del_w2.reason_code, Some(BotReasonCode::TaskDeleted));
    assert!(del_w2.started_at.is_none());
    assert_eq!(del_w3.status, BotStepStatus::Blocked);
    assert_eq!(del_w3.reason_code, Some(BotReasonCode::TaskDeleted));
    assert!(del_w3.started_at.is_none());

    // Unused daily step reservations for W2 & W3 must be released (only coord + W1 = 2 steps used).
    let quota_after_del = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    assert_eq!(
        quota_after_del.steps_used, 2,
        "blocked unstarted W2 & W3 must release daily step reservations"
    );

    // Drain any leftover queued scripts on worker_p before Part B.
    let worker_p2 = ScriptedProvider::new("p163-worker-takeover", "Worker Takeover 163");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&worker_p2))));
    let bot_to = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG05 接管中止验证 Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "验证原会话接管后中止剩余未启动步骤并保留已完成历史".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p163-coord"),
            workers: vec![target("worker", "p163-worker-takeover")],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 1,
                timeout_minutes: 30,
                daily_steps: 50,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // -------------------------------------------------------------------------
    // Part B (BUG-05): User takes over Worker 1 in original session (`task_prompt`) while
    //                  Worker 2 is running -> Worker 3 is halted (`Blocked(TaskTakenOver)`) and
    //                  NEVER launched, while Worker 1 & Worker 2 completed results stay intact!
    // -------------------------------------------------------------------------
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "接管项 1", "targetKey": "worker", "prompt": "先完成 1"},
                {"title": "接管项 2", "targetKey": "worker", "prompt": "执行中 2"},
                {"title": "接管项 3", "targetKey": "worker", "prompt": "接管后不得启动 3"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 35,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_to = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_to.id.clone(),
            request_id: "req-wp163-bug05-takeover".into(),
            mode: BotRunMode::Plan,
            goal: "验证接管原会话后中止未启动 Worker".into(),
            expected_profile_revision: bot_to.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_to =
        wait_for_run_status(&core, &r_to.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let items_to: Vec<BotPlanConfirmItem> = awaiting_to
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

    let w2_to_started = Arc::new(Notify::new());
    let w2_to_gate = Arc::new(Semaphore::new(0));
    worker_p2.enqueue(ScriptedBehavior::Reply {
        text: "Worker 1 已完成可保留结果".into(),
        usage: Some(TokenUsage {
            input: 50,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    worker_p2.enqueue(ScriptedBehavior::HoldGate {
        started: Arc::clone(&w2_to_started),
        release: Arc::clone(&w2_to_gate),
        reply: "Worker 2 也顺利收尾".into(),
        usage: Some(TokenUsage {
            input: 45,
            output: 25,
            cached: None,
            reasoning: None,
        }),
    });
    // Script for user's takeover Turn 2 on Worker 1's Task (NOT Worker 3!).
    worker_p2.enqueue(ScriptedBehavior::Reply {
        text: "用户在 Worker 1 原会话手动接管的回复".into(),
        usage: Some(TokenUsage {
            input: 20,
            output: 10,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let confirmed_to = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_to.id.clone(),
            expected_revision: awaiting_to.revision,
            items: items_to,
        })
        .await
        .unwrap();

    // Wait until Worker 2 has started (meaning Worker 1 is already Completed & Idle).
    timeout(Duration::from_secs(30), w2_to_started.notified())
        .await
        .expect("worker 2 must start");
    let to_w1_task_id = confirmed_to
        .steps
        .iter()
        .find(|s| s.ordinal == 1)
        .unwrap()
        .task_id
        .clone()
        .unwrap();
    timeout(Duration::from_secs(30), async {
        loop {
            let t = core.task_get(&to_w1_task_id).await.unwrap();
            if t.status == TaskStatus::Idle {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // User takes over Worker 1 in the original session while Worker 2 is still running!
    let _user_turn2 = core
        .task_prompt(
            &to_w1_task_id,
            vec![ContentBlock::Text {
                text: "用户接管原会话继续追问".into(),
            }],
        )
        .await
        .expect("user takeover prompt must succeed");
    timeout(Duration::from_secs(30), async {
        loop {
            let t = core.task_get(&to_w1_task_id).await.unwrap();
            if t.status == TaskStatus::Idle
                && store
                    .turns()
                    .list_by_task(&to_w1_task_id)
                    .await
                    .unwrap()
                    .len()
                    >= 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();

    // Release Worker 2 -> Worker 3 MUST NOT start and must be Blocked(TaskTakenOver)!
    w2_to_gate.add_permits(1);
    let done_to = wait_for_run_status(&core, &confirmed_to.id, |s| s.has_released_slot()).await;
    assert_eq!(
        done_to.status,
        BotRunStatus::Partial,
        "Run must finish Partial preserving completed W1 & W2 while blocking unstarted W3"
    );
    assert_eq!(done_to.reason_code, Some(BotReasonCode::TaskTakenOver));
    let to_w1 = done_to.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let to_w2 = done_to.steps.iter().find(|s| s.ordinal == 2).unwrap();
    let to_w3 = done_to.steps.iter().find(|s| s.ordinal == 3).unwrap();
    assert_eq!(to_w1.status, BotStepStatus::Completed);
    assert_eq!(to_w1.summary.as_deref(), Some("Worker 1 已完成可保留结果"));
    assert_eq!(to_w2.status, BotStepStatus::Completed);
    assert_eq!(to_w3.status, BotStepStatus::Blocked);
    assert_eq!(to_w3.reason_code, Some(BotReasonCode::TaskTakenOver));
    assert!(to_w3.started_at.is_none());
    // Provider launches = 2 workers (W1 + W2) + 1 user takeover turn = 3 (W3 never launched!).
    assert_eq!(worker_p2.launches(), 3);

    // -------------------------------------------------------------------------
    // Part C (BUG-05 direct `settled.taken_over == true` on W1 -> strictly 1 launch!)
    // -------------------------------------------------------------------------
    let worker_p3 = ScriptedProvider::new("p163-worker-direct-to", "Worker Direct TO");
    core.register_provider(Arc::new(ArcScriptedProvider(Arc::clone(&worker_p3))));
    let bot_dto = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG05 直接接管单步验证 Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "验证 W1 结算时 taken_over=true 立即阻断 W2 与 W3".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "p163-coord"),
            workers: vec![target("worker", "p163-worker-direct-to")],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 1,
                timeout_minutes: 30,
                daily_steps: 50,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    coord_p.enqueue(ScriptedBehavior::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "直接接管 1", "targetKey": "worker", "prompt": "1"},
                {"title": "直接接管 2", "targetKey": "worker", "prompt": "2"},
                {"title": "直接接管 3", "targetKey": "worker", "prompt": "3"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 20,
            output: 10,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_dto = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_dto.id.clone(),
            request_id: "req-wp163-bug05-direct-to".into(),
            mode: BotRunMode::Plan,
            goal: "W1 结算检测到 taken_over=true 时立即中止 W2/W3".into(),
            expected_profile_revision: bot_dto.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_dto =
        wait_for_run_status(&core, &r_dto.id, |s| s == BotRunStatus::AwaitingPlan).await;
    let items_dto: Vec<BotPlanConfirmItem> = awaiting_dto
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

    let dto_w1_started = Arc::new(Notify::new());
    let dto_w1_gate = Arc::new(Semaphore::new(0));
    worker_p3.enqueue(ScriptedBehavior::HoldGate {
        started: Arc::clone(&dto_w1_started),
        release: Arc::clone(&dto_w1_gate),
        reply: "W1 托管回合完整答复".into(),
        usage: Some(TokenUsage {
            input: 60,
            output: 30,
            cached: None,
            reasoning: None,
        }),
    });
    let confirmed_dto = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_dto.id.clone(),
            expected_revision: awaiting_dto.revision,
            items: items_dto,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), dto_w1_started.notified())
        .await
        .unwrap();

    // Persist a subsequent user turn on W1's task before W1 settles so `settled.taken_over == true`.
    let dto_w1_task_id = confirmed_dto
        .steps
        .iter()
        .find(|s| s.ordinal == 1)
        .unwrap()
        .task_id
        .clone()
        .unwrap();
    store
        .turns()
        .insert(&dto_w1_task_id, "user-takeover-turn-2", 1_798_700_005_000)
        .await
        .unwrap();
    dto_w1_gate.add_permits(1);

    let done_dto = wait_for_run_status(&core, &confirmed_dto.id, |s| s.has_released_slot()).await;
    assert_eq!(
        worker_p3.launches(),
        1,
        "BUG-05: settled.taken_over == true on W1 must halt W2 & W3 (strictly 1 launch)"
    );
    assert_eq!(done_dto.status, BotRunStatus::Partial);
    assert_eq!(done_dto.reason_code, Some(BotReasonCode::TaskTakenOver));
    assert_eq!(
        done_dto
            .steps
            .iter()
            .find(|s| s.ordinal == 1)
            .unwrap()
            .status,
        BotStepStatus::Completed
    );
    assert_eq!(
        done_dto
            .steps
            .iter()
            .find(|s| s.ordinal == 2)
            .unwrap()
            .status,
        BotStepStatus::Blocked
    );
    assert_eq!(
        done_dto
            .steps
            .iter()
            .find(|s| s.ordinal == 2)
            .unwrap()
            .reason_code,
        Some(BotReasonCode::TaskTakenOver)
    );
    assert_eq!(
        done_dto
            .steps
            .iter()
            .find(|s| s.ordinal == 3)
            .unwrap()
            .status,
        BotStepStatus::Blocked
    );

    // -------------------------------------------------------------------------
    // Part D (BUG-06 through `BraidCore::bot_run_cancel`): Worker 1 Completed +
    //         Worker 2 still unstarted (`Reserved`) -> `bot_run_cancel` yields `Partial`
    //         preserving Worker 1's completed result and releasing Worker 2's quota!
    // -------------------------------------------------------------------------
    let base_commit = run_git(&repo_dir, &["rev-parse", "HEAD"]);
    let bots_repo = store.bots().with_clock(Arc::clone(&clock) as _);
    let seeded_partial = bots_repo
        .create_or_reuse_run(braid_store::CreateBotRunInput {
            bot_id: bot_dto.id.clone(),
            request_id: "req-wp163-bug06-partial-core".into(),
            mode: BotRunMode::Plan,
            goal: "W1 已完成且 W2 未启动时调用 bot_run_cancel 应保留 W1 结为 Partial".into(),
            expected_profile_revision: bot_dto.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit,
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] 规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let c_id = seeded_partial.steps[0].id.clone();
    bots_repo.claim_step_launch(&c_id).await.unwrap();
    bots_repo
        .mark_step_running(braid_store::MarkStepRunningInput {
            step_id: c_id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_repo
        .settle_and_finish_step(braid_store::SettleStepInput {
            step_id: c_id,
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
            summary: Some("plan".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let awaiting_b6 = bots_repo
        .record_plan_draft(braid_store::RecordPlanDraftInput {
            run_id: seeded_partial.id.clone(),
            expected_revision: seeded_partial.revision,
            plan: braid_protocol::BotPlan {
                version: 1,
                items: vec![
                    braid_protocol::BotPlanItem {
                        id: "01JPLN163B6000000000000001".into(),
                        title: "W1 已完成".into(),
                        target_key: "worker".into(),
                        prompt: "执行 1".into(),
                        resolved_target: bot_dto.workers[0].clone(),
                    },
                    braid_protocol::BotPlanItem {
                        id: "01JPLN163B6000000000000002".into(),
                        title: "W2 未启动".into(),
                        target_key: "worker".into(),
                        prompt: "执行 2".into(),
                        resolved_target: bot_dto.workers[0].clone(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let exec_b6 = bots_repo
        .confirm_plan_and_reserve_workers(braid_store::ConfirmPlanInput {
            run_id: awaiting_b6.id.clone(),
            expected_revision: awaiting_b6.revision,
            items: awaiting_b6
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
    let b6_w1 = exec_b6.steps[1].id.clone();
    let b6_w2 = exec_b6.steps[2].id.clone();
    let steps_before_b6_cancel = bots_repo
        .daily_quota_usage(&bot_dto.id)
        .await
        .unwrap()
        .steps_used;
    bots_repo.claim_step_launch(&b6_w1).await.unwrap();
    bots_repo
        .mark_step_running(braid_store::MarkStepRunningInput {
            step_id: b6_w1.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_repo
        .settle_and_finish_step(braid_store::SettleStepInput {
            step_id: b6_w1.clone(),
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(3),
            usage: Some(TokenUsage {
                input: 75,
                output: 25,
                cached: None,
                reasoning: None,
            }),
            summary: Some("W1 结果必须保留".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();

    let b6_after_cancel = core.bot_run_cancel(&exec_b6.id).await.unwrap();
    assert_eq!(
        b6_after_cancel.status,
        BotRunStatus::Partial,
        "BUG-06: cancelling run with W1 Completed and W2 Reserved must yield Partial, not Cancelled"
    );
    assert_eq!(
        b6_after_cancel.result.as_ref().unwrap().outcome,
        BotExecutionOutcome::Partial
    );
    assert_eq!(
        b6_after_cancel
            .steps
            .iter()
            .find(|s| s.id == b6_w1)
            .unwrap()
            .summary
            .as_deref(),
        Some("W1 结果必须保留")
    );
    assert_eq!(
        b6_after_cancel
            .steps
            .iter()
            .find(|s| s.id == b6_w2)
            .unwrap()
            .status,
        BotStepStatus::Cancelled
    );
    assert_eq!(
        bots_repo
            .daily_quota_usage(&bot_dto.id)
            .await
            .unwrap()
            .steps_used,
        steps_before_b6_cancel - 1
    );

    core.shutdown().await;
}
