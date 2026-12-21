//! Exercises handoff and fork through real task, event, SQLite, and Git entry points.

use std::fs;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use braid_core::BraidCore;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, Effort, HandoffPreview, HandoffTaskInput,
    HandoffWorktreeMode, ModelInfo, PlanEntry, PlanStatus, ProviderInfo, ProviderUsage, StopReason,
    Task, TaskEvent, TaskParent, TaskParentKind, TaskPatch, TaskStatus, ToolKind, ToolOutput,
    ToolStatus, TurnId,
};
use braid_provider_mock::MockProvider;
use braid_store::Store;

struct OfflineProvider {
    id: &'static str,
    native_fork: bool,
}

struct OfflineSession {
    spec: SessionSpec,
    id: String,
    sink: EventSink,
}

#[async_trait]
impl Provider for OfflineProvider {
    fn id(&self) -> String {
        self.id.into()
    }

    fn display_name(&self) -> &str {
        self.id
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().into(),
            ..MockProvider::new().probe().await
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(Vec::new())
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let id = format!("session-{}", spec.task_id);
        Ok(Box::new(OfflineSession { spec, id, sink }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        _id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.start(spec, sink).await
    }

    async fn fork_session(&self, _spec: &SessionSpec, id: &str) -> Result<Option<String>> {
        Ok(self.native_fork.then(|| format!("native-fork-{id}")))
    }
}

#[async_trait]
impl ProviderSession for OfflineSession {
    fn provider_session_id(&self) -> &str {
        &self.id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        if content == text("制定登录方案并修改示例文件") {
            fs::write(self.spec.cwd.join("现有文件.txt"), "updated by mock A\n").unwrap();
        } else if content == text("保持运行") {
            return Ok(());
        } else if content == text("多轮第 2 轮：补充测试与纠偏") {
            fs::write(
                self.spec.cwd.join("现有文件.txt"),
                "updated for multi-turn\n",
            )
            .unwrap();
            let sink = self.sink.clone();
            tokio::spawn(async move {
                let item_id = format!("reply-{turn_id}");
                let emit = |event| sink.emit(Some(turn_id.clone()), event);
                emit(TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                });
                emit(TaskEvent::TurnSteered {
                    text: "必须使用既有 tokens.css 变量，禁止新增依赖".into(),
                });
                emit(TaskEvent::ToolCallStarted {
                    item_id: format!("exec-test-{turn_id}"),
                    kind: ToolKind::Execute,
                    title: "Run cargo test".into(),
                    input: Some(serde_json::json!({ "command": "cargo test -p braid-core" })),
                    locations: vec![],
                    parent_item_id: None,
                });
                emit(TaskEvent::ToolCallUpdated {
                    item_id: format!("exec-test-{turn_id}"),
                    status: ToolStatus::Failed,
                    title: None,
                    output: Some(ToolOutput::Terminal {
                        output: "test handoff::check ... FAILED\n1 passed; 1 failed".into(),
                        exit_code: Some(101),
                    }),
                    locations: None,
                });
                emit(TaskEvent::PlanUpdated {
                    entries: vec![
                        PlanEntry {
                            content: "实现结构化交接提取".into(),
                            status: PlanStatus::Completed,
                            priority: None,
                        },
                        PlanEntry {
                            content: "修复剩余回归断言".into(),
                            status: PlanStatus::InProgress,
                            priority: None,
                        },
                    ],
                });
                emit(TaskEvent::Error {
                    message: "集成验证发现未通过用例".into(),
                    recoverable: true,
                    raw: None,
                });
                emit(TaskEvent::MessageDelta {
                    item_id: item_id.clone(),
                    text: "已修改文件并运行 cargo test，当前仍有 1 个断言待修复。".into(),
                });
                emit(TaskEvent::MessageDone { item_id });
                emit(TaskEvent::TurnCompleted {
                    turn_id: turn_id.clone(),
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 2,
                });
            });
            return Ok(());
        }
        let sink = self.sink.clone();
        tokio::spawn(async move {
            let item_id = format!("reply-{turn_id}");
            let emit = |event| sink.emit(Some(turn_id.clone()), event);
            emit(TaskEvent::TurnStarted {
                turn_id: turn_id.clone(),
                content,
            });
            emit(TaskEvent::PlanUpdated {
                entries: vec![PlanEntry {
                    content: "盘点登录流程".into(),
                    status: PlanStatus::Completed,
                    priority: None,
                }],
            });
            for text in ["已完成", "边界分析"] {
                emit(TaskEvent::MessageDelta {
                    item_id: item_id.clone(),
                    text: text.into(),
                });
            }
            emit(TaskEvent::MessageDone { item_id });
            emit(TaskEvent::TurnCompleted {
                turn_id: turn_id.clone(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 1,
            });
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

fn text(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text { text: text.into() }]
}

fn run_git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(root)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

async fn setup() -> (tempfile::TempDir, BraidCore, String) {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("中文 项目");
    fs::create_dir(&path).unwrap();
    run_git(&path, &["init", "-q"]);
    run_git(&path, &["config", "core.autocrlf", "false"]);
    run_git(&path, &["config", "user.name", "Braid Test"]);
    run_git(&path, &["config", "user.email", "test@braid.local"]);
    fs::write(path.join("现有文件.txt"), "base\n").unwrap();
    fs::write(path.join("deleted.txt"), "delete me\n").unwrap();
    fs::write(path.join(".gitignore"), "ignored.txt\n").unwrap();
    run_git(&path, &["add", "-A"]);
    run_git(
        &path,
        &["-c", "commit.gpgsign=false", "commit", "-qm", "initial"],
    );
    let core = BraidCore::with_worktree_root(
        Store::open_in(directory.path().join("data")).await.unwrap(),
        Some(Git::detect().await.unwrap()),
        directory.path().join("隔离 工作树"),
    );
    core.register_provider(Arc::new(OfflineProvider {
        id: "mock-a",
        native_fork: true,
    }));
    core.register_provider(Arc::new(OfflineProvider {
        id: "mock-b",
        native_fork: false,
    }));
    let workspace = core.workspace_add(path.to_str().unwrap()).await.unwrap();
    (directory, core, workspace.id)
}

async fn create_source(core: &BraidCore, workspace_id: &str, prompt: &str) -> Task {
    core.task_create(CreateTaskInput {
        workspace_id: workspace_id.into(),
        provider: "mock-a".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        use_worktree: !workspace_id.is_empty(),
        base_branch: None,
        title: Some("源任务".into()),
        initial_prompt: text(prompt),
    })
    .await
    .unwrap()
}

async fn wait_for_idle(core: &BraidCore, id: &str) -> Task {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let task = core.task_get(id).await.unwrap();
            if task.status == TaskStatus::Idle {
                break task;
            }
            assert_ne!(task.status, TaskStatus::Failed);
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap()
}

fn transfer(source: &Task, mode: HandoffWorktreeMode, prompt: &str) -> HandoffTaskInput {
    HandoffTaskInput {
        source_task_id: source.id.clone(),
        target_provider: "mock-b".into(),
        model: Some("mock-target-model".into()),
        mode: None,
        effort: Some(Effort::High),
        approval_policy: ApprovalPolicy::AutoEdit,
        worktree_mode: mode,
        title: Some("接手任务".into()),
        handoff_prompt: prompt.into(),
    }
}

#[tokio::test]
async fn handoff_preview_starts_target_with_edited_prompt_and_protects_shared_worktree() {
    let (_directory, core, workspace) = setup().await;
    let source = create_source(&core, &workspace, "制定登录方案并修改示例文件").await;
    wait_for_idle(&core, &source.id).await;
    let preview = core.task_handoff_preview(&source.id).await.unwrap();
    assert!(preview.has_worktree && preview.can_create_worktree);
    assert_eq!(preview.changed_files, ["现有文件.txt"]);
    for fragment in [
        "## 原任务目标",
        "制定登录方案并修改示例文件",
        "[x] 盘点登录流程",
        "已完成边界分析",
        "## 当前代码改动",
        "现有文件.txt（+1 / −1）",
        "```diff",
        "+updated by mock A",
        "## 补充说明",
    ] {
        assert!(
            preview.summary.contains(fragment),
            "{fragment:?} missing from {}",
            preview.summary
        );
    }
    let edited = format!("{}\n继续写回归测试。", preview.summary);
    let child = core
        .task_handoff(transfer(&source, HandoffWorktreeMode::Reuse, &edited))
        .await
        .unwrap();
    let child = wait_for_idle(&core, &child.id).await;
    let source_turn = core
        .store()
        .turns()
        .list_by_task(&source.id)
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(
        child.parent,
        Some(TaskParent {
            task_id: source.id.clone(),
            kind: TaskParentKind::Handoff,
            turn_id: Some(source_turn.id),
        })
    );
    assert_eq!(child.provider, "mock-b");
    assert_eq!(child.model.as_deref(), Some("mock-target-model"));
    assert_eq!(child.effort, Some(Effort::High));
    assert_eq!(child.approval_policy, ApprovalPolicy::AutoEdit);
    assert_eq!(child.cwd, source.cwd);
    assert_eq!(child.worktree, source.worktree);
    let history = core.task_events(&child.id, 0, 100).await.unwrap();
    assert!(history.iter().any(|entry| matches!(&entry.event, TaskEvent::TurnStarted { content, .. } if *content == text(&edited))));
    let history = core.task_events(&source.id, 0, 100).await.unwrap();
    assert!(history.iter().any(|entry| matches!(&entry.event, TaskEvent::Notice { message, .. } if message == "已转交给 mock-b：接手任务")));

    core.task_update(
        &child.id,
        TaskPatch {
            title: None,
            pinned: None,
            archived: Some(true),
            unread: None,
            approval_policy: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        core.worktree_discard(&source.id, None)
            .await
            .unwrap_err()
            .code,
        BraidError::CONFLICT
    );
    let cwd = Path::new(&source.cwd);
    core.task_delete(&source.id).await.unwrap();
    assert!(cwd.join("现有文件.txt").exists());
    assert_eq!(core.task_get(&child.id).await.unwrap().parent, child.parent);
    core.task_delete(&child.id).await.unwrap();
    assert!(!cwd.exists(), "the last reference owns physical cleanup");
}

#[tokio::test]
async fn independent_worktree_uses_source_head_and_copies_uncommitted_files() {
    let (_directory, core, workspace) = setup().await;
    let source = create_source(&core, &workspace, "准备交接").await;
    wait_for_idle(&core, &source.id).await;
    let cwd = Path::new(&source.cwd);
    fs::write(cwd.join("committed.txt"), "source commit\n").unwrap();
    run_git(cwd, &["add", "committed.txt"]);
    run_git(
        cwd,
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "source commit",
        ],
    );
    let head = run_git(cwd, &["rev-parse", "HEAD"]);
    fs::write(cwd.join("现有文件.txt"), "staged\n").unwrap();
    run_git(cwd, &["add", "-u"]);
    fs::write(cwd.join("现有文件.txt"), "working tree\n").unwrap();
    fs::remove_file(cwd.join("deleted.txt")).unwrap();
    fs::write(cwd.join("未跟踪 文件.txt"), "new\n").unwrap();
    fs::write(cwd.join("ignored.txt"), "ignored\n").unwrap();
    let status = run_git(cwd, &["status", "--porcelain"]);
    let child = core
        .task_handoff(transfer(&source, HandoffWorktreeMode::NewWorktree, "继续"))
        .await
        .unwrap();
    wait_for_idle(&core, &child.id).await;
    let child_cwd = Path::new(&child.cwd);
    assert_ne!(source.cwd, child.cwd);
    assert_eq!(child.worktree.as_ref().unwrap().base_commit, head);
    assert_eq!(run_git(cwd, &["status", "--porcelain"]), status);
    assert_eq!(
        fs::read_to_string(child_cwd.join("committed.txt"))
            .unwrap()
            .trim(),
        "source commit"
    );
    assert_eq!(
        fs::read_to_string(child_cwd.join("现有文件.txt"))
            .unwrap()
            .trim(),
        "working tree"
    );
    assert!(child_cwd.join("未跟踪 文件.txt").exists());
    assert!(!child_cwd.join("deleted.txt").exists());
    assert!(!child_cwd.join("ignored.txt").exists());
}

#[tokio::test]
async fn copy_failure_rolls_back_new_worktree_and_branch() {
    let (_directory, core, workspace) = setup().await;
    let source = create_source(&core, &workspace, "准备交接").await;
    wait_for_idle(&core, &source.id).await;
    let cwd = Path::new(&source.cwd);
    let replacement = cwd.join("deleted.txt");
    fs::remove_file(&replacement).unwrap();
    fs::create_dir(&replacement).unwrap();
    fs::write(replacement.join("nested.txt"), "cannot restore as a file\n").unwrap();
    let before = run_git(cwd, &["worktree", "list", "--porcelain"]);
    let branches = run_git(cwd, &["branch", "--list"]);
    let error = core
        .task_handoff(transfer(&source, HandoffWorktreeMode::NewWorktree, "继续"))
        .await
        .unwrap_err();
    assert!(error.message.contains("无法将当前改动复制到新 Worktree"));
    assert_eq!(core.task_list(None).await.unwrap().len(), 1);
    assert_eq!(run_git(cwd, &["worktree", "list", "--porcelain"]), before);
    assert_eq!(run_git(cwd, &["branch", "--list"]), branches);
    assert!(replacement.join("nested.txt").exists());
}

#[tokio::test]
async fn rejects_active_disabled_and_cross_host_handoffs_and_omits_git_for_scratch() {
    let (_directory, core, local_ws_id) = setup().await;
    let active = create_source(&core, "", "保持运行").await;
    let error = core
        .task_handoff(transfer(&active, HandoffWorktreeMode::Reuse, "继续"))
        .await
        .unwrap_err();
    assert_eq!(error.code, BraidError::CONFLICT);
    core.task_delete(&active.id).await.unwrap();

    let idle = create_source(&core, "", "准备交接").await;
    wait_for_idle(&core, &idle.id).await;
    let preview = core.task_handoff_preview(&idle.id).await.unwrap();
    assert!(!preview.summary.contains("## 当前代码改动"));
    assert!(preview.changed_files.is_empty());
    assert!(!preview.can_create_worktree && !preview.has_worktree);
    core.set_provider_enabled("mock-b", false);
    assert_eq!(
        core.task_handoff(transfer(&idle, HandoffWorktreeMode::Reuse, "继续"))
            .await
            .unwrap_err()
            .code,
        BraidError::CONFLICT
    );
    let mut remote = transfer(&idle, HandoffWorktreeMode::Reuse, "继续");
    remote.target_provider = "ssh:other-host:codex".into();
    assert_eq!(
        core.task_handoff(remote).await.unwrap_err().code,
        BraidError::NOT_FOUND
    );
    assert_eq!(core.task_list(None).await.unwrap().len(), 1);

    // Project-bound local workspaces still reject cross-host remote handoffs with CONFLICT.
    let local_idle = create_source(&core, &local_ws_id, "本地项目交接").await;
    wait_for_idle(&core, &local_idle.id).await;
    let mut cross_host = transfer(&local_idle, HandoffWorktreeMode::Reuse, "继续");
    cross_host.target_provider = "ssh:other-host:codex".into();
    assert_eq!(
        core.task_handoff(cross_host).await.unwrap_err().code,
        BraidError::CONFLICT
    );
}

#[tokio::test]
async fn non_agy_fork_is_native_only_at_completed_tip_and_persists_original_turn() {
    let (_directory, core, _) = setup().await;
    let source = create_source(&core, "", "第一轮").await;
    wait_for_idle(&core, &source.id).await;
    core.task_prompt(&source.id, text("第二轮")).await.unwrap();
    let source = wait_for_idle(&core, &source.id).await;
    let completions = core
        .task_events(&source.id, 0, 100)
        .await
        .unwrap()
        .into_iter()
        .filter(|entry| matches!(entry.event, TaskEvent::TurnCompleted { .. }))
        .collect::<Vec<_>>();
    assert_eq!(completions.len(), 2);
    for (index, event) in completions.iter().enumerate() {
        let fork = core.task_fork(&source.id, Some(event.seq)).await.unwrap();
        assert_eq!(
            fork.parent,
            Some(TaskParent {
                task_id: source.id.clone(),
                kind: TaskParentKind::Fork,
                turn_id: event.turn_id.clone(),
            })
        );
        assert_eq!(core.task_get(&fork.id).await.unwrap().parent, fork.parent);
        assert_eq!(
            fork.provider_session_id,
            (index == 1).then(|| format!(
                "native-fork-{}",
                source.provider_session_id.as_ref().unwrap()
            ))
        );
    }
}

#[tokio::test]
async fn diff_above_byte_budget_retains_file_list() {
    let (_directory, core, workspace) = setup().await;
    let source = create_source(&core, &workspace, "准备交接").await;
    wait_for_idle(&core, &source.id).await;
    fs::write(
        Path::new(&source.cwd).join("big.txt"),
        format!("{}\n", "大".repeat(5_000)),
    )
    .unwrap();
    let preview = core.task_handoff_preview(&source.id).await.unwrap();
    assert_eq!(preview.changed_files, ["big.txt"]);
    assert!(
        preview
            .summary
            .contains("请在任务目录中按需查看完整 diff。")
    );
    assert!(!preview.summary.contains("```diff"));
}

#[tokio::test]
async fn structured_handoff_sections_extract_multi_turn_constraints_tests_issues_and_tools() {
    let (_directory, core, workspace) = setup().await;
    let source = create_source(
        &core,
        &workspace,
        "第 1 轮原始目标：实现跨 Agent 上下文交接",
    )
    .await;
    wait_for_idle(&core, &source.id).await;

    core.task_prompt(&source.id, text("多轮第 2 轮：补充测试与纠偏"))
        .await
        .unwrap();
    // Turn 2 intentionally emits a recoverable `TaskEvent::Error` before `TurnCompleted`,
    // so wait for the turn to settle back to `Idle` without treating transient `Failed` as fatal.
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let task = core.task_get(&source.id).await.unwrap();
            let turns = core.store().turns().list_by_task(&source.id).await.unwrap();
            if task.status == TaskStatus::Idle && turns.len() >= 2 && turns[1].ended_at.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    for turn in 3..=6 {
        core.task_prompt(&source.id, text(&format!("第 {turn} 轮继续完善交接细节")))
            .await
            .unwrap();
        wait_for_idle(&core, &source.id).await;
    }

    let preview = core.task_handoff_preview(&source.id).await.unwrap();
    let sections = preview
        .sections
        .as_ref()
        .expect("structured handoff sections should be populated");

    assert_eq!(
        sections.goal.as_deref(),
        Some("第 1 轮原始目标：实现跨 Agent 上下文交接")
    );
    // Turns 2..=6 (5 follow-ups) + 1 TurnSteered directive = 6 constraints in order.
    assert_eq!(sections.user_constraints.len(), 6);
    assert_eq!(sections.user_constraints[0], "多轮第 2 轮：补充测试与纠偏");
    assert_eq!(
        sections.user_constraints[1],
        "必须使用既有 tokens.css 变量，禁止新增依赖"
    );
    assert_eq!(sections.user_constraints[5], "第 6 轮继续完善交接细节");

    // Recent turns capped to the latest 5 (turns 2..=6).
    assert_eq!(sections.recent_turns.len(), 5);
    assert!(sections.recent_turns[0].contains("第 2 轮"));
    assert!(sections.recent_turns[0].contains("必须使用既有 tokens.css 变量，禁止新增依赖"));
    assert!(sections.recent_turns[4].contains("第 6 轮"));

    let test_result = sections
        .latest_test_result
        .as_deref()
        .expect("latest_test_result should capture cargo test");
    assert!(test_result.contains("cargo test -p braid-core"));
    assert!(test_result.contains("失败（exit 101）"));
    assert!(test_result.contains("1 passed; 1 failed"));

    assert!(
        sections
            .open_issues
            .iter()
            .any(|issue| issue.contains("集成验证发现未通过用例"))
    );
    assert!(
        sections
            .open_issues
            .iter()
            .any(|issue| issue.contains("失败工具") && issue.contains("cargo test"))
    );

    let tool_history = sections
        .tool_history
        .as_deref()
        .expect("tool_history should record executed tools");
    assert!(tool_history.contains("execute"));
    assert!(tool_history.contains("cargo test -p braid-core"));

    let diff = sections
        .diff
        .as_deref()
        .expect("diff section should contain modified file");
    assert!(diff.contains("现有文件.txt"));
    assert!(diff.contains("+updated for multi-turn"));

    // Backward compatibility: summary retains all expected markers and legacy JSON without `sections` still deserializes.
    assert!(preview.summary.contains("## 原任务目标"));
    assert!(preview.summary.contains("## 当前代码改动"));
    assert!(preview.summary.contains("## 补充说明"));

    let legacy_json = serde_json::json!({
        "title": "旧版转交",
        "summary": "## 原任务目标\n\n旧版内容",
        "changedFiles": [],
        "hasWorktree": false,
        "canCreateWorktree": false
    });
    let legacy: HandoffPreview = serde_json::from_value(legacy_json).unwrap();
    assert!(legacy.sections.is_none());
}

#[cfg(windows)]
#[tokio::test]
async fn deletion_protects_a_reference_saved_with_the_windows_short_path() {
    let (_directory, core, workspace) = setup().await;
    let source = create_source(&core, &workspace, "准备交接").await;
    wait_for_idle(&core, &source.id).await;
    let worktree = source.worktree.as_ref().unwrap();
    let output = Command::new("cmd")
        .raw_arg(format!(
            r#"/D /U /C for %I in ("{}") do @echo %~sI"#,
            worktree.path
        ))
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let units = output
        .stdout
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect::<Vec<_>>();
    let short = String::from_utf16(&units).unwrap().trim().to_owned();
    assert!(!short.is_empty());
    let mut alias = source.clone();
    alias.id = "existing-short-path-reference".into();
    alias.last_event_seq = 0;
    alias.cwd.clone_from(&short);
    alias.worktree.as_mut().unwrap().path = short;
    core.store().tasks().insert(&alias).await.unwrap();
    core.task_delete(&source.id).await.unwrap();
    assert!(Path::new(&worktree.path).exists());
    core.task_delete(&alias.id).await.unwrap();
    assert!(!Path::new(&worktree.path).exists());
}
