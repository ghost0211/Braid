//! Offline integration tests for WP-34:
//! 1. Startup recovery (`Starting`/`Running`/`AwaitingApproval` -> `Disconnected` + Notice)
//! 2. Lazy resume & fallback context summary when `load_session = false` or `resume()` fails
//! 3. Crash recovery (idle -> `Disconnected`, running -> `Failed`, 3-strike circuit breaker, reset on success)
//! 4. Background idle session reclamation (`idle_reclaim_minutes`, disabled at `0`, graceful shutdown)
//! 5. Concurrency scheduler (global & per-provider limits, FIFO queueing, cancel queued, WP-31 synergy)

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::lifecycle::{CONTEXT_SUMMARY_HEADER, INTERRUPTED_RECOVERY_NOTICE, LifecycleConfig};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::{BraidCore, CoreEvent};
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, ModelInfo, NoticeLevel, ProviderCapabilities,
    ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, StopReason, TaskEvent, TaskStatus,
    TurnId,
};
use braid_provider_mock::MockProvider;
use braid_store::{Store, TaskRuntimePatch};
use parking_lot::Mutex;
use serde_json::json;
use tokio::sync::{Notify, broadcast, oneshot};
use tokio::time::timeout;

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: text.to_owned(),
    }]
}

fn create_task_input(
    workspace_id: &str,
    provider: &str,
    title: Option<&str>,
    use_worktree: bool,
    prompt: Vec<ContentBlock>,
) -> CreateTaskInput {
    CreateTaskInput {
        workspace_id: workspace_id.to_owned(),
        provider: provider.to_owned(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        use_worktree,
        base_branch: None,
        title: title.map(str::to_owned),
        initial_prompt: prompt,
    }
}

async fn wait_for_status(
    rx: &mut broadcast::Receiver<CoreEvent>,
    task_id: &str,
    target: TaskStatus,
) -> braid_protocol::Task {
    timeout(Duration::from_secs(15), async {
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
    .unwrap_or_else(|_| panic!("Timed out waiting for task {task_id} -> {target:?}"))
}

fn init_git_repo(root: &Path) {
    fs::create_dir_all(root).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(root)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init"]);
    run(&["config", "user.name", "Braid Test"]);
    run(&["config", "user.email", "test@braid.local"]);
    fs::write(root.join("README.md"), "# WP-34 Test\n").unwrap();
    run(&["add", "-A"]);
    run(&["commit", "-m", "init"]);
}

// ============================================================================
// 1. Startup recovery: interrupted active tasks -> Disconnected + Notice
// ============================================================================

#[tokio::test]
async fn startup_recovery_marks_interrupted_tasks_disconnected_with_notice_and_resumes() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let ws_dir = dir.path().join("ws");
    fs::create_dir_all(&ws_dir).unwrap();

    let (t_starting, t_running, t_awaiting, t_idle, t_failed, t_cancelled, original_sid) = {
        let store = Store::open_in(&data_dir).await.unwrap();
        let core = BraidCore::with_git(store, None);
        core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));
        let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();

        let make_with_status = |status: TaskStatus| {
            let core = &core;
            let ws_id = ws.id.clone();
            async move {
                let task = core
                    .task_create(create_task_input(&ws_id, "mock", None, false, Vec::new()))
                    .await
                    .unwrap();
                core.store()
                    .tasks()
                    .update_runtime(
                        &task.id,
                        TaskRuntimePatch {
                            status: Some(status),
                            ..Default::default()
                        },
                    )
                    .await
                    .unwrap()
            }
        };

        let s = make_with_status(TaskStatus::Starting).await;
        let r = make_with_status(TaskStatus::Running).await;
        let a = make_with_status(TaskStatus::AwaitingApproval).await;
        let i = make_with_status(TaskStatus::Idle).await;
        let f = make_with_status(TaskStatus::Failed).await;
        let c = make_with_status(TaskStatus::Cancelled).await;

        let orig_sid = r.provider_session_id.clone().expect("session id");
        core.shutdown().await;
        (s.id, r.id, a.id, i.id, f.id, c.id, orig_sid)
    };

    // Simulate desktop restart with fresh Store + BraidCore.
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::with_git(store, None);
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));
    let mut rx = core.subscribe();

    let recovered = core.recover_interrupted_tasks().await.unwrap();
    let recovered_ids: Vec<&str> = recovered.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(recovered.len(), 3);
    assert!(recovered_ids.contains(&t_starting.as_str()));
    assert!(recovered_ids.contains(&t_running.as_str()));
    assert!(recovered_ids.contains(&t_awaiting.as_str()));

    for id in [&t_starting, &t_running, &t_awaiting] {
        let task = core.task_get(id).await.unwrap();
        assert_eq!(task.status, TaskStatus::Disconnected);
        let events = core.task_events(id, 0, 100).await.unwrap();
        assert!(
            events.iter().any(|env| matches!(
                &env.event,
                TaskEvent::Notice {
                    level: NoticeLevel::Warning,
                    message
                } if message == INTERRUPTED_RECOVERY_NOTICE
            )),
            "Expected persisted recovery Notice for task {id}"
        );
    }

    // Verify Notice events were also broadcast on the live EventBus channel.
    let mut broadcast_notices = 0usize;
    while let Ok(ev) = rx.try_recv() {
        if let CoreEvent::TaskEvent(env) = ev
            && matches!(
                &env.event,
                TaskEvent::Notice { message, .. } if message == INTERRUPTED_RECOVERY_NOTICE
            )
        {
            broadcast_notices += 1;
        }
    }
    assert_eq!(broadcast_notices, 3);

    // Non-active tasks remain untouched.
    assert_eq!(
        core.task_get(&t_idle).await.unwrap().status,
        TaskStatus::Idle
    );
    assert_eq!(
        core.task_get(&t_failed).await.unwrap().status,
        TaskStatus::Failed
    );
    assert_eq!(
        core.task_get(&t_cancelled).await.unwrap().status,
        TaskStatus::Cancelled
    );

    // Lazy resume on recovered Running task preserves provider_session_id and completes cleanly.
    let _turn = core
        .task_prompt(&t_running, text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    let resumed = wait_for_status(&mut rx, &t_running, TaskStatus::Idle).await;
    assert_eq!(
        resumed.provider_session_id.as_deref(),
        Some(original_sid.as_str())
    );

    core.shutdown().await;
}

