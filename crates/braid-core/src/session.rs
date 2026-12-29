//! Task and provider-session lifecycle orchestration.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, DiffStats, EditAndResendInput, HandoffPreview,
    HandoffTaskInput, HandoffWorktreeMode, ImportExternalSessionInput, NoticeLevel, QuestionAnswer,
    QuestionItem, QuestionReplyMode, StopReason, Task, TaskEvent, TaskEventEnvelope,
    TaskEventsTailPage, TaskFilter, TaskId, TaskParent, TaskParentKind, TaskPatch, TaskStatus,
    ToolStatus, TurnId, Workspace,
};
use braid_store::{EventInput, Store, TaskRuntimePatch};
use parking_lot::Mutex;
use tracing::{error, warn};
use ulid::Ulid;

use crate::approval::ApprovalBroker;
use crate::bot_execution::error::BotExecutionError;
use crate::bot_execution::isolation::verify_managed_session_isolation;
use crate::bot_execution::types::{ManagedCancelOutcome, ManagedTurnActivity};
use crate::error::{BraidError, Result};
use crate::event_bus::{EventBus, SessionMap};
use crate::handoff;
use crate::lifecycle::SessionLifecycle;
use crate::provider::{ExternalHistory, ProviderSession, SessionSpec, external_cwd_matches};
use crate::question::{
    QuestionBroker, find_persisted_pending_prompt_questions, format_prompt_reply_answers,
    normalize_answers,
};
use crate::registry::ProviderRegistry;
use crate::scheduler::{AcquireOutcome, QueuedTask, TaskScheduler};
use crate::support::{extract_fallback_title, map_store_error, now_ms, paths_equal};
use crate::sync_align;
use crate::workspace::{
    SCRATCH_WORKSPACE_ID, WorkspaceService, ensure_scratch_workspace, is_scratch_workspace_id,
};
use crate::worktree::WorktreeService;

const DEFAULT_TASK_TITLE: &str = "新任务";
/// Fast-path wait for Turn 1's initial Git baseline before dispatching the prompt.
const BASELINE_INITIAL_FAST_WAIT: Duration = Duration::from_millis(1500);
/// Fast-path wait for follow-up turns (which already have a Turn 1 baseline) so large
/// Windows/SSH repos never delay sending follow-up prompts by 5–15 seconds.
const BASELINE_FOLLOWUP_FAST_WAIT: Duration = Duration::from_millis(300);

/// Manages task persistence, per-task provider sessions, turn creation, and approval responses.
pub struct SessionManager {
    store: Store,
    registry: Arc<ProviderRegistry>,
    event_bus: Arc<EventBus>,
    approvals: Arc<ApprovalBroker>,
    questions: Arc<QuestionBroker>,
    git: Option<Git>,
    worktrees: Arc<WorktreeService>,
    lifecycle: Arc<SessionLifecycle>,
    scheduler: Arc<TaskScheduler>,
    sessions: SessionMap,
    task_locks: Mutex<HashMap<TaskId, Arc<tokio::sync::Mutex<()>>>>,
    pub(crate) worktree_ownership: tokio::sync::Mutex<()>,
    import_lock: tokio::sync::Mutex<()>,
    prepared_starts: Mutex<HashMap<TaskId, Arc<PreparedStart>>>,
    managed_bot_turns: Mutex<HashMap<TaskId, Arc<ManagedBotTurnState>>>,
}

struct PreparedStart {
    turn_id: TurnId,
    cancelled: AtomicBool,
}

/// Runtime guard attached to an active managed Bot first turn inside [`SessionManager`].
pub(crate) struct ManagedBotTurnState {
    pub step_id: braid_protocol::BotStepId,
    pub turn_id: TurnId,
    pub expected_base_commit: String,
    pub workspace_path: String,
    pub is_remote: bool,
    pub cancelled: Arc<AtomicBool>,
    pub deleted: AtomicBool,
    pub deleted_notify: tokio::sync::Notify,
    pub provider_dispatched: AtomicBool,
}

/// Core-internal request for creating a managed Bot Task using pre-allocated `task_id` / `turn_id`.
pub(crate) struct ManagedBotTaskRequest {
    pub step_id: braid_protocol::BotStepId,
    pub task_id: TaskId,
    pub turn_id: TurnId,
    pub workspace: Workspace,
    pub prepared_worktree: crate::worktree::PreparedWorktree,
    pub expected_base_commit: String,
    pub target: braid_protocol::BotTarget,
    pub explicit_title: String,
    pub prompt: Vec<ContentBlock>,
    pub cancelled: Arc<AtomicBool>,
}

/// Handle returned after a managed Bot Task and initial `TurnStarted` event are persisted and queued.
pub(crate) struct ManagedBotTaskLaunch {
    pub turn_start_seq: u64,
    pub turn_state: Arc<ManagedBotTurnState>,
}

async fn report_persistence_failure(
    event_bus: &EventBus,
    task_id: &str,
    operation: &str,
    err: &(dyn std::fmt::Display + Sync),
) {
    warn!(%task_id, %operation, %err, "Task history could not be saved");
    // A second write may succeed after a transient failure. Never recurse if the bus is down.
    if let Err(err) = event_bus
        .publish_immediate(
            task_id.to_owned(),
            None,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message: format!("Could not save {operation}. Task history may be incomplete."),
            },
        )
        .await
    {
        warn!(%task_id, %err, "Could not deliver task history warning");
    }
}

// Cleanup must not mask the original provider error or leave it unreported.
async fn finish_interrupted_turn(
    store: &Store,
    event_bus: &EventBus,
    task_id: &str,
    turn_id: &str,
    reason: StopReason,
) {
    if let Err(err) = store.turns().finish(turn_id, now_ms(), reason, None).await {
        report_persistence_failure(event_bus, task_id, "turn completion", &err).await;
    }
}

impl SessionManager {
    async fn publish_best_effort(
        &self,
        task_id: TaskId,
        turn_id: Option<TurnId>,
        event: TaskEvent,
    ) {
        if let Err(err) = self
            .event_bus
            .publish_immediate(task_id.clone(), turn_id, event)
            .await
        {
            report_persistence_failure(&self.event_bus, &task_id, "task event", &err).await;
        }
    }

