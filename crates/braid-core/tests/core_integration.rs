//! Integration tests for `braid-core` using `MockProvider`, real SQLite `Store`, and temp Git repos.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::{BraidCore, CoreEvent};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, FileChangeKind, ModelInfo, ProviderCapabilities,
    ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, StopReason, TaskEvent, TaskFilter,
    TaskPatch, TaskStatus, TurnId,
};
use braid_provider_mock::MockProvider;
use braid_store::Store;
use parking_lot::Mutex;
use tokio::sync::broadcast;
use tokio::time::timeout;

async fn setup_core() -> (tempfile::TempDir, BraidCore) {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let store = Store::open_in(&data_dir).await.expect("open store");
    let core = BraidCore::new(store).await;
    (dir, core)
}

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: text.to_owned(),
    }]
}

fn create_task_input(
    workspace_id: &str,
    provider: &str,
    policy: ApprovalPolicy,
    prompt: Vec<ContentBlock>,
) -> CreateTaskInput {
    CreateTaskInput {
        workspace_id: workspace_id.to_owned(),
        provider: provider.to_owned(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: policy,
        use_worktree: false,
        base_branch: None,
        title: None,
        initial_prompt: prompt,
    }
}

async fn wait_for_task_status(
    rx: &mut broadcast::Receiver<CoreEvent>,
    task_id: &str,
    target: TaskStatus,
    observed_statuses: &mut Vec<TaskStatus>,
) -> braid_protocol::Task {
    timeout(Duration::from_secs(30), async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task)) if task.id == task_id => {
                    if observed_statuses.last() != Some(&task.status) {
                        observed_statuses.push(task.status.clone());
                    }
                    if task.status == target {
                        return task;
                    }
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("CoreEvent channel closed before reaching {target:?}");
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "Timed out waiting for task {task_id} to reach {target:?}; observed: {observed_statuses:?}"
        )
    })
}

fn init_temp_git_repo(root: &Path) {
    fs::create_dir_all(root).expect("create repo dir");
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

    fs::create_dir_all(root.join("src")).expect("create src");
    fs::write(root.join("README.md"), "# Initial Repo\nline 2\n").expect("write README");
    fs::write(
        root.join("src/main.rs"),
        "fn main() {\n    println!(\"hello\");\n}\n",
    )
    .expect("write main.rs");
    fs::write(root.join("src/legacy.rs"), "// to be deleted\n").expect("write legacy.rs");
    fs::write(root.join(".gitignore"), "ignored.log\nbuild_out/\n").expect("write .gitignore");
    run(&["add", "-A"]);
    run(&["commit", "-m", "initial commit"]);
}

// ============================================================================
// 1. Lifecycle, seq continuity, approval pause/resume, crash & retry recovery
// ============================================================================

#[tokio::test]
async fn mock_lifecycle_seq_continuity_approval_and_crash_recovery() {
    let (dir, core) = setup_core().await;
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let ws_dir = dir.path().join("workspace main");
    fs::create_dir_all(&ws_dir).expect("create ws");
    let ws = core
        .workspace_add(ws_dir.to_str().unwrap())
        .await
        .expect("add workspace");

    let mut rx = core.subscribe();

    // --- Basic chat: Starting -> Running -> Idle + contiguous seq ---
    let mut statuses = Vec::new();
    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::Ask,
            text_prompt("/mock basic-chat"),
        ))
        .await
        .expect("create task");

    let idle_task = wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut statuses).await;
    assert_eq!(
        statuses,
        vec![TaskStatus::Starting, TaskStatus::Running, TaskStatus::Idle],
        "expected Starting -> Running -> Idle transition"
    );
    assert!(
        idle_task.unread,
        "unread should be true after TurnCompleted"
    );
    assert!(idle_task.provider_session_id.is_some());
    assert!(
        !idle_task.title.is_empty() && idle_task.title != "新任务",
        "title should be updated from TitleSuggested"
    );

    let events = core
        .task_events(&task.id, 0, 1000)
        .await
        .expect("fetch events");
    assert!(!events.is_empty());
    for (idx, env) in events.iter().enumerate() {
        assert_eq!(
            env.seq,
            (idx as u64) + 1,
            "event seq must be strictly contiguous"
        );
    }
    assert_eq!(idle_task.last_event_seq, events.len() as u64);

    // Marking unread=false simulates opening the task in UI and broadcasts TaskUpdated.
    let read_task = core
        .task_update(
            &task.id,
            TaskPatch {
                title: None,
                pinned: Some(true),
                archived: None,
                unread: Some(false),
                approval_policy: None,
            },
        )
        .await
        .expect("task_update");
    assert!(!read_task.unread);
    assert!(read_task.pinned);
    let mut update_statuses = Vec::new();
    let updated_ev =
        wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut update_statuses).await;
    assert!(!updated_ev.unread);
    assert!(updated_ev.pinned);

    // --- Permission scenario: Starting -> Running -> AwaitingApproval -> Running -> Idle ---
    let mut perm_statuses = Vec::new();
    let _perm_turn = core
        .task_prompt(&task.id, text_prompt("/mock permission"))
        .await
        .expect("prompt permission");

    let awaiting = wait_for_task_status(
        &mut rx,
        &task.id,
        TaskStatus::AwaitingApproval,
        &mut perm_statuses,
    )
    .await;
    assert_eq!(awaiting.status, TaskStatus::AwaitingApproval);

    let pending = core.approval_list_pending().await.expect("list pending");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].task_id, task.id);
    assert_eq!(pending[0].request_id, "r1");

    core.approval_respond(&task.id, "r1", "allow")
        .await
        .expect("approve r1");
    assert!(core.approval_list_pending().await.unwrap().is_empty());

    let after_perm =
        wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut perm_statuses).await;
    assert_eq!(after_perm.status, TaskStatus::Idle);
    assert_eq!(
        perm_statuses,
        vec![
            TaskStatus::Starting,
            TaskStatus::Running,
            TaskStatus::AwaitingApproval,
            TaskStatus::Running,
            TaskStatus::Idle,
        ]
    );

    // Verify PermissionResolved(by_policy: false) was persisted by ApprovalBroker.
    let all_events = core.task_events(&task.id, 0, 1000).await.unwrap();
    assert!(all_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::PermissionResolved {
            request_id,
            option_id,
            by_policy: false
        } if request_id == "r1" && option_id == "allow"
    )));

    // --- Crash scenario: Running -> Failed -> new prompt -> Starting -> Running -> Idle ---
    let mut crash_statuses = Vec::new();
    let _crash_turn = core
        .task_prompt(&task.id, text_prompt("/mock crash"))
        .await
        .expect("prompt crash");

    let failed =
        wait_for_task_status(&mut rx, &task.id, TaskStatus::Failed, &mut crash_statuses).await;
    assert_eq!(failed.status, TaskStatus::Failed);

    let mut recovery_statuses = Vec::new();
    let _rec_turn = core
        .task_prompt(&task.id, text_prompt("/mock basic-chat"))
        .await
        .expect("new prompt after failure");
    let recovered =
        wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut recovery_statuses).await;
    assert_eq!(recovered.status, TaskStatus::Idle);
    assert!(recovery_statuses.contains(&TaskStatus::Starting));
    assert!(recovery_statuses.contains(&TaskStatus::Running));

    let final_events = core.task_events(&task.id, 0, 2000).await.unwrap();
    for (idx, env) in final_events.iter().enumerate() {
        assert_eq!(
            env.seq,
            (idx as u64) + 1,
            "seq must remain contiguous across turns and recovery"
        );
    }
    assert_eq!(recovered.last_event_seq, final_events.len() as u64);

    // Raw log path check & delete cleanup.
    let raw_log = core.diagnostics_raw_log(&task.id).await.unwrap();
    assert!(raw_log.ends_with(&format!("{}.jsonl", task.id)));

    core.task_delete(&task.id).await.expect("delete task");
    assert_eq!(
        core.task_get(&task.id).await.unwrap_err().code,
        BraidError::NOT_FOUND
    );

    core.shutdown().await;
}