// ============================================================================
// 2. Lazy resume fallback: load_session=false and failing resume() inject context summary
// ============================================================================

struct RecordingFallbackProvider {
    id: String,
    supports_load_session: bool,
    fail_resume: bool,
    start_calls: AtomicUsize,
    resume_calls: AtomicUsize,
    prompts: Mutex<Vec<Vec<ContentBlock>>>,
}

struct RecordingFallbackSession {
    id: String,
    sink: EventSink,
    provider: Arc<RecordingFallbackProvider>,
}

#[async_trait]
impl Provider for RecordingFallbackProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }
    fn display_name(&self) -> &str {
        "Recording Fallback Provider"
    }
    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: ProviderStatus::Ready,
            version: Some("1.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: self.supports_load_session,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: None,
        }
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(Vec::new())
    }
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let idx = self.start_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let sid = format!("{}-sess-{idx}", self.id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: sid.clone(),
                models: Vec::new(),
                modes: Vec::new(),
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        // Note: RecordingFallbackProvider cannot build Arc<Self> inside &self, so we use a helper wrapper below.
        Err(BraidError::new(
            BraidError::INTERNAL,
            format!("use Arc wrapper for {sid}"),
        ))
    }
    async fn resume(
        &self,
        _spec: SessionSpec,
        _provider_session_id: &str,
        _sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        Err(BraidError::new(BraidError::INTERNAL, "use Arc wrapper"))
    }
}

struct FallbackProviderHandle(Arc<RecordingFallbackProvider>);

#[async_trait]
impl Provider for FallbackProviderHandle {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }
    fn display_name(&self) -> &str {
        "Recording Fallback Provider"
    }
    async fn probe(&self) -> ProviderInfo {
        self.0.probe().await
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(Vec::new())
    }
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let idx = self.0.start_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let sid = format!("{}-sess-{idx}", self.0.id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: sid.clone(),
                models: Vec::new(),
                modes: Vec::new(),
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        Ok(Box::new(RecordingFallbackSession {
            id: sid,
            sink,
            provider: Arc::clone(&self.0),
        }))
    }
    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.0.resume_calls.fetch_add(1, Ordering::SeqCst);
        if self.0.fail_resume {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "session expired on backend",
            ));
        }
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: provider_session_id.to_owned(),
                models: Vec::new(),
                modes: Vec::new(),
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        Ok(Box::new(RecordingFallbackSession {
            id: provider_session_id.to_owned(),
            sink,
            provider: Arc::clone(&self.0),
        }))
    }
}

#[async_trait]
impl ProviderSession for RecordingFallbackSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        self.provider.prompts.lock().push(content.clone());
        let user_echo = content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .next_back()
            .unwrap_or("")
            .to_owned();
        let sink = self.sink.clone();
        tokio::spawn(async move {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
            let item_id = format!("msg-{turn_id}");
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::MessageDelta {
                    item_id: item_id.clone(),
                    text: format!("收到：{user_echo}"),
                },
            );
            sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 5,
                },
            );
        });
        Ok(())
    }
    async fn cancel(&self) -> Result<()> {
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
        Ok(())
    }
}

