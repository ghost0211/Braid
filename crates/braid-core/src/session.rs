//! Task and provider-session lifecycle orchestration.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, DiffStats, ImportExternalSessionInput,
    NoticeLevel, StopReason, Task, TaskEvent, TaskEventEnvelope, TaskFilter, TaskId, TaskPatch,
    TaskStatus, TurnId,
};
use braid_store::{Store, TaskRuntimePatch};
use parking_lot::Mutex;
use tracing::warn;
use ulid::Ulid;

use crate::approval::ApprovalBroker;
use crate::error::{BraidError, Result};
use crate::event_bus::{EventBus, SessionMap};
use crate::lifecycle::SessionLifecycle;
use crate::provider::{ExternalHistory, ProviderSession, SessionSpec, external_cwd_matches};
use crate::registry::ProviderRegistry;
use crate::scheduler::{AcquireOutcome, QueuedTask, TaskScheduler};
use crate::support::{extract_fallback_title, map_store_error, now_ms, paths_equal};
use crate::workspace::{
    SCRATCH_WORKSPACE_ID, WorkspaceService, ensure_scratch_workspace, is_scratch_workspace_id,
};
use crate::worktree::WorktreeService;

const DEFAULT_TASK_TITLE: &str = "新任务";

/// Manages task persistence, per-task provider sessions, turn creation, and approval responses.
pub struct SessionManager {
    store: Store,
    registry: Arc<ProviderRegistry>,
    event_bus: Arc<EventBus>,
    approvals: Arc<ApprovalBroker>,
    git: Option<Git>,
    worktrees: Arc<WorktreeService>,
    lifecycle: Arc<SessionLifecycle>,
    scheduler: Arc<TaskScheduler>,
    sessions: SessionMap,
    task_locks: Mutex<HashMap<TaskId, Arc<tokio::sync::Mutex<()>>>>,
    import_lock: tokio::sync::Mutex<()>,
}

