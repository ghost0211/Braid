//! WP-69 offline integration tests for instant prompt dispatch:
//! 1. Cold-start / dormant prompts persist `TurnStarted` and return before provider resume.
//! 2. Resume and Git baseline snapshots run concurrently in the background.
//! 3. Queued prompts show up immediately and are not persisted twice when dequeued.
//! 4. Cancelling while `resume` is still in flight closes the late session without prompting.
//! 5. Resume + start failures land in a retryable error state instead of a stuck `Starting`.
//! 6. Context summaries injected after a resume fallback exclude the freshly persisted turn.

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use braid_core::BraidCore;
use braid_core::error::{BraidError, Result};
use braid_core::lifecycle::CONTEXT_SUMMARY_HEADER;
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, ModelInfo, NoticeLevel, ProviderCapabilities,
    ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, StopReason, Task, TaskEvent,
    TaskStatus, TurnId,
};
use braid_store::{Store, TaskRuntimePatch};
use parking_lot::Mutex;
use tokio::sync::Semaphore;

/// Generous CI-safe upper bound confirming `task_prompt` / `task_cancel` return
/// asynchronously without waiting for provider resume or queued slots (aligned
/// with the 3s contention budget in `session.rs`).
const PROMPT_BUDGET: Duration = Duration::from_secs(3);
const WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const PIXEL_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: text.to_owned(),
    }]
}

fn mixed_prompt(text: &str) -> Vec<ContentBlock> {
    vec![
        ContentBlock::Text {
            text: text.to_owned(),
        },
        ContentBlock::Image {
            mime_type: "image/png".into(),
            data_base64: PIXEL_PNG.into(),
        },
    ]
}

fn create_task_input(workspace_id: &str, prompt: Vec<ContentBlock>) -> CreateTaskInput {
    CreateTaskInput {
        workspace_id: workspace_id.to_owned(),
        provider: "instant".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        use_worktree: false,
        base_branch: None,
        title: Some("即时发送".into()),
        initial_prompt: prompt,
    }
}

fn init_git_repo(root: &Path, files: usize) {
    std::fs::create_dir_all(root).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .current_dir(root)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init"]);
    run(&["config", "user.name", "Braid Test"]);
    run(&["config", "user.email", "test@braid.local"]);
    std::fs::write(root.join("README.md"), "# WP-69\n").unwrap();
    for index in 0..files {
        std::fs::write(
            root.join(format!("file-{index:03}.txt")),
            format!("content {index}\n"),
        )
        .unwrap();
    }
    run(&["add", "-A"]);
    run(&["commit", "-m", "init"]);
}

