//! End-to-end integration tests for WP-75: multi-agent side-by-side comparison,
//! fair baseline worktrees, atomic rollback, merge-first adoption safety, conflict protection,
//! discard, and deletion.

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
    AdoptComparisonInput, ApprovalPolicy, CompareCandidateInput, ComparisonStatus, ContentBlock,
    CreateComparisonInput, DiscardComparisonInput, MergeStrategy, ModelInfo, ProviderCapabilities,
    ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, StopReason, TaskEvent, TaskStatus,
    TurnId,
};
use braid_provider_mock::MockProvider;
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
    fs::write(root.join("src/shared.txt"), "line 1\nbase\nline 3\n").unwrap();
    fs::write(root.join("README.md"), "# Compare Test\n").unwrap();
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

fn list_braid_branches(root: &Path) -> Vec<String> {
    let raw = git_stdout(root, &["branch", "--list", "braid/*"]);
    raw.lines()
        .map(|line| line.trim().trim_start_matches('*').trim().to_owned())
        .filter(|line| !line.is_empty())
        .collect()
}

/// In-process provider whose sessions write a distinct file edit into `spec.cwd`.
struct ScriptedWriterProvider {
    id: String,
    name: String,
    target_rel: String,
    content: String,
    hang_on_prompt: Option<Arc<Notify>>,
    update_gate: Option<(Arc<Notify>, Arc<Notify>)>,
}

impl ScriptedWriterProvider {
    fn new(id: &str, name: &str, target_rel: &str, content: &str) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            target_rel: target_rel.into(),
            content: content.into(),
            hang_on_prompt: None,
            update_gate: None,
        }
    }
}

struct ScriptedWriterSession {
    id: String,
    cwd: PathBuf,
    target_rel: String,
    content: String,
    hang_on_prompt: Option<Arc<Notify>>,
    sink: EventSink,
}

#[async_trait]
impl Provider for ScriptedWriterProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.name
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id.clone(),
            display_name: self.name.clone(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: false,
                set_model: true,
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

    async fn update_cli(&self) -> Result<Option<String>> {
        if let Some((entered, release)) = &self.update_gate {
            entered.notify_one();
            release.notified().await;
        }
        Ok(Some("updated".into()))
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        Ok(Box::new(ScriptedWriterSession {
            id: format!("sess-{}", spec.task_id),
            cwd: spec.cwd,
            target_rel: self.target_rel.clone(),
            content: self.content.clone(),
            hang_on_prompt: self.hang_on_prompt.clone(),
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
impl ProviderSession for ScriptedWriterSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let target = self.cwd.join(&self.target_rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(target, &self.content).unwrap();

        let sink = self.sink.clone();
        let hang = self.hang_on_prompt.clone();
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
                TaskEvent::MessageDelta {
                    item_id: "msg-1".into(),
                    text: "已修改代码。".into(),
                },
            );
            if let Some(gate) = hang {
                gate.notified().await;
            }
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
                    duration_ms: 15,
                },
            );
        });
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if let Some(gate) = &self.hang_on_prompt {
            gate.notify_waiters();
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
        if let Some(gate) = &self.hang_on_prompt {
            gate.notify_waiters();
        }
        Ok(())
    }
}

async fn wait_for_status(
    core: &BraidCore,
    rx: &mut broadcast::Receiver<CoreEvent>,
    task_id: &str,
    expected: TaskStatus,
) {
    if core.task_get(task_id).await.unwrap().status == expected {
        return;
    }
    timeout(Duration::from_secs(10), async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task))
                    if task.id == task_id && task.status == expected =>
                {
                    break;
                }
                Ok(_) => continue,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if core.task_get(task_id).await.unwrap().status == expected {
                        break;
                    }
                }
                Err(err) => panic!("event stream closed unexpectedly: {err}"),
            }
        }
    })
    .await
    .expect("timed out waiting for task status");
}

