//! Integration tests for WP-35 `file_revert` safety checks, Git restore behavior, and Notice events.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::{BraidCore, CoreEvent};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, ModelInfo, NoticeLevel, ProviderCapabilities,
    ProviderId, ProviderInfo, ProviderUsage, TaskEvent, TaskStatus, TurnId,
};
use braid_provider_mock::MockProvider;
use braid_store::{Store, TaskRuntimePatch};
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
    fs::write(
        root.join("src/main.rs"),
        "fn main() {\n    println!(\"original\");\n}\n",
    )
    .expect("write main.rs");
    fs::write(root.join("src/legacy.rs"), "// legacy original\n").expect("write legacy.rs");
    fs::write(
        root.join("src/rename_me.rs"),
        "pub fn stable_symbol() -> u32 {\n    42\n}\n",
    )
    .expect("write rename_me.rs");
    run(&["add", "-A"]);
    run(&["commit", "-m", "initial commit"]);
}

async fn wait_for_status(
    rx: &mut broadcast::Receiver<CoreEvent>,
    task_id: &str,
    target: TaskStatus,
) -> braid_protocol::Task {
    timeout(Duration::from_secs(20), async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task)) if task.id == task_id && task.status == target => {
                    return task;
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
    .expect("timed out waiting for task status")
}

struct RevertFixtureProvider {
    inner: MockProvider,
    repo_root: PathBuf,
}

struct RevertFixtureSession {
    inner: Box<dyn ProviderSession>,
    repo_root: PathBuf,
}

#[async_trait]
impl Provider for RevertFixtureProvider {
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
        Ok(Box::new(RevertFixtureSession {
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
        Ok(Box::new(RevertFixtureSession {
            inner,
            repo_root: self.repo_root.clone(),
        }))
    }
}

#[async_trait]
impl ProviderSession for RevertFixtureSession {
    fn provider_session_id(&self) -> &str {
        self.inner.provider_session_id()
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        fs::write(
            self.repo_root.join("src/main.rs"),
            "fn main() {\n    println!(\"modified\");\n    println!(\"line 2\");\n}\n",
        )
        .expect("modify main.rs");
        fs::create_dir_all(self.repo_root.join("src/新增 目录")).expect("mkdir added");
        fs::write(
            self.repo_root.join("src/新增 目录/新文件.txt"),
            "brand new content\n",
        )
        .expect("write added file");
        let _ = fs::remove_file(self.repo_root.join("src/legacy.rs"));
        if self.repo_root.join("src/rename_me.rs").exists() {
            fs::rename(
                self.repo_root.join("src/rename_me.rs"),
                self.repo_root.join("src/renamed_target.rs"),
            )
            .expect("rename file");
        }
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

struct QuietSlowProvider;

struct QuietSlowSession {
    id: String,
    sink: EventSink,
}

#[async_trait]
impl Provider for QuietSlowProvider {
    fn id(&self) -> ProviderId {
        "slow".into()
    }
    fn display_name(&self) -> &str {
        "Slow Provider"
    }
    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: braid_protocol::ProviderStatus::Ready,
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
        Ok(Box::new(QuietSlowSession {
            id: "slow-session".into(),
            sink,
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
impl ProviderSession for QuietSlowSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        self.sink.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnStarted { turn_id, content },
        );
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
async fn file_revert_rejects_active_tasks_with_conflict() {
    let (dir, core) = setup_core().await;
    let repo_dir = dir.path().join("active-revert-repo");
    init_temp_git_repo(&repo_dir);

    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));
    core.register_provider(Arc::new(QuietSlowProvider));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .expect("add workspace");
    let mut rx = core.subscribe();

    // 1. Running task rejects file_revert with conflict.
    let running_task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "slow".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("运行中回滚校验".into()),
            initial_prompt: text_prompt("keep running"),
        })
        .await
        .expect("create running task");
    wait_for_status(&mut rx, &running_task.id, TaskStatus::Running).await;

    fs::write(repo_dir.join("src/main.rs"), "dirty while running\n").unwrap();
    let err = core
        .file_revert(&running_task.id, "src/main.rs")
        .await
        .expect_err("running task must reject file_revert");
    assert_eq!(err.code, BraidError::CONFLICT);
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/main.rs")).unwrap(),
        "dirty while running\n",
        "rejected revert must not touch the file"
    );

    // 2. Starting status also rejects file_revert with conflict.
    core.store()
        .tasks()
        .update_runtime(
            &running_task.id,
            TaskRuntimePatch {
                status: Some(TaskStatus::Starting),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let starting_err = core
        .file_revert(&running_task.id, "src/main.rs")
        .await
        .expect_err("starting task must reject file_revert");
    assert_eq!(starting_err.code, BraidError::CONFLICT);

    // 3. AwaitingApproval task rejects file_revert with conflict.
    let approval_task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id,
            provider: "mock".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("审批中回滚校验".into()),
            initial_prompt: text_prompt("/mock permission"),
        })
        .await
        .expect("create approval task");
    wait_for_status(&mut rx, &approval_task.id, TaskStatus::AwaitingApproval).await;

    let approval_err = core
        .file_revert(&approval_task.id, "src/main.rs")
        .await
        .expect_err("awaitingApproval task must reject file_revert");
    assert_eq!(approval_err.code, BraidError::CONFLICT);

    // Neither task received a revert Notice event.
    for task_id in [&running_task.id, &approval_task.id] {
        let events = core.task_events(task_id, 0, 1000).await.unwrap();
        assert!(
            !events
                .iter()
                .any(|env| matches!(&env.event, TaskEvent::Notice { message, .. } if message.contains("已回滚"))),
            "rejected revert must not emit Notice"
        );
    }

    core.shutdown().await;
}

#[tokio::test]
async fn file_revert_restores_modified_deleted_renamed_deletes_added_and_emits_notice() {
    let (dir, core) = setup_core().await;
    let repo_dir = dir.path().join("回滚 验证 repo");
    init_temp_git_repo(&repo_dir);

    core.register_provider(Arc::new(RevertFixtureProvider {
        inner: MockProvider::new().with_speed(1000.0),
        repo_root: repo_dir.clone(),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .expect("add workspace");
    let mut rx = core.subscribe();

    let task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id,
            provider: "mock".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("按文件回滚完整校验".into()),
            initial_prompt: text_prompt("/mock tool-heavy"),
        })
        .await
        .expect("create task");
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;

    let before_diffs = core.diff_task(&task.id).await.expect("diff_task before");
    assert_eq!(before_diffs.len(), 4);

    // Path traversal outside workspace is rejected with invalid_path.
    let escape_err = core
        .file_revert(&task.id, "../outside.txt")
        .await
        .expect_err("escape path must fail");
    assert_eq!(escape_err.code, BraidError::INVALID_PATH);

    // 1. Revert added file -> file is deleted from disk and Notice emitted.
    let added_rel = "src/新增 目录/新文件.txt";
    assert!(repo_dir.join(added_rel).exists());
    core.file_revert(&task.id, added_rel)
        .await
        .expect("revert added file");
    assert!(
        !repo_dir.join(added_rel).exists(),
        "reverting added file must delete it"
    );

    let after_added = core.diff_task(&task.id).await.unwrap();
    assert_eq!(after_added.len(), 3);
    assert!(!after_added.iter().any(|item| item.path == added_rel));

    // 2. Revert modified file -> original baseline content is restored and Notice emitted.
    core.file_revert(&task.id, "src/main.rs")
        .await
        .expect("revert modified file");
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/main.rs")).unwrap(),
        "fn main() {\n    println!(\"original\");\n}\n"
    );

    let after_modified = core.diff_task(&task.id).await.unwrap();
    assert_eq!(after_modified.len(), 2);
    assert!(!after_modified.iter().any(|item| item.path == "src/main.rs"));

    // 3. Revert deleted file -> file is recreated with original baseline content.
    assert!(!repo_dir.join("src/legacy.rs").exists());
    core.file_revert(&task.id, "src/legacy.rs")
        .await
        .expect("revert deleted file");
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/legacy.rs")).unwrap(),
        "// legacy original\n"
    );

    // 4. Revert renamed file -> new path removed and original path restored.
    assert!(repo_dir.join("src/renamed_target.rs").exists());
    assert!(!repo_dir.join("src/rename_me.rs").exists());
    core.file_revert(&task.id, "src/renamed_target.rs")
        .await
        .expect("revert renamed file");
    assert!(!repo_dir.join("src/renamed_target.rs").exists());
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/rename_me.rs")).unwrap(),
        "pub fn stable_symbol() -> u32 {\n    42\n}\n"
    );