async fn wait_until<F: Fn() -> bool>(what: &str, condition: F) {
    let deadline = Instant::now() + WAIT_TIMEOUT;
    while Instant::now() < deadline {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn wait_for_status(core: &BraidCore, task_id: &str, expected: TaskStatus) -> Task {
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        let task = core.task_get(task_id).await.expect("task exists");
        if task.status == expected {
            return task;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {task_id} -> {expected:?}, last status {:?}",
            task.status
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_for_prompt(state: &Arc<ProviderState>, turn_id: &str) -> Vec<ContentBlock> {
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        if let Some((_, content)) = state
            .prompts
            .lock()
            .iter()
            .find(|(id, _)| id == turn_id)
            .cloned()
        {
            return content;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for provider prompt {turn_id}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn prompt_recorded(state: &Arc<ProviderState>, turn_id: &str) -> bool {
    state.prompts.lock().iter().any(|(id, _)| id == turn_id)
}

fn turn_started_events(events: &[braid_protocol::TaskEventEnvelope], turn_id: &str) -> usize {
    events
        .iter()
        .filter(|env| {
            matches!(
                &env.event,
                TaskEvent::TurnStarted { turn_id: started, .. } if started == turn_id
            )
        })
        .count()
}

async fn started_turn(core: &BraidCore, task_id: &str) -> String {
    let events = core.task_events(task_id, 0, 100).await.unwrap();
    events
        .iter()
        .find_map(|env| match &env.event {
            TaskEvent::TurnStarted { turn_id, .. } => Some(turn_id.clone()),
            _ => None,
        })
        .expect("task has a persisted TurnStarted")
}

/// Emits the provider terminal event for `turn_id` through the task's live sink.
fn complete_turn(state: &Arc<ProviderState>, task_id: &str, turn_id: &str) {
    let sink = state
        .sinks
        .lock()
        .get(task_id)
        .cloned()
        .expect("live sink for task");
    sink.emit(
        Some(turn_id.to_owned()),
        TaskEvent::TurnCompleted {
            turn_id: turn_id.to_owned(),
            stop_reason: StopReason::EndTurn,
            usage: None,
            duration_ms: 1,
        },
    );
}

#[derive(Default)]
struct ProviderState {
    prompts: Mutex<Vec<(TurnId, Vec<ContentBlock>)>>,
    sinks: Mutex<HashMap<String, EventSink>>,
    resume_calls: AtomicUsize,
    start_calls: AtomicUsize,
    prompt_calls: AtomicUsize,
    shutdowns: AtomicUsize,
    resume_finished: Mutex<Option<Instant>>,
}

struct InstantProvider {
    state: Arc<ProviderState>,
    echo_turn_started: bool,
    resume_delay: Duration,
    fail_resume: AtomicBool,
    fail_start: AtomicBool,
    /// When set, `resume` blocks until the test adds a permit.
    resume_gate: Option<Arc<Semaphore>>,
    /// When set, `session.prompt` blocks until the test adds a permit.
    prompt_gate: Option<Arc<Semaphore>>,
}

impl Default for InstantProvider {
    fn default() -> Self {
        Self {
            state: Arc::new(ProviderState::default()),
            echo_turn_started: false,
            resume_delay: Duration::ZERO,
            fail_resume: AtomicBool::new(false),
            fail_start: AtomicBool::new(false),
            resume_gate: None,
            prompt_gate: None,
        }
    }
}

struct InstantSession {
    session_id: String,
    sink: EventSink,
    state: Arc<ProviderState>,
    echo_turn_started: bool,
    prompt_gate: Option<Arc<Semaphore>>,
}

#[async_trait]
impl Provider for InstantProvider {
    fn id(&self) -> ProviderId {
        "instant".into()
    }

    fn display_name(&self) -> &str {
        "Instant"
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: "Instant".into(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: false,
                set_mode: false,
                images: true,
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
        self.state.start_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_start.load(Ordering::SeqCst) {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "start rejected",
            ));
        }
        let session_id = format!("sess-{}", spec.task_id);
        self.state
            .sinks
            .lock()
            .insert(spec.task_id.clone(), sink.clone());
        Ok(Box::new(self.session(session_id, sink)))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.state.resume_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(gate) = &self.resume_gate {
            gate.acquire().await.unwrap().forget();
        }
        if !self.resume_delay.is_zero() {
            tokio::time::sleep(self.resume_delay).await;
        }
        *self.state.resume_finished.lock() = Some(Instant::now());
        if self.fail_resume.load(Ordering::SeqCst) {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "resume rejected",
            ));
        }
        self.state
            .sinks
            .lock()
            .insert(spec.task_id.clone(), sink.clone());
        Ok(Box::new(self.session(provider_session_id.to_owned(), sink)))
    }
}

impl InstantProvider {
    fn session(&self, session_id: String, sink: EventSink) -> InstantSession {
        InstantSession {
            session_id,
            sink,
            state: Arc::clone(&self.state),
            echo_turn_started: self.echo_turn_started,
            prompt_gate: self.prompt_gate.clone(),
        }
    }

    fn release_resume(&self) {
        if let Some(gate) = &self.resume_gate {
            gate.add_permits(1);
        }
    }

    fn release_prompt(&self) {
        if let Some(gate) = &self.prompt_gate {
            gate.add_permits(1);
        }
    }
}

#[async_trait]
impl ProviderSession for InstantSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        self.state.prompt_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(gate) = &self.prompt_gate {
            gate.acquire().await.unwrap().forget();
        }
        self.state
            .prompts
            .lock()
            .push((turn_id.clone(), content.clone()));
        if self.echo_turn_started {
            self.sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted { turn_id, content },
            );
        }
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
        self.state.shutdowns.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

async fn setup_core(
    dir: &tempfile::TempDir,
    git_repo: bool,
    files: usize,
    provider: Arc<InstantProvider>,
) -> (BraidCore, String) {
    let store = Store::open_in(&dir.path().join("data")).await.unwrap();
    let core = BraidCore::new(store).await;
    core.register_provider(provider);
    let ws_dir = dir.path().join("ws");
    if git_repo {
        init_git_repo(&ws_dir, files);
    } else {
        std::fs::create_dir_all(&ws_dir).unwrap();
    }
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
    (core, ws.id)
}

/// Seeds a finished first turn and leaves the task dormant (`Disconnected`).
async fn dormant_task(
    core: &BraidCore,
    provider: &Arc<InstantProvider>,
    workspace_id: &str,
) -> Task {
    let task = core
        .task_create(create_task_input(workspace_id, text_prompt("第一轮问题")))
        .await
        .unwrap();
    let first_turn = started_turn(core, &task.id).await;
    wait_for_prompt(&provider.state, &first_turn).await;
    complete_turn(&provider.state, &task.id, &first_turn);
    wait_for_status(core, &task.id, TaskStatus::Idle).await;
    core.store()
        .tasks()
        .update_runtime(
            &task.id,
            TaskRuntimePatch {
                status: Some(TaskStatus::Disconnected),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    core.task_get(&task.id).await.unwrap()
}

#[tokio::test]
async fn cold_start_prompt_persists_immediately_and_returns_before_resume() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let repo = dir.path().join("repo");
    init_git_repo(&repo, 5);

    let (task_id, first_turn) = {
        let store = Store::open_in(&data_dir).await.unwrap();
        let core = BraidCore::new(store).await;
        let provider = Arc::new(InstantProvider::default());
        core.register_provider(provider.clone());
        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(create_task_input(&ws.id, text_prompt("预热问题")))
            .await
            .unwrap();
        let turn = started_turn(&core, &task.id).await;
        wait_for_prompt(&provider.state, &turn).await;
        complete_turn(&provider.state, &task.id, &turn);
        wait_for_status(&core, &task.id, TaskStatus::Idle).await;
        core.shutdown().await;
        (task.id, turn)
    };

    // Fresh process: no live sessions, provider must be resumed.
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::new(store).await;
    let provider = Arc::new(InstantProvider {
        resume_delay: Duration::from_millis(50),
        resume_gate: Some(Arc::new(Semaphore::new(0))),
        echo_turn_started: true,
        ..Default::default()
    });
    core.register_provider(provider.clone());
    let before = core.task_get(&task_id).await.unwrap();
    assert_eq!(before.status, TaskStatus::Idle);
    assert!(provider.state.resume_finished.lock().is_none());

    let content = mixed_prompt("冷启动后的第二条消息");
    let started = Instant::now();
    let turn_id = core.task_prompt(&task_id, content.clone()).await.unwrap();
    let elapsed = started.elapsed();
    eprintln!("cold-start prompt returned in {elapsed:?}");
    assert!(
        elapsed < PROMPT_BUDGET,
        "task_prompt blocked for {elapsed:?}; must return before resume"
    );

    // The user turn is durable before the provider is even reachable.
    let events = core.task_events(&task_id, 0, 100).await.unwrap();
    let persisted = events
        .iter()
        .find(|env| env.turn_id.as_deref() == Some(turn_id.as_str()))
        .expect("TurnStarted persisted synchronously");
    assert!(matches!(
        &persisted.event,
        TaskEvent::TurnStarted { content: saved, .. } if saved == &content
    ));
    let task = core.task_get(&task_id).await.unwrap();
    assert_eq!(task.status, TaskStatus::Starting);
    assert_eq!(task.last_event_seq, persisted.seq);
    assert!(provider.state.resume_finished.lock().is_none());

    let turns = core.store().turns().list_by_task(&task_id).await.unwrap();
    assert_eq!(turns.len(), 2, "one row per persisted turn");
    assert_eq!(turns[0].id, first_turn);
    assert_eq!(turns[1].id, turn_id);
    assert_eq!(turns[0].idx, 0);
    assert_eq!(turns[1].idx, 1);

    // Release the gate so resume completes in the background and dispatches the prompt once.
    provider.release_resume();
    let dispatched = wait_for_prompt(&provider.state, &turn_id).await;
    assert_eq!(dispatched, content);
    let events = core.task_events(&task_id, 0, 100).await.unwrap();
    assert_eq!(
        turn_started_events(&events, &turn_id),
        1,
        "provider echo must not duplicate the persisted user bubble"
    );
    let turns = core.store().turns().list_by_task(&task_id).await.unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(
        turns.iter().map(|turn| turn.idx).collect::<Vec<_>>(),
        vec![0, 1]
    );

    // The baseline snapshot is written even though it never blocked the caller.
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        let turns = core.store().turns().list_by_task(&task_id).await.unwrap();
        if turns.iter().any(|turn| {
            turn.id == turn_id && turn.baseline_tree.as_deref().is_some_and(|t| !t.is_empty())
        }) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "baseline_tree was not persisted for the prepared turn"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    complete_turn(&provider.state, &task_id, &turn_id);
    wait_for_status(&core, &task_id, TaskStatus::Idle).await;
    core.shutdown().await;
}

#[tokio::test]
async fn resume_and_git_snapshot_run_concurrently_in_the_background() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(InstantProvider {
        resume_gate: Some(Arc::new(Semaphore::new(0))),
        ..Default::default()
    });
    let (core, ws_id) = setup_core(&dir, true, 40, provider.clone()).await;
    let task = dormant_task(&core, &provider, &ws_id).await;

    let started = Instant::now();
    let turn_id = core
        .task_prompt(&task.id, text_prompt("并发快照"))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < PROMPT_BUDGET,
        "prompt blocked for {elapsed:?}; must not wait for the gated resume"
    );

    wait_until("resume to start in the background", || {
        provider.state.resume_calls.load(Ordering::SeqCst) == 1
    })
    .await;
    assert!(provider.state.resume_finished.lock().is_none());
    assert!(!prompt_recorded(&provider.state, &turn_id));

    // The baseline snapshot completes while resume is still blocked.
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
        if turns.iter().any(|turn| {
            turn.id == turn_id && turn.baseline_tree.as_deref().is_some_and(|t| !t.is_empty())
        }) {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "baseline snapshot did not run concurrently with resume"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        provider.state.resume_finished.lock().is_none(),
        "baseline must be captured before resume returns, proving concurrency"
    );

    provider.release_resume();
    wait_for_prompt(&provider.state, &turn_id).await;
    assert!(provider.state.resume_finished.lock().is_some());
    complete_turn(&provider.state, &task.id, &turn_id);
    wait_for_status(&core, &task.id, TaskStatus::Idle).await;
    core.shutdown().await;
}

#[tokio::test]
async fn queued_prompt_shows_immediately_and_is_not_written_twice() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(InstantProvider {
        prompt_gate: Some(Arc::new(Semaphore::new(0))),
        ..Default::default()
    });
    let (core, ws_id) = setup_core(&dir, false, 0, provider.clone()).await;
    let mut settings = core.settings_get().await.unwrap();
    settings.max_concurrent_tasks = 1;
    core.settings_set(settings).await.unwrap();

    // Task A occupies the only scheduler slot and blocks inside session.prompt.
    let task_a = core
        .task_create(create_task_input(&ws_id, text_prompt("占用名额")))
        .await
        .unwrap();
    let turn_a = started_turn(&core, &task_a.id).await;
    wait_until("task A to enter provider.prompt", || {
        provider.state.prompt_calls.load(Ordering::SeqCst) >= 1
    })
    .await;
    assert!(core.scheduler().is_active(&task_a.id));

    let task_b = core
        .task_create({
            let mut input = create_task_input(&ws_id, Vec::new());
            input.title = Some("排队任务".into());
            input
        })
        .await
        .unwrap();
    let started = Instant::now();
    let turn_b = core
        .task_prompt(&task_b.id, text_prompt("排队中的消息"))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < PROMPT_BUDGET,
        "queued prompts must also return immediately (took {elapsed:?})"
    );

    let queued_task = core.task_get(&task_b.id).await.unwrap();
    assert_eq!(queued_task.status, TaskStatus::Starting);
    assert!(core.scheduler().is_queued(&task_b.id));
    let events_b = core.task_events(&task_b.id, 0, 100).await.unwrap();
    assert_eq!(turn_started_events(&events_b, &turn_b), 1);
    assert!(events_b.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice { message, .. } if message == "排队中，前面还有 1 个"
    )));
    assert!(!prompt_recorded(&provider.state, &turn_b));

    // Releasing A lets it finish; B is admitted next and reuses its persisted turn.
    provider.release_prompt();
    wait_for_prompt(&provider.state, &turn_a).await;
    complete_turn(&provider.state, &task_a.id, &turn_a);
    wait_for_status(&core, &task_a.id, TaskStatus::Idle).await;
    provider.release_prompt();
    wait_for_prompt(&provider.state, &turn_b).await;

    let events_b = core.task_events(&task_b.id, 0, 100).await.unwrap();
    assert_eq!(
        turn_started_events(&events_b, &turn_b),
        1,
        "dequeue must reuse the prepared TurnStarted"
    );
    let turns_b = core.store().turns().list_by_task(&task_b.id).await.unwrap();
    assert_eq!(turns_b.len(), 1);
    assert_eq!(turns_b[0].id, turn_b);
    assert_eq!(turns_b[0].idx, 0);

    complete_turn(&provider.state, &task_b.id, &turn_b);
    wait_for_status(&core, &task_b.id, TaskStatus::Idle).await;
    core.shutdown().await;
}