async fn setup_core() -> (tempfile::TempDir, PathBuf, Arc<BraidCore>) {
    let temp = tempfile::tempdir().unwrap();
    let repo_dir = temp.path().join("项目 对比仓库");
    init_git_repo(&repo_dir);
    let data_dir = temp.path().join("data");
    let wt_root = temp.path().join("worktrees");
    let store = Store::open_in(&data_dir).await.unwrap();
    let git = Git::detect().await.expect("git must be installed");
    let core = Arc::new(BraidCore::with_worktree_root(store, Some(git), wt_root));
    (temp, repo_dir, core)
}

#[tokio::test]
async fn creates_two_candidate_worktree_comparison_from_same_baseline() {
    let (_temp, repo_dir, core) = setup_core().await;
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-a",
        "Agent A",
        "src/a.txt",
        "from agent A\n",
    )));
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-b",
        "Agent B",
        "src/b.txt",
        "from agent B\n",
    )));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let head_commit = git_stdout(&repo_dir, &["rev-parse", "HEAD"]);
    let head_branch = git_stdout(&repo_dir, &["branch", "--show-current"]);

    let mut rx = core.subscribe();
    let cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: Some("实现缓存策略".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "请实现线程安全缓存".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: Some("model-a".into()),
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "agent-b".into(),
                    model: Some("model-b".into()),
                    mode: None,
                    effort: None,
                    label: Some("方案 B".into()),
                },
            ],
        })
        .await
        .unwrap();

    assert_eq!(cmp.entries.len(), 2);
    assert_eq!(cmp.status, ComparisonStatus::Active);
    assert!(cmp.use_worktree);
    assert_eq!(cmp.base_branch.as_deref(), Some(head_branch.as_str()));
    assert_eq!(cmp.entries[0].label, "Agent A");
    assert_eq!(cmp.entries[1].label, "方案 B");

    for entry in &cmp.entries {
        wait_for_status(&core, &mut rx, &entry.task_id, TaskStatus::Idle).await;
    }

    let t0 = core.task_get(&cmp.entries[0].task_id).await.unwrap();
    let t1 = core.task_get(&cmp.entries[1].task_id).await.unwrap();
    let wt0 = t0.worktree.as_ref().expect("candidate 0 has worktree");
    let wt1 = t1.worktree.as_ref().expect("candidate 1 has worktree");

    assert_ne!(wt0.path, wt1.path);
    assert_ne!(wt0.branch, wt1.branch);
    assert_eq!(wt0.base_commit, head_commit);
    assert_eq!(wt1.base_commit, head_commit);
    assert_eq!(wt0.base_branch, head_branch);
    assert_eq!(wt1.base_branch, head_branch);

    // Edits stay isolated in each worktree and never pollute the main repo directory.
    assert!(Path::new(&wt0.path).join("src/a.txt").exists());
    assert!(!Path::new(&wt0.path).join("src/b.txt").exists());
    assert!(Path::new(&wt1.path).join("src/b.txt").exists());
    assert!(!Path::new(&wt1.path).join("src/a.txt").exists());
    assert!(!repo_dir.join("src/a.txt").exists());
    assert!(!repo_dir.join("src/b.txt").exists());

    assert_eq!(core.compare_list().await.unwrap().len(), 1);
    assert_eq!(core.compare_get(&cmp.id).await.unwrap().id, cmp.id);
    core.shutdown().await;
}