// ============================================================================
// 2. Delta coalescing: 100 deltas within 40ms -> <= 3 stored events, exact text
// ============================================================================

struct BurstDeltaProvider {
    chunks: Vec<String>,
}

struct BurstDeltaSession {
    id: String,
    sink: EventSink,
    chunks: Vec<String>,
}

#[async_trait]
impl Provider for BurstDeltaProvider {
    fn id(&self) -> ProviderId {
        "burst".into()
    }
    fn display_name(&self) -> &str {
        "Burst Test Provider"
    }
    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: false,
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
    async fn start(&self, _spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        Ok(Box::new(BurstDeltaSession {
            id: "burst-session".into(),
            sink,
            chunks: self.chunks.clone(),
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
impl ProviderSession for BurstDeltaSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let sink = self.sink.clone();
        let chunks = self.chunks.clone();
        tokio::spawn(async move {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
            // Emit 100 ReasoningDelta chunks rapidly (< 40ms).
            for (idx, chunk) in chunks.iter().enumerate() {
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::ReasoningDelta {
                        item_id: "reason-1".into(),
                        text: format!("[r{idx}:{chunk}]"),
                    },
                );
            }
            // Wait past the 40ms coalescing window so timer-based flush is also exercised.
            tokio::time::sleep(Duration::from_millis(70)).await;
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::ReasoningDone {
                    item_id: "reason-1".into(),
                    duration_ms: Some(70),
                },
            );
            // Emit 100 MessageDelta chunks within < 40ms followed by MessageDone.
            for chunk in &chunks {
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: "msg-1".into(),
                        text: chunk.clone(),
                    },
                );
            }
            tokio::time::sleep(Duration::from_millis(70)).await;
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::MessageDone {
                    item_id: "msg-1".into(),
                },
            );
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 140,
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
async fn delta_coalescing_merges_100_chunks_within_40ms_window() {
    let (dir, core) = setup_core().await;
    let chunks: Vec<String> = (0..100).map(|i| format!("chunk-{i:03}|")).collect();
    let expected_msg: String = chunks.concat();
    let expected_reasoning: String = chunks
        .iter()
        .enumerate()
        .map(|(i, c)| format!("[r{i}:{c}]"))
        .collect();

    core.register_provider(Arc::new(BurstDeltaProvider { chunks }));

    let ws_dir = dir.path().join("delta-ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();

    let mut rx = core.subscribe();
    let mut statuses = Vec::new();
    // Also verify fallback title (first 40 Unicode chars of initial prompt when no TitleSuggested).
    let long_chinese_prompt = "这是一个超过四十个中文字符的测试提示词用于验证首轮结束后标题自动截取前四十个字符且不截断多字节编码";
    let task = core
        .task_create(create_task_input(
            &ws.id,
            "burst",
            ApprovalPolicy::Ask,
            text_prompt(long_chinese_prompt),
        ))
        .await
        .unwrap();

    let done_task = wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut statuses).await;
    let expected_title: String = long_chinese_prompt.chars().take(40).collect();
    assert_eq!(done_task.title, expected_title);

    let events = core.task_events(&task.id, 0, 1000).await.unwrap();
    let msg_deltas: Vec<&str> = events
        .iter()
        .filter_map(|env| match &env.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let reasoning_deltas: Vec<&str> = events
        .iter()
        .filter_map(|env| match &env.event {
            TaskEvent::ReasoningDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();

    assert!(
        !msg_deltas.is_empty() && msg_deltas.len() <= 3,
        "expected 1..=3 coalesced MessageDelta events, got {}",
        msg_deltas.len()
    );
    assert_eq!(msg_deltas.concat(), expected_msg);

    assert!(
        !reasoning_deltas.is_empty() && reasoning_deltas.len() <= 3,
        "expected 1..=3 coalesced ReasoningDelta events, got {}",
        reasoning_deltas.len()
    );
    assert_eq!(reasoning_deltas.concat(), expected_reasoning);

    core.shutdown().await;
}

// ============================================================================
// 3. ApprovalPolicy::AutoEdit, FullAuto, and per-task "always allow" memory
// ============================================================================

#[tokio::test]
async fn auto_edit_approves_edits_and_pauses_on_execute() {
    let (dir, core) = setup_core().await;
    let fixtures_dir = dir.path().join("custom-fixtures");
    fs::create_dir_all(&fixtures_dir).unwrap();

    // Fixture with an edit permission followed by an execute permission.
    let fixture = [
        r#"{"delayMs":0,"event":{"type":"turnStarted","turnId":"t-1","content":[{"text":{"text":"edit then run"}}]}}"#,
        r#"{"delayMs":5,"event":{"type":"toolCallStarted","itemId":"tool-edit-1","kind":"edit","title":"Edit src/lib.rs","input":null,"locations":[{"path":"src/lib.rs","line":1}]}}"#,
        r#"{"delayMs":5,"event":{"type":"permissionRequested","requestId":"r-edit","itemId":"tool-edit-1","title":"编辑文件 src/lib.rs","detail":"Apply patch","options":[{"id":"allow","label":"Allow","kind":"allowOnce"},{"id":"deny","label":"Deny","kind":"rejectOnce"}]}}"#,
        r#"{"await":"permission","requestId":"r-edit"}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-edit","optionId":"allow"},"event":{"type":"toolCallUpdated","itemId":"tool-edit-1","status":"completed","title":null,"output":null,"locations":null}}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-edit","optionId":"allow"},"event":{"type":"toolCallStarted","itemId":"tool-exec-1","kind":"execute","title":"cargo test","input":null,"locations":[]}}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-edit","optionId":"allow"},"event":{"type":"permissionRequested","requestId":"r-exec","itemId":"tool-exec-1","title":"运行命令：cargo test","detail":"Run test suite","options":[{"id":"allow","label":"Allow","kind":"allowOnce"},{"id":"allow-always","label":"Allow Always","kind":"allowAlways"},{"id":"deny","label":"Deny","kind":"rejectOnce"}]}}"#,
        r#"{"await":"permission","requestId":"r-exec"}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-exec","optionId":"allow"},"event":{"type":"toolCallUpdated","itemId":"tool-exec-1","status":"completed","title":null,"output":null,"locations":null}}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-exec","optionId":"allow"},"event":{"type":"turnCompleted","turnId":"t-1","stopReason":"endTurn","usage":null,"durationMs":50}}"#,
    ]
    .join("\n");
    fs::write(fixtures_dir.join("edit-and-exec.jsonl"), fixture).unwrap();

    // Fixture with two identical execute requests (differing only in whitespace/case) to test always-allow memory.
    let always_fixture = [
        r#"{"delayMs":0,"event":{"type":"turnStarted","turnId":"t-2","content":[{"text":{"text":"repeat exec"}}]}}"#,
        r#"{"delayMs":5,"event":{"type":"toolCallStarted","itemId":"exec-a","kind":"execute","title":"npm test","input":null,"locations":[]}}"#,
        r#"{"delayMs":5,"event":{"type":"permissionRequested","requestId":"r-a","itemId":"exec-a","title":"Run Command:  npm test","detail":null,"options":[{"id":"allow","label":"Allow","kind":"allowOnce"},{"id":"always","label":"Always Allow","kind":"allowAlways"},{"id":"deny","label":"Deny","kind":"rejectOnce"}]}}"#,
        r#"{"await":"permission","requestId":"r-a"}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-a","optionId":"allow"},"event":{"type":"toolCallStarted","itemId":"exec-b","kind":"execute","title":"npm test","input":null,"locations":[]}}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-a","optionId":"allow"},"event":{"type":"permissionRequested","requestId":"r-b","itemId":"exec-b","title":"  run   command: NPM TEST ","detail":null,"options":[{"id":"allow","label":"Allow","kind":"allowOnce"},{"id":"deny","label":"Deny","kind":"rejectOnce"}]}}"#,
        r#"{"await":"permission","requestId":"r-b"}"#,
        r#"{"delayMs":5,"when":{"requestId":"r-b","optionId":"allow"},"event":{"type":"turnCompleted","turnId":"t-2","stopReason":"endTurn","usage":null,"durationMs":30}}"#,
    ]
    .join("\n");
    fs::write(fixtures_dir.join("always-allow.jsonl"), always_fixture).unwrap();

    core.register_provider(Arc::new(
        MockProvider::with_fixtures_dir(&fixtures_dir).with_speed(1000.0),
    ));

    let ws_dir = dir.path().join("policy-ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();

    let mut rx = core.subscribe();

    // --- AutoEdit: r-edit auto-approved, r-exec awaits user ---
    let mut statuses = Vec::new();
    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::AutoEdit,
            text_prompt("/mock edit-and-exec"),
        ))
        .await
        .unwrap();

    wait_for_task_status(
        &mut rx,
        &task.id,
        TaskStatus::AwaitingApproval,
        &mut statuses,
    )
    .await;

    let pending = core.approval_list_pending().await.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(
        pending[0].request_id, "r-exec",
        "only execute-class approval should remain pending under AutoEdit"
    );

    // Respond manually to r-exec.
    core.approval_respond(&task.id, "r-exec", "allow")
        .await
        .unwrap();
    wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut statuses).await;

    let events = core.task_events(&task.id, 0, 1000).await.unwrap();
    assert!(
        events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::PermissionResolved {
                request_id,
                option_id,
                by_policy: true
            } if request_id == "r-edit" && option_id == "allow"
        )),
        "edit-class approval should emit PermissionResolved with by_policy=true"
    );
    assert!(
        events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::PermissionResolved {
                request_id,
                option_id,
                by_policy: false
            } if request_id == "r-exec" && option_id == "allow"
        )),
        "execute-class approval should emit PermissionResolved with by_policy=false"
    );

    // --- FullAuto: both edit and execute auto-approved without pausing ---
    let mut full_statuses = Vec::new();
    let full_task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::FullAuto,
            text_prompt("/mock edit-and-exec"),
        ))
        .await
        .unwrap();
    wait_for_task_status(&mut rx, &full_task.id, TaskStatus::Idle, &mut full_statuses).await;
    assert!(
        !full_statuses.contains(&TaskStatus::AwaitingApproval),
        "FullAuto must never enter AwaitingApproval"
    );
    let full_events = core.task_events(&full_task.id, 0, 1000).await.unwrap();
    let auto_resolved_count = full_events
        .iter()
        .filter(|env| {
            matches!(
                env.event,
                TaskEvent::PermissionResolved {
                    by_policy: true,
                    ..
                }
            )
        })
        .count();
    assert_eq!(auto_resolved_count, 2);

    // --- Ask + AllowAlways memory: first asks, second auto-resolves by normalized title ---
    let mut ask_statuses = Vec::new();
    let ask_task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::Ask,
            text_prompt("/mock always-allow"),
        ))
        .await
        .unwrap();
    wait_for_task_status(
        &mut rx,
        &ask_task.id,
        TaskStatus::AwaitingApproval,
        &mut ask_statuses,
    )
    .await;
    let pending_ask = core.approval_list_pending().await.unwrap();
    assert_eq!(pending_ask.len(), 1);
    assert_eq!(pending_ask[0].request_id, "r-a");

    // Pick AllowAlways on r-a -> r-b should be auto-approved immediately by memory!
    core.approval_respond(&ask_task.id, "r-a", "always")
        .await
        .unwrap();
    wait_for_task_status(&mut rx, &ask_task.id, TaskStatus::Idle, &mut ask_statuses).await;

    let ask_events = core.task_events(&ask_task.id, 0, 1000).await.unwrap();
    assert!(ask_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::PermissionResolved {
            request_id,
            by_policy: true,
            ..
        } if request_id == "r-b"
    )));

    core.shutdown().await;
}

