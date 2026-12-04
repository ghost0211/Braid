//! Top-level [`BraidCore`] facade exposing a 1-to-1 API for Tauri IPC commands.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use braid_git::Git;
use braid_protocol::{
    ContentBlock, CreateTaskInput, FileDiff, FileDiffSummary, FileReadResult, GitStatus,
    MergeStrategy, ModelInfo, PendingApproval, ProviderInfo, ProviderUsage, Settings, Task,
    TaskEventEnvelope, TaskFilter, TaskPatch, TaskStatus, TurnId, Workspace, WorkspaceOpenTarget,
};
use braid_store::{Store, TaskRuntimePatch};
use parking_lot::RwLock;
use tokio::sync::broadcast;
use tracing::warn;

use crate::approval::ApprovalBroker;
use crate::diff::DiffService;
use crate::error::Result;
use crate::event_bus::{
    CoreEvent, DEFAULT_BROADCAST_CAPACITY, DEFAULT_DELTA_WINDOW, EventBus, SessionMap,
};
use crate::provider::Provider;
use crate::registry::{DEFAULT_CACHE_TTL, ProviderRegistry};
use crate::session::SessionManager;
use crate::support::map_store_error;
use crate::workspace::WorkspaceService;
use crate::worktree::WorktreeService;

/// Application core facade matching the IPC command table in `docs/02-architecture.md` §6.1.
pub struct BraidCore {
    store: Store,
    registry: Arc<ProviderRegistry>,
    approvals: Arc<ApprovalBroker>,
    event_bus: Arc<EventBus>,
    sessions: Arc<SessionManager>,
    workspaces: Arc<WorkspaceService>,
    diffs: Arc<DiffService>,
    worktrees: Arc<WorktreeService>,
    live_sessions: SessionMap,
}

impl BraidCore {
    /// Constructs a new `BraidCore` backed by `store`, auto-detecting the system Git binary.
    pub async fn new(store: Store) -> Self {
        let git = match Git::detect().await {
            Ok(git) => Some(git),
            Err(err) => {
                warn!(error = %err, "Git executable not detected; Git features will be unavailable");
                None
            }
        };
        Self::with_git(store, git)
    }

    /// Constructs a `BraidCore` with an explicit optional [`Git`] handle.
    pub fn with_git(store: Store, git: Option<Git>) -> Self {
        Self::with_options(store, git, DEFAULT_DELTA_WINDOW, DEFAULT_CACHE_TTL)
    }

    /// Constructs a `BraidCore` with an explicit optional [`Git`] handle and custom worktree root.
    pub fn with_worktree_root(store: Store, git: Option<Git>, worktree_root: PathBuf) -> Self {
        Self::build(
            store,
            git,
            DEFAULT_DELTA_WINDOW,
            DEFAULT_CACHE_TTL,
            Some(worktree_root),
        )
    }

    /// Constructs a `BraidCore` with custom delta coalescing window and provider cache TTL.
    pub fn with_options(
        store: Store,
        git: Option<Git>,
        delta_window: Duration,
        provider_cache_ttl: Duration,
    ) -> Self {
        Self::build(store, git, delta_window, provider_cache_ttl, None)
    }

    fn build(
        store: Store,
        git: Option<Git>,
        delta_window: Duration,
        provider_cache_ttl: Duration,
        worktree_root_override: Option<PathBuf>,
    ) -> Self {
        let (broadcast_tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        let live_sessions: SessionMap = Arc::new(RwLock::new(HashMap::new()));
        let registry = Arc::new(ProviderRegistry::with_cache_ttl(
            broadcast_tx.clone(),
            provider_cache_ttl,
        ));
        let approvals = Arc::new(ApprovalBroker::new());
        let event_bus = Arc::new(EventBus::spawn_with_window(
            store.clone(),
            git.clone(),
            Arc::clone(&approvals),
            Arc::clone(&live_sessions),
            broadcast_tx,
            delta_window,
        ));
        let worktrees = Arc::new(WorktreeService::new(
            store.clone(),
            git.clone(),
            Arc::clone(&event_bus),
            Arc::clone(&approvals),
            Arc::clone(&live_sessions),
            worktree_root_override,
        ));
        let sessions = Arc::new(SessionManager::new(
            store.clone(),
            Arc::clone(&registry),
            Arc::clone(&event_bus),
            Arc::clone(&approvals),
            git.clone(),
            Arc::clone(&worktrees),
            Arc::clone(&live_sessions),
        ));
        let workspaces = Arc::new(WorkspaceService::new(store.clone(), git.clone()));
        let diffs = Arc::new(DiffService::new(store.clone(), git, Arc::clone(&event_bus)));

        Self {
            store,
            registry,
            approvals,
            event_bus,
            sessions,
            workspaces,
            diffs,
            worktrees,
            live_sessions,
        }
    }

    /// Registers a [`Provider`] adapter with the core.
    pub fn register_provider(&self, provider: Arc<dyn Provider>) {
        self.registry.register(provider);
    }

    /// Subscribes to [`CoreEvent`] broadcasts (`TaskEvent`, `TaskUpdated`, `ProviderUpdated`, `Notification`).
    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.event_bus.subscribe()
    }