#[tokio::test]
async fn validates_creation_and_rolls_back_when_second_candidate_fails() {
    let (temp, repo_dir, core) = setup_core().await;
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-a",
        "Agent A",
        "src/a.txt",
        "A\n",
    )));
    core.register_provider(Arc::new(ScriptedWriterProvider {
        id: "mock".into(),
        name: "Mock Agent".into(),
        target_rel: "src/b.txt".into(),
        content: "B\n".into(),
        hang_on_prompt: None,
        update_gate: Some((Arc::clone(&entered), Arc::clone(&release))),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();

    // < 2 candidates rejected.
    let err = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text { text: "hi".into() }],
            candidates: vec![CompareCandidateInput {
                provider: "agent-a".into(),
                model: None,
                mode: None,
                effort: None,
                label: None,
            }],
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, BraidError::CONFLICT);

    // > 8 candidates rejected.
    let err = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text { text: "hi".into() }],
            candidates: (0..9)
                .map(|_| CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                })
                .collect(),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, BraidError::CONFLICT);
    assert!(err.message.contains("8"));

    // Non-Git workspace rejects use_worktree = true, accepts use_worktree = false.
    let plain_dir = temp.path().join("非 git 目录");
    fs::create_dir_all(&plain_dir).unwrap();
    let plain_ws = core
        .workspace_add(plain_dir.to_str().unwrap())
        .await
        .unwrap();
    let err = core
        .compare_create(CreateComparisonInput {
            workspace_id: plain_ws.id.clone(),
            title: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text { text: "hi".into() }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "mock".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
            ],
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, BraidError::CONFLICT);

    // Hold exclusive provider activity lock on 2nd candidate ("mock") via provider_update
    // so candidate #1 creates its task + real Git worktree and candidate #2 fails mid-way.
    let core_for_update = Arc::clone(&core);
    let update_handle = tokio::spawn(async move { core_for_update.provider_update("mock").await });
    timeout(Duration::from_secs(5), entered.notified())
        .await
        .expect("provider_update entered");

    let rollback_err = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: Some("应回滚的对比".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "测试原子回滚".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "mock".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
            ],
        })
        .await
        .unwrap_err();
    assert_eq!(rollback_err.code, BraidError::CONFLICT);

    release.notify_one();
    update_handle.await.unwrap().unwrap();

    // Candidate #1 task, comparison record, worktree directory, and braid/* branch must all be rolled back.
    assert!(core.task_list(None).await.unwrap().is_empty());
    assert!(core.compare_list().await.unwrap().is_empty());
    assert!(list_braid_branches(&repo_dir).is_empty());
    let wt_list = git_stdout(&repo_dir, &["worktree", "list", "--porcelain"]);
    assert_eq!(wt_list.matches("worktree ").count(), 1);

    // Pure-text comparison on non-Git workspace works cleanly with MockProvider.
    core.register_provider(Arc::new(MockProvider::new().with_speed(100.0)));
    let text_cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: plain_ws.id,
            title: Some("纯文本对比".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "比较两种架构思路".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "mock".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
            ],
        })
        .await
        .unwrap();
    assert!(!text_cmp.use_worktree);
    assert_eq!(text_cmp.base_branch, None);
    assert_eq!(text_cmp.entries.len(), 2);
    core.shutdown().await;
}

#[tokio::test]
async fn creates_six_candidates_from_same_baseline_and_supports_eight_candidate_cap() {
    let (_temp, repo_dir, core) = setup_core().await;
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-a",
        "Agent A",
        "src/six.txt",
        "six candidates\n",
    )));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let head_commit = git_stdout(&repo_dir, &["rev-parse", "HEAD"]);
    let head_branch = git_stdout(&repo_dir, &["branch", "--show-current"]);
    let mut rx = core.subscribe();

    let cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: Some("六候选并发对比".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "用同一基线并行验证六个模型".into(),
            }],
            candidates: (0..6)
                .map(|index| CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: Some(format!("model-{index}")),
                    mode: None,
                    effort: None,
                    label: None,
                })
                .collect(),
        })
        .await
        .unwrap();

    assert_eq!(cmp.entries.len(), 6);
    assert_eq!(cmp.status, ComparisonStatus::Active);
    assert_eq!(cmp.base_branch.as_deref(), Some(head_branch.as_str()));

    let mut worktree_paths = std::collections::HashSet::new();
    let mut worktree_branches = std::collections::HashSet::new();
    for (index, entry) in cmp.entries.iter().enumerate() {
        assert_eq!(entry.position, index as u32);
        assert!(entry.label.contains(&format!("model-{index}")));
        wait_for_status(&core, &mut rx, &entry.task_id, TaskStatus::Idle).await;
        let task = core.task_get(&entry.task_id).await.unwrap();
        let wt = task.worktree.as_ref().expect("candidate worktree exists");
        assert_eq!(wt.base_commit, head_commit);
        assert_eq!(wt.base_branch, head_branch);
        assert!(worktree_paths.insert(wt.path.clone()));
        assert!(worktree_branches.insert(wt.branch.clone()));
        assert!(Path::new(&wt.path).join("src/six.txt").exists());
    }
    assert_eq!(worktree_paths.len(), 6);
    assert_eq!(worktree_branches.len(), 6);

    // Exactly 8 candidates is still allowed; 9 is rejected before creating any task.
    let eight = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: Some("八候选上限对比".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "验证八个候选上限".into(),
            }],
            candidates: (0..8)
                .map(|index| CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: Some(format!("model-{index}")),
                    mode: None,
                    effort: None,
                    label: None,
                })
                .collect(),
        })
        .await
        .unwrap();
    assert_eq!(eight.entries.len(), 8);

    let err = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id,
            title: Some("超限对比".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "不应创建九个候选".into(),
            }],
            candidates: (0..9)
                .map(|index| CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: Some(format!("model-{index}")),
                    mode: None,
                    effort: None,
                    label: None,
                })
                .collect(),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, BraidError::CONFLICT);
    assert!(err.message.contains("8"));
    assert_eq!(core.compare_list().await.unwrap().len(), 2);

    core.shutdown().await;
}