// ============================================================================
// 4. Temp git repo + tool-heavy + real file mutations -> diff_task / diff_turn / diff_file / file_read / file_revert
// ============================================================================

/// Wraps `MockProvider` to apply real filesystem edits when a turn runs,
/// testing real Git baseline/end snapshots and `diff_task` / `diff_turn` / `diff_file`.
struct FileMutatingMockProvider {
    inner: MockProvider,
    repo_root: PathBuf,
}

struct FileMutatingSession {
    inner: Box<dyn ProviderSession>,
    repo_root: PathBuf,
}

#[async_trait]
impl Provider for FileMutatingMockProvider {
    fn id(&self) -> ProviderId {
        self.inner.id()
    }
    fn display_name(&self) -> &str {
        self.inner.display_name()
    }
    async fn probe(&self) -> ProviderInfo {
        self.inner.probe().await
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        self.inner.list_models().await
    }
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        self.inner.usage().await
    }
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let inner = self.inner.start(spec, sink).await?;
        Ok(Box::new(FileMutatingSession {
            inner,
            repo_root: self.repo_root.clone(),
        }))
    }
    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let inner = self.inner.resume(spec, provider_session_id, sink).await?;
        Ok(Box::new(FileMutatingSession {
            inner,
            repo_root: self.repo_root.clone(),
        }))
    }
}