#[tokio::test]
async fn lazy_resume_degrades_to_context_summary_when_unsupported_or_resume_fails() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_git(store, None);

    let no_resume = Arc::new(RecordingFallbackProvider {
        id: "no-resume".into(),
        supports_load_session: false,
        fail_resume: false,
        start_calls: AtomicUsize::new(0),
        resume_calls: AtomicUsize::new(0),
        prompts: Mutex::new(Vec::new()),
    });
    let fail_resume = Arc::new(RecordingFallbackProvider {
        id: "fail-resume".into(),
        supports_load_session: true,
        fail_resume: true,
        start_calls: AtomicUsize::new(0),
        resume_calls: AtomicUsize::new(0),
        prompts: Mutex::new(Vec::new()),
    });
    core.register_provider(Arc::new(FallbackProviderHandle(Arc::clone(&no_resume))));
    core.register_provider(Arc::new(FallbackProviderHandle(Arc::clone(&fail_resume))));

    let ws_dir = dir.path().join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
    let mut rx = core.subscribe();

    // --- Part A: Provider with load_session = false ---
    let task_a = core
        .task_create(create_task_input(
            &ws.id,
            "no-resume",
            Some("No Resume Task"),
            false,
            text_prompt("记住暗号 ALPHA-42"),
        ))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_a.id, TaskStatus::Idle).await;

    core.task_prompt(&task_a.id, text_prompt("把端口改成 8080"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_a.id, TaskStatus::Idle).await;

    // Simulate Disconnected state (e.g. after restart or idle reclaim).
    core.store()
        .tasks()
        .update_runtime(
            &task_a.id,
            TaskRuntimePatch {
                status: Some(TaskStatus::Disconnected),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    core.task_prompt(&task_a.id, text_prompt("刚才的暗号和端口是什么？"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_a.id, TaskStatus::Idle).await;

    assert_eq!(
        no_resume.resume_calls.load(Ordering::SeqCst),
        0,
        "resume must not be called when load_session=false"
    );
    assert_eq!(no_resume.start_calls.load(Ordering::SeqCst), 2);

    // Verify Turn 3 prompt received prepended context summary before user text.
    {
        let prompts = no_resume.prompts.lock();
        assert_eq!(prompts.len(), 3);
        let turn3 = &prompts[2];
        assert_eq!(turn3.len(), 2);
        let ContentBlock::Text { text: injected } = &turn3[0] else {
            panic!("expected injected summary text block");
        };
        assert!(injected.starts_with(CONTEXT_SUMMARY_HEADER));
        assert!(injected.contains("ALPHA-42"));
        assert!(injected.contains("8080"));
        assert_eq!(
            turn3[1],
            ContentBlock::Text {
                text: "刚才的暗号和端口是什么？".into()
            }
        );
    }

    // Verify degradation Notice was persisted.
    let events_a = core.task_events(&task_a.id, 0, 200).await.unwrap();
    assert!(events_a.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message
        } if message.contains("不支持会话恢复") && message.contains("历史消息摘要")
    )));

    // Turn 4 on the now-live session must NOT re-inject the summary.
    core.task_prompt(&task_a.id, text_prompt("继续下一步"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_a.id, TaskStatus::Idle).await;
    {
        let prompts = no_resume.prompts.lock();
        assert_eq!(prompts.len(), 4);
        assert_eq!(prompts[3].len(), 1);
    }

    // --- Part B: Provider with load_session = true whose resume() fails ---
    let task_b = core
        .task_create(create_task_input(
            &ws.id,
            "fail-resume",
            Some("Fail Resume Task"),
            false,
            text_prompt("暗号 BRAVO-99"),
        ))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_b.id, TaskStatus::Idle).await;

    core.store()
        .tasks()
        .update_runtime(
            &task_b.id,
            TaskRuntimePatch {
                status: Some(TaskStatus::Disconnected),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    core.task_prompt(&task_b.id, text_prompt("暗号是什么？"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_b.id, TaskStatus::Idle).await;

    assert_eq!(
        fail_resume.resume_calls.load(Ordering::SeqCst),
        1,
        "resume should be attempted first when load_session=true"
    );
    assert_eq!(
        fail_resume.start_calls.load(Ordering::SeqCst),
        2,
        "should fall back to start() when resume() fails"
    );
    {
        let prompts = fail_resume.prompts.lock();
        assert_eq!(prompts.len(), 2);
        let ContentBlock::Text { text: injected } = &prompts[1][0] else {
            panic!("expected injected summary");
        };
        assert!(injected.starts_with(CONTEXT_SUMMARY_HEADER));
        assert!(injected.contains("BRAVO-99"));
    }
    let events_b = core.task_events(&task_b.id, 0, 200).await.unwrap();
    assert!(events_b.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message
        } if message.contains("原会话恢复失败") && message.contains("历史消息摘要")
    )));

    core.shutdown().await;
}

