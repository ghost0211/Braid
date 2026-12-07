//! Integration tests for WP-45: provider_commands caching & hot backfill,
//! workspace_git_branches / workspace_git_checkout + active non-worktree conflict guard,
//! and worktree creation with explicit `base_branch`.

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
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, ModelInfo, ProviderCapabilities, ProviderId,
    ProviderInfo, ProviderStatus, ProviderUsage, SlashCommand, StopReason, TaskEvent, TaskStatus,
    TurnId,
};
use braid_store::Store;
use tokio::sync::{Notify, broadcast};
use tokio::time::timeout;

fn init_git_repo(root: &Path) {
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
    run(&["config", "core.autocrlf", "false"]);
    run(&["config", "commit.gpgsign", "false"]);

    fs::write(root.join("marker.txt"), "from default\n").unwrap();
    run(&["add", "-A"]);
    run(&["commit", "-m", "initial commit"]);
}

/// Provider that counts `list_commands` calls and can block a turn on a `Notify`
/// while optionally emitting `TaskEvent::CommandsAvailable` to verify hot cache backfill.
struct TestCommandProvider {
    list_calls: Arc<AtomicUsize>,
    turn_gate: Arc<Notify>,
    block_turns: bool,
    hot_commands: Vec<SlashCommand>,
}

struct TestCommandSession {
    id: String,
    sink: EventSink,
    turn_gate: Arc<Notify>,
    block_turns: bool,
    hot_commands: Vec<SlashCommand>,
}