#[async_trait]
impl ProviderSession for FileMutatingSession {
    fn provider_session_id(&self) -> &str {
        self.inner.provider_session_id()
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        // Apply real edits inside the git repository between baseline_tree and end_tree.
        fs::write(
            self.repo_root.join("src/main.rs"),
            "fn main() {\n    println!(\"updated by tool-heavy\");\n    println!(\"extra line\");\n}\n",
        )
        .expect("modify main.rs");
        fs::create_dir_all(self.repo_root.join("src/中文 目录")).expect("mkdir cjk");
        fs::write(
            self.repo_root.join("src/中文 目录/说明 文档.txt"),
            "新增中文文件内容\n第二行\n",
        )
        .expect("add cjk file");
        let _ = fs::remove_file(self.repo_root.join("src/legacy.rs"));
        fs::write(self.repo_root.join("ignored.log"), "should stay ignored\n")
            .expect("write ignored");
        fs::write(self.repo_root.join("bin.dat"), [0u8, 1, 2, 255, 0, 42]).expect("write binary");

        self.inner.prompt(turn_id, content).await
    }
    async fn cancel(&self) -> Result<()> {
        self.inner.cancel().await
    }
    async fn set_model(&self, model: &str) -> Result<()> {
        self.inner.set_model(model).await
    }
    async fn set_mode(&self, mode: &str) -> Result<()> {
        self.inner.set_mode(mode).await
    }
    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        self.inner.respond_permission(request_id, option_id).await
    }
    async fn shutdown(&self) -> Result<()> {
        self.inner.shutdown().await
    }
}