#[tokio::test]
async fn rolls_back_all_created_candidates_when_mid_six_candidate_create_fails() {
    let (_temp, repo_dir, core) = setup_core().await;
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-a",
        "Agent A",
        "src/rollback.txt",
        "rollback\n",
    )));
    core.register_provider(Arc::new(ScriptedWriterProvider {
        id: "mock".into(),
        name: "Mock Agent".into(),
        target_rel: "src/mock.txt".into(),
        content: "mock\n".into(),
        hang_on_prompt: None,
        update_gate: Some((Arc::clone(&entered), Arc::clone(&release))),
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let core_for_update = Arc::clone(&core);
    let update_handle = tokio::spawn(async move { core_for_update.provider_update("mock").await });
    timeout(Duration::from_secs(5), entered.notified())
        .await
        .expect("provider_update entered");

    // Candidates 1-3 succeed and allocate worktrees; candidate 4 fails because the
    // provider activity lock is held exclusively; candidates 5-6 are never reached.
    let candidates: Vec<CompareCandidateInput> = (0..6)
        .map(|index| CompareCandidateInput {
            provider: if index == 3 { "mock" } else { "agent-a" }.into(),
            model: Some(format!("model-{index}")),
            mode: None,
            effort: None,
            label: None,
        })
        .collect();
    let err = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id,
            title: Some("六候选中途失败回滚".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "验证中途失败时全量回滚".into(),
            }],
            candidates,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, BraidError::CONFLICT);

    release.notify_one();
    update_handle.await.unwrap().unwrap();

    // All previously created tasks, worktrees, and branches must be rolled back.
    assert!(core.task_list(None).await.unwrap().is_empty());
    assert!(core.compare_list().await.unwrap().is_empty());
    assert!(list_braid_branches(&repo_dir).is_empty());
    let wt_list = git_stdout(&repo_dir, &["worktree", "list", "--porcelain"]);
    assert_eq!(wt_list.matches("worktree ").count(), 1);

    core.shutdown().await;
}