#[tokio::test]
async fn cancel_during_slow_resume_closes_the_late_session_without_prompting() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(InstantProvider {
        resume_gate: Some(Arc::new(Semaphore::new(0))),
        ..Default::default()
    });
    let (core, ws_id) = setup_core(&dir, false, 0, provider.clone()).await;
    let task = dormant_task(&core, &provider, &ws_id).await;
    let first_turn = started_turn(&core, &task.id).await;

    let turn_id = core
        .task_prompt(&task.id, text_prompt("恢复中途取消"))
        .await
        .unwrap();
    wait_until("resume to block on its gate", || {
        provider.state.resume_calls.load(Ordering::SeqCst) == 1
    })
    .await;

    let cancelled_at = Instant::now();
    core.task_cancel(&task.id).await.unwrap();
    let cancel_elapsed = cancelled_at.elapsed();
    assert!(
        cancel_elapsed < PROMPT_BUDGET,
        "cancel must not wait for the in-flight resume (took {cancel_elapsed:?})"
    );

    let task = core.task_get(&task.id).await.unwrap();
    assert_eq!(task.status, TaskStatus::Cancelled);
    let events = core.task_events(&task.id, 0, 200).await.unwrap();
    assert!(events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::TurnCompleted {
            turn_id: completed,
            stop_reason: StopReason::Cancelled,
            ..
        } if completed == &turn_id
    )));
    assert!(!core.scheduler().is_active(&task.id));
    assert!(!core.scheduler().is_queued(&task.id));
    assert!(
        !prompt_recorded(&provider.state, &turn_id),
        "a cancelled resume must never dispatch a ghost prompt"
    );

    // The late session is shut down as soon as resume returns.
    provider.release_resume();
    wait_until("late session shutdown", || {
        provider.state.shutdowns.load(Ordering::SeqCst) >= 1
    })
    .await;
    assert!(!prompt_recorded(&provider.state, &turn_id));
    let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0].id, first_turn);
    assert_eq!(turns[1].id, turn_id);
    assert_eq!(turns[1].stop_reason, Some(StopReason::Cancelled));
    core.shutdown().await;
}