#[tokio::test]
async fn git_repo_tool_heavy_diffs_file_read_and_path_security() {
    let (dir, core) = setup_core().await;
    let repo_dir = dir.path().join("测试 仓库 repo");
    init_temp_git_repo(&repo_dir);

    // Create a file outside the workspace for path escape tests.
    let outside_file = dir.path().join("outside-secret.txt");
    fs::write(&outside_file, "top secret").unwrap();

    core.register_provider(Arc::new(FileMutatingMockProvider {
        inner: MockProvider::new().with_speed(1000.0),
        repo_root: repo_dir.clone(),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .expect("add git workspace");
    assert!(ws.is_git);

    let mut rx = core.subscribe();
    let mut statuses = Vec::new();
    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::Ask,
            text_prompt("/mock tool-heavy"),
        ))
        .await
        .expect("create task");

    let mut idle_task =
        wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut statuses).await;

    // Task cumulative diff_stats lands either atomically with `Idle` or on the
    // follow-up `TaskUpdated` broadcast when Git exceeds the fast-wait window.
    if idle_task.diff_stats.files == 0 {
        idle_task = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match rx.recv().await {
                    Ok(CoreEvent::TaskUpdated(updated))
                        if updated.id == task.id && updated.diff_stats.files > 0 =>
                    {
                        return updated;
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        panic!("EventBus closed while waiting for background diff_stats update");
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for background diff_stats update after TurnCompleted");
    }

    // Task cumulative diff_stats should be updated automatically on TurnCompleted.
    assert_eq!(idle_task.diff_stats.files, 4);
    assert!(idle_task.diff_stats.additions > 0);
    assert!(idle_task.diff_stats.deletions > 0);

    // diff_task returns all 4 tracked/untracked changed files and excludes ignored.log.
    let task_diffs = core.diff_task(&task.id).await.expect("diff_task");
    let diff_paths: Vec<&str> = task_diffs.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(
        diff_paths,
        vec![
            "bin.dat",
            "src/legacy.rs",
            "src/main.rs",
            "src/中文 目录/说明 文档.txt",
        ]
    );
    assert!(
        task_diffs
            .iter()
            .any(|d| d.path == "src/main.rs" && d.change == FileChangeKind::Modified)
    );
    assert!(
        task_diffs
            .iter()
            .any(|d| d.path == "src/legacy.rs" && d.change == FileChangeKind::Deleted)
    );
    assert!(
        task_diffs
            .iter()
            .any(|d| d.path == "src/中文 目录/说明 文档.txt" && d.change == FileChangeKind::Added)
    );
    assert!(task_diffs.iter().any(|d| d.path == "bin.dat" && d.binary));

    // diff_turn matches Turn 0's baseline -> end_tree.
    let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
    assert_eq!(turns.len(), 1);
    assert!(turns[0].baseline_tree.is_some());
    assert!(turns[0].end_tree.is_some());
    let turn_diffs = core
        .diff_turn(&task.id, &turns[0].id)
        .await
        .expect("diff_turn");
    assert_eq!(turn_diffs, task_diffs);

    // diff_file for both "task" and turnId scope.
    let main_diff = core
        .diff_file(&task.id, "src/main.rs", "task")
        .await
        .expect("diff_file task");
    assert!(!main_diff.binary);
    assert!(
        main_diff
            .new_text
            .as_deref()
            .unwrap()
            .contains("updated by tool-heavy")
    );
    assert!(main_diff.unified.contains("+    println!(\"extra line\");"));

    let cjk_diff = core
        .diff_file(&task.id, "src/中文 目录/说明 文档.txt", &turns[0].id)
        .await
        .expect("diff_file turn");
    assert!(cjk_diff.old_text.is_none());
    assert!(
        cjk_diff
            .new_text
            .as_deref()
            .unwrap()
            .contains("新增中文文件内容")
    );

    // git_status works on the repo.
    let git_status = core.git_status(&task.id).await.expect("git_status");
    assert!(git_status.changed > 0 || git_status.untracked > 0);
    assert!(!git_status.is_worktree);

    // file_read handles text, CJK+spaces, and binary files.
    let read_cjk = core
        .file_read(&task.id, "src/中文 目录/说明 文档.txt")
        .await
        .expect("read cjk text");
    assert!(!read_cjk.binary);
    assert!(read_cjk.text.unwrap().contains("新增中文文件内容"));

    let read_bin = core.file_read(&task.id, "bin.dat").await.expect("read bin");
    assert!(read_bin.binary);
    assert!(read_bin.text.is_none());
    assert_eq!(read_bin.size, 6);

    // --- Path traversal / escape security checks -> invalid_path ---
    let escape_paths = [
        r"..\outside-secret.txt",
        "../outside-secret.txt",
        r"src\..\..\outside-secret.txt",
        "src/../../outside-secret.txt",
        outside_file.to_str().unwrap(),
        r"C:\Windows\win.ini",
        "/etc/passwd",
        "",
    ];
    for bad in escape_paths {
        let err = core
            .file_read(&task.id, bad)
            .await
            .expect_err(&format!("file_read must reject '{bad}'"));
        assert_eq!(
            err.code,
            BraidError::INVALID_PATH,
            "file_read('{bad}') expected invalid_path, got {err:?}"
        );

        let err = core
            .diff_file(&task.id, bad, "task")
            .await
            .expect_err(&format!("diff_file must reject '{bad}'"));
        assert_eq!(
            err.code,
            BraidError::INVALID_PATH,
            "diff_file('{bad}') expected invalid_path, got {err:?}"
        );
    }

    // file_revert restores modified file and removes added file.
    core.file_revert(&task.id, "src/main.rs")
        .await
        .expect("revert main.rs");
    let reverted = core.file_read(&task.id, "src/main.rs").await.unwrap();
    assert!(reverted.text.unwrap().contains("println!(\"hello\")"));

    core.file_revert(&task.id, "src/中文 目录/说明 文档.txt")
        .await
        .expect("revert added cjk file");
    assert_eq!(
        core.file_read(&task.id, "src/中文 目录/说明 文档.txt")
            .await
            .unwrap_err()
            .code,
        BraidError::NOT_FOUND
    );

    core.shutdown().await;
}

// ============================================================================
// 5. ProviderRegistry caching, TTL, forced probe & status-change broadcast
// ============================================================================

struct DynamicProbeProvider {
    status: Mutex<ProviderStatus>,
    probe_calls: AtomicUsize,
    model_calls: AtomicUsize,
}

#[async_trait]
impl Provider for DynamicProbeProvider {
    fn id(&self) -> ProviderId {
        "dynamic".into()
    }
    fn display_name(&self) -> &str {
        "Dynamic Probe Provider"
    }
    async fn probe(&self) -> ProviderInfo {
        let count = self.probe_calls.fetch_add(1, Ordering::SeqCst) + 1;
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: self.status.lock().clone(),
            version: Some(format!("0.0.{count}")),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: true,
                set_mode: true,
                images: false,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: None,
        }
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        let count = self.model_calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(vec![ModelInfo {
            id: format!("model-v{count}"),
            display_name: format!("Model v{count}"),
            efforts: Vec::new(),
            is_default: true,
        }])
    }
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }
    async fn start(
        &self,
        _spec: SessionSpec,
        _sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        Err(BraidError::new(BraidError::NOT_IMPLEMENTED, "stub"))
    }
    async fn resume(
        &self,
        _spec: SessionSpec,
        _provider_session_id: &str,
        _sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        Err(BraidError::new(BraidError::NOT_IMPLEMENTED, "stub"))
    }
}