    /// Creates a new session manager sharing core subsystems.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        store: Store,
        registry: Arc<ProviderRegistry>,
        event_bus: Arc<EventBus>,
        approvals: Arc<ApprovalBroker>,
        questions: Arc<QuestionBroker>,
        git: Option<Git>,
        worktrees: Arc<WorktreeService>,
        lifecycle: Arc<SessionLifecycle>,
        scheduler: Arc<TaskScheduler>,
        sessions: SessionMap,
    ) -> Self {
        Self {
            store,
            registry,
            event_bus,
            approvals,
            questions,
            git,
            worktrees,
            lifecycle,
            scheduler,
            sessions,
            task_locks: Mutex::new(HashMap::new()),
            worktree_ownership: tokio::sync::Mutex::new(()),
            import_lock: tokio::sync::Mutex::new(()),
            prepared_starts: Mutex::new(HashMap::new()),
            managed_bot_turns: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn store(&self) -> &Store {
        &self.store
    }

    pub(crate) fn git(&self) -> Option<&Git> {
        self.git.as_ref()
    }

    pub(crate) fn registry(&self) -> &Arc<ProviderRegistry> {
        &self.registry
    }

    pub(crate) fn event_bus(&self) -> &Arc<EventBus> {
        &self.event_bus
    }

    pub(crate) fn worktrees(&self) -> &Arc<WorktreeService> {
        &self.worktrees
    }

    /// Removes the in-memory managed Bot turn guard once its first turn reaches a terminal outcome.
    pub(crate) fn clear_managed_bot_turn(&self, task_id: &str, turn_id: &str) {
        let mut map = self.managed_bot_turns.lock();
        if map
            .get(task_id)
            .is_some_and(|state| state.turn_id == turn_id)
        {
            map.remove(task_id);
        }
    }

    /// Lists tasks matching the optional filter.
    pub async fn list_tasks(&self, filter: Option<TaskFilter>) -> Result<Vec<Task>> {
        self.store
            .tasks()
            .list(filter)
            .await
            .map_err(map_store_error)
    }

    /// Returns a single task by ID.
    pub async fn get_task(&self, task_id: &str) -> Result<Task> {
        self.store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("Task '{task_id}' not found"))
            })
    }

    /// Returns persisted task events strictly after `after_seq`.
    pub async fn task_events(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: u32,
    ) -> Result<Vec<TaskEventEnvelope>> {
        self.get_task(task_id).await?;
        self.store
            .events()
            .after(task_id, after_seq, limit)
            .await
            .map_err(map_store_error)
    }

    /// Returns the newest page (or the page strictly before `before_seq`) of persisted task
    /// events in ascending sequence order, defaulting to the latest 250 events.
    pub async fn task_events_tail(
        &self,
        task_id: &str,
        before_seq: Option<u64>,
        limit: Option<u32>,
    ) -> Result<TaskEventsTailPage> {
        self.get_task(task_id).await?;
        let limit = limit.unwrap_or(250) as usize;
        self.store
            .events()
            .tail(task_id, before_seq, limit)
            .await
            .map_err(map_store_error)
    }

    /// Forks a persisted history at an inclusive cursor, preferring a native fork at the tip.
    pub async fn fork_task(&self, task_id: &str, up_to_seq: Option<u64>) -> Result<Task> {
        let source_lock = self.task_lock(task_id);
        let _source = source_lock.lock().await;
        self.event_bus.flush().await;
        let source = self.get_task(task_id).await?;
        let _activity = self.registry.try_activity(&source.provider)?;
        let task = self.fork_at(&source, up_to_seq, true).await?;
        self.event_bus.broadcast_task_updated(task.clone());
        Ok(task)
    }

    async fn fork_at(&self, source: &Task, up_to_seq: Option<u64>, native: bool) -> Result<Task> {
        let cutoff = up_to_seq
            .unwrap_or(source.last_event_seq)
            .min(source.last_event_seq);
        let mut history = Vec::new();
        let mut cursor = 0;
        while cursor < cutoff {
            let limit = (cutoff - cursor).min(1_000) as u32;
            let page = self
                .store
                .events()
                .after(&source.id, cursor, limit)
                .await
                .map_err(map_store_error)?;
            let Some(last) = page.last() else { break };
            cursor = last.seq;
            history.extend(page.into_iter().take_while(|event| event.seq <= cutoff));
        }

        let mut provider_session_id = None;
        let last_turn_event = history.iter().rev().find(|entry| {
            matches!(
                entry.event,
                TaskEvent::TurnStarted { .. } | TaskEvent::TurnCompleted { .. }
            )
        });
        if native
            && !task_is_active(&source.status)
            && let Some(id) = source.provider_session_id.as_deref()
        {
            let at_completed_tip = last_turn_event
                .is_some_and(|envelope| matches!(&envelope.event, TaskEvent::TurnCompleted { .. }))
                && self
                    .store
                    .turns()
                    .list_by_task(&source.id)
                    .await
                    .map_err(map_store_error)?
                    .last()
                    .is_some_and(|turn| {
                        last_turn_event.and_then(|event| event.turn_id.as_deref()) == Some(&turn.id)
                    });
            if at_completed_tip
                && let Ok(provider) = self.registry.get(&source.provider)
                && let Ok(spec) = self.build_session_spec(source).await
            {
                provider_session_id = provider.fork_session(&spec, id).await.unwrap_or_default();
            }
        }

        let now = now_ms();
        let task = Task {
            id: Ulid::generate().to_string(),
            title: if source.title.ends_with(" · 分支") {
                source.title.clone()
            } else {
                format!("{} · 分支", source.title)
            },
            status: TaskStatus::Disconnected,
            unread: false,
            worktree: None,
            provider_session_id,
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
                kind: TaskParentKind::Fork,
                turn_id: last_turn_event.and_then(|event| event.turn_id.clone()),
            }),
            ..source.clone()
        };
        let mut replay = fork_history(&task.id, history);
        replay.push((
            None,
            TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: format!(
                    "已从「{}」分支到此会话，发送消息将沿着此处上下文继续。",
                    source.title
                ),
            },
            now,
        ));

        let lock = self.task_lock(&task.id);
        let _fork = lock.lock().await;
        self.store
            .tasks()
            .insert(&task)
            .await
            .map_err(map_store_error)?;
        let saved = async {
            self.save_history(&task.id, replay).await?;
            self.get_task(&task.id).await
        }
        .await;
        match saved {
            Ok(task) => {
                self.event_bus
                    .init_task_meta(&task.id, true, false, Some(task.provider.clone()));
                Ok(task)
            }
            Err(error) => {
                if let Err(cleanup) = self.store.tasks().delete(&task.id).await {
                    warn!(task_id = %task.id, %cleanup, "Could not remove incomplete history fork");
                }
                self.task_locks.lock().remove(&task.id);
                Err(error)
            }
        }
    }

    /// Replaces a historical user turn, preserving the original task on providers without revert.
    pub async fn edit_and_resend(self: &Arc<Self>, input: EditAndResendInput) -> Result<Task> {
        let task_id = &input.task_id;
        let lock = self.task_lock(task_id);
        let _guard = lock.lock().await;
        self.event_bus.flush().await;
        if input.revert_files {
            self.event_bus.wait_pending_snapshots(task_id).await;
        }
        let source = self.get_task(task_id).await?;
        if task_is_active(&source.status) || source.archived {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "请先停止当前任务，或取消归档后再编辑消息。",
            ));
        }
        if input.target_seq == 0 || input.content.is_empty() {
            return Err(BraidError::new(
                "invalid_input",
                "请选择要编辑的消息并填写内容。",
            ));
        }
        let prev_seq = input.target_seq - 1;
        let target = self.task_events(task_id, prev_seq, 1).await?.pop();
        let Some(TaskEventEnvelope {
            seq,
            event: TaskEvent::TurnStarted { turn_id, .. },
            ..
        }) = target.filter(|event| event.seq == input.target_seq)
        else {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                "原消息已不存在，请刷新后重试。",
            ));
        };
        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;
        let index = turns
            .iter()
            .position(|turn| turn.id == turn_id)
            .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, "找不到原消息的轮次。"))?;
        let _activity = self.registry.try_activity(&source.provider)?;
        let provider = self.registry.get(&source.provider)?;

        if input.revert_files
            && turns[index].baseline_tree.is_some()
            && let Some(workspace) = self
                .store
                .workspaces()
                .get(&source.workspace_id)
                .await
                .map_err(map_store_error)?
            && workspace.ssh_host_id.is_none()
            && (workspace.is_git || source.worktree.is_some())
        {
            let git = crate::workspace_backend::WorkspaceBackend::Local.git(self.git.as_ref())?;
            if self.list_tasks(None).await?.iter().any(|other| {
                other.id != source.id
                    && task_is_active(&other.status)
                    && paths_equal(Path::new(&source.cwd), Path::new(&other.cwd))
            }) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "同一目录下有任务正在运行，请先停止再回滚文件。",
                ));
            }
            crate::diff::restore_turn_files(&git, Path::new(&source.cwd), &turns[index..]).await?;
        }

        let native_reverted = if let Some(id) = source.provider_session_id.as_deref() {
            let spec = self.build_session_spec(&source).await?;
            match provider
                .revert_thread_to_turn_index(&spec, id, index, turns.len())
                .await
            {
                Ok(reverted) => reverted,
                Err(error) => {
                    warn!(task_id, %error, "Native history revert unavailable; forking retained history");
                    false
                }
            }
        } else {
            false
        };

        if native_reverted {
            self.reset_session_for_prompt(task_id).await;
            self.store
                .events()
                .truncate_from_turn(task_id, seq)
                .await
                .map_err(map_store_error)?;
            let task = self
                .store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Disconnected),
                        unread: Some(false),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            return self.dispatch_replacement(task, input.content).await;
        }

        let cutoff = if index == 0 { 0 } else { prev_seq };
        let fork = self.fork_at(&source, Some(cutoff), false).await?;
        let archived = self
            .store
            .tasks()
            .update(
                task_id,
                TaskPatch {
                    title: None,
                    pinned: None,
                    archived: Some(true),
                    unread: None,
                    approval_policy: None,
                },
            )
            .await;
        match archived {
            Ok(task) => self.event_bus.broadcast_task_updated(task),
            Err(error) => {
                if let Err(cleanup) = self.store.tasks().delete(&fork.id).await {
                    warn!(task_id = %fork.id, %cleanup, "Could not remove incomplete edit fork");
                }
                return Err(map_store_error(error));
            }
        }
        let fork_lock = self.task_lock(&fork.id);
        let _fork = fork_lock.lock().await;
        self.dispatch_replacement(fork, input.content).await
    }

    async fn dispatch_replacement(
        self: &Arc<Self>,
        task: Task,
        content: Vec<ContentBlock>,
    ) -> Result<Task> {
        let task_id = task.id.clone();
        if let Err(error) = self.prompt_locked(task, content).await
            && self.get_task(&task_id).await?.status != TaskStatus::Failed
        {
            self.event_bus
                .publish_immediate(
                    task_id.clone(),
                    None,
                    TaskEvent::Error {
                        message: error.message,
                        recoverable: true,
                        raw: None,
                    },
                )
                .await?;
        }
        self.event_bus.flush().await;
        self.get_task(&task_id).await
    }

    /// Imports one provider session and publishes it once the replay is persisted.
    pub(crate) async fn import_external_session(
        &self,
        input: ImportExternalSessionInput,
        workspaces: &WorkspaceService,
    ) -> Result<Task> {
        let _import = self.import_lock.lock().await;
        let id = input.provider_session_id.as_str();
        if id.trim().is_empty() {
            return Err(BraidError::new("invalid_input", "会话 ID 不能为空"));
        }
        let tasks = self.list_tasks(None).await?;
        if let Some(task) = tasks.into_iter().find(|task| {
            task.provider == input.provider && task.provider_session_id.as_deref() == Some(id)
        }) {
            return Ok(task);
        }
        let _activity = self.registry.try_activity(&input.provider)?;
        let provider = self.registry.get(&input.provider)?;
        if !provider.supports_external_sessions() {
            return Err(BraidError::not_implemented("external history"));
        }
        let local_workspaces = workspaces.list().await?;
        let explicit_workspace = match input.workspace_id.as_deref() {
            Some(id) if !is_scratch_workspace_id(id) => {
                let workspace = local_workspaces
                    .iter()
                    .find(|workspace| workspace.id == id)
                    .ok_or_else(|| {
                        BraidError::new(
                            BraidError::NOT_FOUND,
                            format!("Workspace '{id}' not found"),
                        )
                    })?;
                if workspace.ssh_host_id.is_some() {
                    return Err(BraidError::new(
                        BraidError::INVALID_PATH,
                        "历史会话只能导入本机项目",
                    ));
                }
                Some(workspace)
            }
            _ => None,
        };
        let listed = if input.cwd.as_deref().is_none_or(str::is_empty) {
            provider
                .list_external_sessions(None)
                .await?
                .into_iter()
                .find(|session| session.provider_session_id == id)
        } else {
            None
        };
        let cwd_hint = listed
            .as_ref()
            .and_then(|session| session.cwd.clone())
            .or(input.cwd.filter(|cwd| !cwd.is_empty()));
        let fallback = explicit_workspace
            .map(|ws| PathBuf::from(&ws.path))
            .unwrap_or_else(std::env::temp_dir);
        let ExternalHistory {
            model,
            cwd,
            title,
            mut events,
        } = provider
            .load_external_history(id, cwd_hint.as_deref().map_or(&fallback, Path::new))
            .await?;
        let source_cwd = cwd.filter(|cwd| !cwd.is_empty()).or(cwd_hint);
        let matched = source_cwd.as_deref().and_then(|cwd| {
            local_workspaces
                .iter()
                .find(|ws| ws.ssh_host_id.is_none() && external_cwd_matches(&ws.path, cwd))
        });
        let workspace = if input
            .workspace_id
            .as_deref()
            .is_some_and(is_scratch_workspace_id)
        {
            ensure_scratch_workspace(&self.store).await?
        } else if let Some(workspace) = explicit_workspace.or(matched) {
            workspace.clone()
        } else if let Some(cwd) = source_cwd.as_deref().filter(|cwd| {
            input.auto_add_workspace && Path::new(cwd).is_absolute() && Path::new(cwd).is_dir()
        }) {
            match workspaces.add(cwd).await {
                Ok(workspace) => workspace,
                Err(err) if err.code == BraidError::CONFLICT => workspaces
                    .list()
                    .await?
                    .into_iter()
                    .find(|ws| ws.ssh_host_id.is_none() && external_cwd_matches(&ws.path, cwd))
                    .ok_or(err)?,
                Err(err) => return Err(err),
            }
        } else {
            ensure_scratch_workspace(&self.store).await?
        };

        let task_id = Ulid::generate().to_string();
        let task_lock = self.task_lock(&task_id);
        let _task = task_lock.lock().await;
        let now = now_ms();
        let task = Task {
            id: task_id.clone(),
            workspace_id: workspace.id,
            title: input
                .title
                .filter(|title| !title.trim().is_empty())
                .or(title)
                .or_else(|| listed.as_ref().map(|session| session.title.clone()))
                .unwrap_or_else(|| format!("{} 历史会话", provider.display_name())),
            provider: input.provider,
            model: model.or_else(|| listed.and_then(|session| session.model)),
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Disconnected,
            unread: false,
            // A scratch task can still resume in its original local directory.
            cwd: source_cwd
                .filter(|cwd| Path::new(cwd).is_absolute() && Path::new(cwd).is_dir())
                .unwrap_or(workspace.path),
            worktree: None,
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
            parent: None,
        };
        events.push((
            None,
            TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: format!(
                    "已从 {} 导入历史会话，可直接继续对话",
                    provider.display_name()
                ),
            },
        ));
        self.store
            .tasks()
            .insert(&task)
            .await
            .map_err(map_store_error)?;
        let saved = self.save_external_history(&task, id, events).await;
        match saved {
            Ok(task) => {
                self.event_bus
                    .init_task_meta(&task_id, true, false, Some(task.provider.clone()));
                self.event_bus.broadcast_task_updated(task.clone());
                Ok(task)
            }
            Err(err) => {
                if let Err(cleanup) = self.store.tasks().delete(&task_id).await {
                    warn!(%task_id, %cleanup, "Could not remove incomplete history import");
                }
                Err(err)
            }
        }
    }

    async fn save_external_history(
        &self,
        task: &Task,
        provider_session_id: &str,
        events: Vec<(Option<TurnId>, TaskEvent)>,
    ) -> Result<Task> {
        self.save_history(
            &task.id,
            events
                .into_iter()
                .map(|(turn, event)| (turn, event, task.created_at))
                .collect(),
        )
        .await?;
        self.store
            .tasks()
            .update_runtime(
                &task.id,
                TaskRuntimePatch {
                    provider_session_id: Some(Some(provider_session_id.to_owned())),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)
    }

    /// Appends completed turns from the same native session after verifying the local prefix.
    pub async fn sync_external(&self, task_id: &str) -> Result<Task> {
        let task = self.get_task(task_id).await?;
        if task_is_active(&task.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "请在当前轮次结束后同步源会话",
            ));
        }
        let id = task
            .provider_session_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, "任务没有源会话"))?;
        let _activity = self.registry.try_activity(&task.provider)?;
        let provider = self.registry.get(&task.provider)?;
        if !provider.supports_external_sessions() {
            return Err(BraidError::not_implemented("external history"));
        }
        // Read history outside the task lock so optional auto-sync never delays a prompt.
        let history = provider
            .load_external_history(id, Path::new(&task.cwd))
            .await?;
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;
        self.event_bus.flush().await;
        let current = self.get_task(task_id).await?;
        if task_is_active(&current.status)
            || current.provider_session_id.as_deref() != Some(id)
            || current.last_event_seq != task.last_event_seq
        {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "本地会话已更新，请重新同步",
            ));
        }

        let mut local = Vec::new();
        loop {
            let page = self
                .store
                .events()
                .after(
                    task_id,
                    local
                        .last()
                        .map_or(0, |event: &TaskEventEnvelope| event.seq),
                    1000,
                )
                .await
                .map_err(map_store_error)?;
            if page.is_empty() {
                break;
            }
            local.extend(page);
        }
        let local_turns = sync_align::sync_turns(
            local
                .iter()
                .map(|entry| (entry.turn_id.as_deref(), &entry.event)),
        );
        let source_turns = sync_align::sync_turns(
            history
                .events
                .iter()
                .map(|(turn, event)| (turn.as_deref(), event)),
        );
        let plan = sync_align::align_external_turns(&local_turns, &source_turns)?;
        if plan.source_turn_ids.is_empty() {
            return Ok(current);
        }
        let ts = now_ms();
        let selected: HashSet<_> = plan.source_turn_ids.iter().copied().collect();
        let mut events: Vec<EventInput> = history
            .events
            .iter()
            .filter(|(turn, _)| turn.as_deref().is_some_and(|id| selected.contains(id)))
            .map(|(turn, event)| (turn.clone(), event.clone(), ts))
            .collect();
        if let Some(local_tail_id) = plan.replace_local_tail {
            let tail = local
                .iter()
                .find(|entry| {
                    matches!(
                        &entry.event,
                        TaskEvent::TurnStarted { turn_id, .. } if turn_id == local_tail_id
                    )
                })
                .ok_or_else(|| BraidError::new(BraidError::INTERNAL, "找不到需要刷新的本地轮次"))?;
            let local_images: Vec<ContentBlock> = match &tail.event {
                TaskEvent::TurnStarted { content, .. } => content
                    .iter()
                    .filter(|block| matches!(block, ContentBlock::Image { .. }))
                    .cloned()
                    .collect(),
                _ => Vec::new(),
            };
            let source_tail_id = plan.source_turn_ids.first().copied().ok_or_else(|| {
                BraidError::new(BraidError::INTERNAL, "源会话尾轮缺少待刷新的事件")
            })?;
            if !local_images.is_empty() {
                // ACP session/load replays prompts as text and drops images. Keep the
                // original local image blocks on the refreshed tail.
                for (turn, event, _) in &mut events {
                    if turn.as_deref() != Some(source_tail_id) {
                        continue;
                    }
                    if let TaskEvent::TurnStarted { content, .. } = event
                        && !content
                            .iter()
                            .any(|block| matches!(block, ContentBlock::Image { .. }))
                    {
                        content.extend(local_images.iter().cloned());
                    }
                    break;
                }
            }
            self.store
                .events()
                .replace_tail_history(task_id, tail.seq, events, ts)
                .await
                .map_err(map_store_error)?;
        } else {
            self.save_history(task_id, events).await?;
        }

        // An idle in-memory client may still have the pre-sync native history loaded.
        let session = self.sessions.write().remove(task_id);
        if let Some(session) = session
            && let Err(err) = session.shutdown().await
        {
            warn!(%task_id, %err, "Could not close the stale native session after sync");
        }
        let updated = if current.status == TaskStatus::Idle {
            self.store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Disconnected),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?
        } else {
            self.get_task(task_id).await?
        };
        self.event_bus.broadcast_task_updated(updated.clone());
        Ok(updated)
    }

    async fn save_history(&self, task_id: &str, events: Vec<EventInput>) -> Result<()> {
        // Store appends replay in one indexed batch, bypassing live-turn side effects.
        self.store
            .events()
            .append_history(task_id, events)
            .await
            .map_err(map_store_error)?;
        Ok(())
    }

    async fn resolve_scratch_cwd(
        &self,
        local_scratch_path: &str,
        provider_id: &str,
    ) -> Result<String> {
        let Some(host_id) = crate::ssh::provider_host(provider_id) else {
            return Ok(local_scratch_path.to_owned());
        };
        let host = self
            .store
            .ssh_hosts()
            .get(host_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    "SSH 主机已删除或不存在，请在设置中检查远程主机。",
                )
            })?;
        if !host.enabled {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "该 SSH 远程主机已在设置中停用，请先启用后再使用。",
            ));
        }
        let ssh = crate::ssh::Ssh::new(host).map_err(crate::ssh::map_ssh_error)?;
        ssh.ensure_scratch_dir()
            .await
            .map_err(crate::ssh::map_ssh_error)
    }

    /// Saves a task and its first prompt before starting the provider in the background.
    pub async fn create_task(self: &Arc<Self>, input: CreateTaskInput) -> Result<Task> {
        let is_scratch = is_scratch_workspace_id(&input.workspace_id);
        let workspace = if is_scratch {
            ensure_scratch_workspace(&self.store).await?
        } else {
            self.store
                .workspaces()
                .get(&input.workspace_id)
                .await
                .map_err(map_store_error)?
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("Workspace '{}' not found", input.workspace_id),
                    )
                })?
        };

        if is_scratch {
            if input.provider.starts_with("ssh:")
                && crate::ssh::provider_host(&input.provider).is_none()
            {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "请选择有效的本地或 SSH 远程 Agent。",
                ));
            }
        } else {
            crate::ssh::ensure_provider_target(&input.provider, workspace.ssh_host_id.as_deref())?;
        }
        let _activity = self.registry.try_activity(&input.provider)?;
        let provider = self.registry.get(&input.provider)?;

        let explicit_title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_owned);
        let has_explicit_title = explicit_title.is_some();
        let fallback_title = extract_fallback_title(&input.initial_prompt);
        let has_fallback_title = !has_explicit_title && fallback_title.is_some();

        let task_id = Ulid::generate().to_string();
        let use_worktree = !is_scratch && input.use_worktree;
        let (cwd, worktree) = if is_scratch {
            (
                self.resolve_scratch_cwd(&workspace.path, &input.provider)
                    .await?,
                None,
            )
        } else if use_worktree {
            let title_hint = explicit_title.as_deref().or(fallback_title.as_deref());
            let prepared = self
                .worktrees
                .prepare_for_task(
                    &workspace,
                    &task_id,
                    title_hint,
                    input.base_branch.as_deref(),
                )
                .await?;
            (prepared.cwd, Some(prepared.info))
        } else {
            (workspace.path.clone(), None)
        };

        let now = now_ms();
        let initial_title = explicit_title
            .or(fallback_title)
            .unwrap_or_else(|| DEFAULT_TASK_TITLE.to_owned());
        let task = Task {
            id: task_id.clone(),
            workspace_id: workspace.id.clone(),
            title: initial_title,
            provider: input.provider,
            model: input.model,
            mode: input.mode,
            effort: input.effort,
            approval_policy: input.approval_policy,
            status: TaskStatus::Starting,
            unread: false,
            cwd,
            worktree,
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
            parent: None,
        };

        if let Err(err) = self.store.tasks().insert(&task).await {
            if let Some(wt) = &task.worktree {
                self.worktrees.rollback_prepared(&workspace, wt).await;
            }
            return Err(map_store_error(err));
        }
        self.event_bus.init_task_meta(
            &task_id,
            has_explicit_title,
            has_fallback_title,
            Some(task.provider.clone()),
        );
        let task_lock = self.task_lock(&task_id);
        let _guard = task_lock.lock().await;

        if input.initial_prompt.is_empty() {
            self.event_bus.broadcast_task_updated(task.clone());
            let spec = self.build_session_spec(&task).await?;
            let sink = self.event_bus.create_sink(task_id.clone());

            let session = match provider.start(spec, sink).await {
                Ok(session) => Arc::<dyn ProviderSession>::from(session),
                Err(err) => {
                    self.publish_best_effort(
                        task_id.clone(),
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
            };

            let provider_session_id = session.provider_session_id().to_owned();
            self.sessions
                .write()
                .insert(task_id.clone(), Arc::clone(&session));
            self.lifecycle.touch_activity(&task_id);

            let updated = self
                .store
                .tasks()
                .update_runtime(
                    &task_id,
                    TaskRuntimePatch {
                        provider_session_id: Some(Some(provider_session_id)),
                        status: Some(TaskStatus::Idle),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            self.event_bus.broadcast_task_updated(updated.clone());
            return Ok(updated);
        }

        let turn_id = Ulid::generate().to_string();
        let (task, _turn_start_seq, _queued) = self
            .persist_initial_turn_and_dispatch(
                task,
                &workspace,
                turn_id,
                input.initial_prompt,
                now,
                None,
            )
            .await?;
        Ok(task)
    }

    /// Persists the initial `TurnStarted` event for an already-inserted `Task`, registers its
    /// `PreparedStart` guard, and submits it to [`TaskScheduler`]. Shared by both ordinary
    /// [`Self::create_task`] and managed Bot [`Self::create_managed_bot_task`].
    async fn persist_initial_turn_and_dispatch(
        self: &Arc<Self>,
        mut task: Task,
        workspace: &Workspace,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        now: i64,
        managed_state: Option<&Arc<ManagedBotTurnState>>,
    ) -> Result<(Task, u64, bool)> {
        let task_id = task.id.clone();
        let saved = self
            .store
            .events()
            .append_history(
                &task.id,
                vec![(
                    Some(turn_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn_id.clone(),
                        content: content.clone(),
                    },
                    now,
                )],
            )
            .await;
        let mut envelopes = match saved {
            Ok(envelopes) => envelopes,
            Err(error) => {
                self.event_bus.remove_task_meta(&task_id);
                if let Some(state) = managed_state {
                    self.clear_managed_bot_turn(&task_id, &state.turn_id);
                    self.lifecycle.clear_no_auto_retry(&task_id);
                }
                if let Err(err) = self.store.tasks().delete(&task_id).await {
                    warn!(%task_id, %err, "Could not clean up incomplete task");
                }
                if let Some(wt) = &task.worktree {
                    self.worktrees.rollback_prepared(workspace, wt).await;
                }
                return Err(map_store_error(error));
            }
        };
        let envelope = envelopes.pop().expect("one saved initial prompt");
        let turn_start_seq = envelope.seq;
        task.last_event_seq = turn_start_seq;
        self.event_bus
            .note_turn_started(&task.id, turn_id.clone(), 0, None);
        self.event_bus
            .broadcast_prepared_turn(envelope, turn_id.clone());
        self.event_bus.broadcast_task_updated(task.clone());
        let prepared = Arc::new(PreparedStart {
            turn_id: turn_id.clone(),
            cancelled: AtomicBool::new(false),
        });
        self.prepared_starts
            .lock()
            .insert(task.id.clone(), Arc::clone(&prepared));

        if let Some(state) = managed_state
            && state.cancelled.load(Ordering::Acquire)
        {
            prepared.cancelled.store(true, Ordering::Release);
            self.remove_prepared_start(&task.id, &turn_id);
            self.event_bus.clear_prepared_turn(&task.id, &turn_id);
            self.event_bus
                .publish_immediate(
                    task.id.clone(),
                    Some(turn_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id,
                        stop_reason: StopReason::Cancelled,
                        usage: None,
                        duration_ms: 0,
                    },
                )
                .await?;
            let latest = self.get_task(&task.id).await.unwrap_or(task);
            return Ok((latest, turn_start_seq, false));
        }

        let queued = QueuedTask {
            task_id: task.id.clone(),
            provider_id: task.provider.clone(),
            turn_id: Some(turn_id),
            content,
            is_new_task: true,
        };
        let mut is_queued = false;
        match self.scheduler.try_acquire_or_enqueue(queued.clone()).await {
            Ok(AcquireOutcome::Acquired) => {
                self.spawn_queued_task(queued);
            }
            Ok(AcquireOutcome::Queued { ahead }) => {
                is_queued = true;
                self.event_bus
                    .publish_immediate(
                        task.id.clone(),
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: TaskScheduler::queue_notice_message(ahead),
                        },
                    )
                    .await?;
                task = self.get_task(&task.id).await?;
            }
            Err(err) => {
                let prepared_ref = self.prepared_starts.lock().get(&task.id).cloned();
                self.cleanup_failed_start(
                    &task.id,
                    prepared_ref.as_ref().map(|start| start.turn_id.as_str()),
                    prepared_ref.as_deref(),
                    err,
                )
                .await;
                task = self.get_task(&task.id).await?;
            }
        }
        Ok((task, turn_start_seq, is_queued))
    }

    /// Core-internal managed Bot task launch path using pre-allocated `(task_id, turn_id)` from
    /// WP-155's atomic step reservation.
    ///
    /// Strictly enforces:
    /// - Explicit non-prompt title (`has_explicit_title = true`).
    /// - Fixed [`ApprovalPolicy::Ask`] (never inherits workspace/global `FullAuto`).
    /// - Isolated Git worktree pinned to `expected_base_commit` with empty `additional_dirs`.
    /// - Implicit automatic crash retry disabled for the managed first turn.
    pub(crate) async fn create_managed_bot_task(
        self: &Arc<Self>,
        req: ManagedBotTaskRequest,
    ) -> std::result::Result<ManagedBotTaskLaunch, BotExecutionError> {
        let task_id = req.task_id.trim().to_owned();
        let turn_id = req.turn_id.trim().to_owned();
        let explicit_title = req.explicit_title.trim().to_owned();
        if task_id.is_empty() || turn_id.is_empty() {
            return Err(BotExecutionError::InvalidStepReservation {
                detail: "托管 Bot 步骤缺少预分配的 task_id 或 turn_id。".into(),
            });
        }
        if explicit_title.is_empty() {
            return Err(BotExecutionError::InvalidStepReservation {
                detail: "托管 Bot 任务必须提供非空显式标题，禁止以提示正文命名。".into(),
            });
        }
        if req.prompt.is_empty() {
            return Err(BotExecutionError::InvalidStepReservation {
                detail: "托管 Bot 首轮提示内容不能为空。".into(),
            });
        }

        let is_remote = req.workspace.ssh_host_id.is_some();
        let now = now_ms();
        let task = Task {
            id: task_id.clone(),
            workspace_id: req.workspace.id.clone(),
            title: explicit_title,
            provider: req.target.provider.clone(),
            model: req.target.model.clone(),
            mode: None,
            effort: req.target.effort.clone(),
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Starting,
            unread: false,
            cwd: req.prepared_worktree.cwd.clone(),
            worktree: Some(req.prepared_worktree.info.clone()),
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
            parent: None,
        };

        let prospective_spec = SessionSpec {
            task_id: task.id.clone(),
            cwd: PathBuf::from(&task.cwd),
            additional_dirs: Vec::new(),
            model: task.model.clone(),
            mode: task.mode.clone(),
            effort: task.effort.clone(),
            approval_policy: task.approval_policy.clone(),
            extra_args: Vec::new(),
            env: Vec::new(),
            raw_log_path: self.raw_log_path(&task.id),
        };
        verify_managed_session_isolation(
            &task,
            &prospective_spec,
            &req.workspace.path,
            &req.expected_base_commit,
            is_remote,
        )?;

        let task_lock = self.task_lock(&task_id);
        let _guard = task_lock.lock().await;

        if req.cancelled.load(Ordering::Acquire) {
            return Err(BotExecutionError::CancelledBeforeDispatch {
                reason: braid_protocol::BotReasonCode::UserCancelled,
                detail: "托管步骤在创建 Task 前已收到取消请求。".into(),
            });
        }

        let turn_state = Arc::new(ManagedBotTurnState {
            step_id: req.step_id,
            turn_id: turn_id.clone(),
            expected_base_commit: req.expected_base_commit,
            workspace_path: req.workspace.path.clone(),
            is_remote,
            cancelled: Arc::clone(&req.cancelled),
            deleted: AtomicBool::new(false),
            deleted_notify: tokio::sync::Notify::new(),
            provider_dispatched: AtomicBool::new(false),
        });
        self.managed_bot_turns
            .lock()
            .insert(task_id.clone(), Arc::clone(&turn_state));
        self.lifecycle
            .disable_auto_retry_for_turn(&task_id, &turn_id);

        if let Err(err) = self.store.tasks().insert(&task).await {
            self.clear_managed_bot_turn(&task_id, &turn_id);
            self.lifecycle.clear_no_auto_retry(&task_id);
            if let Some(wt) = &task.worktree {
                self.worktrees.rollback_prepared(&req.workspace, wt).await;
            }
            let mapped = map_store_error(err);
            let reason = if mapped.code == BraidError::CONFLICT {
                Some(braid_protocol::BotReasonCode::IdempotencyConflict)
            } else {
                None
            };
            return Err(BotExecutionError::TaskCreationFailed {
                reason,
                detail: mapped.message,
            });
        }

        self.event_bus
            .init_task_meta(&task_id, true, false, Some(task.provider.clone()));

        let (_task, turn_start_seq, _queued) = self
            .persist_initial_turn_and_dispatch(
                task,
                &req.workspace,
                turn_id.clone(),
                req.prompt,
                now,
                Some(&turn_state),
            )
            .await
            .map_err(|err| BotExecutionError::TaskCreationFailed {
                reason: None,
                detail: err.message,
            })?;

        Ok(ManagedBotTaskLaunch {
            turn_start_seq,
            turn_state,
        })
    }

    async fn start_initial_prompt(&self, task: &Task, content: Vec<ContentBlock>) -> Result<Task> {
        let task_id = &task.id;
        let queued_entry = QueuedTask {
            task_id: task_id.clone(),
            provider_id: task.provider.clone(),
            turn_id: None,
            content: content.clone(),
            is_new_task: true,
        };
        match self.scheduler.try_acquire_or_enqueue(queued_entry).await? {
            AcquireOutcome::Queued { ahead } => {
                self.publish_best_effort(
                    task_id.clone(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: TaskScheduler::queue_notice_message(ahead),
                    },
                )
                .await;
                let latest = self.get_task(task_id).await?;
                self.event_bus.broadcast_task_updated(latest.clone());
                Ok(latest)
            }
            AcquireOutcome::Acquired => {
                if let Err(err) = self
                    .start_new_task_session_and_prompt(task, content, None)
                    .await
                {
                    self.scheduler.release(task_id);
                    return Err(err);
                }
                self.get_task(task_id).await
            }
        }
    }

    /// Returns the live provider session handle matching `task.provider_session_id`
    /// without acquiring the per-task turn lock.
    pub(crate) fn active_session_for_side_question(
        &self,
        task: &Task,
    ) -> Option<Arc<dyn crate::provider::ProviderSession>> {
        self.sessions
            .read()
            .get(&task.id)
            .cloned()
            .filter(|s| Some(s.provider_session_id()) == task.provider_session_id.as_deref())
    }

    /// Keeps the main turn, scheduler and transcript untouched, even on RPC failure.
    pub async fn task_side_question(&self, task_id: &str, question: &str) -> Result<String> {
        let question = question.trim();
        if question.is_empty() || question.chars().count() > 4096 {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Expected a question of 1–4096 characters",
            ));
        }
        let task = self.get_task(task_id).await?;
        if task.archived
            || !matches!(
                task.status,
                TaskStatus::Idle | TaskStatus::Running | TaskStatus::AwaitingApproval
            )
        {
            return Err(BraidError::new(BraidError::CONFLICT, "No active session"));
        }
        // Don't hold the task lock across a model call: approval and cancel must remain available.
        let session = self
            .active_session_for_side_question(&task)
            .ok_or_else(|| {
                BraidError::new(BraidError::PROVIDER_UNAVAILABLE, "Session disconnected")
            })?;
        self.lifecycle.touch_activity(task_id);
        session.side_question(question).await
    }

    /// Builds the editable context for transferring an existing task.
    pub async fn task_handoff_preview(&self, task_id: &str) -> Result<HandoffPreview> {
        self.event_bus.flush().await;
        let source = self.get_task(task_id).await?;
        let workspace = self.handoff_workspace(&source).await?;
        handoff::preview(&self.store, self.git.as_ref(), &source, &workspace).await
    }

    /// Records a new task with source lineage and dispatches the edited handoff prompt.
    pub async fn task_handoff(&self, input: HandoffTaskInput) -> Result<Task> {
        if input.handoff_prompt.trim().is_empty() {
            return Err(BraidError::new("invalid_input", "请填写交接说明。"));
        }
        let source_lock = self.task_lock(&input.source_task_id);
        let _source = source_lock.lock().await;
        self.event_bus.flush().await;
        let source = self.get_task(&input.source_task_id).await?;
        if task_is_active(&source.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "请先停止当前轮次或等待其结束，再转交任务。",
            ));
        }
        let workspace = self.handoff_workspace(&source).await?;
        let is_scratch = is_scratch_workspace_id(&source.workspace_id);
        if is_scratch {
            if input.target_provider.starts_with("ssh:")
                && crate::ssh::provider_host(&input.target_provider).is_none()
            {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "请选择有效的本地或 SSH 远程 Agent。",
                ));
            }
        } else {
            crate::ssh::ensure_provider_target(
                &input.target_provider,
                workspace.ssh_host_id.as_deref(),
            )?;
        }
        let _activity = self.registry.try_activity(&input.target_provider)?;
        let provider = self.registry.get(&input.target_provider)?;
        let turn_id = self
            .store
            .turns()
            .list_by_task(&source.id)
            .await
            .map_err(map_store_error)?
            .pop()
            .map(|turn| turn.id);
        let task_id = Ulid::generate().to_string();
        let title = input
            .title
            .map(|title| title.trim().to_owned())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| handoff::title(&source));
        let ownership = self.worktree_ownership.lock().await;
        if !is_scratch {
            for other in self.list_tasks(None).await? {
                if task_is_active(&other.status) && handoff::shares_directory(&source, &other).await
                {
                    return Err(BraidError::new(
                        BraidError::CONFLICT,
                        "同一目录下有任务正在运行，请等待其结束再转交。",
                    ));
                }
            }
        }
        let (cwd, worktree) = if is_scratch {
            let cwd = if crate::ssh::provider_host(&input.target_provider)
                == crate::ssh::provider_host(&source.provider)
            {
                source.cwd.clone()
            } else {
                self.resolve_scratch_cwd(&workspace.path, &input.target_provider)
                    .await?
            };
            (cwd, None)
        } else {
            match input.worktree_mode {
                HandoffWorktreeMode::Reuse => (source.cwd.clone(), source.worktree.clone()),
                HandoffWorktreeMode::NewWorktree => {
                    let prepared = handoff::prepare_worktree(
                        &self.worktrees,
                        self.git.as_ref(),
                        &workspace,
                        &source,
                        &task_id,
                        &title,
                    )
                    .await?;
                    (prepared.cwd, Some(prepared.info))
                }
            }
        };
        let now = now_ms();
        let task = Task {
            id: task_id,
            workspace_id: source.workspace_id,
            title,
            provider: input.target_provider,
            model: input.model,
            mode: input.mode,
            effort: input.effort,
            approval_policy: input.approval_policy,
            status: TaskStatus::Starting,
            unread: false,
            cwd,
            worktree,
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
                turn_id,
            }),
        };

        let child_lock = self.task_lock(&task.id);
        let _child = child_lock.lock().await;
        if let Err(error) = self.store.tasks().insert(&task).await {
            if input.worktree_mode == HandoffWorktreeMode::NewWorktree
                && let Some(worktree) = &task.worktree
            {
                self.worktrees.rollback_prepared(&workspace, worktree).await;
            }
            self.task_locks.lock().remove(&task.id);
            return Err(map_store_error(error));
        }
        drop(ownership);
        self.event_bus
            .init_task_meta(&task.id, true, false, Some(task.provider.clone()));
        self.event_bus.broadcast_task_updated(task.clone());

        if let Err(error) = self
            .event_bus
            .publish_immediate(
                input.source_task_id,
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: format!("已转交给 {}：{}", provider.display_name(), task.title),
                },
            )
            .await
        {
            warn!(task_id = %task.id, %error, "Could not record handoff notice on source task");
        }
        let prompt = vec![ContentBlock::Text {
            text: input.handoff_prompt,
        }];
        match self.start_initial_prompt(&task, prompt).await {
            Ok(task) => Ok(task),
            Err(error) => {
                let saved = self.get_task(&task.id).await?;
                if saved.status != TaskStatus::Failed {
                    self.event_bus
                        .publish_immediate(
                            task.id.clone(),
                            None,
                            TaskEvent::Error {
                                message: error.message,
                                recoverable: true,
                                raw: None,
                            },
                        )
                        .await?;
                }
                self.get_task(&task.id).await
            }
        }
    }

    async fn handoff_workspace(&self, task: &Task) -> Result<Workspace> {
        self.store
            .workspaces()
            .get(&task.workspace_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, "任务所属工作区不存在。"))
    }

    pub(crate) async fn has_shared_worktree(&self, task: &Task) -> Result<bool> {
        if task.worktree.is_some() {
            for other in self.list_tasks(None).await? {
                if handoff::shares_directory(task, &other).await {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Sends a new user prompt turn to an existing task, automatically reconnecting
    /// disconnected or cold sessions via `Provider::resume` (or fallback `start` with context summary),
    /// and queueing when concurrency limits are reached.
    pub async fn prompt(
        self: &Arc<Self>,
        task_id: &str,
        content: Vec<ContentBlock>,
    ) -> Result<TurnId> {
        let (turn_id, _) = self.prompt_with_cursor(task_id, content).await?;
        Ok(turn_id)
    }

    /// Dispatches a prompt and returns its turn ID and the preceding event cursor.
    pub(crate) async fn prompt_with_cursor(
        self: &Arc<Self>,
        task_id: &str,
        content: Vec<ContentBlock>,
    ) -> Result<(TurnId, u64)> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        let _activity = self.registry.try_activity(&task.provider)?;
        let after_seq = task.last_event_seq;
        let turn_id = self.prompt_locked(task, content).await?;
        Ok((turn_id, after_seq))
    }

    async fn prompt_locked(
        self: &Arc<Self>,
        mut task: Task,
        content: Vec<ContentBlock>,
    ) -> Result<TurnId> {
        let id = task.id.clone();
        let task_id = id.as_str();
        if task_is_active(&task.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Task '{task_id}' already has a turn in progress"),
            ));
        }
        // Fail fast for disabled/unregistered providers before persisting a dirty turn.
        self.registry.get(&task.provider)?;

        // First-layer guard against JSON-RPC -32602 session corruption when a PromptReply
        // questionnaire (e.g. Antigravity ask_question) is awaiting an answer:
        // reject image attachments BEFORE persisting TurnStarted or altering task status,
        // and auto-resolve pending PromptReply questionnaires on manual plain-text replies.
        self.event_bus.flush().await;
        let has_image = content
            .iter()
            .any(|block| matches!(block, ContentBlock::Image { .. }));
        let mut pending_prompt_questions = self.questions.take_pending_prompt_replies(task_id);
        if pending_prompt_questions.is_empty() {
            pending_prompt_questions =
                find_persisted_pending_prompt_questions(&self.store, &task).await?;
        }
        if !pending_prompt_questions.is_empty() {
            if has_image {
                for (q, q_turn_id) in pending_prompt_questions {
                    self.questions.add_pending(q, q_turn_id);
                }
                return Err(BraidError::new(
                    "invalid_input",
                    "当前有待回答问卷，暂不支持附带图片回复。请先移除图片附件，或直接通过上方问卷卡片提交。",
                ));
            }
            let plain_reply = extract_plain_text_reply(&content);
            for (q, q_turn_id) in pending_prompt_questions {
                let auto_answers = build_manual_text_answers(&q.questions, plain_reply.as_deref());
                self.event_bus
                    .publish_immediate(
                        task_id.to_owned(),
                        q_turn_id,
                        TaskEvent::QuestionResolved {
                            request_id: q.request_id,
                            answers: auto_answers,
                            dismissed: false,
                        },
                    )
                    .await?;
            }
            task = self.get_task(task_id).await?;
        }

        if task.status == TaskStatus::Failed {
            self.reset_session_for_prompt(task_id).await;
            task.status = TaskStatus::Disconnected;
        }
        if task.status == TaskStatus::Disconnected {
            self.sessions.write().remove(task_id);
        }

        // User follow-up prompt on a previously managed Bot task constitutes explicit takeover:
        // detach the managed first-turn guard and restore ordinary crash/auto-retry behavior.
        self.managed_bot_turns.lock().remove(task_id);
        self.lifecycle.clear_no_auto_retry(task_id);

        let turn_id = Ulid::generate().to_string();
        let queued_entry = QueuedTask {
            task_id: task.id.clone(),
            provider_id: task.provider.clone(),
            turn_id: Some(turn_id.clone()),
            content: content.clone(),
            is_new_task: false,
        };

        let outcome = self
            .scheduler
            .try_acquire_or_enqueue(queued_entry.clone())
            .await?;
        if let Err(err) = self
            .persist_prepared_prompt(&mut task, &turn_id, &content, false)
            .await
        {
            match outcome {
                AcquireOutcome::Acquired => {
                    self.scheduler.release(task_id);
                }
                AcquireOutcome::Queued { .. } => {
                    self.scheduler.cancel_queued(task_id);
                }
            }
            return Err(err);
        }
        self.prepared_starts.lock().insert(
            task_id.to_owned(),
            Arc::new(PreparedStart {
                turn_id: turn_id.clone(),
                cancelled: AtomicBool::new(false),
            }),
        );
        self.lifecycle.touch_activity(task_id);

        match outcome {
            AcquireOutcome::Acquired => {
                // Persist, broadcast and return before any probe/resume/snapshot work happens.
                self.spawn_queued_task(queued_entry);
                Ok(turn_id)
            }
            AcquireOutcome::Queued { ahead } => {
                self.publish_best_effort(
                    task_id.to_owned(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: TaskScheduler::queue_notice_message(ahead),
                    },
                )
                .await;
                let latest = self.get_task(task_id).await.unwrap_or(task);
                self.event_bus.broadcast_task_updated(latest);
                Ok(turn_id)
            }
        }
    }

    /// Persists the user message and `Starting` state before provider startup begins.
    async fn persist_prepared_prompt(
        &self,
        task: &mut Task,
        turn_id: &str,
        content: &[ContentBlock],
        flush_event_bus: bool,
    ) -> Result<()> {
        self.maybe_apply_prompt_fallback_title(task, content)
            .await?;
        if flush_event_bus {
            // Flush prior incremental events so the pre-written TurnStarted gets a strictly
            // monotonic seq and is immediately visible to task_events readers.
            self.event_bus.flush().await;
        }
        let started_at = now_ms();
        let (turn, envelope, updated) = match self
            .store
            .events()
            .prepare_turn(&task.id, turn_id, content.to_vec(), started_at)
            .await
        {
            Ok(prepared) => prepared,
            Err(error) => {
                report_persistence_failure(&self.event_bus, &task.id, "turn start", &error).await;
                return Err(map_store_error(error));
            }
        };
        self.event_bus.note_turn_started(
            &task.id,
            turn_id.to_owned(),
            turn.idx,
            extract_fallback_title(content),
        );
        self.event_bus
            .broadcast_prepared_turn(envelope, turn_id.to_owned());
        *task = updated.clone();
        self.event_bus.broadcast_task_updated(updated);
        Ok(())
    }

    async fn reset_session_for_prompt(&self, task_id: &str) {
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        self.event_bus.clear_active_turn(task_id);
        self.scheduler.release(task_id);
        let old_session = self.sessions.write().remove(task_id);
        if let Some(session) = old_session
            && let Err(err) = session.shutdown().await
        {
            warn!(%err, "Provider session shutdown failed");
        }
        self.event_bus.flush().await;
        self.lifecycle.record_turn_success(task_id);
    }

    /// Spawns [`Self::execute_queued_task`] under a panic-catching supervisor so an
    /// unexpected provider panic can never leave a task silently wedged in `Starting`/`Running`.
    pub(crate) fn spawn_queued_task(self: &Arc<Self>, queued: QueuedTask) {
        let sessions = Arc::clone(self);
        let task_id = queued.task_id.clone();
        let turn_id = queued.turn_id.clone();
        tokio::spawn(async move {
            let runner = Arc::clone(&sessions);
            let handle = tokio::spawn(async move {
                runner.execute_queued_task(queued).await;
            });
            if let Err(join_err) = handle.await
                && join_err.is_panic()
            {
                let panic_msg = panic_payload_message(join_err.into_panic());
                error!(
                    task_id = %task_id,
                    turn_id = ?turn_id,
                    panic = %panic_msg,
                    "Background task execution panicked; recovering task into Failed state"
                );
                let prepared = sessions
                    .prepared_starts
                    .lock()
                    .get(&task_id)
                    .cloned()
                    .filter(|start| turn_id.as_deref().is_none_or(|t| start.turn_id == t));
                let effective_turn =
                    turn_id.or_else(|| prepared.as_ref().map(|start| start.turn_id.clone()));
                // Tear down any orphaned live session so panics never leak idle subprocesses.
                let old_session = sessions.sessions.write().remove(&task_id);
                if let Some(session) = old_session
                    && let Err(err) = session.shutdown().await
                {
                    warn!(%err, "Provider session shutdown failed");
                }
                sessions
                    .cleanup_failed_start(
                        &task_id,
                        effective_turn.as_deref(),
                        prepared.as_deref(),
                        BraidError::new(
                            BraidError::INTERNAL,
                            format!("任务后台执行发生内部异常：{panic_msg}"),
                        ),
                    )
                    .await;
            }
        });
    }

    /// Executes a queued task after [`TaskScheduler`] has admitted it into the active set.
    pub(crate) async fn execute_queued_task(&self, queued: QueuedTask) {
        let activity = self.registry.activity_lock(&queued.provider_id);
        let _activity = activity.read().await;
        let task_id = queued.task_id.clone();
        let turn_id = queued.turn_id.clone();
        let task_lock = self.task_lock(&task_id);
        let _guard = task_lock.lock().await;

        let Ok(Some(task)) = self.store.tasks().get(&task_id).await else {
            self.scheduler.release(&task_id);
            return;
        };
        if task.status != TaskStatus::Starting {
            // The turn was cancelled or completed before it was admitted to the active set.
            if let Some(turn_id) = turn_id.as_deref() {
                self.remove_prepared_start(&task_id, turn_id);
                self.event_bus.clear_prepared_turn(&task_id, turn_id);
            }
            self.scheduler.release(&task_id);
            return;
        }

        let prepared = self
            .prepared_starts
            .lock()
            .get(&task_id)
            .cloned()
            .filter(|start| turn_id.as_deref().is_none_or(|turn| start.turn_id == turn));
        let dispatch_turn_id = turn_id
            .clone()
            .or_else(|| prepared.as_ref().map(|start| start.turn_id.clone()));

        let managed_state = self
            .managed_bot_turns
            .lock()
            .get(&task_id)
            .cloned()
            .filter(|state| dispatch_turn_id.as_deref() == Some(state.turn_id.as_str()));
        if let Some(ref state) = managed_state {
            let cancelled_mem = state.cancelled.load(Ordering::Acquire)
                || prepared
                    .as_ref()
                    .is_some_and(|start| start.cancelled.load(Ordering::Acquire));
            let cancelled_db = self
                .store
                .bots()
                .get_step_runtime_meta(&state.step_id)
                .await
                .ok()
                .flatten()
                .is_some_and(|meta| meta.cancel_requested_at.is_some());
            if cancelled_mem || cancelled_db {
                state.cancelled.store(true, Ordering::Release);
                if let Some(start) = prepared.as_ref() {
                    start.cancelled.store(true, Ordering::Release);
                }
                self.remove_prepared_start(&task_id, &state.turn_id);
                self.event_bus.clear_prepared_turn(&task_id, &state.turn_id);
                self.scheduler.release(&task_id);
                self.publish_best_effort(
                    task_id.clone(),
                    Some(state.turn_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id: state.turn_id.clone(),
                        stop_reason: StopReason::Cancelled,
                        usage: None,
                        duration_ms: 0,
                    },
                )
                .await;
                return;
            }
        }

        let res = if queued.is_new_task {
            self.start_new_task_session_and_prompt(&task, queued.content, prepared.as_deref())
                .await
                .map(|_| ())
        } else {
            self.connect_and_dispatch_prompt(
                task,
                dispatch_turn_id
                    .clone()
                    .unwrap_or_else(|| Ulid::generate().to_string()),
                queued.content,
            )
            .await
            .map(|_| ())
        };

        match res {
            Ok(()) => {
                // The turn is running now; cancellation should use the live provider session.
                if let Some(turn_id) = dispatch_turn_id.as_deref() {
                    self.remove_prepared_start(&task_id, turn_id);
                }
                // If a managed Bot turn was cancelled mid-start while this task held `task_lock`,
                // ensure `TurnCompleted(Cancelled)` is persisted and the scheduler slot is released.
                if let Some(ref state) = managed_state
                    && state.cancelled.load(Ordering::Acquire)
                    && self
                        .store
                        .tasks()
                        .get(&task_id)
                        .await
                        .ok()
                        .flatten()
                        .is_some_and(|t| t.status == TaskStatus::Starting)
                {
                    self.event_bus.clear_prepared_turn(&task_id, &state.turn_id);
                    self.scheduler.release(&task_id);
                    self.publish_best_effort(
                        task_id.clone(),
                        Some(state.turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id: state.turn_id.clone(),
                            stop_reason: StopReason::Cancelled,
                            usage: None,
                            duration_ms: 0,
                        },
                    )
                    .await;
                }
            }
            Err(err) => {
                self.cleanup_failed_start(
                    &task_id,
                    dispatch_turn_id.as_deref(),
                    prepared.as_deref(),
                    err,
                )
                .await;
            }
        }
    }

    /// Releases scheduler/prepared state and leaves a failed start in a retryable state.
    async fn cleanup_failed_start(
        &self,
        task_id: &str,
        turn_id: Option<&str>,
        prepared: Option<&PreparedStart>,
        err: BraidError,
    ) {
        let cancelled = prepared.is_some_and(|start| start.cancelled.load(Ordering::Acquire))
            || self
                .get_task(task_id)
                .await
                .is_ok_and(|task| task.status == TaskStatus::Cancelled);

        self.scheduler.release(task_id);
        if let Some(turn_id) = turn_id {
            self.remove_prepared_start(task_id, turn_id);
            let reason = if cancelled {
                StopReason::Cancelled
            } else {
                StopReason::Error
            };
            finish_interrupted_turn(&self.store, &self.event_bus, task_id, turn_id, reason).await;
            self.event_bus.clear_prepared_turn(task_id, turn_id);
        }
        self.event_bus.clear_active_turn(task_id);

        warn!(
            task_id = %task_id,
            error = %err,
            cancelled,
            "Failed to start admitted queued task"
        );
        if cancelled {
            return;
        }

        self.event_bus.flush().await;
        if self
            .get_task(task_id)
            .await
            .is_ok_and(|task| task.status != TaskStatus::Failed)
        {
            self.publish_best_effort(
                task_id.to_owned(),
                turn_id.map(str::to_owned),
                TaskEvent::Error {
                    message: err.message,
                    recoverable: true,
                    raw: None,
                },
            )
            .await;
        }
    }

    /// Marks an in-flight prepared turn as cancelled, returning it only for the first caller.
    fn mark_prepared_cancelled(&self, task_id: &str) -> Option<Arc<PreparedStart>> {
        let start = self.prepared_starts.lock().get(task_id).cloned()?;
        (!start.cancelled.swap(true, Ordering::AcqRel)).then_some(start)
    }

    /// Removes the prepared marker only when it still belongs to `turn_id`.
    fn remove_prepared_start(&self, task_id: &str, turn_id: &str) {
        let mut starts = self.prepared_starts.lock();
        if starts
            .get(task_id)
            .is_some_and(|start| start.turn_id == turn_id)
        {
            starts.remove(task_id);
        }
    }

    /// Cancels a turn that was persisted but has not finished provider dispatch yet.
    async fn cancel_prepared_start(&self, task_id: &str, start: Arc<PreparedStart>) -> Result<()> {
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        self.lifecycle.touch_activity(task_id);
        let was_queued = self.scheduler.cancel_queued(task_id);
        let was_active = self.scheduler.release(task_id);
        // A queued turn that never reached execute_queued_task will not clean itself up.
        if was_queued && !was_active {
            self.remove_prepared_start(task_id, &start.turn_id);
        }
        let session = self.sessions.write().remove(task_id);
        if let Some(session) = session
            && let Err(err) = session.shutdown().await
        {
            warn!(%err, "Provider session shutdown failed");
        }
        self.event_bus.clear_prepared_turn(task_id, &start.turn_id);
        self.event_bus
            .publish_immediate(
                task_id.to_owned(),
                Some(start.turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id: start.turn_id.clone(),
                    stop_reason: StopReason::Cancelled,
                    usage: None,
                    duration_ms: 0,
                },
            )
            .await?;
        if was_queued && !was_active {
            self.publish_best_effort(
                task_id.to_owned(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: "已取消排队。".into(),
                },
            )
            .await;
        }
        Ok(())
    }

    async fn steerable_session(&self, task_id: &str) -> Result<Option<Arc<dyn ProviderSession>>> {
        let task = self.get_task(task_id).await?;
        if task.status != TaskStatus::Running
            || task.archived
            || self.approvals.has_pending(task_id)
            || self.questions.has_pending_blocking(task_id)
            || self.questions.has_pending_prompt_reply(task_id)
        {
            return Ok(None);
        }
        Ok(self.sessions.read().get(task_id).cloned())
    }

    /// Wait for prepared starts to finish their initial provider request before probing.
    pub async fn steering_turn(&self, task_id: &str) -> Result<Option<TurnId>> {
        let lock = self.task_lock(task_id);
        let _guard = lock.lock().await;
        self.event_bus.flush().await;
        Ok(self
            .steerable_session(task_id)
            .await?
            .and_then(|session| session.steering_turn()))
    }

    /// Serialize with cancel and new prompts. Never replay an ambiguous delivery.
    pub async fn steer(&self, task_id: &str, turn_id: &str, text: &str) -> Result<()> {
        let text = text.trim();
        if text.is_empty() || text.starts_with('/') {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Steering requires plain text, not a command",
            ));
        }
        let lock = self.task_lock(task_id);
        let _guard = lock.lock().await;
        self.event_bus.flush().await;
        let session = self
            .steerable_session(task_id)
            .await?
            .filter(|session| session.steering_turn().as_deref() == Some(turn_id))
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::CONFLICT,
                    "Turn is no longer available for steering",
                )
            })?;
        session.steer(turn_id, text).await?;
        // Delivery has succeeded. A persistence failure must not invite a duplicate retry.
        self.publish_best_effort(
            task_id.to_owned(),
            Some(turn_id.to_owned()),
            TaskEvent::TurnSteered {
                text: text.to_owned(),
            },
        )
        .await;
        Ok(())
    }

    /// Cancels the currently running or queued turn for a task.
    pub async fn cancel(&self, task_id: &str) -> Result<()> {
        // Prepared starts must cancel without waiting for the background resume/start lock.
        let marked = self.mark_prepared_cancelled(task_id);
        if let Some(start) = marked.clone() {
            let task = self.get_task(task_id).await?;
            if task.status == TaskStatus::Starting {
                return self.cancel_prepared_start(task_id, start).await;
            }
            // The turn already reached the provider; prefer its graceful cancel path below.
        }

        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        // A prompt may have persisted its prepared turn while we waited for the lock.
        if marked.is_none()
            && let Some(start) = self.mark_prepared_cancelled(task_id)
            && task.status == TaskStatus::Starting
        {
            return self.cancel_prepared_start(task_id, start).await;
        }
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        self.lifecycle.touch_activity(task_id);

        if self.scheduler.cancel_queued(task_id) {
            self.event_bus.clear_active_turn(task_id);
            let updated = self
                .store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Cancelled),
                        unread: Some(false),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            self.publish_best_effort(
                task_id.to_owned(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: "已取消排队。".into(),
                },
            )
            .await;
            let latest = self.get_task(task_id).await.unwrap_or(updated);
            self.event_bus.broadcast_task_updated(latest);
            return Ok(());
        }

        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
            let session_has_active_turn = session.has_active_turn();
            let cancel_res = session.cancel().await;
            if cancel_res.is_ok() && session_has_active_turn {
                return Ok(());
            }
            // If the live session already had no active turn (so it will never emit
            // `TurnCompleted`), or cancelling failed on an active task, fall through to force
            // the task out of active status so the user can never be stuck on Stop.
            if let Err(err) = cancel_res {
                if !matches!(
                    task.status,
                    TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
                ) {
                    return Err(err);
                }
                warn!(
                    task_id = %task_id,
                    error = %err,
                    "Live session cancel failed for active task; shutting down stale session and forcing Cancelled state"
                );
                self.sessions.write().remove(task_id);
                if let Err(err) = session.shutdown().await {
                    warn!(%err, "Provider session shutdown failed");
                }
            }
        }

        if matches!(
            task.status,
            TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
        ) {
            self.scheduler.release(task_id);
            let unfinished_turn = self
                .store
                .turns()
                .list_by_task(task_id)
                .await
                .inspect_err(
                    |err| warn!(%task_id, %err, "Could not load unfinished turn during cancellation"),
                )
                .ok()
                .and_then(|turns| turns.into_iter().rev().find(|t| t.ended_at.is_none()));
            if let Some(turn) = unfinished_turn {
                self.event_bus.clear_prepared_turn(task_id, &turn.id);
                self.event_bus
                    .publish_immediate(
                        task_id.to_owned(),
                        Some(turn.id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id: turn.id,
                            stop_reason: StopReason::Cancelled,
                            usage: None,
                            duration_ms: now_ms().saturating_sub(turn.started_at).max(0) as u64,
                        },
                    )
                    .await?;
            } else {
                self.event_bus.clear_active_turn(task_id);
                let updated = self
                    .store
                    .tasks()
                    .update_runtime(
                        task_id,
                        TaskRuntimePatch {
                            status: Some(TaskStatus::Cancelled),
                            unread: Some(true),
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(map_store_error)?;
                self.event_bus.broadcast_task_updated(updated);
            }
        }

        Ok(())
    }

    /// Forcefully stops any prepared, queued, or live provider session so a worktree can be
    /// cleanly discarded (especially on Windows where live child processes hold directory handles).
    pub(crate) async fn force_stop_for_cleanup(&self, task_id: &str) -> Result<Task> {
        self.mark_prepared_cancelled(task_id);
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        self.prepared_starts.lock().remove(task_id);
        self.scheduler.remove_task(task_id);
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        self.event_bus.clear_active_turn(task_id);

        let old_session = self.sessions.write().remove(task_id);
        if let Some(session) = old_session {
            if let Err(err) = session.cancel().await {
                warn!(%err, "Provider session cancel failed");
            }
            if let Err(err) = session.shutdown().await {
                warn!(
                    task_id = %task_id,
                    error = %err,
                    "Failed to shut down provider session during comparison cleanup"
                );
            }
        }

        if task_is_active(&task.status) {
            let updated = self
                .store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Cancelled),
                        unread: Some(false),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            self.event_bus.broadcast_task_updated(updated.clone());
            return Ok(updated);
        }

        Ok(task)
    }

    /// Switches the active model for a task.
    pub async fn set_model(&self, task_id: &str, model: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        self.event_bus.flush().await;
        let task = self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);
        let live_session = self.sessions.read().get(task_id).cloned();
        if task.status != TaskStatus::Failed
            && let Some(session) = live_session
        {
            session.set_model(model).await?;
        }

        let updated = self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    model: Some(Some(model.to_owned())),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_task_updated(updated);
        Ok(())
    }

    /// Switches the active mode for a task.
    pub async fn set_mode(&self, task_id: &str, mode: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);
        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
            self.event_bus.flush().await;
            session.set_mode(mode).await?;
        }

        let updated = self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    mode: Some(Some(mode.to_owned())),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_task_updated(updated);
        Ok(())
    }

    /// Switches the active reasoning effort for a task (`None` resets to model default).
    pub async fn set_effort(
        &self,
        task_id: &str,
        effort: Option<braid_protocol::Effort>,
    ) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);
        let live_session = self.sessions.read().get(task_id).cloned();
        if task.status != TaskStatus::Failed
            && let Some(session) = live_session
        {
            session.set_effort(effort.clone()).await?;
        }

        let updated = self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    effort: Some(effort),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_task_updated(updated);
        Ok(())
    }

    /// Applies an IPC metadata patch to a task and broadcasts [`crate::CoreEvent::TaskUpdated`].
    pub async fn update_task(&self, task_id: &str, patch: TaskPatch) -> Result<Task> {
        let task_lock = patch
            .approval_policy
            .as_ref()
            .map(|_| self.task_lock(task_id));
        let _guard = match &task_lock {
            Some(lock) => Some(lock.lock().await),
            None => None,
        };
        let switching_policy = if let Some(policy) = &patch.approval_policy {
            let task = self.get_task(task_id).await?;
            let changing = policy != &task.approval_policy;
            if changing && task_is_active(&task.status) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "任务运行中暂不可修改权限策略，请等待当前轮次结束或停止后再切换",
                ));
            }
            changing
        } else {
            false
        };
        let archiving = patch.archived == Some(true);
        if patch.title.is_some() {
            self.event_bus.mark_explicit_title(task_id);
        }
        let mut updated = self
            .store
            .tasks()
            .update(task_id, patch)
            .await
            .map_err(map_store_error)?;
        if switching_policy {
            let old_session = self.sessions.write().remove(task_id);
            if let Some(session) = old_session {
                if let Err(err) = session.shutdown().await {
                    warn!(task_id, error = %err, "Failed to shut down session after approval policy change");
                }
                if updated.provider_session_id.is_some() {
                    updated = self
                        .store
                        .tasks()
                        .update_runtime(
                            task_id,
                            TaskRuntimePatch {
                                status: Some(TaskStatus::Disconnected),
                                ..Default::default()
                            },
                        )
                        .await
                        .map_err(map_store_error)?;
                }
            }
        }
        if archiving && let Some(wt) = &updated.worktree {
            self.publish_best_effort(
                    updated.id.clone(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: format!(
                            "任务已归档，关联的 worktree 分支 {} 仍保留；如需释放空间可在 Changes 面板丢弃该 worktree。",
                            wt.branch
                        ),
                    },
                )
                .await;
            let refreshed = self.get_task(task_id).await.unwrap_or(updated);
            self.event_bus.broadcast_task_updated(refreshed.clone());
            return Ok(refreshed);
        }
        self.event_bus.broadcast_task_updated(updated.clone());
        Ok(updated)
    }

    /// Shuts down any live provider session, cleans up any attached worktree, clears in-memory state, and deletes the task.
    pub async fn delete_task(&self, task_id: &str) -> Result<()> {
        self.mark_prepared_cancelled(task_id);
        let task_lock = self.task_lock(task_id);
        let guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        self.prepared_starts.lock().remove(task_id);
        let removed_bot_turn = self.managed_bot_turns.lock().remove(task_id);

        self.scheduler.remove_task(task_id);
        self.lifecycle.remove_task(task_id);

        let old_session = self.sessions.write().remove(task_id);
        if let Some(session) = old_session
            && let Err(err) = session.shutdown().await
        {
            warn!(task_id = %task_id, error = %err, "Failed to shut down provider session during delete");
        }

        self.approvals.clear_task_all(task_id);
        self.questions.clear_task_all(task_id);
        self.event_bus.discard_pending(task_id.to_owned()).await;
        self.event_bus.remove_task_meta(task_id);

        let _ownership = self.worktree_ownership.lock().await;
        // Read the surviving SQLite references while the handoff/cleanup lock is held.
        let shared = self.has_shared_worktree(&task).await?;
        self.store
            .tasks()
            .delete(task_id)
            .await
            .map_err(map_store_error)?;
        if let Some(state) = removed_bot_turn {
            state.deleted.store(true, Ordering::Release);
            state.deleted_notify.notify_waiters();
        }
        if !shared {
            self.worktrees.cleanup_deleted_task(&task).await;
        }

        drop(guard);
        self.task_locks.lock().remove(task_id);
        Ok(())
    }

    /// Recovers a failed or disconnected task by restarting/resuming its provider session.
    pub async fn retry(&self, task_id: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        let _activity = self.registry.try_activity(&task.provider)?;
        if task_is_active(&task.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Cannot retry task '{task_id}' while a turn is active"),
            ));
        }

        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        self.event_bus.clear_active_turn(task_id);
        self.scheduler.release(task_id);

        let old_session = self.sessions.write().remove(task_id);
        if let Some(old_session) = old_session
            && let Err(err) = old_session.shutdown().await
        {
            warn!(%err, "Provider session shutdown failed");
        }

        self.reconnect_session(task, None).await?;

        self.publish_best_effort(
            task_id.to_owned(),
            None,
            TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: "会话已重新启动，可继续发送消息。".into(),
            },
        )
        .await;

        let ready = self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Idle),
                    unread: Some(false),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;
        self.lifecycle.touch_activity(task_id);
        self.event_bus.broadcast_task_updated(ready);
        Ok(())
    }

    /// Attempts an automatic crash retry only if the task's consecutive crash circuit breaker
    /// has not tripped. Returns `Ok(false)` when automatic retry is blocked by the breaker
    /// or when the task is still on its managed Bot first turn.
    pub async fn try_auto_retry(&self, task_id: &str) -> Result<bool> {
        if !self.lifecycle.can_auto_retry(task_id) {
            return Ok(false);
        }
        // Persistent safeguard (survives app restarts): never auto-retry a managed Bot first turn.
        if let Ok(Some(step)) = self.store.bots().get_step_by_task_id(task_id).await
            && let Ok(turns) = self.store.turns().list_by_task(task_id).await
            && turns.len() <= 1
            && turns
                .first()
                .is_none_or(|t| step.turn_id.as_deref() == Some(t.id.as_str()))
        {
            return Ok(false);
        }
        self.retry(task_id).await?;
        Ok(true)
    }

    /// Inspects whether a specific managed `(task_id, turn_id)` is still queued, preparing,
    /// running, awaiting approval/question, inactive, deleted, or unverified (`Unknown`).
    pub(crate) async fn is_managed_turn_active(
        &self,
        task_id: &str,
        turn_id: &str,
    ) -> Result<ManagedTurnActivity> {
        let task_lock = self.task_lock(task_id);
        let guard = match task_lock.try_lock() {
            Ok(guard) => Some(guard),
            Err(_) => {
                // `execute_queued_task` holds `task_lock` while `provider.start` runs.
                if self
                    .prepared_starts
                    .lock()
                    .get(task_id)
                    .is_some_and(|start| start.turn_id == turn_id)
                {
                    return Ok(ManagedTurnActivity::Preparing);
                }
                Some(task_lock.lock().await)
            }
        };
        let _guard = guard;

        let Some(task) = self
            .store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?
        else {
            return Ok(ManagedTurnActivity::TaskDeleted);
        };

        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;
        let managed_turn = turns.iter().find(|t| t.id == turn_id);
        let later_turn_exists = turns
            .iter()
            .any(|t| t.id != turn_id && managed_turn.is_none_or(|m| t.idx > m.idx));
        if later_turn_exists {
            return Ok(ManagedTurnActivity::Inactive);
        }

        if let Some(mt) = managed_turn
            && mt.ended_at.is_some()
        {
            if mt.stop_reason == Some(StopReason::Error)
                && crate::ssh::provider_host(&task.provider).is_some()
                && self
                    .turn_had_ssh_disconnect_without_completion(task_id, turn_id)
                    .await
            {
                return Ok(ManagedTurnActivity::Unknown);
            }
            return Ok(ManagedTurnActivity::Inactive);
        }

        if self.scheduler.is_queued_turn(task_id, turn_id) {
            return Ok(ManagedTurnActivity::Queued);
        }

        if self
            .prepared_starts
            .lock()
            .get(task_id)
            .is_some_and(|start| start.turn_id == turn_id)
        {
            return Ok(ManagedTurnActivity::Preparing);
        }

        if let Some(pending) = self
            .approvals
            .list_pending()
            .into_iter()
            .find(|p| p.task_id == task_id)
        {
            return Ok(ManagedTurnActivity::WaitingApproval {
                request_id: Some(pending.request_id),
            });
        }

        if let Some(pending) = self
            .questions
            .list_pending()
            .into_iter()
            .find(|q| q.task_id == task_id && q.mode == QuestionReplyMode::BlockingRpc)
        {
            return Ok(ManagedTurnActivity::WaitingQuestion {
                request_id: Some(pending.request_id),
            });
        }

        let live_session = self.sessions.read().get(task_id).cloned();
        let active_bus_turn = self.event_bus.active_turn_id(task_id);
        let is_remote = crate::ssh::provider_host(&task.provider).is_some();

        match live_session {
            Some(session) => {
                if active_bus_turn.as_deref() == Some(turn_id) || task_is_active(&task.status) {
                    if session.has_active_turn() {
                        Ok(ManagedTurnActivity::Running)
                    } else if task_is_active(&task.status) {
                        Ok(ManagedTurnActivity::Unknown)
                    } else {
                        Ok(ManagedTurnActivity::Inactive)
                    }
                } else {
                    Ok(ManagedTurnActivity::Inactive)
                }
            }
            None => match task.status {
                TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval => {
                    Ok(ManagedTurnActivity::Unknown)
                }
                TaskStatus::Disconnected => {
                    if is_remote {
                        Ok(ManagedTurnActivity::Unknown)
                    } else {
                        Ok(ManagedTurnActivity::Inactive)
                    }
                }
                TaskStatus::Idle | TaskStatus::Failed | TaskStatus::Cancelled => {
                    Ok(ManagedTurnActivity::Inactive)
                }
            },
        }
    }

    /// Cancels ONLY the exact managed `(task_id, turn_id)` inside the per-task lock.
    ///
    /// Guarantees:
    /// - Checks turn ownership and executes cancellation under the same `task_lock` so a stale
    ///   cancel request can never interrupt a user's later takeover turn.
    /// - Never touches ordinary non-Bot tasks or sibling tasks sharing a provider process pool.
    /// - Never fabricates `Stopped` when cancellation times out, SSH disconnects, or process
    ///   state is unknown (returns [`ManagedCancelOutcome::Unverified`]).
    pub(crate) async fn cancel_managed_turn(
        &self,
        task_id: &str,
        turn_id: &str,
        wait_timeout: Duration,
    ) -> Result<ManagedCancelOutcome> {
        // Flip turn-scoped atomic cancellation flags immediately so an in-flight `provider.start`
        // or queued start observing `task_lock` aborts as soon as possible.
        if let Some(state) = self.managed_bot_turns.lock().get(task_id).cloned()
            && state.turn_id == turn_id
        {
            state.cancelled.store(true, Ordering::Release);
        }
        if let Some(start) = self.prepared_starts.lock().get(task_id).cloned()
            && start.turn_id == turn_id
        {
            start.cancelled.store(true, Ordering::Release);
        }
        let dequeued_early = self.scheduler.cancel_queued_turn(task_id, turn_id);

        let task_lock = self.task_lock(task_id);
        let started_wait = tokio::time::Instant::now();
        let lock_wait = if wait_timeout.is_zero() {
            Duration::from_millis(50)
        } else {
            wait_timeout
        };
        let Ok(guard) = tokio::time::timeout(lock_wait, task_lock.lock()).await else {
            return Ok(if wait_timeout.is_zero() {
                ManagedCancelOutcome::CancelRequested {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                }
            } else {
                ManagedCancelOutcome::Unverified {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                    reason_code: braid_protocol::BotReasonCode::StopUnverified,
                    message: "等待任务锁取消托管回合超时，进程状态待核实。".into(),
                }
            });
        };

        self.event_bus.flush().await;
        let Some(task) = self
            .store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?
        else {
            return Ok(ManagedCancelOutcome::TaskDeleted {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
            });
        };

        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;
        let managed_turn = turns.iter().find(|t| t.id == turn_id);
        let later_turn_exists = turns
            .iter()
            .any(|t| t.id != turn_id && managed_turn.is_none_or(|m| t.idx > m.idx));
        let active_bus_turn = self.event_bus.active_turn_id(task_id);
        let prepared_turn = self
            .prepared_starts
            .lock()
            .get(task_id)
            .map(|p| p.turn_id.clone());
        let queued_other = self
            .scheduler
            .queued_turn_id(task_id)
            .is_some_and(|queued_tid| queued_tid != turn_id);

        // Strict turn-ownership gate under `task_lock`: never disturb a user's takeover turn.
        if later_turn_exists
            || active_bus_turn
                .as_deref()
                .is_some_and(|active_tid| active_tid != turn_id)
            || prepared_turn
                .as_deref()
                .is_some_and(|prep_tid| prep_tid != turn_id)
            || queued_other
        {
            return Ok(ManagedCancelOutcome::TurnNotOwned {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
                taken_over: later_turn_exists,
                managed_turn_stop_reason: managed_turn.and_then(|t| t.stop_reason.clone()),
            });
        }

        let is_remote = crate::ssh::provider_host(&task.provider).is_some();

        // Check if our managed turn already ended cleanly before we needed to cancel.
        if let Some(mt) = managed_turn
            && mt.ended_at.is_some()
            && !dequeued_early
        {
            if mt.stop_reason == Some(StopReason::Cancelled) {
                return Ok(ManagedCancelOutcome::Stopped {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                });
            }
            if mt.stop_reason == Some(StopReason::Error)
                && is_remote
                && self
                    .turn_had_ssh_disconnect_without_completion(task_id, turn_id)
                    .await
            {
                return Ok(ManagedCancelOutcome::Unverified {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                    reason_code: braid_protocol::BotReasonCode::StopUnverified,
                    message: "SSH 连接已断开，无法确认远端托管回合已停止。".into(),
                });
            }
            return Ok(ManagedCancelOutcome::AlreadyFinished {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
                stop_reason: mt.stop_reason.clone(),
            });
        }

        // Case 1: Cancelled while queued in TaskScheduler.
        if dequeued_early || self.scheduler.cancel_queued_turn(task_id, turn_id) {
            self.remove_prepared_start(task_id, turn_id);
            self.approvals.clear_task_pending(task_id);
            self.questions.clear_task_blocking(task_id);
            self.event_bus.clear_prepared_turn(task_id, turn_id);
            self.scheduler.release(task_id);
            self.event_bus
                .publish_immediate(
                    task_id.to_owned(),
                    Some(turn_id.to_owned()),
                    TaskEvent::TurnCompleted {
                        turn_id: turn_id.to_owned(),
                        stop_reason: StopReason::Cancelled,
                        usage: None,
                        duration_ms: 0,
                    },
                )
                .await?;
            self.publish_best_effort(
                task_id.to_owned(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: "已取消排队。".into(),
                },
            )
            .await;
            return Ok(ManagedCancelOutcome::Stopped {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
            });
        }

        // Case 2: Cancelled while in `Starting` (prepared before live turn dispatch).
        if task.status == TaskStatus::Starting
            && (prepared_turn.as_deref() == Some(turn_id) || managed_turn.is_some())
        {
            self.remove_prepared_start(task_id, turn_id);
            self.approvals.clear_task_pending(task_id);
            self.questions.clear_task_blocking(task_id);
            self.event_bus.clear_prepared_turn(task_id, turn_id);
            self.scheduler.release(task_id);
            let old_session = self.sessions.write().remove(task_id);
            if let Some(session) = old_session
                && let Err(err) = session.shutdown().await
            {
                warn!(task_id, error = %err, "Failed to shut down prepared managed bot session");
            }
            self.event_bus
                .publish_immediate(
                    task_id.to_owned(),
                    Some(turn_id.to_owned()),
                    TaskEvent::TurnCompleted {
                        turn_id: turn_id.to_owned(),
                        stop_reason: StopReason::Cancelled,
                        usage: None,
                        duration_ms: 0,
                    },
                )
                .await?;
            return Ok(ManagedCancelOutcome::Stopped {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
            });
        }

        // Case 3: Active live turn (`Running` or `AwaitingApproval` / `WaitingQuestion`).
        if !task_is_active(&task.status) {
            if task.status == TaskStatus::Cancelled {
                return Ok(ManagedCancelOutcome::Stopped {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                });
            }
            if managed_turn.is_some_and(|t| t.ended_at.is_none()) {
                return Ok(ManagedCancelOutcome::Unverified {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                    reason_code: braid_protocol::BotReasonCode::StopUnverified,
                    message: "托管回合未记录终态且无活动会话，状态待核实。".into(),
                });
            }
            return Ok(ManagedCancelOutcome::AlreadyFinished {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
                stop_reason: managed_turn.and_then(|t| t.stop_reason.clone()),
            });
        }

        let live_session = self.sessions.read().get(task_id).cloned();
        let Some(session) = live_session else {
            return Ok(ManagedCancelOutcome::Unverified {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
                reason_code: braid_protocol::BotReasonCode::StopUnverified,
                message: "找不到活动会话句柄，无法确认托管回合已停止。".into(),
            });
        };

        // Subscribe BEFORE invoking `session.cancel()` so immediate `TurnCompleted` cannot be missed.
        let mut bus_rx = self.event_bus.subscribe();
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        self.lifecycle.touch_activity(task_id);

        let session_has_active = session.has_active_turn();
        let remaining_for_rpc = if wait_timeout.is_zero() {
            Duration::from_secs(5)
        } else {
            wait_timeout
                .saturating_sub(started_wait.elapsed())
                .max(Duration::from_millis(100))
        };
        let cancel_res = tokio::time::timeout(remaining_for_rpc, session.cancel()).await;
        match cancel_res {
            Err(_) => {
                return Ok(ManagedCancelOutcome::Unverified {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                    reason_code: braid_protocol::BotReasonCode::StopUnverified,
                    message: "发送取消指令超时，无法确认托管回合已停止。".into(),
                });
            }
            Ok(Err(err)) => {
                return Ok(ManagedCancelOutcome::Unverified {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                    reason_code: braid_protocol::BotReasonCode::StopUnverified,
                    message: format!("取消托管回合失败，进程状态待核实：{}", err.message),
                });
            }
            Ok(Ok(())) => {}
        }

        if wait_timeout.is_zero() {
            return Ok(ManagedCancelOutcome::CancelRequested {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
            });
        }

        if !session_has_active {
            self.event_bus.flush().await;
            let refreshed = self
                .store
                .turns()
                .list_by_task(task_id)
                .await
                .map_err(map_store_error)?;
            if let Some(mt) = refreshed.into_iter().find(|t| t.id == turn_id)
                && mt.ended_at.is_some()
            {
                return Ok(if mt.stop_reason == Some(StopReason::Cancelled) {
                    ManagedCancelOutcome::Stopped {
                        task_id: task_id.to_owned(),
                        turn_id: turn_id.to_owned(),
                    }
                } else {
                    ManagedCancelOutcome::AlreadyFinished {
                        task_id: task_id.to_owned(),
                        turn_id: turn_id.to_owned(),
                        stop_reason: mt.stop_reason,
                    }
                });
            }
            if !is_remote {
                self.scheduler.release(task_id);
                self.event_bus.clear_prepared_turn(task_id, turn_id);
                let started_at = managed_turn.map_or_else(now_ms, |t| t.started_at);
                self.event_bus
                    .publish_immediate(
                        task_id.to_owned(),
                        Some(turn_id.to_owned()),
                        TaskEvent::TurnCompleted {
                            turn_id: turn_id.to_owned(),
                            stop_reason: StopReason::Cancelled,
                            usage: None,
                            duration_ms: now_ms().saturating_sub(started_at).max(0) as u64,
                        },
                    )
                    .await?;
                return Ok(ManagedCancelOutcome::Stopped {
                    task_id: task_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                });
            }
        }

        // Release `task_lock` while awaiting asynchronous `TurnCompleted` confirmation from the provider.
        drop(guard);

        let deadline = started_wait + wait_timeout;
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let wait_slice = deadline.saturating_duration_since(now);
            match tokio::time::timeout(wait_slice, bus_rx.recv()).await {
                Ok(Ok(crate::event_bus::CoreEvent::TaskEvent(env))) if env.task_id == task_id => {
                    match env.event {
                        TaskEvent::TurnCompleted {
                            turn_id: tid,
                            stop_reason,
                            ..
                        } if tid == turn_id => {
                            return Ok(if stop_reason == StopReason::Cancelled {
                                ManagedCancelOutcome::Stopped {
                                    task_id: task_id.to_owned(),
                                    turn_id: turn_id.to_owned(),
                                }
                            } else {
                                ManagedCancelOutcome::AlreadyFinished {
                                    task_id: task_id.to_owned(),
                                    turn_id: turn_id.to_owned(),
                                    stop_reason: Some(stop_reason),
                                }
                            });
                        }
                        TaskEvent::Notice { message, .. }
                            if message == crate::ssh::SSH_DISCONNECT_NOTICE =>
                        {
                            return Ok(ManagedCancelOutcome::Unverified {
                                task_id: task_id.to_owned(),
                                turn_id: turn_id.to_owned(),
                                reason_code: braid_protocol::BotReasonCode::StopUnverified,
                                message: "取消期间 SSH 连接断开，无法确认远端回合已停止。".into(),
                            });
                        }
                        TaskEvent::Error { .. } => {
                            if let Some(outcome) = self
                                .check_cancel_confirmed_in_store(task_id, turn_id, is_remote)
                                .await?
                            {
                                return Ok(outcome);
                            }
                        }
                        _ => {}
                    }
                }
                Ok(Ok(crate::event_bus::CoreEvent::TaskUpdated(updated)))
                    if updated.id == task_id
                        && matches!(
                            updated.status,
                            TaskStatus::Cancelled
                                | TaskStatus::Failed
                                | TaskStatus::Idle
                                | TaskStatus::Disconnected
                        ) =>
                {
                    if let Some(outcome) = self
                        .check_cancel_confirmed_in_store(task_id, turn_id, is_remote)
                        .await?
                    {
                        return Ok(outcome);
                    }
                }
                Ok(Ok(_)) => {}
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
                    if let Some(outcome) = self
                        .check_cancel_confirmed_in_store(task_id, turn_id, is_remote)
                        .await?
                    {
                        return Ok(outcome);
                    }
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) | Err(_) => break,
            }
        }

        // Final authoritative DB re-check before reporting Unverified.
        self.event_bus.flush().await;
        if let Some(outcome) = self
            .check_cancel_confirmed_in_store(task_id, turn_id, is_remote)
            .await?
        {
            return Ok(outcome);
        }

        Ok(ManagedCancelOutcome::Unverified {
            task_id: task_id.to_owned(),
            turn_id: turn_id.to_owned(),
            reason_code: braid_protocol::BotReasonCode::StopUnverified,
            message: "等待托管回合停止确认超时，进程状态待核实。".into(),
        })
    }

    async fn check_cancel_confirmed_in_store(
        &self,
        task_id: &str,
        turn_id: &str,
        is_remote: bool,
    ) -> Result<Option<ManagedCancelOutcome>> {
        let Some(_) = self
            .store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?
        else {
            return Ok(Some(ManagedCancelOutcome::TaskDeleted {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
            }));
        };
        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;
        let Some(mt) = turns.into_iter().find(|t| t.id == turn_id) else {
            return Ok(None);
        };
        if mt.ended_at.is_none() {
            return Ok(None);
        }
        if mt.stop_reason == Some(StopReason::Cancelled) {
            return Ok(Some(ManagedCancelOutcome::Stopped {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
            }));
        }
        if mt.stop_reason == Some(StopReason::Error)
            && is_remote
            && self
                .turn_had_ssh_disconnect_without_completion(task_id, turn_id)
                .await
        {
            return Ok(Some(ManagedCancelOutcome::Unverified {
                task_id: task_id.to_owned(),
                turn_id: turn_id.to_owned(),
                reason_code: braid_protocol::BotReasonCode::StopUnverified,
                message: "取消期间 SSH 连接断开，无法确认远端回合已停止。".into(),
            }));
        }
        Ok(Some(ManagedCancelOutcome::AlreadyFinished {
            task_id: task_id.to_owned(),
            turn_id: turn_id.to_owned(),
            stop_reason: mt.stop_reason,
        }))
    }

    async fn turn_had_ssh_disconnect_without_completion(
        &self,
        task_id: &str,
        turn_id: &str,
    ) -> bool {
        let mut cursor = 0u64;
        let mut saw_disconnect = false;
        let mut saw_completion = false;
        let mut in_turn = false;
        while let Ok(page) = self.store.events().after(task_id, cursor, 1000).await {
            if page.is_empty() {
                break;
            }
            for env in &page {
                cursor = env.seq;
                match &env.event {
                    TaskEvent::TurnStarted { turn_id: tid, .. } => {
                        in_turn = tid == turn_id;
                    }
                    TaskEvent::TurnCompleted { turn_id: tid, .. } if tid == turn_id => {
                        saw_completion = true;
                        in_turn = false;
                    }
                    TaskEvent::Notice { message, .. }
                        if message == crate::ssh::SSH_DISCONNECT_NOTICE
                            && (env.turn_id.as_deref() == Some(turn_id)
                                || (env.turn_id.is_none() && in_turn)) =>
                    {
                        saw_disconnect = true;
                    }
                    _ => {}
                }
            }
            if page.len() < 1000 {
                break;
            }
        }
        saw_disconnect && !saw_completion
    }

    /// Releases idle sessions while retaining their provider session IDs for automatic resume.
    pub(crate) async fn hibernate_idle_provider_sessions(
        &self,
        provider_id: &str,
    ) -> Result<usize> {
        let tasks = self
            .list_tasks(Some(TaskFilter {
                provider: Some(provider_id.to_owned()),
                workspace_id: None,
                status: None,
                archived: None,
                query: None,
            }))
            .await?;
        let mut hibernated = 0;
        for task in tasks {
            let lock = self.task_lock(&task.id);
            let _guard = lock.lock().await;
            let Some(current) = self
                .store
                .tasks()
                .get(&task.id)
                .await
                .map_err(map_store_error)?
            else {
                continue;
            };
            if !matches!(current.status, TaskStatus::Idle | TaskStatus::Cancelled) {
                continue;
            }
            let Some(session) = self.sessions.write().remove(&task.id) else {
                continue;
            };
            if let Err(error) = session.shutdown().await {
                warn!(task_id = %task.id, %error, "Failed to close idle session before provider update");
            }
            self.lifecycle.clear_activity(&task.id);
            self.store
                .tasks()
                .update_runtime(
                    &task.id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Disconnected),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            self.event_bus
                .publish_immediate(
                    task.id.clone(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: "因更新 Agent 已自动休眠，发送消息时将自动恢复。".into(),
                    },
                )
                .await?;
            self.event_bus
                .broadcast_task_updated(self.get_task(&task.id).await?);
            hibernated += 1;
        }
        Ok(hibernated)
    }

    /// Safely detaches and shuts down any live in-memory provider session handle for `task_id`
    /// before handing control to a native external CLI, rejecting active/awaiting-approval tasks.
    pub(crate) async fn detach_active_session(&self, task_id: &str) -> Result<bool> {
        let lock = self.task_lock(task_id);
        let _guard = lock.lock().await;
        self.event_bus.flush().await;

        let task = self.get_task(task_id).await?;
        if task_is_active(&task.status)
            || self.scheduler.is_tracked(task_id)
            || self
                .approvals
                .list_pending()
                .iter()
                .any(|pending| pending.task_id == task_id)
            || self.questions.has_pending_blocking(task_id)
        {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "任务正在运行或等待审批，请先停止当前轮次后再切回原生 CLI。",
            ));
        }

        if task.archived {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "已归档任务无法在原生 CLI 中继续，请先取消归档。",
            ));
        }

        let removed = self.sessions.write().remove(task_id);
        let had_live_session = removed.is_some();
        if let Some(session) = removed
            && let Err(err) = session.shutdown().await
        {
            warn!(
                task_id = %task_id,
                error = %err,
                "Failed to shut down active session before native CLI handoff"
            );
        }
        self.lifecycle.clear_activity(task_id);

        if had_live_session || task.status == TaskStatus::Idle {
            let updated = self
                .store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Disconnected),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            if had_live_session {
                self.publish_best_effort(
                    task_id.to_owned(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message:
                            "已释放 Braid 活跃会话句柄以切回原生 CLI，完成后可同步历史或继续在 Braid 对话。"
                                .into(),
                    },
                )
                .await;
            }
            let latest = self.get_task(task_id).await.unwrap_or(updated);
            self.event_bus.broadcast_task_updated(latest);
        }

        Ok(had_live_session)
    }

    /// Sweeps live sessions and shuts down any idle/cancelled session whose inactivity
    /// exceeds `settings.idle_reclaim_minutes` (disabled when `0`), moving them to `Disconnected`.
    pub async fn reclaim_idle_sessions_once(&self) -> usize {
        let Ok(settings) = self.store.settings().get().await else {
            return 0;
        };
        let Some(timeout) = self.lifecycle.effective_idle_timeout(&settings) else {
            return 0;
        };

        let live_ids: Vec<TaskId> = self.sessions.read().keys().cloned().collect();
        let candidates = self.lifecycle.reclaim_candidates(&live_ids, timeout);
        let mut reclaimed = 0usize;

        for task_id in candidates {
            let lock = self.task_lock(&task_id);
            let Ok(_guard) = lock.try_lock() else {
                continue;
            };

            if !self.lifecycle.is_idle_expired(&task_id, timeout)
                || self.scheduler.is_tracked(&task_id)
                || self
                    .approvals
                    .list_pending()
                    .iter()
                    .any(|p| p.task_id == task_id)
                || self.questions.has_pending_blocking(&task_id)
            {
                continue;
            }

            let Ok(Some(task)) = self.store.tasks().get(&task_id).await else {
                self.sessions.write().remove(&task_id);
                self.lifecycle.clear_activity(&task_id);
                continue;
            };

            if !matches!(task.status, TaskStatus::Idle | TaskStatus::Cancelled) {
                continue;
            }

            let Some(session) = self.sessions.write().remove(&task_id) else {
                self.lifecycle.clear_activity(&task_id);
                continue;
            };

            if let Err(err) = session.shutdown().await {
                warn!(
                    task_id = %task_id,
                    error = %err,
                    "Failed to shut down idle provider session during reclamation"
                );
            }
            self.lifecycle.clear_activity(&task_id);

            let updated = match self
                .store
                .tasks()
                .update_runtime(
                    &task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Disconnected),
                        ..Default::default()
                    },
                )
                .await
            {
                Ok(task) => task,
                Err(err) => {
                    warn!(
                        task_id = %task_id,
                        error = %err,
                        "Failed to mark reclaimed session as Disconnected"
                    );
                    continue;
                }
            };

            self.publish_best_effort(
                task_id.clone(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: SessionLifecycle::idle_reclaim_notice(settings.idle_reclaim_minutes),
                },
            )
            .await;

            let latest = self.get_task(&task_id).await.unwrap_or(updated);
            self.event_bus.broadcast_task_updated(latest);
            reclaimed += 1;
        }

        reclaimed
    }

    /// Responds to a pending approval request, persists `PermissionResolved`, updates task
    /// status back to `Running` when no pending approvals remain, and forwards the choice to the session.
    pub async fn respond_approval(
        &self,
        task_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<()> {
        self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);

        if !self.approvals.contains_pending(task_id, request_id) {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Pending approval '{request_id}' not found for task '{task_id}'"),
            ));
        }

        let session = self.sessions.read().get(task_id).cloned().ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("No active session for task '{task_id}'"),
            )
        })?;

        let resolved = self
            .approvals
            .resolve_pending(task_id, request_id, option_id)?;

        self.event_bus
            .publish_immediate(
                task_id.to_owned(),
                resolved.turn_id,
                TaskEvent::PermissionResolved {
                    request_id: request_id.to_owned(),
                    option_id: option_id.to_owned(),
                    by_policy: false,
                },
            )
            .await?;

        if !resolved.has_remaining_for_task && !self.questions.has_pending_blocking(task_id) {
            let current = self.get_task(task_id).await?;
            if current.status == TaskStatus::AwaitingApproval {
                let updated = self
                    .store
                    .tasks()
                    .update_runtime(
                        task_id,
                        TaskRuntimePatch {
                            status: Some(TaskStatus::Running),
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(map_store_error)?;
                self.event_bus.broadcast_task_updated(updated);
            }
        }

        session.respond_permission(request_id, option_id).await
    }

    /// Responds to a pending interactive questionnaire (either `BlockingRpc` via direct
    /// provider reply or `PromptReply` via formatted plain-text follow-up prompt).
    pub async fn respond_question(
        self: &Arc<Self>,
        task_id: &str,
        request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        self.event_bus.flush().await;
        self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);

        if let Some((pending, _)) = self.questions.get_pending(task_id, request_id)
            && pending.mode == QuestionReplyMode::BlockingRpc
        {
            let session = self.sessions.read().get(task_id).cloned().ok_or_else(|| {
                BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    format!("No active session for task '{task_id}'"),
                )
            })?;

            let normalized = if dismissed {
                Vec::new()
            } else {
                normalize_answers(&pending.questions, answers)
            };

            let resolved = self
                .questions
                .remove_pending(task_id, request_id)
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("Pending question '{request_id}' not found for task '{task_id}'"),
                    )
                })?;

            self.event_bus
                .publish_immediate(
                    task_id.to_owned(),
                    resolved.turn_id,
                    TaskEvent::QuestionResolved {
                        request_id: request_id.to_owned(),
                        answers: normalized.clone(),
                        dismissed,
                    },
                )
                .await?;

            if !resolved.has_remaining_blocking_for_task && !self.approvals.has_pending(task_id) {
                let current = self.get_task(task_id).await?;
                if current.status == TaskStatus::AwaitingApproval {
                    let updated = self
                        .store
                        .tasks()
                        .update_runtime(
                            task_id,
                            TaskRuntimePatch {
                                status: Some(TaskStatus::Running),
                                ..Default::default()
                            },
                        )
                        .await
                        .map_err(map_store_error)?;
                    self.event_bus.broadcast_task_updated(updated);
                }
            }

            return session
                .respond_question(request_id, normalized, dismissed)
                .await;
        }

        // PromptReply path (including post-restart recovery from persisted events).
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;
        self.event_bus.flush().await;
        let task = self.get_task(task_id).await?;

        let (pending, q_turn_id) = match self.questions.get_pending(task_id, request_id) {
            Some(found) if found.0.mode == QuestionReplyMode::PromptReply => found,
            Some(_) => {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("Question '{request_id}' mode changed unexpectedly"),
                ));
            }
            None => find_persisted_pending_prompt_questions(&self.store, &task)
                .await?
                .into_iter()
                .find(|(q, _)| q.request_id == request_id)
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("Pending question '{request_id}' not found for task '{task_id}'"),
                    )
                })?,
        };

        if dismissed {
            self.questions.remove_pending(task_id, request_id);
            self.event_bus
                .publish_immediate(
                    task_id.to_owned(),
                    q_turn_id,
                    TaskEvent::QuestionResolved {
                        request_id: request_id.to_owned(),
                        answers: Vec::new(),
                        dismissed: true,
                    },
                )
                .await?;
            return Ok(());
        }

        if task_is_active(&task.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "当前轮次仍在执行中，请等待本轮结束后再提交回答。",
            ));
        }

        let _activity = self.registry.try_activity(&task.provider)?;
        self.registry.get(&task.provider)?;

        let normalized = normalize_answers(&pending.questions, answers);
        let formatted_text = format_prompt_reply_answers(&pending.questions, &normalized)?;

        self.questions.remove_pending(task_id, request_id);
        self.event_bus
            .publish_immediate(
                task_id.to_owned(),
                q_turn_id,
                TaskEvent::QuestionResolved {
                    request_id: request_id.to_owned(),
                    answers: normalized,
                    dismissed: false,
                },
            )
            .await?;

        let latest = self.get_task(task_id).await?;
        self.prompt_locked(
            latest,
            vec![ContentBlock::Text {
                text: formatted_text,
            }],
        )
        .await?;
        Ok(())
    }

    /// Returns the path of the task's raw JSON-RPC protocol log file.
    pub async fn diagnostics_raw_log(&self, task_id: &str) -> Result<String> {
        self.get_task(task_id).await?;
        Ok(self.raw_log_path(task_id).to_string_lossy().into_owned())
    }

    /// Shuts down all currently live provider sessions.
    pub async fn shutdown_all(&self) {
        let starting: Vec<_> = self.prepared_starts.lock().keys().cloned().collect();
        // Cancellation can close a session installed by a pending start.
        // Let it finish before draining the remaining live sessions.
        futures::future::join_all(starting.iter().map(|task_id| self.cancel(task_id))).await;
        let live: Vec<(TaskId, Arc<dyn ProviderSession>)> = self.sessions.write().drain().collect();
        futures::future::join_all(live.into_iter().map(|(task_id, session)| async move {
            if let Err(err) = session.shutdown().await {
                warn!(task_id = %task_id, error = %err, "Failed to shut down provider session");
            }
        }))
        .await;
    }

    async fn start_new_task_session_and_prompt(
        &self,
        task: &Task,
        content: Vec<ContentBlock>,
        prepared: Option<&PreparedStart>,
    ) -> Result<TurnId> {
        let turn_id = prepared.map_or_else(
            || Ulid::generate().to_string(),
            |start| start.turn_id.clone(),
        );
        let managed_state = self
            .managed_bot_turns
            .lock()
            .get(&task.id)
            .cloned()
            .filter(|state| state.turn_id == turn_id);
        let cancelled = || {
            prepared.is_some_and(|start| start.cancelled.load(Ordering::Acquire))
                || managed_state
                    .as_ref()
                    .is_some_and(|state| state.cancelled.load(Ordering::Acquire))
        };
        if cancelled() {
            return Ok(turn_id);
        }
        let provider = self.registry.get(&task.provider)?;
        let spec = self.build_session_spec(task).await?;
        let sink = self.event_bus.create_sink(task.id.clone());

        let session = match provider.start(spec, sink).await {
            Ok(session) => Arc::<dyn ProviderSession>::from(session),
            Err(_) if cancelled() => return Ok(turn_id),
            Err(err) => {
                self.publish_best_effort(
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
        };

        if cancelled() {
            if let Err(err) = session.shutdown().await {
                warn!(%err, "Provider session shutdown failed");
            }
            return Ok(turn_id);
        }
        let provider_session_id = session.provider_session_id().to_owned();
        self.sessions
            .write()
            .insert(task.id.clone(), Arc::clone(&session));
        self.lifecycle.touch_activity(&task.id);

        let updated = self
            .store
            .tasks()
            .update_runtime(
                &task.id,
                TaskRuntimePatch {
                    provider_session_id: Some(Some(provider_session_id)),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;

        self.dispatch_prompt_with_turn_id(&updated, session, turn_id, content, prepared, true)
            .await
    }

    async fn connect_and_dispatch_prompt(
        &self,
        mut task: Task,
        turn_id: TurnId,
        mut content: Vec<ContentBlock>,
    ) -> Result<TurnId> {
        let prepared = self
            .prepared_starts
            .lock()
            .get(&task.id)
            .cloned()
            .filter(|start| start.turn_id == turn_id);
        let cancelled = || {
            prepared
                .as_ref()
                .is_some_and(|start| start.cancelled.load(Ordering::Acquire))
        };
        if cancelled() {
            return Ok(turn_id);
        }

        let existing = if task.status == TaskStatus::Disconnected {
            self.sessions.write().remove(&task.id);
            None
        } else {
            self.sessions.read().get(&task.id).cloned()
        };

        let session = match existing {
            Some(session) => {
                self.snapshot_turn_baseline(&task, &turn_id).await;
                if cancelled() {
                    self.abort_prepared_session(&task.id).await;
                    return Ok(turn_id);
                }
                session
            }
            None => {
                // Resume the agent and create the diff baseline concurrently to cut time-to-first-token.
                let (reconnected, ()) = tokio::join!(
                    self.reconnect_session(task.clone(), prepared.as_deref()),
                    self.snapshot_turn_baseline(&task, &turn_id),
                );
                task = reconnected?;
                if cancelled() {
                    self.abort_prepared_session(&task.id).await;
                    return Ok(turn_id);
                }
                self.sessions.read().get(&task.id).cloned().ok_or_else(|| {
                    BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        format!("Session for task '{}' was not established", task.id),
                    )
                })?
            }
        };

        if self.lifecycle.take_pending_context_summary(&task.id)
            && let Ok(Some((summary, _count))) = self
                .lifecycle
                .build_context_summary_excluding(&self.store, &task.id, Some(&turn_id))
                .await
        {
            content = SessionLifecycle::prepend_context_summary(summary, content);
        }

        self.dispatch_prompt_with_turn_id(
            &task,
            session,
            turn_id,
            content,
            prepared.as_deref(),
            false,
        )
        .await
    }

    /// Shuts down a provider session that connected after its prepared turn was cancelled.
    async fn abort_prepared_session(&self, task_id: &str) {
        let session = self.sessions.write().remove(task_id);
        if let Some(session) = session
            && let Err(err) = session.shutdown().await
        {
            warn!(%err, "Provider session shutdown failed");
        }
    }

    async fn reconnect_session(
        &self,
        task: Task,
        prepared: Option<&PreparedStart>,
    ) -> Result<Task> {
        let cancelled = || prepared.is_some_and(|start| start.cancelled.load(Ordering::Acquire));
        let starting = if task.status == TaskStatus::Starting {
            task
        } else {
            let updated = self
                .store
                .tasks()
                .update_runtime(
                    &task.id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::Starting),
                        unread: Some(false),
                        ..Default::default()
                    },
                )
                .await
                .map_err(map_store_error)?;
            self.event_bus.broadcast_task_updated(updated.clone());
            updated
        };
        if cancelled() {
            return Ok(starting);
        }

        let provider = self.registry.get(&starting.provider)?;
        let supports_load_session = self
            .registry
            .cached_or_probe_under_guard(&starting.provider)
            .await
            .map(|info| info.capabilities.load_session)
            .unwrap_or(false);
        if cancelled() {
            return Ok(starting);
        }
        let existing_session_id = starting
            .provider_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());

        let (session, fallback_reason): (Arc<dyn ProviderSession>, Option<FallbackReason>) =
            if supports_load_session && let Some(session_id) = existing_session_id {
                let spec = self.build_session_spec(&starting).await?;
                if cancelled() {
                    return Ok(starting);
                }
                let sink = self.event_bus.create_sink(starting.id.clone());
                match provider.resume(spec, session_id, sink).await {
                    Ok(session) => {
                        let session = Arc::<dyn ProviderSession>::from(session);
                        if cancelled() {
                            if let Err(err) = session.shutdown().await {
                                warn!(%err, "Provider session shutdown failed");
                            }
                            return Ok(starting);
                        }
                        (session, None)
                    }
                    Err(resume_err) => {
                        if cancelled() {
                            return Ok(starting);
                        }
                        warn!(
                            task_id = %starting.id,
                            provider = %starting.provider,
                            session_id = %session_id,
                            error = %resume_err,
                            "Provider::resume failed; falling back to fresh session with context summary"
                        );
                        let fresh_spec = self.build_session_spec(&starting).await?;
                        if cancelled() {
                            return Ok(starting);
                        }
                        let fresh_sink = self.event_bus.create_sink(starting.id.clone());
                        match provider.start(fresh_spec, fresh_sink).await {
                            Ok(session) => {
                                let session = Arc::<dyn ProviderSession>::from(session);
                                if cancelled() {
                                    if let Err(err) = session.shutdown().await {
                                        warn!(%err, "Provider session shutdown failed");
                                    }
                                    return Ok(starting);
                                }
                                (
                                    session,
                                    Some(FallbackReason::ResumeFailed(resume_err.message)),
                                )
                            }
                            Err(start_err) => {
                                if cancelled() {
                                    return Ok(starting);
                                }
                                self.publish_best_effort(
                                    starting.id.clone(),
                                    None,
                                    TaskEvent::Error {
                                        message: start_err.message.clone(),
                                        recoverable: true,
                                        raw: None,
                                    },
                                )
                                .await;
                                return Err(start_err);
                            }
                        }
                    }
                }
            } else {
                let spec = self.build_session_spec(&starting).await?;
                if cancelled() {
                    return Ok(starting);
                }
                let sink = self.event_bus.create_sink(starting.id.clone());
                match provider.start(spec, sink).await {
                    Ok(session) => {
                        let session = Arc::<dyn ProviderSession>::from(session);
                        if cancelled() {
                            if let Err(err) = session.shutdown().await {
                                warn!(%err, "Provider session shutdown failed");
                            }
                            return Ok(starting);
                        }
                        let reason = if !supports_load_session {
                            Some(FallbackReason::Unsupported)
                        } else {
                            Some(FallbackReason::MissingSessionId)
                        };
                        (session, reason)
                    }
                    Err(err) => {
                        if cancelled() {
                            return Ok(starting);
                        }
                        self.publish_best_effort(
                            starting.id.clone(),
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
            };

        let provider_session_id = session.provider_session_id().to_owned();
        self.sessions
            .write()
            .insert(starting.id.clone(), Arc::clone(&session));
        if cancelled() {
            self.abort_prepared_session(&starting.id).await;
            return Ok(starting);
        }
        self.lifecycle.touch_activity(&starting.id);

        let updated = self
            .store
            .tasks()
            .update_runtime(
                &starting.id,
                TaskRuntimePatch {
                    provider_session_id: Some(Some(provider_session_id)),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;

        if let Some(reason) = fallback_reason {
            let exclude_turn = prepared.map(|start| start.turn_id.as_str());
            let summary_count = self
                .lifecycle
                .build_context_summary_excluding(&self.store, &starting.id, exclude_turn)
                .await
                .inspect_err(|err| warn!(task_id = %starting.id, %err, "Failed to summarize context for fallback"))
                .ok()
                .flatten()
                .map(|(_, count)| count)
                .unwrap_or(0);

            if summary_count > 0 {
                self.lifecycle.mark_pending_context_summary(&starting.id);
            }

            let notice = match (reason, summary_count) {
                (FallbackReason::Unsupported, n) if n > 0 => Some((
                    NoticeLevel::Warning,
                    format!(
                        "当前 Provider 不支持会话恢复，已新建会话并在首条提示前注入最近 {n} 条历史消息摘要。"
                    ),
                )),
                (FallbackReason::Unsupported, _) => Some((
                    NoticeLevel::Info,
                    "当前 Provider 不支持会话恢复，已新建会话继续。".to_owned(),
                )),
                (FallbackReason::ResumeFailed(err_msg), n) if n > 0 => Some((
                    NoticeLevel::Warning,
                    format!(
                        "原会话恢复失败（{err_msg}），已新建会话并在首条提示前注入最近 {n} 条历史消息摘要。"
                    ),
                )),
                (FallbackReason::ResumeFailed(err_msg), _) => Some((
                    NoticeLevel::Warning,
                    format!("原会话恢复失败（{err_msg}），已新建会话继续。"),
                )),
                (FallbackReason::MissingSessionId, n) if n > 0 => Some((
                    NoticeLevel::Info,
                    format!(
                        "原会话标识不可用，已新建会话并在首条提示前注入最近 {n} 条历史消息摘要。"
                    ),
                )),
                (FallbackReason::MissingSessionId, _) => None,
            };

            if let Some((level, message)) = notice {
                self.publish_best_effort(
                    starting.id.clone(),
                    None,
                    TaskEvent::Notice { level, message },
                )
                .await;
            }
        }

        self.get_task(&starting.id).await.or(Ok(updated))
    }

    async fn dispatch_prompt_with_turn_id(
        &self,
        task: &Task,
        session: Arc<dyn ProviderSession>,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        prepared: Option<&PreparedStart>,
        snapshot_baseline: bool,
    ) -> Result<TurnId> {
        if prepared.is_none() {
            let turn = self
                .store
                .turns()
                .insert(&task.id, &turn_id, now_ms())
                .await
                .map_err(map_store_error)?;
            self.event_bus.note_turn_started(
                &task.id,
                turn_id.clone(),
                turn.idx,
                extract_fallback_title(&content),
            );
        }
        self.lifecycle.touch_activity(&task.id);

        if snapshot_baseline {
            self.snapshot_turn_baseline(task, &turn_id).await;
        }

        let managed_state = self
            .managed_bot_turns
            .lock()
            .get(&task.id)
            .cloned()
            .filter(|state| state.turn_id == turn_id);

        if prepared.is_some_and(|start| start.cancelled.load(Ordering::Acquire))
            || managed_state
                .as_ref()
                .is_some_and(|state| state.cancelled.load(Ordering::Acquire))
        {
            self.abort_prepared_session(&task.id).await;
            return Ok(turn_id);
        }
        let running = self
            .store
            .tasks()
            .update_runtime(
                &task.id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Running),
                    unread: Some(false),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_task_updated(running);

        self.notify_same_dir_conflict(task, &turn_id).await;

        if let Some(ref state) = managed_state {
            if state.cancelled.load(Ordering::Acquire) {
                self.abort_prepared_session(&task.id).await;
                return Ok(turn_id);
            }
            state.provider_dispatched.store(true, Ordering::Release);
        }

        if let Err(err) = session.prompt(turn_id.clone(), content).await {
            let cancelled = prepared.is_some_and(|start| start.cancelled.load(Ordering::Acquire))
                || managed_state
                    .as_ref()
                    .is_some_and(|state| state.cancelled.load(Ordering::Acquire))
                || self
                    .get_task(&task.id)
                    .await
                    .is_ok_and(|task| task.status == TaskStatus::Cancelled);
            self.event_bus.clear_active_turn(&task.id);
            if cancelled {
                self.event_bus.clear_prepared_turn(&task.id, &turn_id);
                return Ok(turn_id);
            }
            finish_interrupted_turn(
                &self.store,
                &self.event_bus,
                &task.id,
                &turn_id,
                StopReason::Error,
            )
            .await;
            if err.code == BraidError::PROVIDER_UNAVAILABLE {
                self.sessions.write().remove(&task.id);
            }
            self.publish_best_effort(
                task.id.clone(),
                Some(turn_id),
                TaskEvent::Error {
                    message: err.message.clone(),
                    recoverable: true,
                    raw: None,
                },
            )
            .await;
            return Err(err);
        }

        Ok(turn_id)
    }

    /// Captures and persists a turn's baseline tree with a bounded grace wait so large
    /// Windows/SSH repos never stall follow-up prompt dispatch for many seconds.
    async fn snapshot_turn_baseline(&self, task: &Task, turn_id: &str) {
        let Ok(Some(workspace)) = self.store.workspaces().get(&task.workspace_id).await else {
            return;
        };
        if task.worktree.is_none() && !workspace.is_git {
            return;
        }
        let Ok(backend) =
            crate::workspace_backend::WorkspaceBackend::for_workspace(&self.store, &workspace)
                .await
        else {
            return;
        };
        let Ok(git) = backend.git(self.git.as_ref()) else {
            return;
        };

        let has_prior_baseline = self
            .store
            .turns()
            .list_by_task(&task.id)
            .await
            .ok()
            .is_some_and(|turns| turns.iter().any(|turn| turn.baseline_tree.is_some()));
        let is_ssh = matches!(
            backend,
            crate::workspace_backend::WorkspaceBackend::Remote(_)
        );
        let wait_limit = if has_prior_baseline && is_ssh {
            BASELINE_FOLLOWUP_FAST_WAIT
        } else {
            BASELINE_INITIAL_FAST_WAIT
        };

        let store = self.store.clone();
        let task_id = task.id.clone();
        let cwd = PathBuf::from(&task.cwd);
        let turn_id_owned = turn_id.to_owned();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let snapshot_guard = self.event_bus.track_pending_snapshot(&task.id);

        tokio::spawn(async move {
            let _snapshot_guard = snapshot_guard;
            match git.snapshot(&cwd).await {
                Ok(baseline) => {
                    if let Err(err) = store
                        .turns()
                        .set_trees(&turn_id_owned, Some(&baseline), None)
                        .await
                    {
                        warn!(
                            task_id = %task_id,
                            turn_id = %turn_id_owned,
                            error = %err,
                            "Failed to persist baseline_tree"
                        );
                    }
                }
                Err(err) => {
                    warn!(
                        task_id = %task_id,
                        turn_id = %turn_id_owned,
                        error = %err,
                        "Failed to snapshot baseline_tree"
                    );
                }
            }
            let _ = done_tx.send(());
        });

        let _ = tokio::time::timeout(wait_limit, done_rx).await;
    }

    async fn build_session_spec(&self, task: &Task) -> Result<SessionSpec> {
        let raw_logs_dir = self.store.paths().raw_logs();
        tokio::fs::create_dir_all(&raw_logs_dir)
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!(
                        "Failed to create raw logs directory '{}': {err}",
                        raw_logs_dir.display()
                    ),
                )
            })?;

        let managed_guard = self.managed_bot_turns.lock().get(&task.id).cloned();
        let additional_dirs = if managed_guard.is_some()
            || crate::workspace::is_scratch_workspace_id(&task.workspace_id)
        {
            Vec::new()
        } else {
            self.store
                .workspaces()
                .get(&task.workspace_id)
                .await
                .ok()
                .flatten()
                .map(|ws| ws.additional_paths.into_iter().map(PathBuf::from).collect())
                .unwrap_or_default()
        };

        let spec = SessionSpec {
            task_id: task.id.clone(),
            cwd: PathBuf::from(&task.cwd),
            additional_dirs,
            model: task.model.clone(),
            mode: task.mode.clone(),
            effort: task.effort.clone(),
            approval_policy: task.approval_policy.clone(),
            extra_args: Vec::new(),
            env: Vec::new(),
            raw_log_path: self.raw_log_path(&task.id),
        };

        if let Some(guard) = managed_guard {
            verify_managed_session_isolation(
                task,
                &spec,
                &guard.workspace_path,
                &guard.expected_base_commit,
                guard.is_remote,
            )
            .map_err(BraidError::from)?;
        }

        Ok(spec)
    }

    fn raw_log_path(&self, task_id: &str) -> PathBuf {
        self.store
            .paths()
            .raw_logs()
            .join(format!("{task_id}.jsonl"))
    }

    async fn notify_same_dir_conflict(&self, task: &Task, turn_id: &str) {
        if task.worktree.is_some() || task.workspace_id == SCRATCH_WORKSPACE_ID {
            return;
        }
        let Ok(tasks) = self
            .store
            .tasks()
            .list(Some(TaskFilter {
                workspace_id: Some(task.workspace_id.clone()),
                provider: None,
                status: None,
                archived: Some(false),
                query: None,
            }))
            .await
        else {
            return;
        };

        let current_cwd = Path::new(&task.cwd);
        let conflicting: Vec<&Task> = tasks
            .iter()
            .filter(|other| {
                other.id != task.id
                    && other.worktree.is_none()
                    && !self.scheduler.is_queued(&other.id)
                    && paths_equal(Path::new(&other.cwd), current_cwd)
                    && matches!(
                        other.status,
                        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
                    )
            })
            .collect();

        if conflicting.is_empty() {
            return;
        }

        let names = conflicting
            .iter()
            .take(3)
            .map(|other| format!("「{}」", other.title))
            .collect::<Vec<_>>()
            .join("、");
        let suffix = if conflicting.len() > 3 {
            format!(" 等 {} 个任务", conflicting.len())
        } else {
            String::new()
        };
        let message = format!(
            "同一目录已有非 worktree 任务正在运行（{names}{suffix}），并行修改可能互相覆盖且 diff 会混杂，建议为并行任务开启「独立 worktree」。"
        );

        self.publish_best_effort(
            task.id.clone(),
            Some(turn_id.to_owned()),
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message,
            },
        )
        .await;
    }

    pub(crate) fn task_lock(&self, task_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.task_locks.lock();
        locks
            .entry(task_id.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    async fn maybe_apply_prompt_fallback_title(
        &self,
        task: &mut Task,
        content: &[ContentBlock],
    ) -> Result<()> {
        if let Some(fallback_title) = extract_fallback_title(content)
            && self
                .event_bus
                .should_apply_prompt_fallback(&task.id, task.title == DEFAULT_TASK_TITLE)
        {
            *task = self
                .store
                .tasks()
                .update(
                    &task.id,
                    TaskPatch {
                        title: Some(fallback_title),
                        pinned: None,
                        archived: None,
                        unread: None,
                        approval_policy: None,
                    },
                )
                .await
                .map_err(map_store_error)?;
            self.event_bus.mark_fallback_title(&task.id);
        }
        Ok(())
    }
}

fn panic_payload_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(msg) = payload.downcast_ref::<&str>() {
        (*msg).to_owned()
    } else if let Some(msg) = payload.downcast_ref::<String>() {
        msg.clone()
    } else {
        "unknown panic".to_owned()
    }
}

fn extract_plain_text_reply(content: &[ContentBlock]) -> Option<String> {
    let joined = content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } => {
                let trimmed = text.trim();
                (!trimmed.is_empty()).then_some(trimmed)
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    (!joined.is_empty()).then_some(joined)
}

fn build_manual_text_answers(
    questions: &[QuestionItem],
    plain_reply: Option<&str>,
) -> Vec<QuestionAnswer> {
    let Some(reply) = plain_reply.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Some(first) = questions.first() else {
        return Vec::new();
    };
    vec![QuestionAnswer {
        question_id: first.id.clone(),
        selected_option_ids: Vec::new(),
        selected_labels: Vec::new(),
        custom_text: Some(reply.to_owned()),
    }]
}

fn task_is_active(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
    )
}

