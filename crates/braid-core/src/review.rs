//! Cross-agent detached independent code review orchestration (contract v1.37).
//!
//! Launches a read-only review task linked to a source task via [`TaskParent`],
//! reusing the source task's working directory and worktree without interrupting
//! or mutating the source task's event history.

use std::fmt::Write as _;
use std::sync::Arc;

use braid_protocol::{
    ApprovalPolicy, ContentBlock, DiffStats, FileDiffSummary, IndependentReviewScope, NoticeLevel,
    ProviderId, ProviderStatus, StartIndependentReviewInput, Task, TaskEvent, TaskParent,
    TaskParentKind, TaskStatus, Workspace,
};
use braid_store::Store;
use tracing::debug;
use ulid::Ulid;

use crate::diff::DiffService;
use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::registry::ProviderRegistry;
use crate::scheduler::{AcquireOutcome, QueuedTask, TaskScheduler};
use crate::session::SessionManager;
use crate::support::{map_store_error, now_ms};
use crate::workspace::is_scratch_workspace_id;

/// Prefix applied to independent review task titles.
pub const REVIEW_TITLE_PREFIX: &str = "审阅 · ";

const MAX_LISTED_FILES: usize = 40;

/// Context dependencies needed to orchestrate an independent code review task.
pub(crate) struct ReviewContext<'a> {
    pub store: &'a Store,
    pub registry: &'a Arc<ProviderRegistry>,
    pub event_bus: &'a Arc<EventBus>,
    pub sessions: &'a Arc<SessionManager>,
    pub diffs: &'a Arc<DiffService>,
    pub scheduler: &'a Arc<TaskScheduler>,
}