#[async_trait]
impl Provider for TestCommandProvider {
    fn id(&self) -> ProviderId {
        "cmd-test".into()
    }
    fn display_name(&self) -> &str {
        "Command Test"
    }
    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            status: ProviderStatus::Ready,
            version: Some("1.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: false,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: true,
                plan: false,
                usage: false,
            },
            status_detail: None,
        }
    }
    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(Vec::new())
    }
    async fn list_commands(&self, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        self.list_calls.fetch_add(1, Ordering::SeqCst);
        let scope = if cwd.is_some() { "project" } else { "scratch" };
        Ok(vec![
            SlashCommand {
                name: "plan".into(),
                description: format!("plan ({scope})"),
                input_hint: None,
            },
            SlashCommand {
                name: "compact".into(),
                description: "compress context".into(),
                input_hint: None,
            },
        ])
    }
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        Ok(Box::new(TestCommandSession {
            id: format!("sess-{}", spec.task_id),
            sink,
            turn_gate: Arc::clone(&self.turn_gate),
            block_turns: self.block_turns,
            hot_commands: self.hot_commands.clone(),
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
impl ProviderSession for TestCommandSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let sink = self.sink.clone();
        let gate = Arc::clone(&self.turn_gate);
        let block_turns = self.block_turns;
        let hot_commands = self.hot_commands.clone();
        tokio::spawn(async move {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
            if !hot_commands.is_empty() {
                sink.emit(
                    None,
                    TaskEvent::CommandsAvailable {
                        commands: hot_commands,
                    },
                );
            }
            if block_turns {
                gate.notified().await;
            }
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
        self.turn_gate.notify_waiters();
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
        self.turn_gate.notify_waiters();
        Ok(())
    }
}

async fn wait_for_status(
    rx: &mut broadcast::Receiver<CoreEvent>,
    task_id: &str,
    target: TaskStatus,
) {
    timeout(Duration::from_secs(10), async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task)) if task.id == task_id && task.status == target => {
                    return;
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("broadcast closed waiting for {task_id} -> {target:?}");
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {task_id} -> {target:?}"));
}

fn make_task_input(
    workspace_id: &str,
    title: &str,
    use_worktree: bool,
    base_branch: Option<&str>,
) -> CreateTaskInput {
    CreateTaskInput {
        workspace_id: workspace_id.to_owned(),
        provider: "cmd-test".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        use_worktree,
        base_branch: base_branch.map(str::to_owned),
        title: Some(title.to_owned()),
        initial_prompt: vec![ContentBlock::Text {
            text: "hello".into(),
        }],
    }
}

#[tokio::test]
async fn provider_commands_caches_and_hot_backfills_on_commands_available() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_root = dir.path().join("worktrees");
    let repo_dir = dir.path().join("项目 命令缓存");
    init_git_repo(&repo_dir);

    let store = Store::open_in(&data_dir).await.unwrap();
    let git = Git::detect().await.expect("detect git");
    let core = BraidCore::with_worktree_root(store, Some(git), wt_root);

    let list_calls = Arc::new(AtomicUsize::new(0));
    let turn_gate = Arc::new(Notify::new());
    let hot_commands = vec![
        SlashCommand {
            name: "plan".into(),
            description: "hot updated plan".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "stitch::generate-design".into(),
            description: "generate design".into(),
            input_hint: Some("<prompt>".into()),
        },
    ];
    core.register_provider(Arc::new(TestCommandProvider {
        list_calls: Arc::clone(&list_calls),
        turn_gate,
        block_turns: false,
        hot_commands: hot_commands.clone(),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // Cold call for project workspace queries provider once.
    let first = core
        .provider_commands("cmd-test", Some(&ws.id))
        .await
        .unwrap();
    assert_eq!(list_calls.load(Ordering::SeqCst), 1);
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].description, "plan (project)");

    // Second call hits 10-min TTL cache without re-querying provider.
    let second = core
        .provider_commands("cmd-test", Some(&ws.id))
        .await
        .unwrap();
    assert_eq!(list_calls.load(Ordering::SeqCst), 1);
    assert_eq!(second, first);

    // Scratch call (workspace_id = None) uses a separate cache key.
    let scratch = core.provider_commands("cmd-test", None).await.unwrap();
    assert_eq!(list_calls.load(Ordering::SeqCst), 2);
    assert_eq!(scratch[0].description, "plan (scratch)");

    // Running a live task that emits CommandsAvailable must hot-backfill the workspace cache.
    let mut rx = core.subscribe();
    let task = core
        .task_create(make_task_input(&ws.id, "hot backfill", false, None))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;

    let cached_after_live = core
        .provider_commands("cmd-test", Some(&ws.id))
        .await
        .unwrap();
    assert_eq!(
        list_calls.load(Ordering::SeqCst),
        2,
        "hot backfill should satisfy provider_commands from cache"
    );
    assert_eq!(cached_after_live, hot_commands);
}

#[tokio::test]
async fn workspace_git_branches_checkout_and_active_non_worktree_conflict_guard() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_root = dir.path().join("worktrees");
    let repo_dir = dir.path().join("分支 切换 项目");
    init_git_repo(&repo_dir);

    let store = Store::open_in(&data_dir).await.unwrap();
    let git = Git::detect().await.expect("detect git");
    let core = BraidCore::with_worktree_root(store, Some(git), wt_root);

    let turn_gate = Arc::new(Notify::new());
    core.register_provider(Arc::new(TestCommandProvider {
        list_calls: Arc::new(AtomicUsize::new(0)),
        turn_gate: Arc::clone(&turn_gate),
        block_turns: true,
        hot_commands: Vec::new(),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let initial_list = core.workspace_git_branches(&ws.id).await.unwrap();
    let default_branch = initial_list.current.clone().expect("default branch");

    // Create and checkout a new branch while idle.
    let created = core
        .workspace_git_checkout(&ws.id, "feat/wp45-core", true)
        .await
        .unwrap();
    assert_eq!(created.current.as_deref(), Some("feat/wp45-core"));
    assert!(created.branches.contains(&default_branch));

    // Start an active non-worktree task; checkout must be rejected with CONFLICT.
    let mut rx = core.subscribe();
    let non_wt_task = core
        .task_create(make_task_input(&ws.id, "active non-wt", false, None))
        .await
        .unwrap();
    wait_for_status(&mut rx, &non_wt_task.id, TaskStatus::Running).await;

    let blocked = core
        .workspace_git_checkout(&ws.id, &default_branch, false)
        .await
        .expect_err("checkout must fail while non-worktree task is running");
    assert_eq!(
        blocked.code,
        BraidError::CONFLICT,
        "expected CONFLICT error, got {blocked:?}"
    );

    // Let the non-worktree task finish -> checkout succeeds again.
    turn_gate.notify_waiters();
    wait_for_status(&mut rx, &non_wt_task.id, TaskStatus::Idle).await;

    let switched = core
        .workspace_git_checkout(&ws.id, &default_branch, false)
        .await
        .expect("checkout after non-worktree task finishes");
    assert_eq!(switched.current.as_deref(), Some(default_branch.as_str()));

    // Start an active WORKTREE task -> main workspace checkout must STILL be allowed.
    let wt_task = core
        .task_create(make_task_input(&ws.id, "active wt", true, None))
        .await
        .unwrap();
    wait_for_status(&mut rx, &wt_task.id, TaskStatus::Running).await;

    let allowed = core
        .workspace_git_checkout(&ws.id, "feat/wp45-core", false)
        .await
        .expect("checkout should be allowed when only worktree tasks are active");
    assert_eq!(allowed.current.as_deref(), Some("feat/wp45-core"));

    turn_gate.notify_waiters();
    wait_for_status(&mut rx, &wt_task.id, TaskStatus::Idle).await;
}

#[tokio::test]
async fn task_create_with_base_branch_creates_worktree_from_specified_branch() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_root = dir.path().join("worktrees");
    let repo_dir = dir.path().join("基线 Worktree 项目");
    init_git_repo(&repo_dir);

    let store = Store::open_in(&data_dir).await.unwrap();
    let git = Git::detect().await.expect("detect git");
    let core = BraidCore::with_worktree_root(store, Some(git), wt_root);
    core.register_provider(Arc::new(TestCommandProvider {
        list_calls: Arc::new(AtomicUsize::new(0)),
        turn_gate: Arc::new(Notify::new()),
        block_turns: false,
        hot_commands: Vec::new(),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let default_branch = core
        .workspace_git_branches(&ws.id)
        .await
        .unwrap()
        .current
        .unwrap();

    // Create a divergent `develop` branch, then switch main workspace back to default_branch.
    core.workspace_git_checkout(&ws.id, "develop", true)
        .await
        .unwrap();
    fs::write(repo_dir.join("marker.txt"), "from develop\n").unwrap();
    let status = Command::new("git")
        .current_dir(&repo_dir)
        .args(["commit", "-am", "develop marker"])
        .status()
        .unwrap();
    assert!(status.success());

    core.workspace_git_checkout(&ws.id, &default_branch, false)
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo_dir.join("marker.txt")).unwrap(),
        "from default\n"
    );

    // Create worktree task explicitly based on `develop`.
    let mut rx = core.subscribe();
    let task = core
        .task_create(make_task_input(
            &ws.id,
            "based on develop",
            true,
            Some("develop"),
        ))
        .await
        .unwrap();
    wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;

    let wt_path = PathBuf::from(&task.cwd);
    assert_eq!(
        fs::read_to_string(wt_path.join("marker.txt")).unwrap(),
        "from develop\n"
    );
    // Main repo remains on default_branch untouched.
    assert_eq!(
        fs::read_to_string(repo_dir.join("marker.txt")).unwrap(),
        "from default\n"
    );

    // Nonexistent base_branch must fail cleanly.
    let bad = core
        .task_create(make_task_input(
            &ws.id,
            "bad base",
            true,
            Some("no-such-branch"),
        ))
        .await
        .expect_err("nonexistent base_branch should fail");
    assert_eq!(
        bad.code,
        BraidError::NOT_FOUND,
        "expected NOT_FOUND, got {bad:?}"
    );
}