fn fork_history(task_id: &str, history: Vec<TaskEventEnvelope>) -> Vec<EventInput> {
    let mut turns = HashMap::new();
    let mut completed_turns = HashSet::new();
    let mut messages = HashSet::new();
    let mut reasoning = HashSet::new();
    let mut tools = HashSet::new();
    let mut approvals = HashSet::new();
    let mut resolved_questions = HashSet::new();
    for envelope in &history {
        match &envelope.event {
            TaskEvent::TurnStarted { turn_id, .. } => {
                // The turns table uses a global primary key.
                turns.insert(turn_id.clone(), Ulid::generate().to_string());
            }
            TaskEvent::TurnCompleted { turn_id, .. } => {
                completed_turns.insert(turn_id.clone());
            }
            TaskEvent::MessageDone { item_id } => {
                messages.insert(item_id.clone());
            }
            TaskEvent::ReasoningDone { item_id, .. } => {
                reasoning.insert(item_id.clone());
            }
            TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed | ToolStatus::Failed,
                ..
            } => {
                tools.insert(item_id.clone());
            }
            TaskEvent::PermissionResolved { request_id, .. } => {
                approvals.insert(request_id.clone());
            }
            TaskEvent::QuestionResolved { request_id, .. } => {
                resolved_questions.insert(request_id.clone());
            }
            _ => {}
        }
    }

    let mut active_turn = None;
    let mut replay = Vec::with_capacity(history.len());
    for TaskEventEnvelope {
        turn_id,
        mut event,
        ts,
        ..
    } in history
    {
        let turn_finished = turn_id
            .as_ref()
            .or(active_turn.as_ref())
            .is_some_and(|id| completed_turns.contains(id));
        match &mut event {
            TaskEvent::TurnStarted { turn_id, .. } => {
                active_turn = Some(turn_id.clone());
                *turn_id = turns[turn_id].clone();
            }
            TaskEvent::TurnCompleted { turn_id, .. } => {
                let Some(id) = turns.get(turn_id) else {
                    continue;
                };
                *turn_id = id.clone();
                active_turn = None;
            }
            TaskEvent::MessageDelta { item_id, .. }
                if !turn_finished && !messages.contains(item_id) =>
            {
                continue;
            }
            TaskEvent::ReasoningDelta { item_id, .. }
                if !turn_finished && !reasoning.contains(item_id) =>
            {
                continue;
            }
            TaskEvent::ToolCallStarted { item_id, .. }
            | TaskEvent::ToolCallUpdated { item_id, .. }
                if !tools.contains(item_id) =>
            {
                continue;
            }
            TaskEvent::PermissionRequested { request_id, .. }
                if !approvals.contains(request_id) =>
            {
                continue;
            }
            TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::BlockingRpc,
                ..
            } if !resolved_questions.contains(request_id) => {
                continue;
            }
            _ => {}
        }
        // History and a fresh provider session may use the same item IDs.
        match &mut event {
            TaskEvent::ToolCallStarted {
                item_id,
                parent_item_id,
                ..
            } => {
                *item_id = format!("{task_id}:{item_id}");
                if let Some(parent_id) = parent_item_id {
                    *parent_id = format!("{task_id}:{parent_id}");
                }
            }
            TaskEvent::MessageDelta { item_id, .. }
            | TaskEvent::MessageDone { item_id }
            | TaskEvent::ReasoningDelta { item_id, .. }
            | TaskEvent::ReasoningDone { item_id, .. }
            | TaskEvent::ToolCallUpdated { item_id, .. }
            | TaskEvent::FileChanged { item_id, .. } => *item_id = format!("{task_id}:{item_id}"),
            TaskEvent::PermissionRequested {
                request_id,
                item_id,
                ..
            }
            | TaskEvent::QuestionRequested {
                request_id,
                item_id,
                ..
            } => {
                *request_id = format!("{task_id}:{request_id}");
                if let Some(id) = item_id {
                    *id = format!("{task_id}:{id}");
                }
            }
            TaskEvent::PermissionResolved { request_id, .. }
            | TaskEvent::QuestionResolved { request_id, .. } => {
                *request_id = format!("{task_id}:{request_id}")
            }
            _ => {}
        }
        replay.push((turn_id.and_then(|id| turns.get(&id).cloned()), event, ts));
    }
    replay
}