/// Validates inputs, resolves a same-host ready reviewer provider, creates a linked
/// detached review task reusing `source.cwd` / `source.worktree`, and schedules its
/// initial structured review turn without touching the source task's event stream.
pub(crate) async fn start_independent_review(
    ctx: ReviewContext<'_>,
    input: StartIndependentReviewInput,
) -> Result<Task> {
    ctx.event_bus.flush().await;

    let source = ctx
        .store
        .tasks()
        .get(&input.source_task_id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("源任务 '{}' 不存在。", input.source_task_id),
            )
        })?;

    if source.archived {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "已归档任务无法发起独立审阅，请先取消归档。",
        ));
    }

    if is_scratch_workspace_id(&source.workspace_id) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "自由聊天没有关联项目目录，无法发起独立代码审阅。",
        ));
    }

    let workspace = ctx
        .store
        .workspaces()
        .get(&source.workspace_id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, "源任务所属工作区不存在。"))?;

    let has_git = workspace.is_git || source.worktree.is_some();
    if input.scope == IndependentReviewScope::BaseBranch && !has_git {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "当前工作区不是 Git 仓库，无法按基线分支对比审阅，请改用「当前未提交改动」。",
        ));
    }

    let changed_files = match ctx.diffs.diff_task(&source.id).await {
        Ok(list) => list,
        Err(err) => {
            debug!(
                task_id = %source.id,
                error = %err,
                "Could not collect task diff summary before starting independent review"
            );
            Vec::new()
        }
    };

    if !has_git
        && changed_files.is_empty()
        && source.diff_stats.files == 0
        && !has_recorded_file_changes(ctx.store, &source).await?
    {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "当前任务不在 Git 仓库中且暂无可审阅的文件改动。",
        ));
    }

    let source_host = workspace
        .ssh_host_id
        .as_deref()
        .or_else(|| crate::ssh::provider_host(&source.provider));
    let reviewer_provider =
        resolve_reviewer_provider(ctx.registry, &source, source_host, &input.reviewer_provider)
            .await?;

    let _activity = ctx.registry.try_activity(&reviewer_provider)?;

    let latest_turn_id = ctx
        .store
        .turns()
        .list_by_task(&source.id)
        .await
        .map_err(map_store_error)?
        .pop()
        .map(|turn| turn.id);

    let current_branch = if has_git {
        ctx.diffs
            .git_status(&source.id)
            .await
            .ok()
            .and_then(|status| status.branch)
    } else {
        None
    };

    let effective_base_branch = match input.scope {
        IndependentReviewScope::Uncommitted => None,
        IndependentReviewScope::BaseBranch => Some(
            input
                .base_branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| source.worktree.as_ref().map(|wt| wt.base_branch.clone()))
                .unwrap_or_else(|| "main".to_owned()),
        ),
    };

    let focus_note = input
        .focus_note
        .as_deref()
        .map(str::trim)
        .filter(|note| !note.is_empty());

    let prompt_text = build_review_prompt(
        &source,
        &workspace,
        &reviewer_provider,
        input.scope,
        current_branch.as_deref(),
        effective_base_branch.as_deref(),
        &changed_files,
        focus_note,
    );

    let model = input
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(ToOwned::to_owned);

    let now = now_ms();
    let task_id = Ulid::generate().to_string();
    let task = Task {
        id: task_id,
        workspace_id: source.workspace_id.clone(),
        title: review_title(&source.title),
        provider: reviewer_provider,
        model,
        mode: None,
        effort: input.effort,
        approval_policy: ApprovalPolicy::Ask,
        status: TaskStatus::Starting,
        unread: false,
        cwd: source.cwd.clone(),
        worktree: source.worktree.clone(),
        provider_session_id: None,
        diff_stats: DiffStats {
            files: 0,
            additions: 0,
            deletions: 0,
        },
        pinned: false,
        archived: false,
        created_at: now,
        updated_at: now,
        last_event_seq: 0,
        parent: Some(TaskParent {
            task_id: source.id.clone(),
            kind: TaskParentKind::Handoff,
            turn_id: latest_turn_id,
        }),
    };

    ctx.store
        .tasks()
        .insert(&task)
        .await
        .map_err(map_store_error)?;
    ctx.event_bus
        .init_task_meta(&task.id, true, false, Some(task.provider.clone()));
    ctx.event_bus.broadcast_task_updated(task.clone());

    let queued = QueuedTask {
        task_id: task.id.clone(),
        provider_id: task.provider.clone(),
        turn_id: None,
        content: vec![ContentBlock::Text { text: prompt_text }],
        is_new_task: true,
    };

    match ctx.scheduler.try_acquire_or_enqueue(queued.clone()).await {
        Ok(AcquireOutcome::Acquired) => {
            ctx.sessions.spawn_queued_task(queued);
        }
        Ok(AcquireOutcome::Queued { ahead }) => {
            ctx.event_bus
                .publish_immediate(
                    task.id.clone(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: TaskScheduler::queue_notice_message(ahead),
                    },
                )
                .await?;
        }
        Err(err) => {
            let _ = ctx
                .event_bus
                .publish_immediate(
                    task.id.clone(),
                    None,
                    TaskEvent::Error {
                        message: err.message.clone(),
                        recoverable: true,
                        raw: None,
                    },
                )
                .await;
            return Err(err);
        }
    }

    ctx.sessions.get_task(&task.id).await
}

fn review_title(source_title: &str) -> String {
    let trimmed = source_title.trim();
    if trimmed.starts_with(REVIEW_TITLE_PREFIX) {
        trimmed.to_owned()
    } else {
        format!("{REVIEW_TITLE_PREFIX}{trimmed}")
    }
}

fn is_codex_provider(provider_id: &str) -> bool {
    provider_id == "codex" || provider_id.ends_with(":codex")
}