#[tokio::test]
async fn adopts_winner_merges_and_cleans_up_worktrees_and_losers() {
    let (_temp, repo_dir, core) = setup_core().await;
    let loser_gate = Arc::new(Notify::new());
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "winner-agent",
        "Winner Agent",
        "src/winner.txt",
        "winning implementation\n",
    )));
    core.register_provider(Arc::new(ScriptedWriterProvider {
        id: "loser-agent".into(),
        name: "Loser Agent".into(),
        target_rel: "src/loser.txt".into(),
        content: "discarded draft\n".into(),
        // Keep loser running while adopting winner to verify safe stop + Windows handle release.
        hang_on_prompt: Some(Arc::clone(&loser_gate)),
        update_gate: None,
    }));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let mut rx = core.subscribe();
    let cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id,
            title: Some("采纳胜出方案测试".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "实现新功能".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "winner-agent".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "loser-agent".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
            ],
        })
        .await
        .unwrap();

    let winner_id = cmp.entries[0].task_id.clone();
    let loser_id = cmp.entries[1].task_id.clone();

    wait_for_status(&core, &mut rx, &winner_id, TaskStatus::Idle).await;
    wait_for_status(&core, &mut rx, &loser_id, TaskStatus::Running).await;

    // Adopting a still-running candidate must be rejected with CONFLICT.
    let active_err = core
        .compare_adopt(AdoptComparisonInput {
            comparison_id: cmp.id.clone(),
            winner_task_id: loser_id.clone(),
            merge_strategy: Some(MergeStrategy::NoFf),
            cleanup_winner_worktree: true,
            discard_losers: true,
            archive_losers: true,
        })
        .await
        .unwrap_err();
    assert_eq!(active_err.code, BraidError::CONFLICT);

    let winner_before = core.task_get(&winner_id).await.unwrap();
    let loser_before = core.task_get(&loser_id).await.unwrap();
    let winner_wt = winner_before.worktree.clone().unwrap();
    let loser_wt = loser_before.worktree.clone().unwrap();

    let adopted = core
        .compare_adopt(AdoptComparisonInput {
            comparison_id: cmp.id.clone(),
            winner_task_id: winner_id.clone(),
            merge_strategy: Some(MergeStrategy::NoFf),
            cleanup_winner_worktree: true,
            discard_losers: true,
            archive_losers: true,
        })
        .await
        .unwrap();

    assert!(
        adopted.warnings.is_empty(),
        "warnings: {:?}",
        adopted.warnings
    );
    assert_eq!(adopted.comparison.status, ComparisonStatus::Adopted);
    assert_eq!(
        adopted.comparison.winner_task_id.as_deref(),
        Some(winner_id.as_str())
    );

    // Winner's changes are merged into the main repository; loser's are absent.
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/winner.txt")).unwrap(),
        "winning implementation\n"
    );
    assert!(!repo_dir.join("src/loser.txt").exists());

    // Both worktrees and branches were cleaned up; loser was archived.
    assert!(!Path::new(&winner_wt.path).exists());
    assert!(!Path::new(&loser_wt.path).exists());
    assert!(!branch_exists(&repo_dir, &winner_wt.branch));
    assert!(!branch_exists(&repo_dir, &loser_wt.branch));

    let winner_after = core.task_get(&winner_id).await.unwrap();
    let loser_after = core.task_get(&loser_id).await.unwrap();
    assert!(winner_after.worktree.is_none());
    assert!(!winner_after.archived);
    assert!(loser_after.worktree.is_none());
    assert!(loser_after.archived);

    core.shutdown().await;
}