#[tokio::test]
async fn provider_registry_caches_probes_models_and_broadcasts_status_changes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path().join("data")).await.unwrap();
    let core = BraidCore::with_options(
        store,
        None,
        Duration::from_millis(40),
        Duration::from_secs(600),
    );

    let dynamic = Arc::new(DynamicProbeProvider {
        status: Mutex::new(ProviderStatus::NotLoggedIn),
        probe_calls: AtomicUsize::new(0),
        model_calls: AtomicUsize::new(0),
    });
    core.register_provider(Arc::clone(&dynamic) as Arc<dyn Provider>);

    let mut rx = core.subscribe();

    // First list probes once and broadcasts ProviderUpdated.
    let list1 = core.provider_list().await.unwrap();
    assert_eq!(list1.len(), 1);
    assert_eq!(list1[0].status, ProviderStatus::NotLoggedIn);
    assert_eq!(dynamic.probe_calls.load(Ordering::SeqCst), 1);

    let ev1 = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        ev1,
        CoreEvent::ProviderUpdated(info) if info.status == ProviderStatus::NotLoggedIn
    ));

    // Second list within TTL reuses cache without probing again.
    let list2 = core.provider_list().await.unwrap();
    assert_eq!(list2[0].version, list1[0].version);
    assert_eq!(dynamic.probe_calls.load(Ordering::SeqCst), 1);

    // Status changes -> explicit provider_probe refreshes cache and broadcasts update.
    *dynamic.status.lock() = ProviderStatus::Ready;
    let probed = core.provider_probe("dynamic").await.unwrap();
    assert_eq!(probed.status, ProviderStatus::Ready);
    assert_eq!(dynamic.probe_calls.load(Ordering::SeqCst), 2);

    let ev2 = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        ev2,
        CoreEvent::ProviderUpdated(info) if info.status == ProviderStatus::Ready
    ));

    // Models cache within TTL + forced refresh.
    let m1 = core.provider_models("dynamic", None).await.unwrap();
    let m2 = core.provider_models("dynamic", Some(false)).await.unwrap();
    assert_eq!(m1, m2);
    assert_eq!(dynamic.model_calls.load(Ordering::SeqCst), 1);

    let m3 = core.provider_models("dynamic", Some(true)).await.unwrap();
    assert_ne!(m3, m1);
    assert_eq!(dynamic.model_calls.load(Ordering::SeqCst), 2);

    core.shutdown().await;
}

// ============================================================================
// 6. WorkspaceService: add validation, gitignore-aware fuzzy search, remove cascades
// ============================================================================