    // Working tree matches baseline cleanly and diff_stats updated to 0.
    let final_diffs = core.diff_task(&task.id).await.unwrap();
    assert!(final_diffs.is_empty());
    let updated_task = core.task_get(&task.id).await.unwrap();
    assert_eq!(updated_task.diff_stats.files, 0);
    assert_eq!(updated_task.diff_stats.additions, 0);
    assert_eq!(updated_task.diff_stats.deletions, 0);

    // Session stream persisted Notice events for every reverted file with contiguous seq.
    let events = core.task_events(&task.id, 0, 2000).await.unwrap();
    for (idx, env) in events.iter().enumerate() {
        assert_eq!(env.seq, (idx as u64) + 1);
    }
    assert_eq!(updated_task.last_event_seq, events.len() as u64);

    let notices: Vec<&str> = events
        .iter()
        .filter_map(|env| match &env.event {
            TaskEvent::Notice {
                level: NoticeLevel::Info,
                message,
            } => Some(message.as_str()),
            _ => None,
        })
        .collect();
    assert!(
        notices.iter().any(|msg| msg.contains(added_rel)),
        "expected Notice for added file, got {notices:?}"
    );
    assert!(
        notices.iter().any(|msg| msg.contains("src/main.rs")),
        "expected Notice for modified file, got {notices:?}"
    );
    assert!(
        notices.iter().any(|msg| msg.contains("src/legacy.rs")),
        "expected Notice for deleted file, got {notices:?}"
    );
    assert!(
        notices
            .iter()
            .any(|msg| msg.contains("src/renamed_target.rs") && msg.contains("src/rename_me.rs")),
        "expected Notice for renamed file, got {notices:?}"
    );

    // Verify live broadcast stream also received Notice events.
    let mut broadcast_notices = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        if let CoreEvent::TaskEvent(env) = ev
            && env.task_id == task.id
            && let TaskEvent::Notice {
                level: NoticeLevel::Info,
                message,
            } = env.event
        {
            broadcast_notices.push(message);
        }
    }
    assert_eq!(
        broadcast_notices.len(),
        4,
        "expected 4 live broadcast Notice events, got {broadcast_notices:?}"
    );

    core.shutdown().await;
}