// ============================================================================
// 3. Crash recovery: Idle -> Disconnected, Running -> Failed, 3-strike breaker & reset
// ============================================================================

#[tokio::test]
async fn crash_recovery_idle_disconnect_and_three_strike_circuit_breaker() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_git(store, None);
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let ws_dir = dir.path().join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
    let mut rx = core.subscribe();

    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            Some("Crash Test"),
            false,
            Vec::new(),
        ))
        .await
        .unwrap();
    assert_eq!(task.status, TaskStatus::Idle);

    // 3a. Unexpected exit while Idle -> Disconnected, crash counter stays 0.
    let sink = core.event_bus().create_sink(task.id.clone());
    sink.emit(
        None,
        TaskEvent::Error {
            message: "idle child process exited".into(),
            recoverable: true,
            raw: None,
        },
    );
    wait_for_status(&mut rx, &task.id, TaskStatus::Disconnected).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 0);

    // 3b. Running crashes 1, 2, 3 -> trips circuit breaker at 3.
    // Crash 1
    core.task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 1);
    assert!(core.lifecycle().can_auto_retry(&task.id));
    assert!(!core.lifecycle().is_crash_circuit_open(&task.id));
    assert!(core.try_auto_retry(&task.id).await.unwrap());
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;

    // Crash 2
    core.task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 2);
    assert!(core.lifecycle().can_auto_retry(&task.id));
    core.task_retry(&task.id).await.unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;

    // Crash 3 -> circuit breaker trips!
    core.task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 3);
    assert!(core.lifecycle().is_crash_circuit_open(&task.id));
    assert!(!core.lifecycle().can_auto_retry(&task.id));

    // Automatic retry is refused once circuit breaker is open.
    assert!(!core.try_auto_retry(&task.id).await.unwrap());

    // Flush EventBus and inspect persisted 3rd Error (recoverable=false) & explicit Notice.
    core.event_bus().flush().await;
    let events = core.task_events(&task.id, 0, 500).await.unwrap();
    let error_events: Vec<bool> = events
        .iter()
        .filter_map(|env| match &env.event {
            TaskEvent::Error { recoverable, .. } => Some(*recoverable),
            _ => None,
        })
        .collect();
    // 1 idle error (true) + crash 1 (true) + crash 2 (true) + crash 3 (false)
    assert_eq!(error_events.last().copied(), Some(false));
    assert!(events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice {
            level: NoticeLevel::Error,
            message
        } if message.contains("连续崩溃 3 次") && message.contains("停止自动重试")
    )));

    // Manual retry + successful turn resets crash counter and closes circuit breaker.
    core.task_retry(&task.id).await.unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    core.task_prompt(&task.id, text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 0);
    assert!(!core.lifecycle().is_crash_circuit_open(&task.id));
    assert!(core.lifecycle().can_auto_retry(&task.id));

    core.shutdown().await;
}

#[tokio::test]
async fn auto_retry_mode_recovers_twice_then_stops_at_third_consecutive_crash() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_lifecycle_config(
        store,
        None,
        LifecycleConfig {
            auto_retry_on_crash: true,
            ..Default::default()
        },
    );
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let ws_dir = dir.path().join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
    let mut rx = core.subscribe();

    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            Some("Auto Retry Breaker"),
            false,
            Vec::new(),
        ))
        .await
        .unwrap();

    // Crash 1 -> auto-retries back to Idle without manual task_retry.
    core.task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 1);

    // Crash 2 -> auto-retries back to Idle again.
    core.task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
    assert_eq!(core.lifecycle().consecutive_crashes(&task.id), 2);

    // Crash 3 -> stops auto-retrying and stays Failed.
    core.task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Failed).await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        core.task_get(&task.id).await.unwrap().status,
        TaskStatus::Failed
    );
    assert!(core.lifecycle().is_crash_circuit_open(&task.id));

    core.shutdown().await;
}

// ============================================================================
// 4. Idle session reclamation (respects idle_reclaim_minutes == 0 disable)
// ============================================================================

struct GatedProviderInner {
    id: String,
    active_turns: AtomicUsize,
    peak_active: AtomicUsize,
    start_calls: AtomicUsize,
    resume_calls: AtomicUsize,
    shutdown_calls: AtomicUsize,
    started_order: Mutex<Vec<String>>,
    gates: Mutex<HashMap<String, oneshot::Sender<()>>>,
    gate_ready: Notify,
    auto_complete: AtomicBool,
}