enum FallbackReason {
    Unsupported,
    ResumeFailed(String),
    MissingSessionId,
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;
    use async_trait::async_trait;
    use braid_protocol::{
        ModelInfo, ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus, ProviderUsage,
    };

    use crate::provider::{EventSink, Provider};
    use crate::{BraidCore, CoreEvent};

    type QuestionResponseLog = Arc<Mutex<Vec<(String, Vec<QuestionAnswer>, bool)>>>;

    #[derive(Default)]
    struct ControlledProvider {
        name: Option<&'static str>,
        sinks: Arc<Mutex<HashMap<TaskId, EventSink>>>,
        prompts: Arc<Mutex<HashMap<TurnId, Vec<ContentBlock>>>>,
        resumed: Arc<Mutex<Vec<String>>>,
        active_turn: Arc<Mutex<Option<TurnId>>>,
        steered: Arc<Mutex<Vec<(TurnId, String)>>>,
        disable_steering: bool,
        question_responses: QuestionResponseLog,
        setup: Mutex<Option<SessionSpec>>,
        reverted: Mutex<Vec<(String, usize)>>,
        native_history: bool,
        start_gate: Option<Arc<tokio::sync::Semaphore>>,
        external_events: Mutex<Vec<(Option<TurnId>, TaskEvent)>>,
        emit_prompts: bool,
        shutdowns: Arc<std::sync::atomic::AtomicUsize>,
        shutdown_delay: Duration,
        update_gate: Option<Arc<tokio::sync::Semaphore>>,
        update_started: tokio::sync::Notify,
        pool_drained: AtomicBool,
        cli_updated: AtomicBool,
        panic_on_prompt: Arc<AtomicBool>,
        report_idle_on_cancel: Arc<AtomicBool>,
        cancels: Arc<std::sync::atomic::AtomicUsize>,
        side_questions: Arc<Mutex<Vec<String>>>,
        side_question_error: Arc<Mutex<Option<BraidError>>>,
    }