#[tokio::test]
async fn resume_and_start_failures_are_retryable_instead_of_stuck_starting() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(InstantProvider::default());
    let (core, ws_id) = setup_core(&dir, false, 0, provider.clone()).await;
    let task = dormant_task(&core, &provider, &ws_id).await;
    provider.fail_resume.store(true, Ordering::SeqCst);
    provider.fail_start.store(true, Ordering::SeqCst);

    let started = Instant::now();
    let failed_turn = core
        .task_prompt(&task.id, text_prompt("注定失败"))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < PROMPT_BUDGET,
        "failures happen after the prompt returns (took {elapsed:?})"
    );

    let failed = wait_for_status(&core, &task.id, TaskStatus::Failed).await;
    assert_ne!(failed.status, TaskStatus::Starting);
    let release_deadline = Instant::now() + Duration::from_secs(2);
    while core.scheduler().is_active(&task.id) && Instant::now() < release_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!core.scheduler().is_active(&task.id));
    assert!(!core.scheduler().is_queued(&task.id));
    let events = core.task_events(&task.id, 0, 200).await.unwrap();
    assert!(events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Error { message, .. } if message.contains("start rejected")
    )));
    let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
    let failed_row = turns.iter().find(|turn| turn.id == failed_turn).unwrap();
    assert_eq!(failed_row.stop_reason, Some(StopReason::Error));

    // A subsequent send recovers the task from Failed.
    provider.fail_resume.store(false, Ordering::SeqCst);
    provider.fail_start.store(false, Ordering::SeqCst);
    let recovered_turn = core
        .task_prompt(&task.id, text_prompt("恢复后再来一次"))
        .await
        .unwrap();
    wait_for_prompt(&provider.state, &recovered_turn).await;
    assert_eq!(
        core.task_get(&task.id).await.unwrap().status,
        TaskStatus::Running
    );
    complete_turn(&provider.state, &task.id, &recovered_turn);
    wait_for_status(&core, &task.id, TaskStatus::Idle).await;

    let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
    assert_eq!(turns.len(), 3);
    assert_eq!(
        turns.iter().map(|turn| turn.idx).collect::<Vec<_>>(),
        vec![0, 1, 2]
    );
    core.shutdown().await;
}