impl SessionManager {
    /// Creates a new session manager sharing core subsystems.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        store: Store,
        registry: Arc<ProviderRegistry>,
        event_bus: Arc<EventBus>,
        approvals: Arc<ApprovalBroker>,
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
            git,
            worktrees,
            lifecycle,
            scheduler,
            sessions,
            task_locks: Mutex::new(HashMap::new()),
            import_lock: tokio::sync::Mutex::new(()),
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
        let _ = self.get_task(task_id).await?;
        self.store
            .events()
            .after(task_id, after_seq, limit)
            .await
            .map_err(map_store_error)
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
                self.event_bus.init_task_meta(&task_id, true);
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
        let ts = task.created_at;
        let mut stored_events = Vec::with_capacity(events.len());
        for (turn, event) in events {
            match &event {
                TaskEvent::TurnStarted { turn_id, .. } => {
                    self.store
                        .turns()
                        .insert(&task.id, turn_id, ts)
                        .await
                        .map_err(map_store_error)?;
                }
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason,
                    usage,
                    ..
                } => {
                    self.store
                        .turns()
                        .finish(turn_id, ts, stop_reason.clone(), usage.clone())
                        .await
                        .map_err(map_store_error)?;
                }
                _ => {}
            }
            stored_events.push((turn, event, ts));
        }
        // Store appends replay in one indexed batch, bypassing live-turn side effects.
        self.store
            .events()
            .append(&task.id, stored_events)
            .await
            .map_err(map_store_error)?;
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

    /// Creates a task, starts its provider session, and dispatches `initial_prompt` when non-empty.
    pub async fn create_task(&self, input: CreateTaskInput) -> Result<Task> {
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

        crate::ssh::ensure_provider_target(&input.provider, workspace.ssh_host_id.as_deref())?;
        let provider = self.registry.get(&input.provider)?;

        let explicit_title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_owned);
        let has_explicit_title = explicit_title.is_some();
        let fallback_title = extract_fallback_title(&input.initial_prompt);

        let task_id = Ulid::generate().to_string();
        let use_worktree = !is_scratch && input.use_worktree;
        let (cwd, worktree) = if use_worktree {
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
        let task = Task {
            id: task_id.clone(),
            workspace_id: workspace.id.clone(),
            title: explicit_title.unwrap_or_else(|| DEFAULT_TASK_TITLE.to_owned()),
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
        };

        if let Err(err) = self.store.tasks().insert(&task).await {
            if let Some(wt) = &task.worktree {
                self.worktrees.rollback_prepared(&workspace, wt).await;
            }
            return Err(map_store_error(err));
        }
        self.event_bus.init_task_meta(&task_id, has_explicit_title);
        self.event_bus.broadcast_task_updated(task.clone());

        let task_lock = self.task_lock(&task_id);
        let _guard = task_lock.lock().await;

        if input.initial_prompt.is_empty() {
            let spec = self.build_session_spec(&task).await?;
            let sink = self.event_bus.create_sink(task_id.clone());

            let session = match provider.start(spec, sink).await {
                Ok(session) => Arc::<dyn ProviderSession>::from(session),
                Err(err) => {
                    let _ = self
                        .event_bus
                        .publish_immediate(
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

        let queued_entry = QueuedTask {
            task_id: task_id.clone(),
            provider_id: task.provider.clone(),
            turn_id: None,
            content: input.initial_prompt.clone(),
            is_new_task: true,
        };
        match self.scheduler.try_acquire_or_enqueue(queued_entry).await? {
            AcquireOutcome::Queued { ahead } => {
                let _ = self
                    .event_bus
                    .publish_immediate(
                        task_id.clone(),
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: TaskScheduler::queue_notice_message(ahead),
                        },
                    )
                    .await;
                let latest = self.get_task(&task_id).await?;
                self.event_bus.broadcast_task_updated(latest.clone());
                Ok(latest)
            }
            AcquireOutcome::Acquired => {
                if let Err(err) = self
                    .start_new_task_session_and_prompt(&task, input.initial_prompt)
                    .await
                {
                    self.scheduler.release(&task_id);
                    return Err(err);
                }
                self.get_task(&task_id).await
            }
        }
    }

    /// Sends a new user prompt turn to an existing task, automatically reconnecting
    /// disconnected or cold sessions via `Provider::resume` (or fallback `start` with context summary),
    /// and queueing when concurrency limits are reached.
    pub async fn prompt(&self, task_id: &str, content: Vec<ContentBlock>) -> Result<TurnId> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        match task.status {
            TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval => {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("Task '{task_id}' already has a turn in progress"),
                ));
            }
            TaskStatus::Failed => {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("Task '{task_id}' is in failed state; call task_retry first"),
                ));
            }
            TaskStatus::Idle | TaskStatus::Cancelled | TaskStatus::Disconnected => {}
        }

        let turn_id = Ulid::generate().to_string();
        let queued_entry = QueuedTask {
            task_id: task.id.clone(),
            provider_id: task.provider.clone(),
            turn_id: Some(turn_id.clone()),
            content: content.clone(),
            is_new_task: false,
        };

        match self.scheduler.try_acquire_or_enqueue(queued_entry).await? {
            AcquireOutcome::Queued { ahead } => {
                if task.status == TaskStatus::Disconnected {
                    self.sessions.write().remove(task_id);
                }
                let starting = self
                    .store
                    .tasks()
                    .update_runtime(
                        task_id,
                        TaskRuntimePatch {
                            status: Some(TaskStatus::Starting),
                            unread: Some(false),
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(map_store_error)?;
                let _ = self
                    .event_bus
                    .publish_immediate(
                        task_id.to_owned(),
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: TaskScheduler::queue_notice_message(ahead),
                        },
                    )
                    .await;
                let latest = self.get_task(task_id).await.unwrap_or(starting);
                self.event_bus.broadcast_task_updated(latest);
                Ok(turn_id)
            }
            AcquireOutcome::Acquired => {
                if let Err(err) = self
                    .connect_and_dispatch_prompt(task, turn_id.clone(), content)
                    .await
                {
                    self.scheduler.release(task_id);
                    return Err(err);
                }
                Ok(turn_id)
            }
        }
    }

    /// Executes a queued task after [`TaskScheduler`] has admitted it into the active set.
    pub(crate) async fn execute_queued_task(&self, queued: QueuedTask) {
        let task_id = queued.task_id.clone();
        let task_lock = self.task_lock(&task_id);
        let _guard = task_lock.lock().await;

        let Ok(Some(task)) = self.store.tasks().get(&task_id).await else {
            self.scheduler.release(&task_id);
            return;
        };
        if task.status != TaskStatus::Starting {
            self.scheduler.release(&task_id);
            return;
        }

        let res = if queued.is_new_task {
            self.start_new_task_session_and_prompt(&task, queued.content)
                .await
                .map(|_| ())
        } else {
            let turn_id = queued
                .turn_id
                .unwrap_or_else(|| Ulid::generate().to_string());
            self.connect_and_dispatch_prompt(task, turn_id, queued.content)
                .await
                .map(|_| ())
        };

        if let Err(err) = res {
            self.scheduler.release(&task_id);
            warn!(
                task_id = %task_id,
                error = %err,
                "Failed to start admitted queued task"
            );
        }
    }

    /// Cancels the currently running or queued turn for a task.
    pub async fn cancel(&self, task_id: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        self.approvals.clear_task_pending(task_id);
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
            let _ = self
                .event_bus
                .publish_immediate(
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
            session.cancel().await?;
            return Ok(());
        }

        if matches!(
            task.status,
            TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
        ) {
            self.scheduler.release(task_id);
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

        Ok(())
    }

    /// Switches the active model for a task.
    pub async fn set_model(&self, task_id: &str, model: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let _ = self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);
        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
            // A queued SessionStarted may still carry the initial model and mode.
            self.event_bus.flush().await;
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

        let _ = self.get_task(task_id).await?;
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

        let _ = self.get_task(task_id).await?;
        self.lifecycle.touch_activity(task_id);
        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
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
        let archiving = patch.archived == Some(true);
        if patch.title.is_some() {
            self.event_bus.mark_explicit_title(task_id);
        }
        let updated = self
            .store
            .tasks()
            .update(task_id, patch)
            .await
            .map_err(map_store_error)?;
        if archiving && let Some(wt) = &updated.worktree {
            let _ = self
                .event_bus
                .publish_immediate(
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
        let task_lock = self.task_lock(task_id);
        let guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;

        self.scheduler.remove_task(task_id);
        self.lifecycle.remove_task(task_id);

        let old_session = self.sessions.write().remove(task_id);
        if let Some(session) = old_session
            && let Err(err) = session.shutdown().await
        {
            warn!(task_id = %task_id, error = %err, "Failed to shut down provider session during delete");
        }

        self.worktrees.cleanup_deleted_task(&task).await;

        self.approvals.clear_task_all(task_id);
        self.event_bus.discard_pending(task_id.to_owned()).await;
        self.event_bus.remove_task_meta(task_id);

        self.store
            .tasks()
            .delete(task_id)
            .await
            .map_err(map_store_error)?;

        drop(guard);
        self.task_locks.lock().remove(task_id);
        Ok(())
    }

    /// Recovers a failed or disconnected task by restarting/resuming its provider session.
    pub async fn retry(&self, task_id: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        if matches!(
            task.status,
            TaskStatus::Running | TaskStatus::AwaitingApproval
        ) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Cannot retry task '{task_id}' while a turn is active"),
            ));
        }

        self.approvals.clear_task_pending(task_id);
        self.event_bus.clear_active_turn(task_id);
        self.scheduler.release(task_id);

        let old_session = self.sessions.write().remove(task_id);
        if let Some(old_session) = old_session {
            let _ = old_session.shutdown().await;
        }

        let _ = self.reconnect_session(task).await?;

        let _ = self
            .event_bus
            .publish_immediate(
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
    /// has not tripped. Returns `Ok(false)` when automatic retry is blocked by the breaker.
    pub async fn try_auto_retry(&self, task_id: &str) -> Result<bool> {
        if !self.lifecycle.can_auto_retry(task_id) {
            return Ok(false);
        }
        self.retry(task_id).await?;
        Ok(true)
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

            let _ = self
                .event_bus
                .publish_immediate(
                    task_id.clone(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: SessionLifecycle::idle_reclaim_notice(
                            settings.idle_reclaim_minutes,
                        ),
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
        let _ = self.get_task(task_id).await?;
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

        if !resolved.has_remaining_for_task {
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

    /// Returns the path of the task's raw JSON-RPC protocol log file.
    pub async fn diagnostics_raw_log(&self, task_id: &str) -> Result<String> {
        let _ = self.get_task(task_id).await?;
        Ok(self.raw_log_path(task_id).to_string_lossy().into_owned())
    }

    /// Shuts down all currently live provider sessions.
    pub async fn shutdown_all(&self) {
        let live: Vec<(TaskId, Arc<dyn ProviderSession>)> = self.sessions.write().drain().collect();
        for (task_id, session) in live {
            if let Err(err) = session.shutdown().await {
                warn!(task_id = %task_id, error = %err, "Failed to shut down provider session");
            }
        }
    }

    async fn start_new_task_session_and_prompt(
        &self,
        task: &Task,
        content: Vec<ContentBlock>,
    ) -> Result<TurnId> {
        let provider = self.registry.get(&task.provider)?;
        let spec = self.build_session_spec(task).await?;
        let sink = self.event_bus.create_sink(task.id.clone());

        let session = match provider.start(spec, sink).await {
            Ok(session) => Arc::<dyn ProviderSession>::from(session),
            Err(err) => {
                let _ = self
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
        };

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

        let turn_id = Ulid::generate().to_string();
        let fallback_title = extract_fallback_title(&content);
        self.dispatch_prompt_with_turn_id(&updated, session, turn_id, content, fallback_title)
            .await
    }

    async fn connect_and_dispatch_prompt(
        &self,
        mut task: Task,
        turn_id: TurnId,
        mut content: Vec<ContentBlock>,
    ) -> Result<TurnId> {
        let existing = if task.status == TaskStatus::Disconnected {
            self.sessions.write().remove(&task.id);
            None
        } else {
            self.sessions.read().get(&task.id).cloned()
        };

        let session = match existing {
            Some(session) => session,
            None => {
                task = self.reconnect_session(task).await?;
                self.sessions.read().get(&task.id).cloned().ok_or_else(|| {
                    BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        format!("Session for task '{}' was not established", task.id),
                    )
                })?
            }
        };

        let fallback_title = extract_fallback_title(&content);
        if self.lifecycle.take_pending_context_summary(&task.id)
            && let Ok(Some((summary, _count))) = self
                .lifecycle
                .build_context_summary(&self.store, &task.id)
                .await
        {
            content = SessionLifecycle::prepend_context_summary(summary, content);
        }

        self.dispatch_prompt_with_turn_id(&task, session, turn_id, content, fallback_title)
            .await
    }

    async fn reconnect_session(&self, task: Task) -> Result<Task> {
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

        let provider = self.registry.get(&starting.provider)?;
        let supports_load_session = self
            .registry
            .cached_or_probe(&starting.provider)
            .await
            .map(|info| info.capabilities.load_session)
            .unwrap_or(false);
        let existing_session_id = starting
            .provider_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());

        let (session, fallback_reason): (Arc<dyn ProviderSession>, Option<FallbackReason>) =
            if supports_load_session && let Some(session_id) = existing_session_id {
                let spec = self.build_session_spec(&starting).await?;
                let sink = self.event_bus.create_sink(starting.id.clone());
                match provider.resume(spec, session_id, sink).await {
                    Ok(session) => (Arc::<dyn ProviderSession>::from(session), None),
                    Err(resume_err) => {
                        warn!(
                            task_id = %starting.id,
                            provider = %starting.provider,
                            session_id = %session_id,
                            error = %resume_err,
                            "Provider::resume failed; falling back to fresh session with context summary"
                        );
                        let fresh_spec = self.build_session_spec(&starting).await?;
                        let fresh_sink = self.event_bus.create_sink(starting.id.clone());
                        match provider.start(fresh_spec, fresh_sink).await {
                            Ok(session) => (
                                Arc::<dyn ProviderSession>::from(session),
                                Some(FallbackReason::ResumeFailed(resume_err.message)),
                            ),
                            Err(start_err) => {
                                let _ = self
                                    .event_bus
                                    .publish_immediate(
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
                let sink = self.event_bus.create_sink(starting.id.clone());
                match provider.start(spec, sink).await {
                    Ok(session) => {
                        let reason = if !supports_load_session {
                            Some(FallbackReason::Unsupported)
                        } else {
                            Some(FallbackReason::MissingSessionId)
                        };
                        (Arc::<dyn ProviderSession>::from(session), reason)
                    }
                    Err(err) => {
                        let _ = self
                            .event_bus
                            .publish_immediate(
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
        self.sessions.write().insert(starting.id.clone(), session);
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
            let summary_count = self
                .lifecycle
                .build_context_summary(&self.store, &starting.id)
                .await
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
                let _ = self
                    .event_bus
                    .publish_immediate(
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
        fallback_title: Option<String>,
    ) -> Result<TurnId> {
        let started_at = now_ms();
        let turn = self
            .store
            .turns()
            .insert(&task.id, &turn_id, started_at)
            .await
            .map_err(map_store_error)?;

        self.event_bus
            .note_turn_started(&task.id, turn_id.clone(), turn.idx, fallback_title);
        self.lifecycle.touch_activity(&task.id);

        if let Ok(Some(workspace)) = self.store.workspaces().get(&task.workspace_id).await
            && (task.worktree.is_some() || workspace.is_git)
            && let Ok(backend) =
                crate::workspace_backend::WorkspaceBackend::for_workspace(&self.store, &workspace)
                    .await
            && let Ok(git) = backend.git(self.git.as_ref())
        {
            let cwd = Path::new(&task.cwd);
            match git.snapshot(cwd).await {
                Ok(baseline) => {
                    if let Err(err) = self
                        .store
                        .turns()
                        .set_trees(&turn_id, Some(&baseline), None)
                        .await
                    {
                        warn!(task_id = %task.id, turn_id = %turn_id, error = %err, "Failed to persist baseline_tree");
                    }
                }
                Err(err) => {
                    warn!(task_id = %task.id, turn_id = %turn_id, error = %err, "Failed to snapshot baseline_tree");
                }
            }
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

        if let Err(err) = session.prompt(turn_id.clone(), content).await {
            self.event_bus.clear_active_turn(&task.id);
            let _ = self
                .store
                .turns()
                .finish(&turn_id, now_ms(), StopReason::Error, None)
                .await;
            if err.code == BraidError::PROVIDER_UNAVAILABLE {
                self.sessions.write().remove(&task.id);
            }
            let _ = self
                .event_bus
                .publish_immediate(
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

        Ok(SessionSpec {
            task_id: task.id.clone(),
            cwd: PathBuf::from(&task.cwd),
            model: task.model.clone(),
            mode: task.mode.clone(),
            effort: task.effort.clone(),
            approval_policy: task.approval_policy.clone(),
            extra_args: Vec::new(),
            env: Vec::new(),
            raw_log_path: self.raw_log_path(&task.id),
        })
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

        let _ = self
            .event_bus
            .publish_immediate(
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
}

enum FallbackReason {
    Unsupported,
    ResumeFailed(String),
    MissingSessionId,
}