async fn has_recorded_file_changes(store: &Store, source: &Task) -> Result<bool> {
    let mut cursor = 0;
    while cursor < source.last_event_seq {
        let page = store
            .events()
            .after(&source.id, cursor, 500)
            .await
            .map_err(map_store_error)?;
        let Some(last) = page.last() else {
            break;
        };
        cursor = last.seq;
        if page
            .into_iter()
            .any(|env| matches!(env.event, TaskEvent::FileChanged { .. }))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn resolve_reviewer_provider(
    registry: &ProviderRegistry,
    source: &Task,
    source_host: Option<&str>,
    requested: &Option<ProviderId>,
) -> Result<ProviderId> {
    if let Some(explicit) = requested
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        crate::ssh::ensure_provider_target(explicit, source_host)?;
        registry.ensure_enabled(explicit)?;
        registry.get(explicit)?;
        let info = registry.cached_or_probe(explicit).await?;
        if info.status != ProviderStatus::Ready {
            let detail = info
                .status_detail
                .as_deref()
                .filter(|d| !d.trim().is_empty())
                .map(|d| format!("（{d}）"))
                .unwrap_or_default();
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("审阅 Agent「{}」当前不可用{detail}。", info.display_name),
            ));
        }
        return Ok(explicit.to_owned());
    }

    let preferred_codex = match source_host {
        Some(host) => format!("ssh:{host}:codex"),
        None => "codex".to_owned(),
    };
    if registry.is_enabled(&preferred_codex)
        && registry.get(&preferred_codex).is_ok()
        && let Ok(info) = registry.cached_or_probe(&preferred_codex).await
        && info.status == ProviderStatus::Ready
    {
        return Ok(preferred_codex);
    }

    let mut candidates: Vec<ProviderId> = Vec::new();
    for info in registry.list().await {
        if info.status != ProviderStatus::Ready {
            continue;
        }
        if !registry.is_enabled(&info.id) {
            continue;
        }
        if crate::ssh::ensure_provider_target(&info.id, source_host).is_err() {
            continue;
        }
        candidates.push(info.id);
    }

    candidates.sort_by_key(|id| {
        let is_mock = id == "mock";
        let same_as_source = id == &source.provider;
        (is_mock, same_as_source, id.clone())
    });

    candidates.into_iter().next().ok_or_else(|| {
        BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            "未找到与源任务位于同一主机且已就绪的审阅 Agent，请先安装并登录 Codex 或启用其他可用 Agent。",
        )
    })
}