impl GatedProviderInner {
    fn new(id: &str) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_owned(),
            active_turns: AtomicUsize::new(0),
            peak_active: AtomicUsize::new(0),
            start_calls: AtomicUsize::new(0),
            resume_calls: AtomicUsize::new(0),
            shutdown_calls: AtomicUsize::new(0),
            started_order: Mutex::new(Vec::new()),
            gates: Mutex::new(HashMap::new()),
            gate_ready: Notify::new(),
            auto_complete: AtomicBool::new(false),
        })
    }

    async fn wait_until_running(&self, task_id: &str) {
        timeout(Duration::from_secs(10), async {
            loop {
                if self.gates.lock().contains_key(task_id) {
                    return;
                }
                self.gate_ready.notified().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("Timed out waiting for gated task {task_id} to start"));
    }

    fn complete_task(&self, task_id: &str) {
        let tx = self
            .gates
            .lock()
            .remove(task_id)
            .unwrap_or_else(|| panic!("No active gate for task {task_id}"));
        let _ = tx.send(());
    }
}

struct GatedProvider(Arc<GatedProviderInner>);

struct GatedSession {
    task_id: String,
    sid: String,
    sink: EventSink,
    inner: Arc<GatedProviderInner>,
}

#[async_trait]
impl Provider for GatedProvider {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }
    fn display_name(&self) -> &str {
        "Gated Test Provider"
    }
    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: ProviderStatus::Ready,
            version: Some("1.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: None,
        }
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(Vec::new())
    }
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let n = self.0.start_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let sid = format!("{}-sid-{n}", self.0.id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: sid.clone(),
                models: Vec::new(),
                modes: Vec::new(),
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        Ok(Box::new(GatedSession {
            task_id: spec.task_id,
            sid,
            sink,
            inner: Arc::clone(&self.0),
        }))
    }
    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.0.resume_calls.fetch_add(1, Ordering::SeqCst);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: provider_session_id.to_owned(),
                models: Vec::new(),
                modes: Vec::new(),
                current_model: spec.model,
                current_mode: spec.mode,
            },
        );
        Ok(Box::new(GatedSession {
            task_id: spec.task_id,
            sid: provider_session_id.to_owned(),
            sink,
            inner: Arc::clone(&self.0),
        }))
    }
}

#[async_trait]
impl ProviderSession for GatedSession {
    fn provider_session_id(&self) -> &str {
        &self.sid
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let now_active = self.inner.active_turns.fetch_add(1, Ordering::SeqCst) + 1;
        self.inner
            .peak_active
            .fetch_max(now_active, Ordering::SeqCst);
        self.inner.started_order.lock().push(self.task_id.clone());

        let (tx, rx) = oneshot::channel();
        if self.inner.auto_complete.load(Ordering::SeqCst) {
            let _ = tx.send(());
        } else {
            self.inner.gates.lock().insert(self.task_id.clone(), tx);
            self.inner.gate_ready.notify_waiters();
        }

        let sink = self.sink.clone();
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
            let _ = rx.await;
            inner.active_turns.fetch_sub(1, Ordering::SeqCst);
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 10,
                },
            );
        });
        Ok(())
    }
    async fn cancel(&self) -> Result<()> {
        if let Some(tx) = self.inner.gates.lock().remove(&self.task_id) {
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
        self.inner.shutdown_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[tokio::test]
async fn idle_reclaim_shuts_down_inactive_sessions_and_respects_zero_disable() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_lifecycle_config(
        store,
        None,
        LifecycleConfig {
            reclaim_check_interval: Duration::from_millis(30),
            idle_timeout_override: Some(Duration::from_millis(120)),
            ..Default::default()
        },
    );
    let gated = GatedProviderInner::new("gated");
    core.register_provider(Arc::new(GatedProvider(Arc::clone(&gated))));

    let ws_dir = dir.path().join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
    let mut rx = core.subscribe();

    // Disable idle reclaim first (idle_reclaim_minutes = 0).
    let mut settings = core.settings_get().await.unwrap();
    settings.idle_reclaim_minutes = 0;
    core.settings_set(settings.clone()).await.unwrap();

    let idle_task = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Idle Task"),
            false,
            Vec::new(),
        ))
        .await
        .unwrap();
    let running_task = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Running Task"),
            false,
            text_prompt("stay busy"),
        ))
        .await
        .unwrap();
    gated.wait_until_running(&running_task.id).await;

    // Wait longer than idle_timeout_override while disabled -> must NOT be reclaimed.
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert_eq!(
        core.task_get(&idle_task.id).await.unwrap().status,
        TaskStatus::Idle
    );
    assert_eq!(gated.shutdown_calls.load(Ordering::SeqCst), 0);

    // Enable idle reclaim (idle_reclaim_minutes = 5, test override = 120ms).
    settings.idle_reclaim_minutes = 5;
    core.settings_set(settings).await.unwrap();

    // Background loop reclaims idle_task -> shutdown called & status becomes Disconnected.
    wait_for_status(&mut rx, &idle_task.id, TaskStatus::Disconnected).await;
    assert_eq!(gated.shutdown_calls.load(Ordering::SeqCst), 1);

    let events = core.task_events(&idle_task.id, 0, 100).await.unwrap();
    assert!(events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice {
            level: NoticeLevel::Info,
            message
        } if message.contains("自动回收")
    )));

    // Running task must NOT be reclaimed while active.
    assert_eq!(
        core.task_get(&running_task.id).await.unwrap().status,
        TaskStatus::Running
    );

    // Reclaimed task lazily resumes on prompt.
    gated.auto_complete.store(true, Ordering::SeqCst);
    core.task_prompt(&idle_task.id, text_prompt("wake up"))
        .await
        .unwrap();
    wait_for_status(&mut rx, &idle_task.id, TaskStatus::Idle).await;
    assert_eq!(gated.resume_calls.load(Ordering::SeqCst), 1);

    gated.complete_task(&running_task.id);
    wait_for_status(&mut rx, &running_task.id, TaskStatus::Idle).await;

    // Graceful shutdown cancels background reclaim & scheduler loops quickly.
    timeout(Duration::from_secs(2), core.shutdown())
        .await
        .expect("core.shutdown() must cancel background loops cleanly");
}