    struct ControlledSession {
        session_id: String,
        prompts: Arc<Mutex<HashMap<TurnId, Vec<ContentBlock>>>>,
        active_turn: Arc<Mutex<Option<TurnId>>>,
        steered: Arc<Mutex<Vec<(TurnId, String)>>>,
        disable_steering: bool,
        question_responses: QuestionResponseLog,
        sink: Option<EventSink>,
        shutdowns: Arc<std::sync::atomic::AtomicUsize>,
        shutdown_delay: Duration,
        panic_on_prompt: Arc<AtomicBool>,
        report_idle_on_cancel: Arc<AtomicBool>,
        cancels: Arc<std::sync::atomic::AtomicUsize>,
        side_questions: Arc<Mutex<Vec<String>>>,
        side_question_error: Arc<Mutex<Option<BraidError>>>,
    }

    #[async_trait]
    impl Provider for ControlledProvider {
        fn id(&self) -> ProviderId {
            self.name.unwrap_or("codex").into()
        }

        fn display_name(&self) -> &str {
            "Codex"
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id(),
                display_name: "Codex".into(),
                status: ProviderStatus::Ready,
                version: Some(
                    if self.cli_updated.load(Ordering::SeqCst) {
                        "1.1.0"
                    } else {
                        "1.0.0"
                    }
                    .into(),
                ),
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
            Ok(vec![])
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn drain_for_update(&self) {
            assert_eq!(self.shutdowns.load(Ordering::SeqCst), 1);
            self.pool_drained.store(true, Ordering::SeqCst);
        }

        async fn update_cli(&self) -> Result<Option<String>> {
            assert!(self.pool_drained.load(Ordering::SeqCst));
            self.update_started.notify_one();
            self.update_gate
                .as_ref()
                .unwrap()
                .acquire()
                .await
                .unwrap()
                .forget();
            self.cli_updated.store(true, Ordering::SeqCst);
            Ok(Some("CLI updated".into()))
        }

        fn supports_external_sessions(&self) -> bool {
            !self.external_events.lock().is_empty()
        }

        async fn load_external_history(&self, _id: &str, _cwd: &Path) -> Result<ExternalHistory> {
            Ok(ExternalHistory {
                events: self.external_events.lock().clone(),
                ..Default::default()
            })
        }

        async fn revert_thread_to_turn_index(
            &self,
            _spec: &SessionSpec,
            id: &str,
            index: usize,
            _local_turn_count: usize,
        ) -> Result<bool> {
            if self.native_history && self.id() == "codex" {
                self.reverted.lock().push((id.to_owned(), index));
                return Ok(true);
            }
            Ok(false)
        }

        async fn fork_session(&self, _spec: &SessionSpec, id: &str) -> Result<Option<String>> {
            Ok(self.native_history.then(|| format!("fork-of-{id}")))
        }

        async fn start(
            &self,
            spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            if let Some(gate) = &self.start_gate {
                gate.acquire().await.unwrap().forget();
            }
            self.sinks.lock().insert(spec.task_id.clone(), sink.clone());
            let session_id = format!("sess-{}", spec.task_id);
            *self.setup.lock() = Some(spec);
            Ok(Box::new(ControlledSession {
                session_id,
                prompts: self.prompts.clone(),
                active_turn: self.active_turn.clone(),
                steered: self.steered.clone(),
                disable_steering: self.disable_steering,
                question_responses: self.question_responses.clone(),
                sink: self.emit_prompts.then_some(sink),
                shutdowns: self.shutdowns.clone(),
                shutdown_delay: self.shutdown_delay,
                panic_on_prompt: self.panic_on_prompt.clone(),
                report_idle_on_cancel: self.report_idle_on_cancel.clone(),
                cancels: self.cancels.clone(),
                side_questions: self.side_questions.clone(),
                side_question_error: self.side_question_error.clone(),
            }))
        }

        async fn resume(
            &self,
            spec: SessionSpec,
            provider_session_id: &str,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            self.resumed.lock().push(provider_session_id.to_owned());
            self.sinks.lock().insert(spec.task_id.clone(), sink.clone());
            *self.setup.lock() = Some(spec);
            Ok(Box::new(ControlledSession {
                session_id: provider_session_id.to_owned(),
                prompts: self.prompts.clone(),
                active_turn: self.active_turn.clone(),
                steered: self.steered.clone(),
                disable_steering: self.disable_steering,
                question_responses: self.question_responses.clone(),
                sink: self.emit_prompts.then_some(sink),
                shutdowns: self.shutdowns.clone(),
                shutdown_delay: self.shutdown_delay,
                panic_on_prompt: self.panic_on_prompt.clone(),
                report_idle_on_cancel: self.report_idle_on_cancel.clone(),
                cancels: self.cancels.clone(),
                side_questions: self.side_questions.clone(),
                side_question_error: self.side_question_error.clone(),
            }))
        }
    }