    /// Returns a reference to the underlying [`Store`].
    pub fn store(&self) -> &Store {
        &self.store
    }

    /// Returns a reference to the [`ProviderRegistry`].
    pub fn registry(&self) -> &ProviderRegistry {
        &self.registry
    }

    /// Returns a reference to the [`ApprovalBroker`].
    pub fn approvals(&self) -> &ApprovalBroker {
        &self.approvals
    }

    /// Returns a reference to the [`EventBus`].
    pub fn event_bus(&self) -> &EventBus {
        &self.event_bus
    }

    /// Returns a reference to the [`WorktreeService`].
    pub fn worktrees(&self) -> &WorktreeService {
        &self.worktrees
    }

    /// Marks any persisted tasks left in active states (`Starting`, `Running`, `AwaitingApproval`)
    /// without a live in-memory session as `Disconnected`. Useful on desktop startup.
    pub async fn recover_interrupted_tasks(&self) -> Result<Vec<Task>> {
        let tasks = self
            .store
            .tasks()
            .list(None)
            .await
            .map_err(map_store_error)?;
        let mut recovered = Vec::new();
        for task in tasks {
            let needs_recovery = matches!(
                task.status,
                TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
            ) && !self.live_sessions.read().contains_key(&task.id);
            if needs_recovery {
                let updated = self
                    .store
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
                self.event_bus.broadcast_task_updated(updated.clone());
                recovered.push(updated);
            }
        }
        Ok(recovered)
    }

    /// Shuts down all active provider sessions and flushes pending events before exiting.
    pub async fn shutdown(&self) {
        self.sessions.shutdown_all().await;
        self.event_bus.shutdown().await;
    }

    // -------------------------------------------------------------------------
    // Providers (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Lists all registered providers, reusing cached probe results within the TTL.
    pub async fn provider_list(&self) -> Result<Vec<ProviderInfo>> {
        Ok(self.registry.list().await)
    }

    /// Forces a fresh probe for `provider_id` and broadcasts status changes.
    pub async fn provider_probe(&self, provider_id: &str) -> Result<ProviderInfo> {
        self.registry.probe(provider_id).await
    }

    /// Lists available models for `provider_id`, optionally bypassing the TTL cache.
    pub async fn provider_models(
        &self,
        provider_id: &str,
        refresh: Option<bool>,
    ) -> Result<Vec<ModelInfo>> {
        self.registry
            .list_models(provider_id, refresh.unwrap_or(false))
            .await
    }

    /// Fetches provider usage quota details when available.
    pub async fn provider_usage(&self, provider_id: &str) -> Result<Option<ProviderUsage>> {
        self.registry.usage(provider_id).await
    }

    // -------------------------------------------------------------------------
    // Workspaces (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Lists registered workspaces.
    pub async fn workspace_list(&self) -> Result<Vec<Workspace>> {
        self.workspaces.list().await
    }

    /// Validates and registers a local workspace directory.
    pub async fn workspace_add(&self, path: &str) -> Result<Workspace> {
        self.workspaces.add(path).await
    }

    /// Removes a workspace and shuts down/deletes all tasks belonging to it.
    pub async fn workspace_remove(&self, workspace_id: &str) -> Result<()> {
        self.workspaces.remove(workspace_id, &self.sessions).await
    }

    /// Opens a workspace in an external editor, file explorer, or terminal.
    pub async fn workspace_open_external(
        &self,
        workspace_id: &str,
        target: WorkspaceOpenTarget,
    ) -> Result<()> {
        self.workspaces.open_external(workspace_id, target).await
    }

    /// Fuzzy-searches files inside a workspace respecting `.gitignore`.
    pub async fn workspace_search_files(
        &self,
        workspace_id: &str,
        query: &str,
        limit: u32,
    ) -> Result<Vec<String>> {
        self.workspaces
            .search_files(workspace_id, query, limit)
            .await
    }

    // -------------------------------------------------------------------------
    // Tasks (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Lists tasks matching the optional filter.
    pub async fn task_list(&self, filter: Option<TaskFilter>) -> Result<Vec<Task>> {
        self.sessions.list_tasks(filter).await
    }

    /// Fetches one task by ID.
    pub async fn task_get(&self, task_id: &str) -> Result<Task> {
        self.sessions.get_task(task_id).await
    }

    /// Creates a task, starts its session, and sends its initial prompt when present.
    pub async fn task_create(&self, input: CreateTaskInput) -> Result<Task> {
        self.sessions.create_task(input).await
    }

    /// Fetches persisted task events strictly after `after_seq`.
    pub async fn task_events(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: u32,
    ) -> Result<Vec<TaskEventEnvelope>> {
        self.sessions.task_events(task_id, after_seq, limit).await
    }