// ============================================================================
// 5. Concurrency scheduler: global limit=2 with 4 tasks FIFO + cancel queued
// ============================================================================

#[tokio::test]
async fn scheduler_enforces_global_limit_two_with_four_tasks_fifo_and_cancel_queued() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_git(store, None);

    let gated = GatedProviderInner::new("gated");
    core.register_provider(Arc::new(GatedProvider(Arc::clone(&gated))));

    let ws_dir = dir.path().join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();

    // Set global concurrency limit to 2.
    let mut settings = core.settings_get().await.unwrap();
    settings.max_concurrent_tasks = 2;
    core.settings_set(settings).await.unwrap();

    let mut rx = core.subscribe();

    // Launch 4 tasks: T1 & T2 run immediately, T3 & T4 queue in FIFO order.
    let t1 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Task 1"),
            false,
            text_prompt("run 1"),
        ))
        .await
        .unwrap();
    let t2 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Task 2"),
            false,
            text_prompt("run 2"),
        ))
        .await
        .unwrap();
    let t3 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Task 3"),
            false,
            text_prompt("run 3"),
        ))
        .await
        .unwrap();
    let t4 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Task 4"),
            false,
            text_prompt("run 4"),
        ))
        .await
        .unwrap();

    gated.wait_until_running(&t1.id).await;
    gated.wait_until_running(&t2.id).await;
    assert_eq!(t1.status, TaskStatus::Starting);
    assert_eq!(t2.status, TaskStatus::Starting);
    assert_eq!(
        core.task_get(&t1.id).await.unwrap().status,
        TaskStatus::Running
    );
    assert_eq!(
        core.task_get(&t2.id).await.unwrap().status,
        TaskStatus::Running
    );
    assert_eq!(t3.status, TaskStatus::Starting);
    assert_eq!(t4.status, TaskStatus::Starting);
    assert!(core.scheduler().is_queued(&t3.id));
    assert!(core.scheduler().is_queued(&t4.id));

    let t3_events = core.task_events(&t3.id, 0, 50).await.unwrap();
    assert!(t3_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice { message, .. } if message == "排队中，前面还有 1 个"
    )));
    let t4_events = core.task_events(&t4.id, 0, 50).await.unwrap();
    assert!(t4_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice { message, .. } if message == "排队中，前面还有 2 个"
    )));

    // Finish T1 -> T3 starts automatically, T4 stays queued.
    gated.complete_task(&t1.id);
    wait_for_status(&mut rx, &t1.id, TaskStatus::Idle).await;
    gated.wait_until_running(&t3.id).await;
    assert!(core.scheduler().is_queued(&t4.id));
    assert_eq!(gated.peak_active.load(Ordering::SeqCst), 2);

    // Finish T2 -> T4 starts automatically.
    gated.complete_task(&t2.id);
    wait_for_status(&mut rx, &t2.id, TaskStatus::Idle).await;
    gated.wait_until_running(&t4.id).await;
    assert_eq!(gated.peak_active.load(Ordering::SeqCst), 2);

    // Finish T3 & T4.
    gated.complete_task(&t3.id);
    gated.complete_task(&t4.id);
    wait_for_status(&mut rx, &t3.id, TaskStatus::Idle).await;
    wait_for_status(&mut rx, &t4.id, TaskStatus::Idle).await;

    assert_eq!(
        *gated.started_order.lock(),
        vec![t1.id.clone(), t2.id.clone(), t3.id.clone(), t4.id.clone()],
        "Tasks must start in strict FIFO order"
    );
    assert_eq!(gated.peak_active.load(Ordering::SeqCst), 2);

    // --- Cancel a queued task ---
    let q1 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Q1"),
            false,
            text_prompt("q1"),
        ))
        .await
        .unwrap();
    let q2 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Q2"),
            false,
            text_prompt("q2"),
        ))
        .await
        .unwrap();
    let q3_cancel = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Q3 Cancel"),
            false,
            text_prompt("q3"),
        ))
        .await
        .unwrap();
    let q4 = core
        .task_create(create_task_input(
            &ws.id,
            "gated",
            Some("Q4"),
            false,
            text_prompt("q4"),
        ))
        .await
        .unwrap();

    gated.wait_until_running(&q1.id).await;
    gated.wait_until_running(&q2.id).await;
    assert!(core.scheduler().is_queued(&q3_cancel.id));
    assert!(core.scheduler().is_queued(&q4.id));

    // Cancel Q3 while queued -> immediately dequeued and marked Cancelled.
    core.task_cancel(&q3_cancel.id).await.unwrap();
    assert!(!core.scheduler().is_queued(&q3_cancel.id));
    assert_eq!(
        core.task_get(&q3_cancel.id).await.unwrap().status,
        TaskStatus::Cancelled
    );

    // Finishing Q1 immediately promotes Q4 (skipping cancelled Q3).
    gated.complete_task(&q1.id);
    wait_for_status(&mut rx, &q1.id, TaskStatus::Idle).await;
    gated.wait_until_running(&q4.id).await;
    assert!(
        !gated.started_order.lock().contains(&q3_cancel.id),
        "Cancelled queued task must never start"
    );

    gated.complete_task(&q2.id);
    gated.complete_task(&q4.id);
    wait_for_status(&mut rx, &q2.id, TaskStatus::Idle).await;
    wait_for_status(&mut rx, &q4.id, TaskStatus::Idle).await;

    core.shutdown().await;
}