#[tokio::test]
async fn workspace_service_validates_searches_and_cleans_up_tasks() {
    let (dir, core) = setup_core().await;
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    // Invalid paths rejected.
    assert_eq!(
        core.workspace_add("").await.unwrap_err().code,
        BraidError::INVALID_PATH
    );
    assert_eq!(
        core.workspace_add(dir.path().join("does-not-exist").to_str().unwrap())
            .await
            .unwrap_err()
            .code,
        BraidError::INVALID_PATH
    );

    let ws_dir = dir.path().join("工作区 search test");
    init_temp_git_repo(&ws_dir);
    fs::create_dir_all(ws_dir.join("build_out")).unwrap();
    fs::write(ws_dir.join("build_out/generated.txt"), "ignored").unwrap();
    fs::write(ws_dir.join("ignored.log"), "ignored").unwrap();
    fs::create_dir_all(ws_dir.join("src/components")).unwrap();
    fs::write(ws_dir.join("src/components/TaskCard.tsx"), "export {}").unwrap();
    fs::write(ws_dir.join("src/中文 指南.md"), "# 指南").unwrap();

    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
    assert!(ws.is_git);

    // Duplicate workspace path returns conflict.
    assert_eq!(
        core.workspace_add(ws_dir.to_str().unwrap())
            .await
            .unwrap_err()
            .code,
        BraidError::CONFLICT
    );

    // File search respects .gitignore and excludes .git/.
    let all = core.workspace_search_files(&ws.id, "", 100).await.unwrap();
    assert!(all.contains(&"src/components/TaskCard.tsx".to_owned()));
    assert!(all.contains(&"src/中文 指南.md".to_owned()));
    assert!(!all.iter().any(|p| p.contains("ignored.log")));
    assert!(!all.iter().any(|p| p.contains("build_out")));
    assert!(!all.iter().any(|p| p.starts_with(".git/")));

    // Fuzzy search ranks matching basename first and supports CJK.
    let fuzzy = core
        .workspace_search_files(&ws.id, "tcard", 5)
        .await
        .unwrap();
    assert_eq!(
        fuzzy.first().map(String::as_str),
        Some("src/components/TaskCard.tsx")
    );

    let cjk = core
        .workspace_search_files(&ws.id, "指南", 5)
        .await
        .unwrap();
    assert_eq!(cjk.first().map(String::as_str), Some("src/中文 指南.md"));

    // Create a task inside the workspace, then remove the workspace -> task is cleanly removed too.
    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::Ask,
            Vec::new(),
        ))
        .await
        .unwrap();
    assert_eq!(task.status, TaskStatus::Idle);

    core.workspace_remove(&ws.id).await.unwrap();
    assert!(core.workspace_list().await.unwrap().is_empty());
    assert!(
        core.task_list(Some(TaskFilter {
            workspace_id: Some(ws.id),
            provider: None,
            status: None,
            archived: None,
            query: None,
        }))
        .await
        .unwrap()
        .is_empty()
    );

    // Settings roundtrip.
    let mut settings = core.settings_get().await.unwrap();
    settings.onboarded = true;
    settings.external_editor = Some("antigravity".into());
    let saved = core.settings_set(settings.clone()).await.unwrap();
    assert_eq!(saved, settings);
    assert_eq!(core.settings_get().await.unwrap(), settings);

    core.shutdown().await;
}

// ============================================================================
// 7. Cancel, set_model/set_mode, and Disconnected -> auto-reconnect on prompt
// ============================================================================