    /// Starts a new prompt turn on an existing task.
    pub async fn task_prompt(&self, task_id: &str, content: Vec<ContentBlock>) -> Result<TurnId> {
        self.sessions.prompt(task_id, content).await
    }

    /// Cancels the currently active turn of a task.
    pub async fn task_cancel(&self, task_id: &str) -> Result<()> {
        self.sessions.cancel(task_id).await
    }

    /// Changes the active model of a task.
    pub async fn task_set_model(&self, task_id: &str, value: &str) -> Result<()> {
        self.sessions.set_model(task_id, value).await
    }

    /// Changes the active mode of a task.
    pub async fn task_set_mode(&self, task_id: &str, value: &str) -> Result<()> {
        self.sessions.set_mode(task_id, value).await
    }

    /// Updates mutable task metadata (title, pinned, archived, unread).
    pub async fn task_update(&self, task_id: &str, patch: TaskPatch) -> Result<Task> {
        self.sessions.update_task(task_id, patch).await
    }

    /// Shuts down any live session and deletes a task with its turns and events.
    pub async fn task_delete(&self, task_id: &str) -> Result<()> {
        self.sessions.delete_task(task_id).await
    }

    /// Restarts/resumes a failed or disconnected task's provider session.
    pub async fn task_retry(&self, task_id: &str) -> Result<()> {
        self.sessions.retry(task_id).await
    }

    // -------------------------------------------------------------------------
    // Approvals (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Responds to a pending approval request.
    pub async fn approval_respond(
        &self,
        task_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<()> {
        self.sessions
            .respond_approval(task_id, request_id, option_id)
            .await
    }

    /// Lists all currently pending approval requests across all tasks.
    pub async fn approval_list_pending(&self) -> Result<Vec<PendingApproval>> {
        Ok(self.approvals.list_pending())
    }

    // -------------------------------------------------------------------------
    // Git, Diff & Files (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Reads Git branch and change counts for a task's working directory.
    pub async fn git_status(&self, task_id: &str) -> Result<GitStatus> {
        self.diffs.git_status(task_id).await
    }

    /// Computes cumulative changed files for a task since its first turn baseline.
    pub async fn diff_task(&self, task_id: &str) -> Result<Vec<FileDiffSummary>> {
        self.diffs.diff_task(task_id).await
    }

    /// Computes changed files for one turn.
    pub async fn diff_turn(&self, task_id: &str, turn_id: &str) -> Result<Vec<FileDiffSummary>> {
        self.diffs.diff_turn(task_id, turn_id).await
    }

    /// Computes detailed diff for one file within `"task"` or `turn_id` scope.
    pub async fn diff_file(&self, task_id: &str, path: &str, scope: &str) -> Result<FileDiff> {
        self.diffs.diff_file(task_id, path, scope).await
    }

    /// Reads a file within the task's working directory (rejects path escapes with `invalid_path`).
    pub async fn file_read(&self, task_id: &str, path: &str) -> Result<FileReadResult> {
        self.diffs.file_read(task_id, path).await
    }

    /// Reverts a single file back to the task's first baseline snapshot.
    pub async fn file_revert(&self, task_id: &str, path: &str) -> Result<()> {
        self.diffs.file_revert(task_id, path).await
    }

    // -------------------------------------------------------------------------
    // Worktrees (IPC §6.1 — WP-31)
    // -------------------------------------------------------------------------

    /// Merges a task's worktree branch back into the source workspace.
    pub async fn worktree_merge(
        &self,
        task_id: &str,
        strategy: Option<MergeStrategy>,
    ) -> Result<()> {
        let lock = self.sessions.task_lock(task_id);
        let _guard = lock.lock().await;
        self.worktrees.merge(task_id, strategy).await
    }

    /// Discards a task's worktree and optionally deletes its branch (defaults to `true`).
    pub async fn worktree_discard(&self, task_id: &str, delete_branch: Option<bool>) -> Result<()> {
        let lock = self.sessions.task_lock(task_id);
        let _guard = lock.lock().await;
        self.worktrees.discard(task_id, delete_branch).await
    }

    /// Commits changes inside a task's worktree.
    pub async fn worktree_commit(&self, task_id: &str, message: &str) -> Result<()> {
        let lock = self.sessions.task_lock(task_id);
        let _guard = lock.lock().await;
        self.worktrees.commit(task_id, message).await
    }

    // -------------------------------------------------------------------------
    // Settings & Diagnostics (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Loads persisted application settings merged with defaults.
    pub async fn settings_get(&self) -> Result<Settings> {
        self.store.settings().get().await.map_err(map_store_error)
    }

    /// Persists application settings and returns the saved value.
    pub async fn settings_set(&self, settings: Settings) -> Result<Settings> {
        self.store
            .settings()
            .set(&settings)
            .await
            .map_err(map_store_error)?;
        Ok(settings)
    }

    /// Returns the filesystem path to the task's raw JSON-RPC protocol log.
    pub async fn diagnostics_raw_log(&self, task_id: &str) -> Result<String> {
        self.sessions.diagnostics_raw_log(task_id).await
    }
}