// ============================================================================
// 6. Per-provider limit, task_prompt queueing, dynamic settings_set, & WP-31 synergy
// ============================================================================

#[tokio::test]
async fn scheduler_per_provider_limit_prompt_queue_and_worktree_synergy() {
    let dir = tempfile::tempdir().unwrap();
    let repo_dir = dir.path().join("中文 项目 repo");
    let wt_root = dir.path().join("worktrees");
    init_git_repo(&repo_dir);

    let git = Git::detect().await.expect("git available");
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_worktree_root(store, Some(git), wt_root);

    let prov_a = GatedProviderInner::new("prov-a");
    let prov_b = GatedProviderInner::new("prov-b");
    core.register_provider(Arc::new(GatedProvider(Arc::clone(&prov_a))));
    core.register_provider(Arc::new(GatedProvider(Arc::clone(&prov_b))));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // Global limit = 4, prov-a limit = 1, prov-b unlimited.
    let mut settings = core.settings_get().await.unwrap();
    settings.max_concurrent_tasks = 4;
    core.settings_set(settings.clone()).await.unwrap();
    core.store()
        .provider_configs()
        .set("prov-a", &json!({ "maxConcurrentTasks": 1 }))
        .await
        .unwrap();

    let mut rx = core.subscribe();

    let a1 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-a",
            Some("A1"),
            true,
            text_prompt("a1"),
        ))
        .await
        .unwrap();
    let a2 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-a",
            Some("A2"),
            true,
            text_prompt("a2"),
        ))
        .await
        .unwrap();
    let b1 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-b",
            Some("B1"),
            true,
            text_prompt("b1"),
        ))
        .await
        .unwrap();
    let b2 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-b",
            Some("B2"),
            true,
            text_prompt("b2"),
        ))
        .await
        .unwrap();

    // A1, B1, B2 all run concurrently; A2 queues due to prov-a maxConcurrentTasks=1,
    // and A2's worktree was already prepared cleanly.
    prov_a.wait_until_running(&a1.id).await;
    prov_b.wait_until_running(&b1.id).await;
    prov_b.wait_until_running(&b2.id).await;
    assert_eq!(a2.status, TaskStatus::Starting);
    assert!(a2.worktree.is_some());
    assert!(core.scheduler().is_queued(&a2.id));

    prov_a.complete_task(&a1.id);
    wait_for_status(&mut rx, &a1.id, TaskStatus::Idle).await;
    prov_a.wait_until_running(&a2.id).await;
    assert_eq!(prov_a.peak_active.load(Ordering::SeqCst), 1);

    prov_a.complete_task(&a2.id);
    prov_b.complete_task(&b1.id);
    prov_b.complete_task(&b2.id);
    wait_for_status(&mut rx, &a2.id, TaskStatus::Idle).await;
    wait_for_status(&mut rx, &b1.id, TaskStatus::Idle).await;
    wait_for_status(&mut rx, &b2.id, TaskStatus::Idle).await;

    // --- Same-directory non-worktree tasks with global limit = 1 must NOT trigger false FR-PAR-02 ---
    settings.max_concurrent_tasks = 1;
    core.settings_set(settings.clone()).await.unwrap();

    let s1 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-b",
            Some("SameDir 1"),
            false,
            text_prompt("s1"),
        ))
        .await
        .unwrap();
    let s2 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-b",
            Some("SameDir 2"),
            false,
            text_prompt("s2"),
        ))
        .await
        .unwrap();
    let s3 = core
        .task_create(create_task_input(
            &ws.id,
            "prov-b",
            Some("SameDir 3"),
            false,
            text_prompt("s3"),
        ))
        .await
        .unwrap();

    prov_b.wait_until_running(&s1.id).await;
    assert!(core.scheduler().is_queued(&s2.id));
    assert!(core.scheduler().is_queued(&s3.id));

    // Finish S1 -> S2 runs while S3 is still queued (`Starting`). S2 must NOT get a false same-dir warning.
    prov_b.complete_task(&s1.id);
    wait_for_status(&mut rx, &s1.id, TaskStatus::Idle).await;
    prov_b.wait_until_running(&s2.id).await;
    assert!(core.scheduler().is_queued(&s3.id));

    let s2_events = core.task_events(&s2.id, 0, 100).await.unwrap();
    assert!(
        !s2_events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message
            } if message.contains("同一目录已有非 worktree 任务正在运行")
        )),
        "Queued Starting task S3 must not trigger false FR-PAR-02 warning on S2"
    );

    // Raising settings.max_concurrent_tasks dynamically wakes queued S3 immediately.
    settings.max_concurrent_tasks = 2;
    core.settings_set(settings).await.unwrap();
    prov_b.wait_until_running(&s3.id).await;

    // Now S2 and S3 ARE truly running concurrently in the same non-worktree dir -> S3 SHOULD get FR-PAR-02!
    let s3_events = core.task_events(&s3.id, 0, 100).await.unwrap();
    assert!(
        s3_events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message
            } if message.contains("同一目录已有非 worktree 任务正在运行")
        )),
        "Concurrently running non-worktree task S3 should emit FR-PAR-02 Notice"
    );

    // Clean up worktree tasks and finish running tasks.
    prov_b.complete_task(&s2.id);
    prov_b.complete_task(&s3.id);
    wait_for_status(&mut rx, &s2.id, TaskStatus::Idle).await;
    wait_for_status(&mut rx, &s3.id, TaskStatus::Idle).await;

    // Prompt queueing on an existing Idle task when limit = 1.
    let mut limit_one = core.settings_get().await.unwrap();
    limit_one.max_concurrent_tasks = 1;
    core.settings_set(limit_one).await.unwrap();

    let _t_hold = core.task_prompt(&s1.id, text_prompt("hold")).await.unwrap();
    prov_b.wait_until_running(&s1.id).await;

    let queued_turn_id = core
        .task_prompt(&s2.id, text_prompt("queued prompt"))
        .await
        .unwrap();
    assert_eq!(
        core.task_get(&s2.id).await.unwrap().status,
        TaskStatus::Starting
    );
    assert!(core.scheduler().is_queued(&s2.id));

    prov_b.complete_task(&s1.id);
    wait_for_status(&mut rx, &s1.id, TaskStatus::Idle).await;
    prov_b.wait_until_running(&s2.id).await;
    prov_b.complete_task(&s2.id);
    wait_for_status(&mut rx, &s2.id, TaskStatus::Idle).await;

    let s2_after = core.task_events(&s2.id, 0, 200).await.unwrap();
    assert!(s2_after.iter().any(|env| matches!(
        &env.event,
        TaskEvent::TurnCompleted {
            turn_id,
            stop_reason: StopReason::EndTurn,
            ..
        } if turn_id == &queued_turn_id
    )));

    // Deleting a queued worktree task removes it from queue and cleans up its worktree.
    let wt_queued_hold = core
        .task_prompt(&s1.id, text_prompt("hold 2"))
        .await
        .unwrap();
    let _ = wt_queued_hold;
    prov_b.wait_until_running(&s1.id).await;
    let wt_queued = core
        .task_create(create_task_input(
            &ws.id,
            "prov-b",
            Some("Queued WT Delete"),
            true,
            text_prompt("never starts"),
        ))
        .await
        .unwrap();
    let wt_path = wt_queued.worktree.as_ref().unwrap().path.clone();
    assert!(Path::new(&wt_path).exists());
    assert!(core.scheduler().is_queued(&wt_queued.id));
    core.task_delete(&wt_queued.id).await.unwrap();
    assert!(!core.scheduler().is_queued(&wt_queued.id));
    assert!(!Path::new(&wt_path).exists());

    prov_b.complete_task(&s1.id);
    wait_for_status(&mut rx, &s1.id, TaskStatus::Idle).await;

    core.shutdown().await;
}
