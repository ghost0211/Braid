//! Integration tests for WP-31: worktree isolation, commit, merge, conflict safety, discard, and FR-PAR-02.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::{BraidCore, CoreEvent};
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, FileChangeKind, MergeStrategy, ModelInfo,
    NoticeLevel, PermissionKind, PermissionOption, ProviderCapabilities, ProviderId, ProviderInfo,
    ProviderStatus, ProviderUsage, StopReason, TaskEvent, TaskStatus, TurnId,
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

    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("src/说明 文档.txt"),
        "line 1\nbase line\nline 3\n",
    )
    .unwrap();
    fs::write(root.join("README.md"), "# Base\n").unwrap();
    run(&["add", "-A"]);
    run(&["commit", "-m", "initial commit"]);
}

fn git_stdout(root: &Path, args: &[&str]) -> String {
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
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn branch_exists(root: &Path, branch: &str) -> bool {
    Command::new("git")
        .current_dir(root)
        .args([
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .status()
        .expect("check branch")
        .success()
}

/// Provider whose sessions mutate files inside `spec.cwd` (verifying isolated worktree execution).
struct CwdWriterProvider;

struct CwdWriterSession {
    id: String,
    cwd: PathBuf,
    sink: EventSink,
}

#[async_trait]
impl Provider for CwdWriterProvider {
    fn id(&self) -> ProviderId {
        "cwd-writer".into()
    }
    fn display_name(&self) -> &str {
        "CWD Writer"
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
        Ok(Box::new(CwdWriterSession {
            id: format!("sess-{}", spec.task_id),
            cwd: spec.cwd,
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
impl ProviderSession for CwdWriterSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let prompt_text = content
            .iter()
            .find_map(|b| match b {
                ContentBlock::Text { text } => Some(text.clone()),
                _ => None,
            })
            .unwrap_or_default();

        // Format: "FILE:<rel>|CONTENT:<text>"
        if let Some(rest) = prompt_text.strip_prefix("FILE:")
            && let Some((rel, body)) = rest.split_once("|CONTENT:")
        {
            let target = self.cwd.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(target, body).unwrap();
        }

        let sink = self.sink.clone();
        tokio::spawn(async move {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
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

/// Provider whose turn stays in `AwaitingApproval` until released, for deterministic concurrency tests.
struct PausingProvider {
    release: Arc<Notify>,
}

struct PausingSession {
    id: String,
    sink: EventSink,
    release: Arc<Notify>,
}

#[async_trait]
impl Provider for PausingProvider {
    fn id(&self) -> ProviderId {
        "pausing".into()
    }
    fn display_name(&self) -> &str {
        "Pausing Provider"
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
        Ok(Box::new(PausingSession {
            id: format!("pause-{}", spec.task_id),
            sink,
            release: Arc::clone(&self.release),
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
impl ProviderSession for PausingSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let sink = self.sink.clone();
        let release = Arc::clone(&self.release);
        tokio::spawn(async move {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::PermissionRequested {
                    request_id: format!("req-{turn_id}"),
                    item_id: None,
                    title: "等待测试放行".into(),
                    detail: None,
                    options: vec![PermissionOption {
                        id: "allow".into(),
                        label: "Allow".into(),
                        kind: PermissionKind::AllowOnce,
                    }],
                },
            );
            release.notified().await;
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
        Ok(())
    }
    async fn set_model(&self, _model: &str) -> Result<()> {
        Ok(())
    }
    async fn set_mode(&self, _mode: &str) -> Result<()> {
        Ok(())
    }
    async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
        self.release.notify_waiters();
        Ok(())
    }
    async fn shutdown(&self) -> Result<()> {
        self.release.notify_waiters();
        Ok(())
    }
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
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("broadcast channel closed waiting for {task_id} -> {target:?}");
                }
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {task_id} -> {target:?}"))
}

#[tokio::test]
async fn three_parallel_worktree_tasks_isolate_diffs_merge_conflict_safely_and_discard_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("数据 目录");
    let wt_root = dir.path().join("worktree 隔离 根目录");
    let repo_dir = dir.path().join("中文 项目 repo");
    init_git_repo(&repo_dir);

    let store = Store::open_in(&data_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let core = BraidCore::with_worktree_root(store, Some(git), wt_root.clone());
    core.register_provider(Arc::new(CwdWriterProvider));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    assert!(ws.is_git);

    let mut rx = core.subscribe();

    // Launch 3 worktree tasks in parallel modifying the EXACT same Chinese+space file.
    let make_input = |title: &str, payload: &str| CreateTaskInput {
        workspace_id: ws.id.clone(),
        provider: "cwd-writer".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        use_worktree: true,
        base_branch: None,
        title: Some(title.into()),
        initial_prompt: vec![ContentBlock::Text {
            text: payload.into(),
        }],
    };

    let t1 = core
        .task_create(make_input(
            "修复 登录 1",
            "FILE:src/说明 文档.txt|CONTENT:line 1\nworktree 1 edit\nline 3\n",
        ))
        .await
        .unwrap();
    let t2 = core
        .task_create(make_input(
            "新增 功能 2",
            "FILE:src/feature_two.txt|CONTENT:feature two content\n",
        ))
        .await
        .unwrap();
    let t3 = core
        .task_create(make_input(
            "冲突 分支 3",
            "FILE:src/说明 文档.txt|CONTENT:line 1\nworktree 3 conflicting edit\nline 3\n",
        ))
        .await
        .unwrap();

    // Wait for all 3 tasks to finish their turns (some may already be Idle).
    for task in [&t1, &t2, &t3] {
        let current = core.task_get(&task.id).await.unwrap();
        if current.status != TaskStatus::Idle {
            wait_for_status(&mut rx, &task.id, TaskStatus::Idle).await;
        }
    }

    let wt1 = t1.worktree.as_ref().expect("t1 worktree");
    let wt2 = t2.worktree.as_ref().expect("t2 worktree");
    let wt3 = t3.worktree.as_ref().expect("t3 worktree");

    // Verify worktree paths are isolated under wt_root and branches start with braid/.
    // Canonicalize both sides so Windows 8.3 short temp paths (e.g. RUNNER~1 on CI) compare cleanly.
    let canonical_wt_root = fs::canonicalize(&wt_root).unwrap();
    for (task, wt) in [(&t1, wt1), (&t2, wt2), (&t3, wt3)] {
        assert!(wt.branch.starts_with("braid/"));
        assert_eq!(task.cwd, wt.path);
        assert_ne!(task.cwd, ws.path);
        assert!(
            fs::canonicalize(&wt.path)
                .unwrap()
                .starts_with(&canonical_wt_root),
            "expected worktree path {:?} inside {:?}",
            wt.path,
            canonical_wt_root
        );
        let status = core.git_status(&task.id).await.unwrap();
        assert!(status.is_worktree);
        assert_eq!(status.branch.as_deref(), Some(wt.branch.as_str()));
    }

    // Verify source repo is completely untouched while all 3 worktrees modified files.
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/说明 文档.txt")).unwrap(),
        "line 1\nbase line\nline 3\n"
    );
    assert!(!repo_dir.join("src/feature_two.txt").exists());

    // Verify each task's diff_task & diff_file ONLY sees its own changes (no cross-contamination).
    let diff1 = core.diff_task(&t1.id).await.unwrap();
    assert_eq!(diff1.len(), 1);
    assert_eq!(diff1[0].path, "src/说明 文档.txt");
    assert_eq!(diff1[0].change, FileChangeKind::Modified);
    let fd1 = core
        .diff_file(&t1.id, "src/说明 文档.txt", "task")
        .await
        .unwrap();
    assert_eq!(
        fd1.new_text.as_deref(),
        Some("line 1\nworktree 1 edit\nline 3\n")
    );

    let diff2 = core.diff_task(&t2.id).await.unwrap();
    assert_eq!(diff2.len(), 1);
    assert_eq!(diff2[0].path, "src/feature_two.txt");
    assert_eq!(diff2[0].change, FileChangeKind::Added);

    let diff3 = core.diff_task(&t3.id).await.unwrap();
    assert_eq!(diff3.len(), 1);
    assert_eq!(diff3[0].path, "src/说明 文档.txt");
    let fd3 = core
        .diff_file(&t3.id, "src/说明 文档.txt", "task")
        .await
        .unwrap();
    assert_eq!(
        fd3.new_text.as_deref(),
        Some("line 1\nworktree 3 conflicting edit\nline 3\n")
    );

    // 1) Explicit commit on task 1, then clean NoFf merge into source workspace.
    core.worktree_commit(&t1.id, "feat: 更新说明文档")
        .await
        .unwrap();
    core.worktree_merge(&t1.id, Some(MergeStrategy::NoFf))
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/说明 文档.txt")).unwrap(),
        "line 1\nworktree 1 edit\nline 3\n"
    );

    // 2) Task 2 has uncommitted edits -> Squash merge auto-commits and merges cleanly.
    core.worktree_merge(&t2.id, Some(MergeStrategy::Squash))
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/feature_two.txt")).unwrap(),
        "feature two content\n"
    );

    // 3) Task 3 conflicts on `src/说明 文档.txt` -> stops safely without corrupting source repo.
    let head_before_conflict = git_stdout(&repo_dir, &["rev-parse", "HEAD"]);
    let status_before_conflict = git_stdout(&repo_dir, &["status", "--porcelain"]);
    let conflict_err = core
        .worktree_merge(&t3.id, Some(MergeStrategy::NoFf))
        .await
        .expect_err("task 3 merge should fail with conflict");
    assert_eq!(conflict_err.code, BraidError::CONFLICT);
    assert!(
        conflict_err.message.contains("src/说明 文档.txt"),
        "expected conflicted filename in error: {}",
        conflict_err.message
    );
    assert_eq!(
        git_stdout(&repo_dir, &["rev-parse", "HEAD"]),
        head_before_conflict
    );
    assert_eq!(
        git_stdout(&repo_dir, &["status", "--porcelain"]),
        status_before_conflict
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/说明 文档.txt")).unwrap(),
        "line 1\nworktree 1 edit\nline 3\n"
    );

    // Verify a warning Notice was persisted on task 3.
    let t3_events = core.task_events(&t3.id, 0, 100).await.unwrap();
    assert!(t3_events.iter().any(|env| matches!(
        &env.event,
        TaskEvent::Notice {
            level: NoticeLevel::Warning,
            message,
        } if message.contains("src/说明 文档.txt")
    )));

    // 4) Discard task 3 with delete_branch=true -> directory, branch, and task.worktree all cleaned.
    core.worktree_discard(&t3.id, Some(true)).await.unwrap();
    assert!(!Path::new(&wt3.path).exists());
    assert!(!branch_exists(&repo_dir, &wt3.branch));
    let t3_after = core.task_get(&t3.id).await.unwrap();
    assert!(t3_after.worktree.is_none());
    assert_eq!(t3_after.cwd, ws.path);

    // 5) Discard task 2 with delete_branch=false -> directory removed, branch preserved.
    core.worktree_discard(&t2.id, Some(false)).await.unwrap();
    assert!(!Path::new(&wt2.path).exists());
    assert!(branch_exists(&repo_dir, &wt2.branch));

    // 6) Delete task 1 -> automatically cleans up its worktree directory and branch.
    core.task_delete(&t1.id).await.unwrap();
    assert!(!Path::new(&wt1.path).exists());
    assert!(!branch_exists(&repo_dir, &wt1.branch));

    core.shutdown().await;

    // 7) Verify discarded worktree state persists cleanly across Store reopen.
    let reopened = Store::open_in(&data_dir).await.unwrap();
    let persisted_t3 = reopened.tasks().get(&t3.id).await.unwrap().unwrap();
    assert!(persisted_t3.worktree.is_none());
    assert_eq!(persisted_t3.cwd, ws.path);
}

#[tokio::test]
async fn same_directory_concurrent_non_worktree_tasks_emit_notice_and_block_active_worktree_ops() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let wt_root = dir.path().join("wt-root");
    let repo_dir = dir.path().join("shared repo");
    init_git_repo(&repo_dir);

    let store = Store::open_in(&data_dir).await.unwrap();
    let git = Git::detect().await.unwrap();
    let core = BraidCore::with_worktree_root(store, Some(git), wt_root);
    let release = Arc::new(Notify::new());
    core.register_provider(Arc::new(PausingProvider {
        release: Arc::clone(&release),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let mut rx = core.subscribe();

    // Task A: non-worktree, stays active in AwaitingApproval.
    let task_a = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "pausing".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("并行任务 A".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "run A".into(),
            }],
        })
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_a.id, TaskStatus::AwaitingApproval).await;

    // Task B: second non-worktree task in the SAME directory -> must emit FR-PAR-02 Warning Notice.
    let task_b = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "pausing".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: Some("并行任务 B".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "run B".into(),
            }],
        })
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_b.id, TaskStatus::AwaitingApproval).await;

    let b_events = core.task_events(&task_b.id, 0, 100).await.unwrap();
    assert!(
        b_events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message,
            } if message.contains("并行任务 A") && message.contains("worktree")
        )),
        "expected FR-PAR-02 warning Notice on task B, got: {b_events:?}"
    );

    // Task C: worktree task in the same workspace -> no same-dir conflict notice,
    // and worktree_* operations are rejected while active.
    let task_c = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            provider: "pausing".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            title: Some("隔离任务 C".into()),
            initial_prompt: vec![ContentBlock::Text {
                text: "run C".into(),
            }],
        })
        .await
        .unwrap();
    wait_for_status(&mut rx, &task_c.id, TaskStatus::AwaitingApproval).await;

    let c_events = core.task_events(&task_c.id, 0, 100).await.unwrap();
    assert!(
        !c_events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                ..
            }
        )),
        "isolated worktree task must not receive same-directory conflict warning"
    );

    assert_eq!(
        core.worktree_commit(&task_c.id, "msg")
            .await
            .unwrap_err()
            .code,
        BraidError::CONFLICT
    );
    assert_eq!(
        core.worktree_merge(&task_c.id, None)
            .await
            .unwrap_err()
            .code,
        BraidError::CONFLICT
    );
    assert_eq!(
        core.worktree_discard(&task_c.id, Some(true))
            .await
            .unwrap_err()
            .code,
        BraidError::CONFLICT
    );

    // Release all tasks cleanly and clean up worktree on shutdown/delete.
    release.notify_waiters();
    for id in [&task_a.id, &task_b.id, &task_c.id] {
        let cur = core.task_get(id).await.unwrap();
        if cur.status != TaskStatus::Idle {
            wait_for_status(&mut rx, id, TaskStatus::Idle).await;
        }
    }
    core.task_delete(&task_c.id).await.unwrap();
    core.shutdown().await;
}