#[allow(clippy::too_many_arguments)]
fn build_review_prompt(
    source: &Task,
    workspace: &Workspace,
    reviewer_provider: &str,
    scope: IndependentReviewScope,
    current_branch: Option<&str>,
    base_branch: Option<&str>,
    changed_files: &[FileDiffSummary],
    focus_note: Option<&str>,
) -> String {
    let mut body = String::new();
    let _ = writeln!(
        body,
        "请作为独立代码审阅者对当前工作区代码改动执行只读代码审阅（严禁修改、格式化或提交任何文件）。"
    );
    let _ = writeln!(body);
    let _ = writeln!(body, "## 审阅上下文");
    let _ = writeln!(
        body,
        "- 源任务：{}（Agent：{}）",
        source.title, source.provider
    );
    let _ = writeln!(body, "- 工作区：{}", workspace.name);
    if let Some(branch) = current_branch.filter(|b| !b.trim().is_empty()) {
        let _ = writeln!(body, "- 当前分支：{branch}");
    }
    match scope {
        IndependentReviewScope::Uncommitted => {
            let _ = writeln!(
                body,
                "- 审阅范围：当前工作树未提交改动（含已暂存、未暂存与未跟踪的新增文件）。"
            );
        }
        IndependentReviewScope::BaseBranch => {
            let base = base_branch.unwrap_or("main");
            let _ = writeln!(
                body,
                "- 审阅范围：对比基线分支 `{base}` 的完整代码改动（例如 `git diff {base}...HEAD` 及工作树未提交改动）。"
            );
        }
    }

    if !changed_files.is_empty() {
        let _ = writeln!(body);
        let _ = writeln!(body, "## 当前涉及文件（共 {} 个）", changed_files.len());
        for file in changed_files.iter().take(MAX_LISTED_FILES) {
            let safe_path = file.path.replace(['\r', '\n'], " ");
            if file.binary {
                let _ = writeln!(body, "- `{safe_path}`（二进制）");
            } else {
                let _ = writeln!(
                    body,
                    "- `{safe_path}`（+{} / -{}）",
                    file.additions, file.deletions
                );
            }
        }
        if changed_files.len() > MAX_LISTED_FILES {
            let _ = writeln!(
                body,
                "- 另有 {} 个改动文件，请在工作目录中按需检查。",
                changed_files.len() - MAX_LISTED_FILES
            );
        }
    }

    if let Some(note) = focus_note {
        let _ = writeln!(body);
        let _ = writeln!(body, "## 重点关注说明");
        let _ = writeln!(body, "{note}");
    }

    let _ = writeln!(body);
    let _ = writeln!(body, "## 输出格式要求");
    let _ = writeln!(
        body,
        "请逐条列出发现的问题，每条严格采用编号列表格式并包含严重级别、文件路径与行号、问题描述及具体修复建议："
    );
    let _ = writeln!(
        body,
        "1. [严重|重要|建议] `path/to/file:line` 问题描述 — 修复建议"
    );
    let _ = writeln!(
        body,
        "如未发现明显问题，请给出简短的审阅结论与潜在回归验证建议。"
    );

    if is_codex_provider(reviewer_provider) {
        format!("/review {body}")
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process::Command;
    use std::sync::Arc;
    use std::time::Duration;

    use async_trait::async_trait;
    use braid_git::Git;
    use braid_protocol::{
        ApprovalPolicy, ContentBlock, CreateTaskInput, Effort, IndependentReviewScope, ModelInfo,
        ProviderCapabilities, ProviderInfo, ProviderStatus, ProviderUsage,
        StartIndependentReviewInput, StopReason, TaskEvent, TaskParent, TaskParentKind, TaskPatch,
        TaskStatus, TurnId,
    };
    use braid_store::Store;
    use parking_lot::Mutex;

    use crate::BraidCore;
    use crate::error::Result;
    use crate::provider::{EventSink, Provider, ProviderSession, SessionSpec};

    #[derive(Clone)]
    struct RecordedPrompt {
        task_id: String,
        cwd: String,
        text: String,
    }

    struct StubProvider {
        id: String,
        status: ProviderStatus,
        hold_turn: bool,
        prompts: Arc<Mutex<Vec<RecordedPrompt>>>,
    }

    struct StubSession {
        task_id: String,
        cwd: String,
        session_id: String,
        hold_turn: bool,
        sink: EventSink,
        prompts: Arc<Mutex<Vec<RecordedPrompt>>>,
    }

    impl StubProvider {
        fn new(id: &str, status: ProviderStatus) -> Self {
            Self {
                id: id.into(),
                status,
                hold_turn: false,
                prompts: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn holding(id: &str) -> Self {
            Self {
                id: id.into(),
                status: ProviderStatus::Ready,
                hold_turn: true,
                prompts: Arc::new(Mutex::new(Vec::new())),
            }
        }
    }

    #[async_trait]
    impl Provider for StubProvider {
        fn id(&self) -> String {
            self.id.clone()
        }

        fn display_name(&self) -> &str {
            &self.id
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id.clone(),
                display_name: self.id.clone(),
                status: self.status.clone(),
                version: Some("1.0.0".into()),
                executable: Some("stub".into()),
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: true,
                    images: false,
                    slash_commands: true,
                    plan: true,
                    usage: false,
                },
                status_detail: (self.status != ProviderStatus::Ready)
                    .then(|| "not logged in".into()),
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            let session_id = format!("sess-{}", spec.task_id);
            Ok(Box::new(StubSession {
                task_id: spec.task_id,
                cwd: spec.cwd.to_string_lossy().into_owned(),
                session_id,
                hold_turn: self.hold_turn,
                sink,
                prompts: Arc::clone(&self.prompts),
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
    impl ProviderSession for StubSession {
        fn provider_session_id(&self) -> &str {
            &self.session_id
        }

        async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
            let text = content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            self.prompts.lock().push(RecordedPrompt {
                task_id: self.task_id.clone(),
                cwd: self.cwd.clone(),
                text,
            });
            if self.hold_turn {
                return Ok(());
            }
            let sink = self.sink.clone();
            tokio::spawn(async move {
                let item_id = format!("msg-{turn_id}");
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
                        item_id: item_id.clone(),
                        text: "1. [重要] `src/app.rs:10` 缺少空值校验 — 补充边界检查".into(),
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

    fn init_git_repo(dir: &std::path::Path) {
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.email", "test@braid.local"]);
        run(&["config", "user.name", "Braid Test"]);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/app.rs"), "pub fn run() {}\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "initial"]);
    }

    async fn wait_for_status(core: &BraidCore, task_id: &str, expected: TaskStatus) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if core.task_get(task_id).await.unwrap().status == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("timed out waiting for task status");
    }

    #[tokio::test]
    async fn independent_review_creates_lineage_reuses_cwd_and_preserves_source_events() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_git(store, git);

        let claude = Arc::new(StubProvider::new("claude", ProviderStatus::Ready));
        let codex = Arc::new(StubProvider::new("codex", ProviderStatus::Ready));
        core.register_provider(claude);
        core.register_provider(codex.clone());

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let source = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("实现登录校验".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "请实现登录校验".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &source.id, TaskStatus::Idle).await;

        // Modify a file in the working tree so diff_task finds it.
        fs::write(
            repo.join("src/app.rs"),
            "pub fn run() { println!(\"checked\"); }\n",
        )
        .unwrap();

        let source_before = core.task_get(&source.id).await.unwrap();
        let events_before = core.task_events(&source.id, 0, 200).await.unwrap();

        // Start independent review omitting reviewer_provider -> auto-picks same-host codex.
        let review = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source.id.clone(),
                reviewer_provider: None,
                model: Some("codex/gpt-6-luna".into()),
                effort: Some(Effort::High),
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: Some("检查边界条件".into()),
            })
            .await
            .unwrap();
        wait_for_status(&core, &review.id, TaskStatus::Idle).await;

        let review = core.task_get(&review.id).await.unwrap();
        assert_eq!(review.provider, "codex");
        assert_eq!(review.title, "审阅 · 实现登录校验");
        assert_eq!(review.cwd, source.cwd);
        assert_eq!(review.worktree, source.worktree);
        assert_eq!(review.model.as_deref(), Some("codex/gpt-6-luna"));
        assert_eq!(review.effort, Some(Effort::High));
        assert_eq!(
            review.parent,
            Some(TaskParent {
                task_id: source.id.clone(),
                kind: TaskParentKind::Handoff,
                turn_id: review.parent.as_ref().and_then(|p| p.turn_id.clone()),
            })
        );
        assert!(
            review
                .parent
                .as_ref()
                .and_then(|p| p.turn_id.as_ref())
                .is_some()
        );

        // Codex received `/review` prompt containing changed file and focus note.
        let recorded = codex.prompts.lock().clone();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].task_id, review.id);
        assert_eq!(recorded[0].cwd, source.cwd);
        assert!(recorded[0].text.starts_with("/review "));
        assert!(recorded[0].text.contains("src/app.rs"));
        assert!(recorded[0].text.contains("检查边界条件"));

        // Source task history and metadata are completely untouched.
        let source_after = core.task_get(&source.id).await.unwrap();
        let events_after = core.task_events(&source.id, 0, 200).await.unwrap();
        assert_eq!(source_after.last_event_seq, source_before.last_event_seq);
        assert_eq!(events_after, events_before);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn independent_review_rejects_scratch_archived_cross_host_and_disabled_or_unready_provider()
     {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_git(store, git);

        let claude = Arc::new(StubProvider::new("claude", ProviderStatus::Ready));
        let codex = Arc::new(StubProvider::new("codex", ProviderStatus::Ready));
        let ssh_codex = Arc::new(StubProvider::new("ssh:box:codex", ProviderStatus::Ready));
        let unready = Arc::new(StubProvider::new("agy", ProviderStatus::NotLoggedIn));
        core.register_provider(claude);
        core.register_provider(codex);
        core.register_provider(ssh_codex);
        core.register_provider(unready);

        // 1. Scratch task rejected.
        let scratch = core
            .task_create(CreateTaskInput {
                workspace_id: "__scratch__".into(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("自由聊天".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "hello".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &scratch.id, TaskStatus::Idle).await;
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: scratch.id.clone(),
                reviewer_provider: Some("codex".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::CONFLICT);

        // Create normal git task.
        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let source = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("常规任务".into()),
                initial_prompt: vec![ContentBlock::Text { text: "hi".into() }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &source.id, TaskStatus::Idle).await;

        // 2. Cross-host provider rejected.
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source.id.clone(),
                reviewer_provider: Some("ssh:box:codex".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::CONFLICT);

        // 3. Unready provider rejected.
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source.id.clone(),
                reviewer_provider: Some("agy".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::PROVIDER_UNAVAILABLE);

        // 4. Disabled provider rejected.
        core.registry().set_enabled("codex", false);
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source.id.clone(),
                reviewer_provider: Some("codex".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::CONFLICT);
        core.registry().set_enabled("codex", true);

        // 5. Archived source task rejected.
        core.task_update(
            &source.id,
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
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source.id.clone(),
                reviewer_provider: Some("codex".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::CONFLICT);

        // 6. Non-Git workspace with zero file changes rejected.
        let plain_dir = dir.path().join("plain-dir");
        fs::create_dir_all(&plain_dir).unwrap();
        let plain_ws = core
            .workspace_add(plain_dir.to_str().unwrap())
            .await
            .unwrap();
        let plain_task = core
            .task_create(CreateTaskInput {
                workspace_id: plain_ws.id.clone(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("非Git空任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "noop".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &plain_task.id, TaskStatus::Idle).await;
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: plain_task.id.clone(),
                reviewer_provider: Some("codex".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::CONFLICT);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn independent_review_does_not_interrupt_running_source_task_and_supports_non_codex_base_branch()
     {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo-running");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_git(store, git);

        let running_claude = Arc::new(StubProvider::holding("claude"));
        let pi = Arc::new(StubProvider::new("pi", ProviderStatus::Ready));
        core.register_provider(running_claude);
        core.register_provider(pi.clone());

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let source = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("长任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "keep running".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &source.id, TaskStatus::Running).await;

        let source_events_before = core.task_events(&source.id, 0, 200).await.unwrap();

        let review = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source.id.clone(),
                reviewer_provider: Some("pi".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::BaseBranch,
                base_branch: Some("develop".into()),
                focus_note: None,
            })
            .await
            .unwrap();
        wait_for_status(&core, &review.id, TaskStatus::Idle).await;

        // Running source task stays Running and keeps exact same events.
        assert_eq!(
            core.task_get(&source.id).await.unwrap().status,
            TaskStatus::Running
        );
        assert_eq!(
            core.task_events(&source.id, 0, 200).await.unwrap(),
            source_events_before
        );

        // Non-Codex reviewer receives structured prompt without `/review ` slash prefix, mentioning base branch.
        let recorded = pi.prompts.lock().clone();
        assert_eq!(recorded.len(), 1);
        assert!(!recorded[0].text.starts_with("/review "));
        assert!(recorded[0].text.contains("`develop`"));

        core.shutdown().await;
    }

    #[tokio::test]
    async fn independent_review_enforces_same_ssh_host_and_auto_selects_remote_codex() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let local_codex = Arc::new(StubProvider::new("codex", ProviderStatus::Ready));
        let ssh_agy = Arc::new(StubProvider::new("ssh:prod:agy", ProviderStatus::Ready));
        let ssh_codex = Arc::new(StubProvider::new("ssh:prod:codex", ProviderStatus::Ready));
        core.register_provider(local_codex);
        core.register_provider(ssh_agy);
        core.register_provider(ssh_codex.clone());

        let remote_ws = braid_protocol::Workspace {
            id: "ws-ssh-prod".into(),
            name: "prod-app".into(),
            path: "/srv/prod-app".into(),
            ssh_host_id: Some("prod".into()),
            is_git: true,
            default_provider: Some("ssh:prod:agy".into()),
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&remote_ws).await.unwrap();

        let source_task = braid_protocol::Task {
            id: "task-remote-src".into(),
            workspace_id: remote_ws.id.clone(),
            title: "远端重构".into(),
            provider: "ssh:prod:agy".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: "/srv/prod-app".into(),
            worktree: None,
            provider_session_id: Some("sess-remote".into()),
            diff_stats: braid_protocol::DiffStats {
                files: 1,
                additions: 10,
                deletions: 2,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        };
        store.tasks().insert(&source_task).await.unwrap();

        // Local codex must be rejected for an SSH workspace.
        let err = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source_task.id.clone(),
                reviewer_provider: Some("codex".into()),
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::BraidError::CONFLICT);

        // Omitting reviewer_provider auto-selects `ssh:prod:codex` on the same SSH host.
        let review = core
            .task_start_independent_review(StartIndependentReviewInput {
                source_task_id: source_task.id.clone(),
                reviewer_provider: None,
                model: None,
                effort: None,
                scope: IndependentReviewScope::Uncommitted,
                base_branch: None,
                focus_note: None,
            })
            .await
            .unwrap();
        wait_for_status(&core, &review.id, TaskStatus::Idle).await;

        assert_eq!(review.provider, "ssh:prod:codex");
        assert_eq!(review.cwd, "/srv/prod-app");
        let recorded = ssh_codex.prompts.lock().clone();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0].text.starts_with("/review "));

        core.shutdown().await;
    }
}