#[tokio::test]
async fn fallback_context_summary_excludes_the_freshly_persisted_turn() {
    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(InstantProvider {
        fail_resume: AtomicBool::new(true),
        ..Default::default()
    });
    let (core, ws_id) = setup_core(&dir, false, 0, provider.clone()).await;
    let task = dormant_task(&core, &provider, &ws_id).await;
    let current = "现在的暗号是什么";

    let turn_id = core
        .task_prompt(&task.id, text_prompt(current))
        .await
        .unwrap();
    let dispatched = wait_for_prompt(&provider.state, &turn_id).await;
    assert_eq!(provider.state.resume_calls.load(Ordering::SeqCst), 1);
    assert_eq!(provider.state.start_calls.load(Ordering::SeqCst), 2);
    assert_eq!(dispatched.len(), 2, "summary + current prompt");
    let ContentBlock::Text { text: summary } = &dispatched[0] else {
        panic!("expected an injected summary text block");
    };
    assert!(summary.starts_with(CONTEXT_SUMMARY_HEADER));
    assert!(
        summary.contains("第一轮问题"),
        "previous history must be summarized"
    );
    assert!(
        !summary.contains(current),
        "the freshly persisted turn must not be summarized back to the model"
    );
    assert_eq!(
        dispatched[1],
        ContentBlock::Text {
            text: current.into()
        }
    );
    let events = core.task_events(&task.id, 0, 200).await.unwrap();
    assert!(events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message,
        } if message.contains("原会话恢复失败")
    )));

    complete_turn(&provider.state, &task.id, &turn_id);
    wait_for_status(&core, &task.id, TaskStatus::Idle).await;
    core.shutdown().await;
}
