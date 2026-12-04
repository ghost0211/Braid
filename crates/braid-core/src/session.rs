//! Task and provider-session lifecycle orchestration.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use braid_git::Git;
use braid_protocol::{
    ContentBlock, CreateTaskInput, DiffStats, NoticeLevel, StopReason, Task, TaskEvent,
    TaskEventEnvelope, TaskFilter, TaskId, TaskPatch, TaskStatus, TurnId,
};
use braid_store::{Store, TaskRuntimePatch};
use parking_lot::Mutex;
use tracing::warn;
use ulid::Ulid;

use crate::approval::ApprovalBroker;
use crate::error::{BraidError, Result};
use crate::event_bus::{EventBus, SessionMap};
use crate::provider::{ProviderSession, SessionSpec};
use crate::registry::ProviderRegistry;
use crate::support::{extract_fallback_title, map_store_error, now_ms, paths_equal};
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
    sessions: SessionMap,
    task_locks: Mutex<HashMap<TaskId, Arc<tokio::sync::Mutex<()>>>>,
}

impl SessionManager {
    /// Creates a new session manager sharing core subsystems.
    pub(crate) fn new(
        store: Store,
        registry: Arc<ProviderRegistry>,
        event_bus: Arc<EventBus>,
        approvals: Arc<ApprovalBroker>,
        git: Option<Git>,
        worktrees: Arc<WorktreeService>,
        sessions: SessionMap,
    ) -> Self {
        Self {
            store,
            registry,
            event_bus,
            approvals,
            git,
            worktrees,
            sessions,
            task_locks: Mutex::new(HashMap::new()),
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

    /// Creates a task, starts its provider session, and dispatches `initial_prompt` when non-empty.
    pub async fn create_task(&self, input: CreateTaskInput) -> Result<Task> {
        let workspace = self
            .store
            .workspaces()
            .get(&input.workspace_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Workspace '{}' not found", input.workspace_id),
                )
            })?;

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
        let (cwd, worktree) = if input.use_worktree {
            let title_hint = explicit_title.as_deref().or(fallback_title.as_deref());
            let prepared = self
                .worktrees
                .prepare_for_task(&workspace, &task_id, title_hint)
                .await?;
            (prepared.cwd, Some(prepared.info))
        } else {
            (workspace.path.clone(), None)
        };

        let now = now_ms();
        let workspace_path = workspace.path.clone();
        let task = Task {
            id: task_id.clone(),
            workspace_id: workspace.id,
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
                self.worktrees
                    .rollback_prepared(Path::new(&workspace_path), wt)
                    .await;
            }
            return Err(map_store_error(err));
        }
        self.event_bus.init_task_meta(&task_id, has_explicit_title);
        self.event_bus.broadcast_task_updated(task.clone());

        let task_lock = self.task_lock(&task_id);
        let _guard = task_lock.lock().await;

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

        let updated = self
            .store
            .tasks()
            .update_runtime(
                &task_id,
                TaskRuntimePatch {
                    provider_session_id: Some(Some(provider_session_id)),
                    status: if input.initial_prompt.is_empty() {
                        Some(TaskStatus::Idle)
                    } else {
                        None
                    },
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)?;

        if input.initial_prompt.is_empty() {
            self.event_bus.broadcast_task_updated(updated.clone());
            return Ok(updated);
        }

        self.dispatch_prompt(&updated, session, input.initial_prompt)
            .await?;
        self.get_task(&task_id).await
    }

    /// Sends a new user prompt turn to an existing task, automatically reconnecting
    /// disconnected or cold sessions via `Provider::resume` (or `start`).
    pub async fn prompt(&self, task_id: &str, content: Vec<ContentBlock>) -> Result<TurnId> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let mut task = self.get_task(task_id).await?;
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

        let existing = if task.status == TaskStatus::Disconnected {
            self.sessions.write().remove(task_id);
            None
        } else {
            self.sessions.read().get(task_id).cloned()
        };

        let session = match existing {
            Some(session) => session,
            None => {
                task = self.reconnect_session(task).await?;
                self.sessions.read().get(task_id).cloned().ok_or_else(|| {
                    BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        format!("Session for task '{task_id}' was not established"),
                    )
                })?
            }
        };

        self.dispatch_prompt(&task, session, content).await
    }

    /// Cancels the currently running turn for a task.
    pub async fn cancel(&self, task_id: &str) -> Result<()> {
        let task_lock = self.task_lock(task_id);
        let _guard = task_lock.lock().await;

        let task = self.get_task(task_id).await?;
        self.approvals.clear_task_pending(task_id);

        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
            session.cancel().await?;
            return Ok(());
        }

        if matches!(
            task.status,
            TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
        ) {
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
        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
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
        let live_session = self.sessions.read().get(task_id).cloned();
        if let Some(session) = live_session {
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
        self.event_bus.broadcast_task_updated(ready);
        Ok(())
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

    async fn reconnect_session(&self, task: Task) -> Result<Task> {
        let starting = self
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
        self.event_bus.broadcast_task_updated(starting.clone());

        let provider = self.registry.get(&starting.provider)?;
        let spec = self.build_session_spec(&starting).await?;
        let sink = self.event_bus.create_sink(starting.id.clone());

        let started = match starting.provider_session_id.as_deref() {
            Some(session_id) => provider.resume(spec, session_id, sink).await,
            None => provider.start(spec, sink).await,
        };

        let session = match started {
            Ok(session) => Arc::<dyn ProviderSession>::from(session),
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
        };

        let provider_session_id = session.provider_session_id().to_owned();
        self.sessions.write().insert(starting.id.clone(), session);

        self.store
            .tasks()
            .update_runtime(
                &starting.id,
                TaskRuntimePatch {
                    provider_session_id: Some(Some(provider_session_id)),
                    ..Default::default()
                },
            )
            .await
            .map_err(map_store_error)
    }

    async fn dispatch_prompt(
        &self,
        task: &Task,
        session: Arc<dyn ProviderSession>,
        content: Vec<ContentBlock>,
    ) -> Result<TurnId> {
        let turn_id = Ulid::generate().to_string();
        let started_at = now_ms();
        let turn = self
            .store
            .turns()
            .insert(&task.id, &turn_id, started_at)
            .await
            .map_err(map_store_error)?;

        let fallback = extract_fallback_title(&content);
        self.event_bus
            .note_turn_started(&task.id, turn_id.clone(), turn.idx, fallback);

        if let Some(git) = &self.git {
            let is_git_workspace = task.worktree.is_some()
                || self
                    .store
                    .workspaces()
                    .get(&task.workspace_id)
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|ws| ws.is_git);
            if is_git_workspace {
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
        if task.worktree.is_some() {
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