    #[async_trait]
    impl ProviderSession for ControlledSession {
        fn provider_session_id(&self) -> &str {
            &self.session_id
        }

        async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
            if self.panic_on_prompt.load(Ordering::Acquire) {
                panic!("simulated UTF-8 slice panic inside provider prompt");
            }
            if let Some(sink) = &self.sink {
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn_id.clone(),
                        content: content.clone(),
                    },
                );
            }
            *self.active_turn.lock() = Some(turn_id.clone());
            self.prompts.lock().insert(turn_id, content);
            Ok(())
        }

        fn steering_turn(&self) -> Option<TurnId> {
            if self.disable_steering {
                return None;
            }
            self.active_turn.lock().clone()
        }

        async fn steer(&self, turn: &str, text: &str) -> Result<()> {
            if self.disable_steering {
                return Err(BraidError::not_implemented("steer"));
            }
            if text == "reject" {
                return Err(BraidError::new(BraidError::CONFLICT, "rejected"));
            }
            self.steered.lock().push((turn.to_owned(), text.to_owned()));
            Ok(())
        }

        fn has_active_turn(&self) -> bool {
            !self.report_idle_on_cancel.load(Ordering::Acquire)
        }

        async fn cancel(&self) -> Result<()> {
            self.cancels.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn set_model(&self, _model: &str) -> Result<()> {
            assert!(
                self.sink.is_none(),
                "failed edits must be persisted without touching the old session"
            );
            Ok(())
        }

        async fn set_effort(&self, _effort: Option<braid_protocol::Effort>) -> Result<()> {
            assert!(
                self.sink.is_none(),
                "failed edits must be persisted without touching the old session"
            );
            Ok(())
        }

        async fn set_mode(&self, _mode: &str) -> Result<()> {
            Ok(())
        }

        async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
            Ok(())
        }

        async fn respond_question(
            &self,
            request_id: &str,
            answers: Vec<QuestionAnswer>,
            dismissed: bool,
        ) -> Result<()> {
            self.question_responses
                .lock()
                .push((request_id.to_owned(), answers, dismissed));
            Ok(())
        }

        async fn side_question(&self, question: &str) -> Result<String> {
            self.side_questions.lock().push(question.to_owned());
            if let Some(err) = self.side_question_error.lock().clone() {
                return Err(err);
            }
            Ok(format!("side:{question}"))
        }

        async fn shutdown(&self) -> Result<()> {
            if !self.shutdown_delay.is_zero() {
                tokio::time::sleep(self.shutdown_delay).await;
            }
            self.shutdowns
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
    }

    async fn setup_test_core() -> (
        tempfile::TempDir,
        BraidCore,
        Arc<ControlledProvider>,
        String,
    ) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(&dir.path().join("data"))
            .await
            .expect("open store");
        let core = BraidCore::new(store).await;
        let provider = Arc::new(ControlledProvider::default());
        core.register_provider(provider.clone());
        let ws_dir = dir.path().join("repo");
        std::fs::create_dir_all(&ws_dir).unwrap();
        let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();
        (dir, core, provider, ws.id)
    }

    fn prompt_text(text: &str) -> Vec<ContentBlock> {
        vec![ContentBlock::Text { text: text.into() }]
    }

    async fn create_edit_task(core: &BraidCore, workspace_id: String, provider: &str) -> Task {
        core.task_create(CreateTaskInput {
            workspace_id,
            provider: provider.into(),
            model: Some("old-model".into()),
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            title: Some("原会话".into()),
            initial_prompt: vec![],
            base_branch: None,
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn interrupted_turn_write_failure_publishes_one_warning() {
        let (_dir, core, _provider, ws) = setup_test_core().await;
        let task = create_edit_task(&core, ws, "codex").await;
        finish_interrupted_turn(
            core.store(),
            core.event_bus(),
            &task.id,
            "missing-turn",
            StopReason::Error,
        )
        .await;
        let events = core
            .task_events(&task.id, task.last_event_seq, 100)
            .await
            .unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|e| {
                    matches!(&e.event, TaskEvent::Notice {
                        level: NoticeLevel::Warning, message
                    } if message.contains("turn completion"))
                })
                .count(),
            1
        );
    }

    async fn wait_for_prompt(provider: &ControlledProvider, turn_id: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if provider.prompts.lock().contains_key(turn_id) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("turn '{turn_id}' was not dispatched to the provider in time");
    }

    async fn finish_prompt(
        core: &BraidCore,
        provider: &ControlledProvider,
        task: &Task,
        turn_id: &str,
    ) {
        wait_for_prompt(provider, turn_id).await;
        let sink = provider.sinks.lock()[&task.id].clone();
        sink.emit(
            Some(turn_id.to_owned()),
            TaskEvent::TurnCompleted {
                turn_id: turn_id.into(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 1,
            },
        );
        core.event_bus().flush().await;
    }

    async fn user_prompts(core: &BraidCore, task: &Task) -> Vec<(u64, Vec<ContentBlock>)> {
        core.task_events(&task.id, 0, 100)
            .await
            .unwrap()
            .into_iter()
            .filter_map(|event| match event.event {
                TaskEvent::TurnStarted { content, .. } => Some((event.seq, content)),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn provider_update_rejects_active_tasks_then_drains_and_reprobes_once() {
        let (_dir, core, _, workspace_id) = setup_test_core().await;
        let update_gate = Arc::new(tokio::sync::Semaphore::new(0));
        let provider = Arc::new(ControlledProvider {
            update_gate: Some(update_gate.clone()),
            ..Default::default()
        });
        core.register_provider(provider.clone());
        let task = create_edit_task(&core, workspace_id, "codex").await;
        for status in [
            TaskStatus::Starting,
            TaskStatus::Running,
            TaskStatus::AwaitingApproval,
            TaskStatus::Idle,
        ] {
            core.store()
                .tasks()
                .update_runtime(
                    &task.id,
                    TaskRuntimePatch {
                        status: Some(status.clone()),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            if status != TaskStatus::Idle {
                let error = core.provider_update("codex").await.unwrap_err();
                assert_eq!(error.code, BraidError::CONFLICT);
                assert!(error.message.contains("Wait for running"));
            }
        }
        assert_eq!(provider.shutdowns.load(Ordering::SeqCst), 0);
        let core = Arc::new(core);
        let mut events = core.subscribe();
        let update = {
            let core = core.clone();
            tokio::spawn(async move { core.provider_update("codex").await })
        };
        tokio::time::timeout(Duration::from_secs(5), provider.update_started.notified())
            .await
            .unwrap();
        let duplicate = core.provider_update("codex").await.unwrap_err();
        assert_eq!(duplicate.code, BraidError::CONFLICT);
        assert_eq!(
            duplicate.message,
            "An update is already in progress. Please wait."
        );
        let blocked = core
            .task_prompt(&task.id, prompt_text("更新期间"))
            .await
            .unwrap_err();
        assert_eq!(blocked.code, BraidError::CONFLICT);
        let idle = core.task_get(&task.id).await.unwrap();
        assert_eq!(idle.status, TaskStatus::Disconnected);
        assert_eq!(idle.provider_session_id, task.provider_session_id);
        assert!(core.task_events(&task.id, 0, 100).await.unwrap().into_iter().any(|event| {
            matches!(event.event, TaskEvent::Notice { message, .. } if message == "因更新 Agent 已自动休眠，发送消息时将自动恢复。")
        }));
        update_gate.add_permits(1);
        let result = update.await.unwrap().unwrap();
        assert!(result.updated);
        assert_eq!(result.previous_version.as_deref(), Some("1.0.0"));
        assert_eq!(result.new_version.as_deref(), Some("1.1.0"));
        assert_eq!(result.output.as_deref(), Some("CLI updated"));
        let (mut disconnected, mut new_version) = (false, false);
        while let Ok(event) = events.try_recv() {
            match event {
                CoreEvent::TaskUpdated(task) if task.status == TaskStatus::Disconnected => {
                    disconnected = true
                }
                CoreEvent::ProviderUpdated(info) if info.version.as_deref() == Some("1.1.0") => {
                    new_version = true
                }
                _ => {}
            }
        }
        assert!(disconnected && new_version);
        let turn = core
            .task_prompt(&task.id, prompt_text("继续"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn).await;
        assert_eq!(
            core.task_get(&task.id).await.unwrap().provider_session_id,
            task.provider_session_id
        );
        core.shutdown().await;
    }

    #[tokio::test]
    async fn shutdown_closes_five_slow_sessions_concurrently() {
        let (_dir, core, _, workspace_id) = setup_test_core().await;
        let delay = Duration::from_millis(300);
        let provider = Arc::new(ControlledProvider {
            name: Some("slow"),
            shutdown_delay: delay,
            ..Default::default()
        });
        core.register_provider(provider.clone());
        for _ in 0..5 {
            let task = create_edit_task(&core, workspace_id.clone(), "slow").await;
            assert!(task.provider_session_id.is_some());
        }
        assert_eq!(provider.sinks.lock().len(), 5);
        let started = Instant::now();
        core.shutdown().await;
        let elapsed = started.elapsed();
        println!(
            "Five sessions with {delay:?} shutdown delays: {:.3} ms",
            elapsed.as_secs_f64() * 1000.0
        );
        assert_eq!(provider.shutdowns.load(Ordering::SeqCst), 5);
        assert!(elapsed < delay * 3, "shutdown took {elapsed:?}");
    }

    #[tokio::test]
    async fn approval_policy_change_closes_hot_session_and_resumes_with_new_policy() {
        let (_dir, core, provider, workspace_id) = setup_test_core().await;
        let task = create_edit_task(&core, workspace_id, "codex").await;
        let patch = |approval_policy| TaskPatch {
            title: None,
            pinned: None,
            archived: None,
            unread: None,
            approval_policy: Some(approval_policy),
        };

        let updated = core
            .task_update(&task.id, patch(ApprovalPolicy::FullAuto))
            .await
            .unwrap();
        assert_eq!(updated.status, TaskStatus::Disconnected);
        assert_eq!(updated.provider_session_id, task.provider_session_id);
        assert_eq!(updated.approval_policy, ApprovalPolicy::FullAuto);
        assert_eq!(
            provider.shutdowns.load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        let turn_id = core
            .task_prompt(&task.id, prompt_text("继续"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn_id).await;
        assert_eq!(
            provider.setup.lock().as_ref().unwrap().approval_policy,
            ApprovalPolicy::FullAuto
        );
        assert_eq!(
            core.task_get(&task.id).await.unwrap().provider_session_id,
            task.provider_session_id
        );
        let conflict = core
            .task_update(&task.id, patch(ApprovalPolicy::AutoEdit))
            .await
            .unwrap_err();
        assert_eq!(conflict.code, BraidError::CONFLICT);
        assert_eq!(
            core.task_get(&task.id).await.unwrap().approval_policy,
            ApprovalPolicy::FullAuto
        );
        finish_prompt(&core, &provider, &task, &turn_id).await;
        core.shutdown().await;
    }

    #[tokio::test]
    async fn edits_codex_history_in_place_and_reuses_the_native_thread() {
        let (_dir, core, _, workspace_id) = setup_test_core().await;
        let provider = Arc::new(ControlledProvider {
            native_history: true,
            emit_prompts: true,
            ..Default::default()
        });
        core.register_provider(provider.clone());
        let task = create_edit_task(&core, workspace_id, "codex").await;
        for text in ["保留", "替换", "删除后续"] {
            let turn_id = core.task_prompt(&task.id, prompt_text(text)).await.unwrap();
            finish_prompt(&core, &provider, &task, &turn_id).await;
        }
        let target = user_prompts(&core, &task).await[1].0;
        let updated = core
            .task_edit_and_resend(EditAndResendInput {
                task_id: task.id.clone(),
                target_seq: target,
                content: prompt_text("修改后的消息"),
                revert_files: false,
            })
            .await
            .unwrap();
        assert_eq!(updated.id, task.id);
        assert_eq!(updated.provider_session_id, task.provider_session_id);
        assert!(!updated.archived);
        assert_eq!(
            &*provider.reverted.lock(),
            &[(task.provider_session_id.unwrap(), 1)]
        );
        let prompts: Vec<_> = user_prompts(&core, &updated)
            .await
            .into_iter()
            .map(|(_, content)| content)
            .collect();
        assert_eq!(
            prompts,
            vec![prompt_text("保留"), prompt_text("修改后的消息")]
        );
        assert_eq!(
            core.store()
                .turns()
                .list_by_task(&updated.id)
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn forks_edited_agy_history_and_archives_source_with_optional_git_restore() {
        let (dir, core, _, _) = setup_test_core().await;
        let git = Git::detect().await.unwrap();
        let repo = dir.path().join("项目 with spaces");
        std::fs::create_dir(&repo).unwrap();
        assert!(
            std::process::Command::new(git.executable())
                .args(["init", "-q"])
                .current_dir(&repo)
                .status()
                .unwrap()
                .success()
        );
        let workspace = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let provider = Arc::new(ControlledProvider {
            name: Some("agy"),
            native_history: true,
            emit_prompts: true,
            ..Default::default()
        });
        core.register_provider(provider.clone());
        let task = create_edit_task(&core, workspace.id, "agy").await;
        let file = repo.join("改动 file.txt");
        let generated = repo.join("generated.txt");
        let unrelated = repo.join("keep.txt");
        std::fs::write(&file, "baseline\n").unwrap();
        let first = core
            .task_prompt(&task.id, prompt_text("保留上文"))
            .await
            .unwrap();
        finish_prompt(&core, &provider, &task, &first).await;
        let second = core
            .task_prompt(&task.id, prompt_text("修改文件"))
            .await
            .unwrap();
        // The baseline snapshot runs in the background before dispatch; wait until the
        // provider turn starts so the edit below is guaranteed to land after the snapshot.
        wait_for_prompt(&provider, &second).await;
        std::fs::write(&file, "changed\n").unwrap();
        std::fs::write(&generated, "created in turn\n").unwrap();
        finish_prompt(&core, &provider, &task, &second).await;
        std::fs::write(&unrelated, "unrelated untracked\n").unwrap();
        let last_completion = core
            .task_events(&task.id, 0, 100)
            .await
            .unwrap()
            .into_iter()
            .rev()
            .find(|event| matches!(event.event, TaskEvent::TurnCompleted { .. }))
            .unwrap()
            .seq;
        let native_fork = core
            .task_fork(&task.id, Some(last_completion))
            .await
            .unwrap();
        assert_eq!(
            native_fork.provider_session_id,
            task.provider_session_id
                .as_ref()
                .map(|id| format!("fork-of-{id}"))
        );

        let original = core.task_events(&task.id, 0, 100).await.unwrap();
        let target = user_prompts(&core, &task).await[1].0;
        let replacement = core
            .task_edit_and_resend(EditAndResendInput {
                task_id: task.id.clone(),
                target_seq: target,
                content: prompt_text("从这里继续"),
                revert_files: true,
            })
            .await
            .unwrap();
        assert_ne!(replacement.id, task.id);
        assert_eq!(replacement.cwd, task.cwd);
        assert!(replacement.worktree.is_none());
        assert!(core.task_get(&task.id).await.unwrap().archived);
        assert_eq!(core.task_events(&task.id, 0, 100).await.unwrap(), original);
        let prompts = user_prompts(&core, &replacement).await;
        assert_eq!(prompts.len(), 2);
        assert_eq!(prompts[0].1, prompt_text("保留上文"));
        assert!(
            matches!(prompts[1].1.last(), Some(ContentBlock::Text { text }) if text.contains("从这里继续"))
        );
        assert_eq!(
            std::fs::read_to_string(file).unwrap().replace("\r\n", "\n"),
            "baseline\n"
        );
        assert!(!generated.exists());
        assert_eq!(
            std::fs::read_to_string(unrelated).unwrap(),
            "unrelated untracked\n"
        );
    }

    #[tokio::test]
    async fn failed_task_can_persist_model_and_effort_then_prompt_with_a_fresh_session_handle() {
        let (_dir, core, _, workspace_id) = setup_test_core().await;
        let provider = Arc::new(ControlledProvider {
            emit_prompts: true,
            ..Default::default()
        });
        core.register_provider(provider.clone());
        let task = create_edit_task(&core, workspace_id, "codex").await;
        core.store()
            .tasks()
            .update_runtime(
                &task.id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Failed),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        for i in 0..3 {
            core.lifecycle()
                .record_crash(&task.id, Some(&i.to_string()));
        }
        assert!(core.lifecycle().is_crash_circuit_open(&task.id));
        core.task_set_model(&task.id, "replacement-model")
            .await
            .unwrap();
        core.task_set_effort(&task.id, Some(braid_protocol::Effort::High))
            .await
            .unwrap();
        let turn = core
            .task_prompt(&task.id, prompt_text("新问题"))
            .await
            .unwrap();
        // Dispatch happens in the background; wait for the provider turn before asserting.
        wait_for_prompt(&provider, &turn).await;
        core.event_bus().flush().await;
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );
        assert_eq!(
            provider.shutdowns.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        let setup = provider.setup.lock();
        assert_eq!(
            setup.as_ref().unwrap().model.as_deref(),
            Some("replacement-model")
        );
        assert_eq!(
            setup.as_ref().unwrap().effort,
            Some(braid_protocol::Effort::High)
        );
        assert!(!core.lifecycle().is_crash_circuit_open(&task.id));
    }

    #[tokio::test]
    async fn task_fork_truncates_at_middle_reply_and_continues_without_changing_source() {
        let (dir, core, provider, workspace_id) = setup_test_core().await;
        let cwd = dir.path().join("repo").to_str().unwrap().to_owned();
        let source = Task {
            id: "source".into(),
            workspace_id,
            title: "原会话".into(),
            provider: "codex".into(),
            model: Some("demo-model".into()),
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: true,
            cwd: cwd.clone(),
            worktree: Some(braid_protocol::WorktreeInfo {
                path: cwd.clone(),
                branch: "braid/source".into(),
                base_branch: "main".into(),
                base_commit: "abc".into(),
            }),
            provider_session_id: Some("original-provider-session".into()),
            diff_stats: DiffStats {
                files: 1,
                additions: 2,
                deletions: 0,
            },
            pinned: true,
            archived: false,
            created_at: 100,
            updated_at: 200,
            last_event_seq: 0,
            parent: None,
        };
        let store = core.store();
        store.tasks().insert(&source).await.unwrap();
        let mut history = Vec::new();
        for (index, label) in ["第一轮", "第二轮", "第三轮"].into_iter().enumerate() {
            let turn_id = format!("turn-{index}");
            let item_id = format!("reply-{index}");
            let ts = 100 + index as i64 * 10;
            store
                .turns()
                .insert(&source.id, &turn_id, ts)
                .await
                .unwrap();
            store
                .turns()
                .finish(&turn_id, ts + 5, StopReason::EndTurn, None)
                .await
                .unwrap();
            let mut add = |event, offset| history.push((Some(turn_id.clone()), event, ts + offset));
            add(
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content: vec![ContentBlock::Text {
                        text: format!("{label}问题"),
                    }],
                },
                0,
            );
            if index == 1 {
                add(
                    TaskEvent::MessageDelta {
                        item_id: "unfinished".into(),
                        text: "未完成片段".into(),
                    },
                    1,
                );
                add(
                    TaskEvent::PermissionRequested {
                        request_id: "unresolved".into(),
                        item_id: None,
                        title: "未决审批".into(),
                        detail: None,
                        options: vec![],
                    },
                    1,
                );
            }
            add(
                TaskEvent::MessageDelta {
                    item_id: item_id.clone(),
                    text: format!("{label}回复"),
                },
                2,
            );
            add(TaskEvent::MessageDone { item_id }, 3);
            add(
                TaskEvent::TurnCompleted {
                    turn_id: turn_id.clone(),
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 5,
                },
                5,
            );
        }
        let original_events = store.events().append(&source.id, history).await.unwrap();
        let original = core.task_get(&source.id).await.unwrap();
        let original_turns = store.turns().list_by_task(&source.id).await.unwrap();
        let cutoff = original_events.iter().find(|entry| {
            matches!(&entry.event, TaskEvent::MessageDone { item_id } if item_id == "reply-1")
        }).unwrap().seq;

        let mut updates = core.subscribe();
        let fork = core.task_fork(&source.id, Some(cutoff)).await.unwrap();
        assert_eq!(fork.title, "原会话 · 分支");
        assert_eq!(fork.status, TaskStatus::Disconnected);
        assert_eq!(fork.workspace_id, source.workspace_id);
        assert_eq!(fork.cwd, cwd);
        assert_eq!(fork.model, source.model);
        assert!(!fork.unread && !fork.pinned && fork.worktree.is_none());
        assert!(fork.provider_session_id.is_none());
        assert!(provider.sinks.lock().is_empty());
        assert!(
            matches!(updates.try_recv().unwrap(), CoreEvent::TaskUpdated(task) if task.id == fork.id)
        );
        let events = core.task_events(&fork.id, 0, 100).await.unwrap();
        assert_eq!(events.len(), 8);
        assert_eq!(fork.last_event_seq, events.last().unwrap().seq);
        assert!(matches!(&events.last().unwrap().event, TaskEvent::Notice {
            level: NoticeLevel::Info, message,
        } if message.contains("已从「原会话」分支")));
        assert!(
            matches!(&events[5].event, TaskEvent::MessageDelta { text, .. } if text == "第二轮回复")
        );
        let turns = store.turns().list_by_task(&fork.id).await.unwrap();
        assert_eq!(turns.len(), 2);
        assert_ne!(turns[0].id, original_turns[0].id);
        assert_eq!(turns[0].started_at, original_turns[0].started_at);
        assert_eq!(turns[0].ended_at, original_turns[0].ended_at);
        assert_eq!(turns[1].ended_at, None);

        let repeated = core.task_fork(&fork.id, None).await.unwrap();
        assert_eq!(repeated.title, fork.title);
        assert_eq!(repeated.last_event_seq, fork.last_event_seq + 1);

        let follow_up = ContentBlock::Text {
            text: "继续分析".into(),
        };
        let turn = core
            .task_prompt(&fork.id, vec![follow_up.clone()])
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn).await;
        {
            let prompts = provider.prompts.lock();
            let prompt = &prompts[&turn];
            assert_eq!(prompt.len(), 2);
            assert!(matches!(&prompt[0], ContentBlock::Text { text }
                if text.contains("第一轮问题") && text.contains("第二轮回复")
                && !text.contains("第三轮") && !text.contains("未完成片段")));
            assert_eq!(prompt[1], follow_up);
        }
        let sink = provider.sinks.lock()[&fork.id].clone();
        sink.emit(
            Some(turn.clone()),
            TaskEvent::MessageDelta {
                item_id: "reply-1".into(),
                text: "分支里的新回复".into(),
            },
        );
        sink.emit(
            Some(turn.clone()),
            TaskEvent::MessageDone {
                item_id: "reply-1".into(),
            },
        );
        sink.emit(
            Some(turn.clone()),
            TaskEvent::TurnCompleted {
                turn_id: turn,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 20,
            },
        );
        core.event_bus().flush().await;
        assert_eq!(
            core.task_get(&fork.id).await.unwrap().status,
            TaskStatus::Idle
        );
        assert_eq!(core.task_get(&fork.id).await.unwrap().title, fork.title);
        assert_eq!(core.task_get(&source.id).await.unwrap(), original);
        assert_eq!(
            core.task_events(&source.id, 0, 100).await.unwrap(),
            original_events
        );
        assert_eq!(
            store.turns().list_by_task(&source.id).await.unwrap(),
            original_turns
        );
        core.shutdown().await;
    }

    #[tokio::test]
    async fn create_task_uses_fallback_title_immediately_allows_ai_upgrade_and_protects_manual_rename()
     {
        let (_dir, core, provider, ws_id) = setup_test_core().await;

        let created = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: None,
                initial_prompt: vec![ContentBlock::Text {
                    text: "\n  修复登录接口超时问题\n详细日志见附件".into(),
                }],
            })
            .await
            .unwrap();

        assert_eq!(created.title, "修复登录接口超时问题");
        assert_eq!(created.status, TaskStatus::Starting);

        let sink = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let Some(sink) = provider.sinks.lock().get(&created.id).cloned() {
                    break sink;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        sink.emit(
            None,
            TaskEvent::TitleSuggested {
                title: "登录接口超时修复".into(),
            },
        );
        core.event_bus().flush().await;
        let after_ai = core.task_get(&created.id).await.unwrap();
        assert_eq!(after_ai.title, "登录接口超时修复");

        let renamed = core
            .task_update(
                &created.id,
                TaskPatch {
                    title: Some("我的自定义标题".into()),
                    pinned: None,
                    archived: None,
                    unread: None,
                    approval_policy: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(renamed.title, "我的自定义标题");

        sink.emit(
            None,
            TaskEvent::TitleSuggested {
                title: "AI 不应覆盖用户改名".into(),
            },
        );
        core.event_bus().flush().await;
        let final_task = core.task_get(&created.id).await.unwrap();
        assert_eq!(final_task.title, "我的自定义标题");

        core.shutdown().await;
    }

    #[tokio::test]
    async fn initial_prompt_is_persisted_while_provider_start_is_blocked() {
        let (_dir, core, _, ws_id) = setup_test_core().await;
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let provider = Arc::new(ControlledProvider {
            start_gate: Some(gate.clone()),
            emit_prompts: true,
            ..Default::default()
        });
        core.register_provider(provider.clone());
        let task = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            core.task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: None,
                initial_prompt: prompt_text("立即看到这条消息"),
            }),
        )
        .await
        .expect("create must return before provider startup")
        .unwrap();
        assert_eq!(task.status, TaskStatus::Starting);
        assert_eq!(task.last_event_seq, 1);
        assert_eq!(user_prompts(&core, &task).await.len(), 1);
        assert!(provider.prompts.lock().is_empty());
        gate.add_permits(1);
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while provider.prompts.lock().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        core.event_bus().flush().await;
        assert_eq!(
            user_prompts(&core, &task).await.len(),
            1,
            "suppress provider echo"
        );
        core.shutdown().await;
    }

    #[tokio::test]
    async fn file_open_uses_the_task_directory_and_reports_missing_editors() {
        use braid_protocol::FileOpenTarget;

        let (dir, core, _, ws_id) = setup_test_core().await;
        let mut task = create_edit_task(&core, ws_id, "codex").await;
        let cwd = dir.path().join("项目 Worktree");
        std::fs::create_dir(&cwd).unwrap();
        let file = cwd.join("迁移 脚本（1207）.sql");
        std::fs::write(&file, "SELECT 1").unwrap();
        task.id = Ulid::generate().to_string();
        task.cwd = cwd.to_string_lossy().into_owned();
        core.store().tasks().insert(&task).await.unwrap();
        let expected_file =
            crate::support::strip_windows_verbatim(std::fs::canonicalize(&file).unwrap());
        assert_eq!(
            core.task_open_file(
                &task.id,
                Some("迁移 脚本（1207）.sql"),
                FileOpenTarget::Editor
            )
            .await
            .unwrap(),
            Some(expected_file)
        );
        assert!(
            core.task_open_file(&task.id, Some("../repo"), FileOpenTarget::Explorer)
                .await
                .is_err()
        );
        let mut settings = core.settings_get().await.unwrap();
        settings.external_editor = Some(
            dir.path()
                .join("没有安装的编辑器.exe")
                .to_string_lossy()
                .into_owned(),
        );
        core.settings_set(settings).await.unwrap();
        let error = core
            .task_open_file(&task.id, file.to_str(), FileOpenTarget::Editor)
            .await
            .unwrap_err();
        assert_eq!(error.code, BraidError::PROVIDER_UNAVAILABLE);
        assert!(error.message.contains("找不到外部编辑器"));
        core.shutdown().await;
    }

    #[tokio::test]
    async fn external_history_sync_appends_atomically_and_is_idempotent() {
        let (_dir, core, provider, ws_id) = setup_test_core().await;
        let make_turn = |id: &str, prompt: &str| {
            let start = TaskEvent::TurnStarted {
                turn_id: id.into(),
                content: prompt_text(prompt),
            };
            let finish = TaskEvent::TurnCompleted {
                turn_id: id.into(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 0,
            };
            [(Some(id.to_owned()), start), (Some(id.to_owned()), finish)]
        };
        provider
            .external_events
            .lock()
            .extend(make_turn("original", "原始问题"));
        let task = core
            .task_import_external_session(ImportExternalSessionInput {
                provider: "codex".into(),
                provider_session_id: "native-session".into(),
                workspace_id: Some(ws_id),
                cwd: Some(std::env::temp_dir().to_string_lossy().into_owned()),
                title: Some("自己的标题".into()),
                auto_add_workspace: false,
            })
            .await
            .unwrap();
        core.task_update(
            &task.id,
            TaskPatch {
                pinned: Some(true),
                title: None,
                archived: None,
                unread: None,
                approval_policy: None,
            },
        )
        .await
        .unwrap();
        // Replayers may assign fresh identifiers on every read.
        *provider.external_events.lock() = make_turn("replayed", "原始问题")
            .into_iter()
            .chain(make_turn("new-external", "在源端发送的第二条消息"))
            .collect();
        let synced = core.task_sync_external(&task.id).await.unwrap();
        assert_eq!(synced.id, task.id);
        assert_eq!(synced.title, task.title);
        assert!(synced.pinned);
        assert_eq!(synced.last_event_seq, task.last_event_seq + 2);
        assert_eq!(
            core.store()
                .turns()
                .list_by_task(&task.id)
                .await
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            core.task_sync_external(&task.id)
                .await
                .unwrap()
                .last_event_seq,
            synced.last_event_seq
        );
        *provider.external_events.lock() = make_turn("forked", "不同的源端分支").to_vec();
        assert_eq!(
            core.task_sync_external(&task.id).await.unwrap_err().code,
            BraidError::CONFLICT
        );
        let next = core
            .task_prompt(&task.id, prompt_text("继续续聊"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &next).await;
        assert!(provider.prompts.lock().contains_key(&next));
        assert_eq!(
            core.task_sync_external(&task.id).await.unwrap_err().code,
            BraidError::CONFLICT
        );
        core.shutdown().await;
    }

    #[tokio::test]
    async fn empty_task_immediately_updates_title_on_first_prompt_and_broadcasts_task_updated() {
        let (_dir, core, provider, ws_id) = setup_test_core().await;

        let created = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: None,
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        assert_eq!(created.title, DEFAULT_TASK_TITLE);
        assert_eq!(created.status, TaskStatus::Idle);

        let mut rx = core.subscribe();
        let turn_id = core
            .task_prompt(
                &created.id,
                vec![ContentBlock::Text {
                    text: "排查首屏白屏并补充测试".into(),
                }],
            )
            .await
            .unwrap();

        let after_prompt = core.task_get(&created.id).await.unwrap();
        assert_eq!(after_prompt.title, "排查首屏白屏并补充测试");

        let mut saw_title_broadcast = false;
        while let Ok(evt) = rx.try_recv() {
            if let CoreEvent::TaskUpdated(task) = evt
                && task.id == created.id
                && task.title == "排查首屏白屏并补充测试"
            {
                saw_title_broadcast = true;
            }
        }
        assert!(
            saw_title_broadcast,
            "expected TaskUpdated broadcast with immediate fallback title"
        );

        wait_for_prompt(&provider, &turn_id).await;
        let sink = provider.sinks.lock().get(&created.id).unwrap().clone();
        sink.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 100,
            },
        );
        core.event_bus().flush().await;

        // Second turn should not overwrite the title with the second prompt.
        let second_turn_id = core
            .task_prompt(
                &created.id,
                vec![ContentBlock::Text {
                    text: "第二轮追问不应覆盖标题".into(),
                }],
            )
            .await
            .unwrap();
        wait_for_prompt(&provider, &second_turn_id).await;
        let after_second_prompt = core.task_get(&created.id).await.unwrap();
        assert_eq!(after_second_prompt.title, "排查首屏白屏并补充测试");

        // AI TitleSuggested can still upgrade a fallback title when user has not explicitly renamed.
        sink.emit(
            None,
            TaskEvent::TitleSuggested {
                title: "首屏白屏排查".into(),
            },
        );
        core.event_bus().flush().await;
        let after_ai = core.task_get(&created.id).await.unwrap();
        assert_eq!(after_ai.title, "首屏白屏排查");

        core.shutdown().await;
    }

    #[tokio::test]
    async fn steering_only_records_accepted_input_on_the_same_active_turn() {
        let (_dir, core, provider, workspace_id) = setup_test_core().await;
        let task = create_edit_task(&core, workspace_id, "codex").await;
        let id = &task.id;
        assert!(core.task_steering_turn(id).await.unwrap().is_none());
        let turn = core.task_prompt(id, prompt_text("开始")).await.unwrap();
        wait_for_prompt(&provider, &turn).await;
        core.event_bus().flush().await;
        assert_eq!(
            core.task_steering_turn(id).await.unwrap().as_ref(),
            Some(&turn)
        );
        assert!(core.task_steer(id, "stale", "不要变更").await.is_err());
        for text in ["reject", " ", "/compact"] {
            assert!(core.task_steer(id, &turn, text).await.is_err());
        }
        core.task_steer(id, &turn, "只改前端").await.unwrap();
        let events = core.task_events(id, 0, 100).await.unwrap();
        let accepted: Vec<_> = events
            .iter()
            .filter(|e| matches!(e.event, TaskEvent::TurnSteered { .. }))
            .collect();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].turn_id.as_ref(), Some(&turn));
        assert!(matches!(&accepted[0].event,TaskEvent::TurnSteered{text} if text=="只改前端"));
        assert_eq!(provider.prompts.lock().len(), 1);
        assert_eq!(
            provider.steered.lock().as_slice(),
            &[(turn.clone(), "只改前端".to_string())]
        );
        assert_eq!(core.task_get(id).await.unwrap().status, TaskStatus::Running);
        core.shutdown().await;
    }

    #[tokio::test]
    async fn steering_rejects_expired_turns_approvals_questions_archived_and_unsupported_providers()
    {
        use braid_protocol::{PermissionKind, PermissionOption, QuestionOption};

        let (_dir, core, provider, workspace_id) = setup_test_core().await;
        let unsupported = Arc::new(ControlledProvider {
            name: Some("agy"),
            disable_steering: true,
            ..Default::default()
        });
        core.register_provider(unsupported.clone());

        // 1. Unsupported provider returns None and rejects steer without creating a new turn.
        let agy_task = create_edit_task(&core, workspace_id.clone(), "agy").await;
        let agy_turn = core
            .task_prompt(&agy_task.id, prompt_text("开始"))
            .await
            .unwrap();
        wait_for_prompt(&unsupported, &agy_turn).await;
        core.event_bus().flush().await;
        assert!(
            core.task_steering_turn(&agy_task.id)
                .await
                .unwrap()
                .is_none()
        );
        let err = core
            .task_steer(&agy_task.id, &agy_turn, "改用原生实现")
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);
        assert_eq!(unsupported.prompts.lock().len(), 1);
        assert!(unsupported.steered.lock().is_empty());
        assert_eq!(
            core.task_get(&agy_task.id).await.unwrap().status,
            TaskStatus::Running
        );
        assert!(
            !core
                .task_events(&agy_task.id, 0, 100)
                .await
                .unwrap()
                .iter()
                .any(|e| matches!(e.event, TaskEvent::TurnSteered { .. }))
        );

        // 2. Pending approval blocks steering, then unblocks cleanly on approval_respond.
        let task = create_edit_task(&core, workspace_id, "codex").await;
        let id = &task.id;
        let turn1 = core.task_prompt(id, prompt_text("第一轮")).await.unwrap();
        wait_for_prompt(&provider, &turn1).await;
        core.event_bus().flush().await;
        let sink = provider.sinks.lock().get(id).unwrap().clone();
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::PermissionRequested {
                request_id: "perm-steer-1".into(),
                item_id: Some("tool-1".into()),
                title: "执行命令".into(),
                detail: Some("cargo test".into()),
                options: vec![PermissionOption {
                    id: "allow".into(),
                    label: "允许".into(),
                    kind: PermissionKind::AllowOnce,
                }],
            },
        );
        assert!(core.task_steering_turn(id).await.unwrap().is_none());
        assert!(core.task_steer(id, &turn1, "审批中不能追加").await.is_err());
        assert!(provider.steered.lock().is_empty());

        core.approval_respond(id, "perm-steer-1", "allow")
            .await
            .unwrap();
        core.event_bus().flush().await;
        assert_eq!(
            core.task_steering_turn(id).await.unwrap().as_ref(),
            Some(&turn1)
        );
        core.task_steer(id, &turn1, "审批通过后追加").await.unwrap();
        assert_eq!(provider.steered.lock().len(), 1);

        // 3. Pending PromptReply questionnaire while still Running also blocks steering.
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::QuestionRequested {
                request_id: "q-prompt-reply-1".into(),
                item_id: Some("item-q-pr".into()),
                title: Some("补充信息".into()),
                mode: QuestionReplyMode::PromptReply,
                questions: vec![QuestionItem {
                    id: "target".into(),
                    header: Some("目标".into()),
                    prompt: "选择平台".into(),
                    options: vec![QuestionOption {
                        id: "web".into(),
                        label: "Web".into(),
                        description: None,
                        recommended: true,
                    }],
                    multi_select: false,
                    allow_other: false,
                    is_secret: false,
                }],
            },
        );
        assert_eq!(core.task_get(id).await.unwrap().status, TaskStatus::Running);
        assert!(core.task_steering_turn(id).await.unwrap().is_none());
        assert!(core.task_steer(id, &turn1, "问卷阻塞追加").await.is_err());
        assert_eq!(provider.steered.lock().len(), 1);

        // 4. Completing turn 1 expires turn 1; steering with turn 1 fails while Idle and
        // still fails after turn 2 starts (never downgrading to a new turn).
        *provider.active_turn.lock() = None;
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::TurnCompleted {
                turn_id: turn1.clone(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 100,
            },
        );
        core.event_bus().flush().await;
        assert_eq!(core.task_get(id).await.unwrap().status, TaskStatus::Idle);
        assert!(core.task_steering_turn(id).await.unwrap().is_none());
        assert!(core.task_steer(id, &turn1, "已结束轮次").await.is_err());
        assert_eq!(provider.prompts.lock().len(), 1);

        let turn2 = core.task_prompt(id, prompt_text("第二轮")).await.unwrap();
        wait_for_prompt(&provider, &turn2).await;
        core.event_bus().flush().await;
        assert_eq!(
            core.task_steering_turn(id).await.unwrap().as_ref(),
            Some(&turn2)
        );
        assert!(core.task_steer(id, &turn1, "过期轮次 ID").await.is_err());
        assert_eq!(provider.prompts.lock().len(), 2);
        core.task_steer(id, &turn2, "当前轮次追加").await.unwrap();
        assert_eq!(provider.prompts.lock().len(), 2);

        // 5. Archived task blocks steering even if running.
        core.task_update(
            id,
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
        assert!(core.task_steering_turn(id).await.unwrap().is_none());
        assert!(core.task_steer(id, &turn2, "归档后不能追加").await.is_err());

        let steered_events: Vec<_> = core
            .task_events(id, 0, 200)
            .await
            .unwrap()
            .into_iter()
            .filter(|e| matches!(e.event, TaskEvent::TurnSteered { .. }))
            .collect();
        assert_eq!(steered_events.len(), 2);
        assert_eq!(steered_events[0].turn_id.as_ref(), Some(&turn1));
        assert_eq!(steered_events[1].turn_id.as_ref(), Some(&turn2));
        core.shutdown().await;
    }

    #[tokio::test]
    async fn blocking_rpc_questionnaire_transitions_running_awaiting_approval_running() {
        use braid_protocol::QuestionOption;

        let (_dir, core, provider, ws_id) = setup_test_core().await;
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("Codex 问卷测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        let turn_id = core
            .task_prompt(&task.id, prompt_text("开始分析"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn_id).await;
        core.event_bus().flush().await;
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );

        let sink = provider.sinks.lock().get(&task.id).unwrap().clone();
        sink.emit(
            Some(turn_id.clone()),
            TaskEvent::QuestionRequested {
                request_id: "q-rpc-1".into(),
                item_id: Some("item-q1".into()),
                title: Some("需要确认架构".into()),
                mode: QuestionReplyMode::BlockingRpc,
                questions: vec![QuestionItem {
                    id: "arch".into(),
                    header: Some("架构".into()),
                    prompt: "选择存储引擎".into(),
                    options: vec![
                        QuestionOption {
                            id: "opt_1".into(),
                            label: "SQLite".into(),
                            description: Some("轻量零配置".into()),
                            recommended: true,
                        },
                        QuestionOption {
                            id: "opt_2".into(),
                            label: "PostgreSQL".into(),
                            description: None,
                            recommended: false,
                        },
                    ],
                    multi_select: false,
                    allow_other: true,
                    is_secret: false,
                }],
            },
        );
        core.event_bus().flush().await;

        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::AwaitingApproval
        );
        assert!(core.task_steering_turn(&task.id).await.unwrap().is_none());
        assert!(
            core.task_steer(&task.id, &turn_id, "blocked")
                .await
                .is_err()
        );
        let pending = core.question_list_pending().await.unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].request_id, "q-rpc-1");
        assert_eq!(pending[0].mode, QuestionReplyMode::BlockingRpc);

        core.question_respond(
            &task.id,
            "q-rpc-1",
            vec![QuestionAnswer {
                question_id: "arch".into(),
                selected_option_ids: vec!["opt_1".into()],
                selected_labels: vec![],
                custom_text: None,
            }],
            false,
        )
        .await
        .unwrap();
        core.event_bus().flush().await;

        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );
        assert!(core.question_list_pending().await.unwrap().is_empty());

        let responses = provider.question_responses.lock().clone();
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0].0, "q-rpc-1");
        assert_eq!(responses[0].1[0].selected_labels, vec!["SQLite"]);
        assert!(!responses[0].2);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn prompt_reply_questionnaire_survives_turn_completed_blocks_images_and_recovers_after_restart()
     {
        use braid_protocol::QuestionOption;

        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let ws_path = dir.path().join("ws");
        std::fs::create_dir_all(&ws_path).unwrap();

        let store = Store::open_in(&data_dir).await.unwrap();
        let core = BraidCore::with_git(store, None);
        let provider = Arc::new(ControlledProvider {
            name: Some("agy"),
            ..Default::default()
        });
        core.register_provider(provider.clone());
        let ws = core.workspace_add(ws_path.to_str().unwrap()).await.unwrap();

        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "agy".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("agy 问卷测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        let turn1 = core
            .task_prompt(&task.id, prompt_text("帮我规划重构"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn1).await;

        let sink = provider.sinks.lock().get(&task.id).unwrap().clone();
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::QuestionRequested {
                request_id: "call_ask_1".into(),
                item_id: Some("call_ask_1".into()),
                title: None,
                mode: QuestionReplyMode::PromptReply,
                questions: vec![QuestionItem {
                    id: "q1".into(),
                    header: None,
                    prompt: "优先处理哪个模块？".into(),
                    options: vec![
                        QuestionOption {
                            id: "opt_1".into(),
                            label: "协议层".into(),
                            description: None,
                            recommended: true,
                        },
                        QuestionOption {
                            id: "opt_2".into(),
                            label: "前端 UI".into(),
                            description: None,
                            recommended: false,
                        },
                    ],
                    multi_select: false,
                    allow_other: true,
                    is_secret: false,
                }],
            },
        );
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::TurnCompleted {
                turn_id: turn1,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 40,
            },
        );
        core.event_bus().flush().await;

        // Task returns to Idle cleanly, yet PromptReply question stays pending!
        let idle_task = core.task_get(&task.id).await.unwrap();
        assert_eq!(idle_task.status, TaskStatus::Idle);
        let seq_before = idle_task.last_event_seq;
        assert_eq!(core.question_list_pending().await.unwrap().len(), 1);

        // Sending an image attachment while PromptReply question is pending must be
        // rejected BEFORE persisting TurnStarted, keeping task Idle and session alive!
        let img_err = core
            .task_prompt(
                &task.id,
                vec![
                    ContentBlock::Text {
                        text: "选第一个并看截图".into(),
                    },
                    ContentBlock::Image {
                        mime_type: "image/png".into(),
                        data_base64: "iVBORw0KGgo=".into(),
                    },
                ],
            )
            .await
            .unwrap_err();
        assert_eq!(img_err.code, "invalid_input");
        let after_reject = core.task_get(&task.id).await.unwrap();
        assert_eq!(after_reject.status, TaskStatus::Idle);
        assert_eq!(after_reject.last_event_seq, seq_before);
        assert_eq!(
            provider.shutdowns.load(Ordering::SeqCst),
            0,
            "live session must not be shut down"
        );
        assert_eq!(core.question_list_pending().await.unwrap().len(), 1);

        // Simulate app restart with empty in-memory QuestionBroker against the same SQLite DB.
        core.shutdown().await;
        let reopened_store = Store::open_in(&data_dir).await.unwrap();
        let core2 = BraidCore::with_git(reopened_store, None);
        let provider2 = Arc::new(ControlledProvider {
            name: Some("agy"),
            ..Default::default()
        });
        core2.register_provider(provider2.clone());

        // Even after restart (empty in-memory broker), image prompt is STILL blocked!
        let restart_img_err = core2
            .task_prompt(
                &task.id,
                vec![ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "iVBORw0KGgo=".into(),
                }],
            )
            .await
            .unwrap_err();
        assert_eq!(restart_img_err.code, "invalid_input");

        // Submitting the persisted PromptReply question after restart formats plain text and dispatches a turn!
        core2
            .question_respond(
                &task.id,
                "call_ask_1",
                vec![QuestionAnswer {
                    question_id: "q1".into(),
                    selected_option_ids: vec!["opt_1".into()],
                    selected_labels: vec![],
                    custom_text: None,
                }],
                false,
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            while provider2.prompts.lock().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        let sent = provider2.prompts.lock().values().next().unwrap().clone();
        assert_eq!(
            sent,
            vec![ContentBlock::Text {
                text: "[1] 协议层".into(),
            }]
        );
        core2.event_bus().flush().await;
        let events = core2.task_events(&task.id, 0, 100).await.unwrap();
        assert!(events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::QuestionResolved {
                request_id,
                dismissed: false,
                ..
            } if request_id == "call_ask_1"
        )));

        core2.shutdown().await;
    }

    #[tokio::test]
    async fn recoverable_32602_pending_question_error_keeps_session_alive_and_task_idle() {
        let (_dir, core, provider, ws_id) = setup_test_core().await;
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("-32602 兜底测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        let turn1 = core
            .task_prompt(&task.id, prompt_text("第一轮"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn1).await;

        let sink = provider.sinks.lock().get(&task.id).unwrap().clone();
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::Error {
                message: "JSON-RPC error (-32602): Media attachments can't answer the agent's pending question; reply in text".into(),
                recoverable: true,
                raw: None,
            },
        );
        sink.emit(
            Some(turn1.clone()),
            TaskEvent::TurnCompleted {
                turn_id: turn1,
                stop_reason: StopReason::Error,
                usage: None,
                duration_ms: 15,
            },
        );
        core.event_bus().flush().await;

        // Task must be Idle (NOT Failed!), and live session must still be registered!
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Idle
        );
        assert!(
            core.has_live_provider_tasks("codex").await.unwrap(),
            "live session must not be evicted on recoverable -32602 pending question rejection"
        );

        // User can immediately follow up with a plain-text prompt on the SAME live session!
        let turn2 = core
            .task_prompt(&task.id, prompt_text("纯文本回答"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn2).await;
        assert_eq!(provider.shutdowns.load(Ordering::SeqCst), 0);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn background_prompt_panic_recovers_task_to_failed_and_shuts_down_session() {
        let (_dir, core, provider, ws_id) = setup_test_core().await;
        provider.panic_on_prompt.store(true, Ordering::Release);

        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("后台 panic 恢复测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        let _turn_id = core
            .task_prompt(&task.id, prompt_text("触发 panic 的中文消息"))
            .await
            .unwrap();

        // Supervised task must recover cleanly into Failed instead of wedging in Running forever.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if core.task_get(&task.id).await.unwrap().status == TaskStatus::Failed {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("panicked background task must transition to Failed");

        assert!(
            !core.scheduler().is_tracked(&task.id),
            "scheduler slot must be released after background panic"
        );
        assert!(
            provider.shutdowns.load(Ordering::SeqCst) >= 1,
            "orphaned live session must be shut down after panic"
        );
        let events = core.task_events(&task.id, 0, 100).await.unwrap();
        assert!(events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Error { message, recoverable: true, .. }
                if message.contains("simulated UTF-8 slice panic inside provider prompt")
        )));
        let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].stop_reason, Some(StopReason::Error));

        core.shutdown().await;
    }

    #[tokio::test]
    async fn cancel_recovers_running_task_when_live_session_has_no_active_turn() {
        let (_dir, core, provider, ws_id) = setup_test_core().await;
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("空闲会话取消兜底测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        let turn_id = core
            .task_prompt(&task.id, prompt_text("模拟会话失步"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn_id).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while core.task_get(&task.id).await.unwrap().status != TaskStatus::Running {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        // Simulate a live session that reports no active turn and will never emit TurnCompleted.
        provider
            .report_idle_on_cancel
            .store(true, Ordering::Release);

        core.task_cancel(&task.id).await.unwrap();
        core.event_bus().flush().await;

        assert_eq!(
            provider.cancels.load(Ordering::SeqCst),
            1,
            "session.cancel() must still be invoked"
        );
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Cancelled
        );
        assert!(
            !core.scheduler().is_tracked(&task.id),
            "scheduler slot must be released on fallback cancel"
        );
        let turns = core.store().turns().list_by_task(&task.id).await.unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].stop_reason, Some(StopReason::Cancelled));
        let events = core.task_events(&task.id, 0, 100).await.unwrap();
        assert!(events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::TurnCompleted {
                turn_id: tid,
                stop_reason: StopReason::Cancelled,
                ..
            } if tid == &turn_id
        )));

        core.shutdown().await;
    }

    #[tokio::test]
    async fn task_side_question_isolates_from_main_turn_and_validates_state() {
        let (_dir, core, provider, ws_id) = setup_test_core().await;
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: ws_id,
                provider: "codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("旁路提问隔离测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();

        // Validation guards: empty and oversized questions fail before touching the session.
        assert_eq!(
            core.task_side_question(&task.id, "   ")
                .await
                .unwrap_err()
                .code,
            BraidError::CONFLICT
        );
        assert_eq!(
            core.task_side_question(&task.id, &"问".repeat(4097))
                .await
                .unwrap_err()
                .code,
            BraidError::CONFLICT
        );
        assert!(provider.side_questions.lock().is_empty());

        // Start an active main turn and confirm side_question runs cleanly while Running.
        let turn_id = core
            .task_prompt(&task.id, prompt_text("主任务执行中"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn_id).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while core.task_get(&task.id).await.unwrap().status != TaskStatus::Running {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        core.event_bus().flush().await;
        let events_before = core.task_events(&task.id, 0, 100).await.unwrap();
        let turns_before = core.store().turns().list_by_task(&task.id).await.unwrap();
        let prompts_before = provider.prompts.lock().len();

        let answer = core
            .task_side_question(&task.id, "  为什么选这个方案？  ")
            .await
            .unwrap();
        assert_eq!(answer, "side:为什么选这个方案？");
        assert_eq!(*provider.side_questions.lock(), vec!["为什么选这个方案？"]);

        // Error propagation never falls back to prompt or alters main transcript/turn state.
        *provider.side_question_error.lock() =
            Some(BraidError::not_implemented("mcode/session/btw"));
        assert_eq!(
            core.task_side_question(&task.id, "重试")
                .await
                .unwrap_err()
                .code,
            BraidError::NOT_IMPLEMENTED
        );
        *provider.side_question_error.lock() = None;

        core.event_bus().flush().await;
        assert_eq!(
            core.task_get(&task.id).await.unwrap().status,
            TaskStatus::Running
        );
        assert_eq!(
            core.task_events(&task.id, 0, 100).await.unwrap().len(),
            events_before.len()
        );
        assert_eq!(
            core.store()
                .turns()
                .list_by_task(&task.id)
                .await
                .unwrap()
                .len(),
            turns_before.len()
        );
        assert_eq!(provider.prompts.lock().len(), prompts_before);

        // Archived tasks are rejected cleanly.
        core.task_update(
            &task.id,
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
            core.task_side_question(&task.id, "归档后")
                .await
                .unwrap_err()
                .code,
            BraidError::CONFLICT
        );

        core.shutdown().await;
    }

    #[tokio::test]
    async fn ssh_network_disconnect_notice_returns_idle_and_resumes_on_next_prompt() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(&dir.path().join("data"))
            .await
            .expect("open store");
        let core = BraidCore::new(store.clone()).await;
        let provider = Arc::new(ControlledProvider {
            name: Some("ssh:devbox:codex"),
            emit_prompts: true,
            ..Default::default()
        });
        core.register_provider(provider.clone());
        store
            .ssh_hosts()
            .save(&braid_protocol::SshHostConfig {
                id: "devbox".into(),
                name: "Devbox".into(),
                host: "devbox.example".into(),
                port: Some(22),
                user: Some("dev".into()),
                identity_file: None,
                extra_ssh_args: vec![],
                default_remote_root: None,
                agy_command: None,
                codex_command: None,
                opencode_command: None,
                pi_command: None,
                enabled: true,
                claude_command: None,
            })
            .await
            .unwrap();
        let workspace = Workspace {
            id: "ws-remote".into(),
            name: "Remote Project".into(),
            path: "/home/dev/project".into(),
            ssh_host_id: Some("devbox".into()),
            is_git: false,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&workspace).await.unwrap();

        // Empty initial prompt boots a live remote session in Idle.
        let task = core
            .task_create(CreateTaskInput {
                workspace_id: workspace.id.clone(),
                provider: "ssh:devbox:codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("SSH 重连测试".into()),
                initial_prompt: vec![],
            })
            .await
            .unwrap();
        assert_eq!(task.status, TaskStatus::Idle);
        assert!(task.provider_session_id.is_some());
        // Use an explicit external session ID so resume can be distinguished from a fresh start.
        store
            .tasks()
            .update_runtime(
                &task.id,
                TaskRuntimePatch {
                    provider_session_id: Some(Some("external-session-42".into())),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        let turn_id = core
            .task_prompt(&task.id, prompt_text("第一轮"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &turn_id).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while core.task_get(&task.id).await.unwrap().status != TaskStatus::Running {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let sink = provider.sinks.lock()[&task.id].clone();
        sink.emit(
            Some(turn_id.clone()),
            TaskEvent::Error {
                message: "client_loop: send disconnect: Broken pipe".into(),
                recoverable: true,
                raw: None,
            },
        );
        sink.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnCompleted {
                turn_id: turn_id.clone(),
                stop_reason: StopReason::Error,
                usage: None,
                duration_ms: 15,
            },
        );
        core.event_bus().flush().await;

        // Remote disconnect must degrade gracefully to Idle with a persisted recoverable Notice,
        // preserving the external session ID and releasing the stale runtime handle.
        let idle = core.task_get(&task.id).await.unwrap();
        assert_eq!(idle.status, TaskStatus::Idle);
        assert_eq!(
            idle.provider_session_id.as_deref(),
            Some("external-session-42")
        );
        assert!(!core.lifecycle().is_crash_circuit_open(&task.id));
        assert!(!core.scheduler().is_tracked(&task.id));
        assert_eq!(provider.shutdowns.load(Ordering::SeqCst), 1);
        let events = core.task_events(&task.id, 0, 100).await.unwrap();
        assert!(events.iter().any(|env| matches!(
            &env.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message,
            } if message == crate::ssh::SSH_DISCONNECT_NOTICE
        )));
        assert!(
            !events
                .iter()
                .any(|env| matches!(&env.event, TaskEvent::Error { .. }))
        );

        // The next prompt transparently resumes the retained session ID.
        let next_turn = core
            .task_prompt(&task.id, prompt_text("重连后继续"))
            .await
            .unwrap();
        wait_for_prompt(&provider, &next_turn).await;
        assert_eq!(
            &*provider.resumed.lock(),
            &["external-session-42".to_owned()]
        );
        assert_eq!(
            core.task_get(&task.id)
                .await
                .unwrap()
                .provider_session_id
                .as_deref(),
            Some("external-session-42")
        );
        core.shutdown().await;
    }
}