#[tokio::test]
async fn merge_conflict_aborts_adopt_without_discarding_losers_or_changing_status() {
    let (_temp, repo_dir, core) = setup_core().await;
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-a",
        "Agent A",
        "src/shared.txt",
        "line 1\nagent A edit\nline 3\n",
    )));
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-b",
        "Agent B",
        "src/alt.txt",
        "agent B clean alternative\n",
    )));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let mut rx = core.subscribe();
    let cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id,
            title: Some("合并冲突保护测试".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "修改 shared.txt".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "agent-b".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
            ],
        })
        .await
        .unwrap();

    let winner_id = cmp.entries[0].task_id.clone();
    let loser_id = cmp.entries[1].task_id.clone();
    wait_for_status(&core, &mut rx, &winner_id, TaskStatus::Idle).await;
    wait_for_status(&core, &mut rx, &loser_id, TaskStatus::Idle).await;

    let winner_wt = core.task_get(&winner_id).await.unwrap().worktree.unwrap();
    let loser_wt = core.task_get(&loser_id).await.unwrap().worktree.unwrap();

    // Introduce a conflicting commit on the main branch touching the same line of src/shared.txt.
    fs::write(
        repo_dir.join("src/shared.txt"),
        "line 1\nmain branch conflicting edit\nline 3\n",
    )
    .unwrap();
    git_stdout(&repo_dir, &["add", "src/shared.txt"]);
    git_stdout(&repo_dir, &["commit", "-m", "main conflict commit"]);

    let err = core
        .compare_adopt(AdoptComparisonInput {
            comparison_id: cmp.id.clone(),
            winner_task_id: winner_id.clone(),
            merge_strategy: Some(MergeStrategy::NoFf),
            cleanup_winner_worktree: true,
            discard_losers: true,
            archive_losers: true,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, BraidError::CONFLICT);
    assert!(err.message.contains("src/shared.txt"));

    // Safety invariant: comparison stays Active, winner & loser worktrees/branches are untouched,
    // and neither task was archived.
    let cmp_after = core.compare_get(&cmp.id).await.unwrap();
    assert_eq!(cmp_after.status, ComparisonStatus::Active);
    assert_eq!(cmp_after.winner_task_id, None);

    assert!(Path::new(&winner_wt.path).exists());
    assert!(Path::new(&loser_wt.path).exists());
    assert!(branch_exists(&repo_dir, &winner_wt.branch));
    assert!(branch_exists(&repo_dir, &loser_wt.branch));

    let loser_after = core.task_get(&loser_id).await.unwrap();
    assert!(!loser_after.archived);
    assert!(loser_after.worktree.is_some());

    // Because loser was preserved intact, the user can still adopt Agent B cleanly!
    let fallback = core
        .compare_adopt(AdoptComparisonInput {
            comparison_id: cmp.id.clone(),
            winner_task_id: loser_id.clone(),
            merge_strategy: Some(MergeStrategy::Squash),
            cleanup_winner_worktree: true,
            discard_losers: true,
            archive_losers: true,
        })
        .await
        .unwrap();
    assert_eq!(fallback.comparison.status, ComparisonStatus::Adopted);
    assert_eq!(
        fallback.comparison.winner_task_id.as_deref(),
        Some(loser_id.as_str())
    );
    assert_eq!(
        fs::read_to_string(repo_dir.join("src/alt.txt")).unwrap(),
        "agent B clean alternative\n"
    );

    core.shutdown().await;
}

#[tokio::test]
async fn discard_all_and_delete_with_tasks_clean_everything() {
    let (_temp, repo_dir, core) = setup_core().await;
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-a",
        "Agent A",
        "src/d1.txt",
        "draft 1\n",
    )));
    core.register_provider(Arc::new(ScriptedWriterProvider::new(
        "agent-b",
        "Agent B",
        "src/d2.txt",
        "draft 2\n",
    )));

    let ws = core
        .workspace_add(repo_dir.to_str().unwrap())
        .await
        .unwrap();
    let mut rx = core.subscribe();
    let cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id,
            title: Some("丢弃与删除测试".into()),
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "试探性改动".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "agent-a".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
                CompareCandidateInput {
                    provider: "agent-b".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: None,
                },
            ],
        })
        .await
        .unwrap();

    for entry in &cmp.entries {
        wait_for_status(&core, &mut rx, &entry.task_id, TaskStatus::Idle).await;
    }

    let discarded = core
        .compare_discard(DiscardComparisonInput {
            comparison_id: cmp.id.clone(),
            archive_tasks: true,
        })
        .await
        .unwrap();
    assert!(discarded.warnings.is_empty());
    assert_eq!(discarded.comparison.status, ComparisonStatus::Discarded);
    assert!(list_braid_branches(&repo_dir).is_empty());
    for entry in &cmp.entries {
        let task = core.task_get(&entry.task_id).await.unwrap();
        assert!(task.worktree.is_none());
        assert!(task.archived);
    }

    core.compare_delete(&cmp.id, Some(true)).await.unwrap();
    assert!(core.compare_list().await.unwrap().is_empty());
    assert!(core.task_list(None).await.unwrap().is_empty());
    core.shutdown().await;
}