#[tokio::test]
async fn cancel_model_mode_and_disconnected_auto_reconnect() {
    let (dir, core) = setup_core().await;
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let ws_dir = dir.path().join("cancel-ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();

    let mut rx = core.subscribe();
    let task = core
        .task_create(create_task_input(
            &ws.id,
            "mock",
            ApprovalPolicy::Ask,
            Vec::new(),
        ))
        .await
        .unwrap();
    assert_eq!(task.status, TaskStatus::Idle);

    // Model & mode changes persist on task.
    core.task_set_model(&task.id, "mock-pro").await.unwrap();
    core.task_set_mode(&task.id, "plan").await.unwrap();
    let updated = core.task_get(&task.id).await.unwrap();
    assert_eq!(updated.model.as_deref(), Some("mock-pro"));
    assert_eq!(updated.mode.as_deref(), Some("plan"));

    // Start permission scenario so task pauses in AwaitingApproval, then cancel it.
    let mut cancel_statuses = Vec::new();
    let _turn = core
        .task_prompt(&task.id, text_prompt("/mock permission"))
        .await
        .unwrap();
    wait_for_task_status(
        &mut rx,
        &task.id,
        TaskStatus::AwaitingApproval,
        &mut cancel_statuses,
    )
    .await;

    core.task_cancel(&task.id).await.unwrap();
    assert!(core.approval_list_pending().await.unwrap().is_empty());
    let cancelled = wait_for_task_status(
        &mut rx,
        &task.id,
        TaskStatus::Cancelled,
        &mut cancel_statuses,
    )
    .await;
    assert_eq!(cancelled.status, TaskStatus::Cancelled);

    // Prompting a Cancelled task resumes cleanly to Running -> Idle.
    let mut resume_statuses = Vec::new();
    let _turn2 = core
        .task_prompt(&task.id, text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut resume_statuses).await;

    // Simulate an idle disconnect (e.g. session crashed while Idle or recovered on restart).
    core.store()
        .tasks()
        .update_runtime(
            &task.id,
            braid_store::TaskRuntimePatch {
                status: Some(TaskStatus::Disconnected),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // Prompting a Disconnected task auto-reconnects: Disconnected -> Starting -> Running -> Idle.
    let mut reconnect_statuses = Vec::new();
    let _turn3 = core
        .task_prompt(&task.id, text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    wait_for_task_status(&mut rx, &task.id, TaskStatus::Idle, &mut reconnect_statuses).await;
    assert_eq!(
        reconnect_statuses,
        vec![TaskStatus::Starting, TaskStatus::Running, TaskStatus::Idle]
    );

    // Calling worktree_merge on a non-worktree task returns conflict.
    assert_eq!(
        core.worktree_merge(&task.id, None).await.unwrap_err().code,
        BraidError::CONFLICT
    );

    core.shutdown().await;
}

// ============================================================================
// 8. Startup interrupted-task recovery & Idle -> Disconnected on idle crash
// ============================================================================

#[tokio::test]
async fn recovers_interrupted_tasks_and_handles_idle_error_as_disconnected() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let ws_dir = dir.path().join("recover-ws");
    fs::create_dir_all(&ws_dir).unwrap();

    // First run: create a task, leave its persisted status as Running, and shut down.
    let task_id = {
        let store = Store::open_in(&data_dir).await.unwrap();
        let core = BraidCore::with_git(store, None);
        core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));
        let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
        let task = core
            .task_create(create_task_input(
                &ws.id,
                "mock",
                ApprovalPolicy::Ask,
                Vec::new(),
            ))
            .await
            .unwrap();
        core.store()
            .tasks()
            .update_runtime(
                &task.id,
                braid_store::TaskRuntimePatch {
                    status: Some(TaskStatus::Running),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        core.shutdown().await;
        task.id
    };

    // Second run (simulated app restart): recover_interrupted_tasks moves Running -> Disconnected.
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::with_git(store, None);
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let recovered = core.recover_interrupted_tasks().await.unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].id, task_id);
    assert_eq!(recovered[0].status, TaskStatus::Disconnected);

    // Next prompt auto-reconnects and completes cleanly.
    let mut rx = core.subscribe();
    let mut statuses = Vec::new();
    let _turn = core
        .task_prompt(&task_id, text_prompt("/mock basic-chat"))
        .await
        .unwrap();
    let idle = wait_for_task_status(&mut rx, &task_id, TaskStatus::Idle, &mut statuses).await;
    assert_eq!(idle.status, TaskStatus::Idle);
    assert_eq!(
        statuses,
        vec![TaskStatus::Starting, TaskStatus::Running, TaskStatus::Idle]
    );

    // An unexpected error while Idle transitions Idle -> Disconnected (not Failed).
    let sink = core.event_bus().create_sink(task_id.clone());
    let mut idle_err_statuses = Vec::new();
    sink.emit(
        None,
        TaskEvent::Error {
            message: "Idle agent process exited".into(),
            recoverable: true,
            raw: None,
        },
    );
    let disconnected = wait_for_task_status(
        &mut rx,
        &task_id,
        TaskStatus::Disconnected,
        &mut idle_err_statuses,
    )
    .await;
    assert_eq!(disconnected.status, TaskStatus::Disconnected);

    core.shutdown().await;
}

#[tokio::test]
async fn task_set_effort_forwards_to_live_session_broadcasts_and_persists_across_restart() {
    use braid_protocol::Effort;
    use std::sync::Mutex as StdMutex;

    struct EffortRecordingSession {
        id: String,
        recorded: Arc<StdMutex<Vec<Option<Effort>>>>,
    }

    #[async_trait]
    impl ProviderSession for EffortRecordingSession {
        fn provider_session_id(&self) -> &str {
            &self.id
        }
        async fn prompt(&self, _turn_id: TurnId, _content: Vec<ContentBlock>) -> Result<()> {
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
        async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
            self.recorded.lock().unwrap().push(effort);
            Ok(())
        }
        async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
            Ok(())
        }
        async fn shutdown(&self) -> Result<()> {
            Ok(())
        }
    }

    struct EffortRecordingProvider {
        recorded: Arc<StdMutex<Vec<Option<Effort>>>>,
    }

    #[async_trait]
    impl Provider for EffortRecordingProvider {
        fn id(&self) -> ProviderId {
            "effort-mock".into()
        }
        fn display_name(&self) -> &str {
            "Effort Mock"
        }
        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id(),
                display_name: self.display_name().into(),
                status: ProviderStatus::Ready,
                version: Some("1.0.0".into()),
                executable: None,
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: true,
                    images: false,
                    slash_commands: false,
                    plan: false,
                    usage: false,
                },
                status_detail: None,
            }
        }
        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(vec![ModelInfo {
                id: "effort-model".into(),
                display_name: "Effort Model".into(),
                efforts: vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh],
                is_default: true,
            }])
        }
        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }
        async fn start(
            &self,
            _spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            sink.emit(
                None,
                TaskEvent::SessionStarted {
                    provider_session_id: "effort-sess-1".into(),
                    models: vec![],
                    modes: vec![],
                    current_model: Some("effort-model".into()),
                    current_mode: None,
                },
            );
            Ok(Box::new(EffortRecordingSession {
                id: "effort-sess-1".into(),
                recorded: Arc::clone(&self.recorded),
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

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let ws_dir = tmp.path().join("ws");
    std::fs::create_dir_all(&ws_dir).unwrap();
    let recorded = Arc::new(StdMutex::new(Vec::new()));

    let task_id = {
        let store = Store::open_in(&data_dir).await.unwrap();
        let core = BraidCore::with_git(store, None);
        core.register_provider(Arc::new(EffortRecordingProvider {
            recorded: Arc::clone(&recorded),
        }));
        let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
        let mut rx = core.subscribe();
        let task = core
            .task_create(create_task_input(
                &ws.id,
                "effort-mock",
                ApprovalPolicy::Ask,
                Vec::new(),
            ))
            .await
            .unwrap();
        assert_eq!(task.effort, None);

        core.task_set_effort(&task.id, Some(Effort::XHigh))
            .await
            .unwrap();
        let mut saw_xhigh = false;
        while let Ok(ev) = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await {
            if let Ok(CoreEvent::TaskUpdated(updated)) = ev
                && updated.id == task.id
                && updated.effort == Some(Effort::XHigh)
            {
                saw_xhigh = true;
                break;
            }
        }
        assert!(saw_xhigh, "TaskUpdated with effort=XHigh must be broadcast");
        assert_eq!(
            core.task_get(&task.id).await.unwrap().effort,
            Some(Effort::XHigh)
        );
        assert_eq!(*recorded.lock().unwrap(), vec![Some(Effort::XHigh)]);

        core.shutdown().await;
        task.id
    };

    // Reopen SQLite after simulated restart -> effort=XHigh persists.
    let store = Store::open_in(&data_dir).await.unwrap();
    let core = BraidCore::with_git(store, None);
    assert_eq!(
        core.task_get(&task_id).await.unwrap().effort,
        Some(Effort::XHigh)
    );

    // Clearing back to None also persists even without a live session.
    core.task_set_effort(&task_id, None).await.unwrap();
    assert_eq!(core.task_get(&task_id).await.unwrap().effort, None);
    core.shutdown().await;
}
