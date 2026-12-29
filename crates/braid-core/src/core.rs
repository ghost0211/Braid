//! Top-level [`BraidCore`] facade exposing a 1-to-1 API for Tauri IPC commands.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::workspace_backend::{WorkspaceBackend, ssh_for_host};
use braid_git::Git;
use braid_protocol::{
    AdoptComparisonInput, AdoptComparisonResult, AttachmentImageData, BotId, BotMemory,
    BotMemorySaveInput, BotPlanConfirmInput, BotProfile, BotRun, BotRunAcceptInput, BotRunCursor,
    BotRunId, BotRunPage, BotRunReconcileInput, BotRunStartInput, BotSaveInput, BotStopReport,
    BotSummary, CompareVerificationReport, Comparison, ContentBlock, CreateComparisonInput,
    CreateScheduleInput, CreateTaskInput, DiscardComparisonInput, EditAndResendInput, Effort,
    ExternalSessionInfo, FileDiff, FileDiffSummary, FileOpenTarget, FileReadResult, GitBranchList,
    GitStatus, HandoffPreview, HandoffTaskInput, ImportExternalSessionInput, MergeStrategy,
    ModelInfo, PendingApproval, PendingQuestion, ProviderConfig, ProviderInfo, ProviderInventory,
    ProviderStatus, ProviderUpdateInfo, ProviderUpdateResult, ProviderUsage, QuestionAnswer,
    ScheduledTask, ScheduledTaskRun, Settings, SlashCommand, SshTestResult,
    StartIndependentReviewInput, Task, TaskCliResumeInfo, TaskEventEnvelope, TaskEventsTailPage,
    TaskFilter, TaskId, TaskPatch, TaskStatus, TurnId, UpdateSchedulePatch, Workspace,
    WorkspaceOpenTarget, WorkspacePatch, WorktreePruneResult,
};
use braid_store::Store;
use parking_lot::{Mutex, RwLock};
use tokio::sync::{OwnedRwLockReadGuard, broadcast, mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::approval::ApprovalBroker;
use crate::bot_runner::{BotRecoveryReport, BotRunner, BotRunnerConfig};
use crate::compare::CompareService;
use crate::diff::DiffService;
use crate::error::{BraidError, Result};
use crate::event_bus::{
    CoreEvent, DEFAULT_BROADCAST_CAPACITY, DEFAULT_DELTA_WINDOW, EventBus, SessionMap,
};
use crate::lifecycle::{LifecycleConfig, SessionLifecycle};
use crate::provider::{Provider, external_cwd_matches};
use crate::question::QuestionBroker;
use crate::registry::{DEFAULT_CACHE_TTL, ProviderRegistry};
use crate::scheduler::TaskScheduler;
use crate::schedules::{DEFAULT_SCHEDULE_POLL_INTERVAL, ScheduleRunner};
use crate::session::SessionManager;
use crate::support::{map_git_error, map_store_error};
use crate::workspace::{WorkspaceService, is_scratch_workspace_id};
use crate::worktree::WorktreeService;

/// Extension key persisted inside `provider_configs.config_json` when Braid
/// automatically disables a built-in provider that was detected as not installed.
/// Cleared whenever the user explicitly updates the provider's settings.
pub const AUTO_DISABLED_UNINSTALLED_KEY: &str = "autoDisabledUninstalled";

fn is_builtin_auto_disable_provider(provider_id: &str) -> bool {
    if provider_id == "mock" || provider_id.starts_with("acp:") {
        return false;
    }
    if let Some(rest) = provider_id.strip_prefix("ssh:") {
        let Some((_, kind)) = rest.split_once(':') else {
            return false;
        };
        return !kind.starts_with("acp:") && matches!(kind, "agy" | "codex" | "opencode" | "pi");
    }
    matches!(
        provider_id,
        "agy" | "codex" | "claude" | "opencode" | "pi" | "kimi" | "minimax"
    )
}

/// Application core facade matching the IPC command table in `docs/02-architecture.md` §6.1.
pub struct BraidCore {
    store: Store,
    git: Option<Git>,
    registry: Arc<ProviderRegistry>,
    approvals: Arc<ApprovalBroker>,
    questions: Arc<QuestionBroker>,
    event_bus: Arc<EventBus>,
    sessions: Arc<SessionManager>,
    workspaces: Arc<WorkspaceService>,
    diffs: Arc<DiffService>,
    worktrees: Arc<WorktreeService>,
    lifecycle: Arc<SessionLifecycle>,
    scheduler: Arc<TaskScheduler>,
    schedules: Arc<ScheduleRunner>,
    comparisons: Arc<CompareService>,
    bots: Arc<BotRunner>,
    live_sessions: SessionMap,
    provider_updates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    bg_shutdown_tx: watch::Sender<bool>,
    bg_handles: Mutex<Vec<JoinHandle<()>>>,
}

impl Drop for BraidCore {
    fn drop(&mut self) {
        self.bots.signal_shutdown();
        let _ = self.bg_shutdown_tx.send(true);
        self.scheduler.shutdown();
    }
}

impl BraidCore {
    /// Opens the store under a specified data directory and initializes the core.
    pub async fn open_in(data_dir: impl AsRef<Path>) -> Result<Self> {
        let store = Store::open_in(data_dir).await.map_err(map_store_error)?;
        Ok(Self::new(store).await)
    }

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
            LifecycleConfig::default(),
            DEFAULT_SCHEDULE_POLL_INTERVAL,
            BotRunnerConfig::default(),
        )
    }

    /// Constructs a `BraidCore` with custom [`BotRunnerConfig`] and optional worktree root
    /// (useful for deterministic clocks, timeouts, and fault-injection tests).
    pub fn with_bot_runner_config(
        store: Store,
        git: Option<Git>,
        worktree_root: Option<PathBuf>,
        bot_config: BotRunnerConfig,
    ) -> Self {
        Self::build(
            store,
            git,
            DEFAULT_DELTA_WINDOW,
            DEFAULT_CACHE_TTL,
            worktree_root,
            LifecycleConfig::default(),
            DEFAULT_SCHEDULE_POLL_INTERVAL,
            bot_config,
        )
    }

    /// Constructs a `BraidCore` with custom [`LifecycleConfig`] (useful for testing idle reclaim,
    /// summary limits, and auto-retry policies).
    pub fn with_lifecycle_config(
        store: Store,
        git: Option<Git>,
        lifecycle_config: LifecycleConfig,
    ) -> Self {
        Self::build(
            store,
            git,
            DEFAULT_DELTA_WINDOW,
            DEFAULT_CACHE_TTL,
            None,
            lifecycle_config,
            DEFAULT_SCHEDULE_POLL_INTERVAL,
            BotRunnerConfig::default(),
        )
    }

    /// Constructs a `BraidCore` with a custom scheduled-task background poll interval.
    pub fn with_schedule_poll_interval(
        store: Store,
        git: Option<Git>,
        schedule_poll_interval: Duration,
    ) -> Self {
        Self::build(
            store,
            git,
            DEFAULT_DELTA_WINDOW,
            DEFAULT_CACHE_TTL,
            None,
            LifecycleConfig::default(),
            schedule_poll_interval,
            BotRunnerConfig::default(),
        )
    }

    /// Constructs a `BraidCore` with custom delta coalescing window and provider cache TTL.
    pub fn with_options(
        store: Store,
        git: Option<Git>,
        delta_window: Duration,
        provider_cache_ttl: Duration,
    ) -> Self {
        Self::build(
            store,
            git,
            delta_window,
            provider_cache_ttl,
            None,
            LifecycleConfig::default(),
            DEFAULT_SCHEDULE_POLL_INTERVAL,
            BotRunnerConfig::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        store: Store,
        git: Option<Git>,
        delta_window: Duration,
        provider_cache_ttl: Duration,
        worktree_root_override: Option<PathBuf>,
        lifecycle_config: LifecycleConfig,
        schedule_poll_interval: Duration,
        bot_config: BotRunnerConfig,
    ) -> Self {
        let (broadcast_tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        let live_sessions: SessionMap = Arc::new(RwLock::new(HashMap::new()));
        let registry = Arc::new(ProviderRegistry::with_cache_ttl(
            broadcast_tx.clone(),
            provider_cache_ttl,
        ));
        let approvals = Arc::new(ApprovalBroker::new());
        let questions = Arc::new(QuestionBroker::new());
        let lifecycle = Arc::new(SessionLifecycle::new(lifecycle_config));
        let scheduler = Arc::new(TaskScheduler::new(store.clone()));
        let (auto_retry_tx, auto_retry_rx) = if lifecycle.config().auto_retry_on_crash {
            let (tx, rx) = mpsc::unbounded_channel::<TaskId>();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        let event_bus = Arc::new(EventBus::spawn_with_window(
            store.clone(),
            git.clone(),
            Arc::clone(&registry),
            Arc::clone(&approvals),
            Arc::clone(&questions),
            Arc::clone(&live_sessions),
            Arc::clone(&lifecycle),
            Arc::clone(&scheduler),
            auto_retry_tx,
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
            Arc::clone(&questions),
            git.clone(),
            Arc::clone(&worktrees),
            Arc::clone(&lifecycle),
            Arc::clone(&scheduler),
            Arc::clone(&live_sessions),
        ));
        let workspaces = Arc::new(WorkspaceService::new(store.clone(), git.clone()));
        let diffs = Arc::new(DiffService::new(
            store.clone(),
            git.clone(),
            Arc::clone(&event_bus),
        ));
        let (bg_shutdown_tx, bg_shutdown_rx) = watch::channel(false);
        let schedules = Arc::new(ScheduleRunner::new(
            store.clone(),
            Arc::clone(&registry),
            Arc::clone(&event_bus),
            Arc::clone(&sessions),
            bg_shutdown_rx.clone(),
        ));
        let comparisons = Arc::new(CompareService::new(
            store.clone(),
            git.clone(),
            Arc::clone(&registry),
            Arc::clone(&sessions),
            Arc::clone(&worktrees),
        ));
        let bots = Arc::new(BotRunner::new(
            store.clone(),
            Arc::clone(&registry),
            Arc::clone(&sessions),
            Arc::clone(&approvals),
            Arc::clone(&questions),
            bot_config,
        ));

        let mut bg_handles = Vec::with_capacity(4);

        // 1. Scheduler wakeup dispatcher: drains admitted FIFO tasks when slots open or limits rise.
        {
            let scheduler_ref = Arc::clone(&scheduler);
            let sessions_ref = Arc::clone(&sessions);
            let mut shutdown_rx = bg_shutdown_rx.clone();
            bg_handles.push(tokio::spawn(async move {
                loop {
                    tokio::select! {
                        biased;
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                break;
                            }
                        }
                        () = scheduler_ref.wait_for_wakeup() => {
                            if *shutdown_rx.borrow() {
                                break;
                            }
                            let admitted = scheduler_ref.pop_admissible().await;
                            for queued in admitted {
                                sessions_ref.spawn_queued_task(queued);
                            }
                        }
                    }
                }
            }));
        }

        // 2. Background idle session reclaim loop (disabled dynamically when settings.idle_reclaim_minutes == 0).
        {
            let sessions_ref = Arc::clone(&sessions);
            let check_interval = lifecycle.config().reclaim_check_interval;
            let mut shutdown_rx = bg_shutdown_rx.clone();
            bg_handles.push(tokio::spawn(async move {
                let mut ticker = tokio::time::interval(check_interval);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                // Consume immediate first tick so freshly created sessions aren't checked on startup.
                ticker.tick().await;
                loop {
                    tokio::select! {
                        biased;
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                break;
                            }
                        }
                        _ = ticker.tick() => {
                            if *shutdown_rx.borrow() {
                                break;
                            }
                            let reclaimed = sessions_ref.reclaim_idle_sessions_once().await;
                            if reclaimed > 0 {
                                debug!(reclaimed, "Reclaimed idle provider sessions");
                            }
                        }
                    }
                }
            }));
        }

        // 3. Background scheduled-task runner loop.
        bg_handles.push(schedules.spawn_loop(schedule_poll_interval, bg_shutdown_rx.clone()));

        // 4. Optional automatic crash-retry loop when enabled via `LifecycleConfig::auto_retry_on_crash`.
        if let Some(mut retry_rx) = auto_retry_rx {
            let sessions_ref = Arc::clone(&sessions);
            let mut shutdown_rx = bg_shutdown_rx;
            bg_handles.push(tokio::spawn(async move {
                loop {
                    tokio::select! {
                        biased;
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                break;
                            }
                        }
                        maybe_task = retry_rx.recv() => {
                            let Some(task_id) = maybe_task else {
                                break;
                            };
                            if *shutdown_rx.borrow() {
                                break;
                            }
                            if let Err(err) = sessions_ref.try_auto_retry(&task_id).await {
                                warn!(task_id = %task_id, error = %err, "Automatic crash retry failed");
                            }
                        }
                    }
                }
            }));
        }

        Self {
            store,
            git,
            registry,
            approvals,
            questions,
            event_bus,
            sessions,
            workspaces,
            diffs,
            worktrees,
            lifecycle,
            scheduler,
            schedules,
            comparisons,
            bots,
            live_sessions,
            provider_updates: Mutex::new(HashMap::new()),
            bg_shutdown_tx,
            bg_handles: Mutex::new(bg_handles),
        }
    }

    /// Registers a [`Provider`] adapter with the core.
    pub fn register_provider(&self, provider: Arc<dyn Provider>) {
        self.registry.register(provider);
    }

    /// Applies the configured availability of a provider.
    pub fn set_provider_enabled(&self, provider_id: &str, enabled: bool) {
        self.registry.set_enabled(provider_id, enabled);
    }

    /// Returns whether the provider is enabled in settings.
    pub fn is_provider_enabled(&self, provider_id: &str) -> bool {
        self.registry.is_enabled(provider_id)
    }

    /// Checks whether draining a provider's pool could disrupt a task.
    pub async fn has_live_provider_tasks(&self, provider_id: &str) -> Result<bool> {
        let tasks = self
            .task_list(Some(TaskFilter {
                provider: Some(provider_id.to_owned()),
                workspace_id: None,
                status: None,
                archived: None,
                query: None,
            }))
            .await?;
        let sessions = self.live_sessions.read();
        Ok(tasks.iter().any(|task| {
            sessions.contains_key(&task.id)
                || matches!(
                    task.status,
                    braid_protocol::TaskStatus::Starting
                        | braid_protocol::TaskStatus::Running
                        | braid_protocol::TaskStatus::AwaitingApproval
                )
        }))
    }

    /// Checks for starting, running, or awaiting-approval tasks, including queued starts.
    pub async fn has_active_running_provider_tasks(&self, provider_id: &str) -> Result<bool> {
        let tasks = self
            .task_list(Some(TaskFilter {
                provider: Some(provider_id.to_owned()),
                workspace_id: None,
                status: None,
                archived: None,
                query: None,
            }))
            .await?;
        Ok(tasks.iter().any(|task| {
            matches!(
                task.status,
                TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
            )
        }))
    }

    /// Disconnects idle sessions so their executable can be replaced safely.
    pub async fn hibernate_idle_provider_sessions(&self, provider_id: &str) -> Result<usize> {
        self.sessions
            .hibernate_idle_provider_sessions(provider_id)
            .await
    }

    /// Prevents a provider configuration change from running alongside a self-update.
    pub fn provider_activity(&self, provider_id: &str) -> Result<OwnedRwLockReadGuard<()>> {
        self.registry.try_activity(provider_id)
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

    /// Returns a reference to the [`QuestionBroker`].
    pub fn questions(&self) -> &QuestionBroker {
        &self.questions
    }

    /// Returns a reference to the [`EventBus`].
    pub fn event_bus(&self) -> &EventBus {
        &self.event_bus
    }

    /// Returns a reference to the [`WorktreeService`].
    pub fn worktrees(&self) -> &WorktreeService {
        &self.worktrees
    }

    /// Returns a reference to the [`SessionLifecycle`] tracker.
    pub fn lifecycle(&self) -> &SessionLifecycle {
        &self.lifecycle
    }

    /// Returns a reference to the [`TaskScheduler`].
    pub fn scheduler(&self) -> &TaskScheduler {
        &self.scheduler
    }

    /// Returns a reference to the [`BotRunner`] orchestration service.
    pub fn bots(&self) -> &Arc<BotRunner> {
        &self.bots
    }

    /// Triggers one immediate idle session reclamation pass and returns how many sessions were reclaimed.
    pub async fn reclaim_idle_sessions_once(&self) -> usize {
        self.sessions.reclaim_idle_sessions_once().await
    }

    /// Attempts an automatic crash retry for `task_id` if permitted by the crash circuit breaker.
    pub async fn try_auto_retry(&self, task_id: &str) -> Result<bool> {
        self.sessions.try_auto_retry(task_id).await
    }

    /// Notifies the concurrency scheduler that global or per-provider concurrency limits changed.
    pub fn notify_limits_changed(&self) {
        self.scheduler.notify_limits_changed();
    }

    /// Marks any persisted tasks left in active states (`Starting`, `Running`, `AwaitingApproval`)
    /// without a live in-memory session as `Disconnected`, persisting and broadcasting the
    /// startup recovery `Notice`. Useful on desktop startup.
    pub async fn recover_interrupted_tasks(&self) -> Result<Vec<Task>> {
        self.schedules.recover_interrupted_runs().await?;
        self.lifecycle
            .recover_interrupted_tasks(
                &self.store,
                &self.event_bus,
                &self.live_sessions,
                &self.scheduler,
            )
            .await
    }

    /// Reconciles all active Bot Runs persisted prior to the previous exit.
    ///
    /// Must be invoked strictly AFTER [`Self::recover_interrupted_tasks`]. Never re-dispatches
    /// unlaunched steps; preserves valid `awaitingPlan` runs and settles or marks interrupted /
    /// reconciling strictly from persisted SQLite data.
    pub async fn recover_bots_on_startup(&self) -> Result<BotRecoveryReport> {
        self.bots.recover_bots_on_startup().await
    }

    /// Gracefully stops Bot background drivers, lifecycle/scheduler loops, active provider
    /// sessions, and flushes pending events before exiting.
    pub async fn shutdown(&self) {
        self.bots.shutdown().await;
        let _ = self.bg_shutdown_tx.send(true);
        self.scheduler.shutdown();
        let handles: Vec<JoinHandle<()>> = self.bg_handles.lock().drain(..).collect();
        for handle in handles {
            let _ = handle.await;
        }
        self.schedules.join_watchers().await;
        self.sessions.shutdown_all().await;
        self.event_bus.shutdown().await;
    }

    // -------------------------------------------------------------------------
    // Providers (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Lists all registered providers, reusing cached probe results within the TTL.
    /// Built-in providers with no explicit user config that probe as `NotInstalled`
    /// are automatically disabled so uninstalled agents do not default to enabled.
    pub async fn provider_list(&self) -> Result<Vec<ProviderInfo>> {
        let mut list = self.registry.list().await;
        for info in &mut list {
            self.reconcile_uninstalled_builtin(info).await;
        }
        Ok(list)
    }

    /// Forces a fresh probe for `provider_id` and broadcasts status changes.
    /// If a built-in provider was previously auto-disabled solely because it was
    /// uninstalled (not manually disabled by the user), an explicit probe re-checks
    /// installation and automatically re-enables it once detected.
    pub async fn provider_probe(&self, provider_id: &str) -> Result<ProviderInfo> {
        if !self.registry.is_enabled(provider_id)
            && self.can_reprobe_auto_disabled_builtin(provider_id).await
        {
            let info = self.registry.probe_unfiltered(provider_id).await?;
            if info.status != ProviderStatus::NotInstalled {
                self.re_enable_auto_disabled_builtin(provider_id, &info)
                    .await;
                return Ok(info);
            }
            return Ok(self.registry.disabled_info_for(provider_id).unwrap_or(info));
        }

        let mut info = self.registry.probe(provider_id).await?;
        self.reconcile_uninstalled_builtin(&mut info).await;
        Ok(info)
    }

    async fn reconcile_uninstalled_builtin(&self, info: &mut ProviderInfo) {
        if info.status != ProviderStatus::NotInstalled
            || !is_builtin_auto_disable_provider(&info.id)
            || !self.registry.is_enabled(&info.id)
        {
            return;
        }
        let existing = match self.store.provider_configs().get(&info.id).await {
            Ok(raw) => raw,
            Err(_) => return,
        };
        if let Some(raw) = &existing {
            let has_explicit_enabled = raw.get("enabled").and_then(|v| v.as_bool()).is_some();
            let has_custom_executable = raw
                .get("executable")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty());
            if has_explicit_enabled || has_custom_executable {
                return;
            }
        }

        let mut next = match existing {
            Some(serde_json::Value::Object(map)) => serde_json::Value::Object(map),
            _ => match serde_json::to_value(ProviderConfig {
                enabled: false,
                ..ProviderConfig::default()
            }) {
                Ok(val) => val,
                Err(_) => return,
            },
        };
        if let serde_json::Value::Object(map) = &mut next {
            map.insert("enabled".to_owned(), serde_json::Value::Bool(false));
            map.insert(
                AUTO_DISABLED_UNINSTALLED_KEY.to_owned(),
                serde_json::Value::Bool(true),
            );
        }
        if self
            .store
            .provider_configs()
            .set(&info.id, &next)
            .await
            .is_err()
        {
            return;
        }
        self.registry.set_enabled(&info.id, false);
        if let Some(disabled) = self.registry.disabled_info_for(&info.id) {
            *info = disabled;
        }
    }

    async fn can_reprobe_auto_disabled_builtin(&self, provider_id: &str) -> bool {
        if !is_builtin_auto_disable_provider(provider_id) {
            return false;
        }
        if let Some(host_id) = crate::ssh::provider_host(provider_id) {
            let host_enabled = self
                .store
                .ssh_hosts()
                .get(host_id)
                .await
                .ok()
                .flatten()
                .is_some_and(|host| host.enabled);
            if !host_enabled {
                return false;
            }
        }
        self.store
            .provider_configs()
            .get(provider_id)
            .await
            .ok()
            .flatten()
            .and_then(|raw| {
                raw.get(AUTO_DISABLED_UNINSTALLED_KEY)
                    .and_then(|v| v.as_bool())
            })
            .unwrap_or(false)
    }

    async fn re_enable_auto_disabled_builtin(&self, provider_id: &str, info: &ProviderInfo) {
        let existing = self
            .store
            .provider_configs()
            .get(provider_id)
            .await
            .ok()
            .flatten();
        let mut next = match existing {
            Some(serde_json::Value::Object(map)) => serde_json::Value::Object(map),
            _ => match serde_json::to_value(ProviderConfig::default()) {
                Ok(val) => val,
                Err(_) => return,
            },
        };
        if let serde_json::Value::Object(map) = &mut next {
            map.insert("enabled".to_owned(), serde_json::Value::Bool(true));
            map.remove(AUTO_DISABLED_UNINSTALLED_KEY);
        }
        if self
            .store
            .provider_configs()
            .set(provider_id, &next)
            .await
            .is_err()
        {
            return;
        }
        self.registry.set_enabled(provider_id, true);
        self.registry.record_probe_result(provider_id, info.clone());
    }

    /// Compares the installed CLI version with the official release source.
    pub async fn provider_check_update(&self, provider_id: &str) -> Result<ProviderUpdateInfo> {
        let provider = if self.is_provider_enabled(provider_id)
            && crate::updater::supports_updates(provider_id)
        {
            Some(self.registry.cached_or_probe(provider_id).await?)
        } else {
            None
        };
        Ok(crate::updater::check_update(provider_id, provider).await)
    }

    /// Serializes updates per provider and keeps its executable idle during replacement.
    pub async fn provider_update(&self, provider_id: &str) -> Result<ProviderUpdateResult> {
        let provider = self.registry.get(provider_id)?;
        if provider_id != "mock" && !crate::updater::supports_updates(provider_id) {
            return Err(BraidError::not_implemented("provider update"));
        }
        let single_flight = Arc::clone(
            self.provider_updates
                .lock()
                .entry(provider_id.to_owned())
                .or_default(),
        );
        let _update = single_flight.try_lock().map_err(|_| {
            BraidError::new(
                BraidError::CONFLICT,
                "An update is already in progress. Please wait.",
            )
        })?;
        let active_error = || {
            BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Wait for running {} tasks to finish or stop them before updating.",
                    provider.display_name()
                ),
            )
        };
        if self.has_active_running_provider_tasks(provider_id).await? {
            return Err(active_error());
        }
        let activity = self.registry.activity_lock(provider_id);
        let _exclusive = activity.write().await;
        if self.has_active_running_provider_tasks(provider_id).await? {
            return Err(active_error());
        }
        // Configuration or adapter registration may have changed while existing work drained.
        let provider = self.registry.get(provider_id)?;
        let previous = self
            .registry
            .cached_or_probe_under_guard(provider_id)
            .await?;
        if previous.status == ProviderStatus::NotInstalled {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "Install this agent first.",
            ));
        }
        self.hibernate_idle_provider_sessions(provider_id).await?;
        provider.drain_for_update().await;
        let output = provider.update_cli().await;
        let provider = self
            .registry
            .refresh_after_update(provider_id, provider)
            .await;
        let updated = output.is_ok()
            || provider
                .version
                .as_ref()
                .is_some_and(|version| Some(version) != previous.version.as_ref());
        Ok(ProviderUpdateResult {
            previous_version: previous.version,
            new_version: provider.version.clone(),
            provider,
            updated,
            output: output?,
        })
    }

    /// Returns the latest non-secret authentication source label reported by `provider_id`.
    pub fn provider_auth_source(&self, provider_id: &str) -> Option<String> {
        self.registry
            .get(provider_id)
            .ok()
            .and_then(|provider| provider.auth_source())
    }

    /// Verifies `provider_id` is installed and idle, then drains pooled processes before
    /// starting an interactive `/login` flow so fresh credentials take effect immediately.
    pub async fn prepare_provider_for_auth(&self, provider_id: &str) -> Result<ProviderInfo> {
        let provider = self.registry.get(provider_id)?;
        let active_error = || {
            BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "请先等待或停止 {} 当前正在运行的会话，再执行登录或切换账号。",
                    provider.display_name()
                ),
            )
        };
        if self.has_active_running_provider_tasks(provider_id).await? {
            return Err(active_error());
        }
        let activity = self.registry.activity_lock(provider_id);
        let _exclusive = activity.write().await;
        if self.has_active_running_provider_tasks(provider_id).await? {
            return Err(active_error());
        }
        let provider = self.registry.get(provider_id)?;
        let info = self
            .registry
            .cached_or_probe_under_guard(provider_id)
            .await?;
        if info.status == ProviderStatus::NotInstalled {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("尚未检测到 {}，请先安装对应 CLI。", provider.display_name()),
            ));
        }
        self.hibernate_idle_provider_sessions(provider_id).await?;
        provider.drain_for_update().await;
        Ok(info)
    }

    /// Drains pooled processes and re-probes `provider_id` after a login flow completes.
    pub async fn refresh_provider_after_auth(
        &self,
        provider_id: &str,
    ) -> Result<(ProviderInfo, Option<String>)> {
        let activity = self.registry.activity_lock(provider_id);
        let _exclusive = activity.write().await;
        let provider = self.registry.get(provider_id)?;
        self.hibernate_idle_provider_sessions(provider_id).await?;
        provider.drain_for_update().await;
        let refreshed = self
            .registry
            .refresh_after_update(provider_id, Arc::clone(&provider))
            .await;
        let auth_source = provider.auth_source();
        Ok((refreshed, auth_source))
    }

    /// Serializes logout per provider, drains pooled processes so stale tokens are dropped,
    /// executes the CLI's official logout command, and re-probes provider status.
    pub async fn provider_auth_logout(
        &self,
        provider_id: &str,
        target: Option<&str>,
    ) -> Result<braid_protocol::ProviderAuthLogoutResult> {
        let provider = self.registry.get(provider_id)?;
        let single_flight = Arc::clone(
            self.provider_updates
                .lock()
                .entry(provider_id.to_owned())
                .or_default(),
        );
        let _guard = single_flight.try_lock().map_err(|_| {
            BraidError::new(
                BraidError::CONFLICT,
                "当前已有更新或认证操作正在进行，请稍候。",
            )
        })?;
        let active_error = || {
            BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "请先等待或停止 {} 当前正在运行的会话，再退出登录。",
                    provider.display_name()
                ),
            )
        };
        if self.has_active_running_provider_tasks(provider_id).await? {
            return Err(active_error());
        }
        let activity = self.registry.activity_lock(provider_id);
        let _exclusive = activity.write().await;
        if self.has_active_running_provider_tasks(provider_id).await? {
            return Err(active_error());
        }
        let provider = self.registry.get(provider_id)?;
        let previous = self
            .registry
            .cached_or_probe_under_guard(provider_id)
            .await?;
        if previous.status == ProviderStatus::NotInstalled {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("尚未检测到 {}，请先安装对应 CLI。", provider.display_name()),
            ));
        }
        self.hibernate_idle_provider_sessions(provider_id).await?;
        provider.drain_for_update().await;
        let output = provider.logout_cli(target).await;
        let refreshed = self
            .registry
            .refresh_after_update(provider_id, Arc::clone(&provider))
            .await;
        let auth_source = provider.auth_source();
        Ok(braid_protocol::ProviderAuthLogoutResult {
            provider: refreshed,
            output: output?,
            auth_source,
        })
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

    /// Lists available slash commands for `provider_id`, optionally scoped to a non-scratch workspace.
    pub async fn provider_commands(
        &self,
        provider_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Vec<SlashCommand>> {
        let cwd = match workspace_id {
            Some(ws_id) if !is_scratch_workspace_id(ws_id) => {
                match self
                    .store
                    .workspaces()
                    .get(ws_id)
                    .await
                    .map_err(map_store_error)?
                {
                    Some(ws) => {
                        crate::ssh::ensure_provider_target(provider_id, ws.ssh_host_id.as_deref())?;
                        Some(PathBuf::from(ws.path))
                    }
                    None => None,
                }
            }
            _ => None,
        };
        self.registry
            .list_commands(provider_id, cwd.as_deref())
            .await
    }

    /// Returns a read-only capability inventory (skills, MCP servers, slash commands)
    /// for `provider_id`, optionally scoped to a non-scratch workspace.
    pub async fn provider_inventory(
        &self,
        provider_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<ProviderInventory> {
        crate::inventory::provider_inventory(&self.store, &self.registry, provider_id, workspace_id)
            .await
    }

    // -------------------------------------------------------------------------
    // Workspaces (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Scans enabled, ready local adapters and annotates their native history with Braid IDs.
    pub async fn provider_list_external_sessions(
        &self,
        provider_id: Option<&str>,
        workspace_id: Option<&str>,
    ) -> Result<Vec<ExternalSessionInfo>> {
        let workspaces = self.workspace_list().await?;
        let cwd = if let Some(id) = workspace_id {
            let workspace = workspaces.iter().find(|ws| ws.id == id).ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("Workspace '{id}' not found"))
            })?;
            if workspace.ssh_host_id.is_some() {
                return Ok(Vec::new());
            }
            Some(Path::new(&workspace.path))
        } else {
            None
        };

        let ids = match provider_id {
            Some(id) => vec![id.to_owned()],
            None => self.registry.external_session_providers(),
        };
        let results = futures::future::join_all(ids.into_iter().map(|id| async move {
            let _activity = match self.registry.try_activity(&id) {
                Ok(guard) => guard,
                Err(err) => return provider_id.map(|_| Err(err)),
            };
            let provider = match self.registry.get(&id) {
                Ok(provider) if provider.supports_external_sessions() => provider,
                Ok(_) => return None,
                Err(err) if provider_id.is_some() => return Some(Err(err)),
                Err(_) => return None,
            };
            let info = match self.registry.cached_or_probe_under_guard(&id).await {
                Ok(info) => info,
                Err(err) => return Some(Err(err)),
            };
            if !self.registry.is_enabled(&id) {
                return None;
            }
            if info.status != ProviderStatus::Ready {
                return provider_id.map(|_| {
                    Err(BraidError::new(
                        BraidError::PROVIDER_UNAVAILABLE,
                        info.status_detail.unwrap_or_else(|| {
                            format!("{} is currently unavailable.", info.display_name)
                        }),
                    ))
                });
            }
            Some(provider.list_external_sessions(cwd).await)
        }))
        .await;
        let mut sessions = Vec::new();
        let mut first_error = None;
        let mut any_success = false;
        for result in results.into_iter().flatten() {
            match result {
                Ok(entries) => {
                    any_success = true;
                    sessions.extend(entries);
                }
                Err(err) => {
                    warn!(%err, "Could not list external sessions");
                    first_error.get_or_insert(err);
                }
            }
        }
        if !any_success && let Some(err) = first_error {
            return Err(err);
        }

        let tasks = self.task_list(None).await?;
        let mut imported = HashMap::new();
        for task in &tasks {
            if let Some(id) = &task.provider_session_id {
                imported
                    .entry((task.provider.as_str(), id.as_str()))
                    .or_insert(&task.id);
            }
        }
        let mut seen = std::collections::HashSet::new();
        sessions.retain(|session| {
            seen.insert((
                session.provider.clone(),
                session.provider_session_id.clone(),
            ))
        });
        for session in &mut sessions {
            session.already_imported_task_id = imported
                .get(&(
                    session.provider.as_str(),
                    session.provider_session_id.as_str(),
                ))
                .map(|id| (*id).clone());
            session.matched_workspace_id = session.cwd.as_deref().and_then(|cwd| {
                workspaces
                    .iter()
                    .find(|ws| ws.ssh_host_id.is_none() && external_cwd_matches(cwd, &ws.path))
                    .map(|ws| ws.id.clone())
            });
        }
        sessions.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.provider.cmp(&right.provider))
                .then_with(|| left.provider_session_id.cmp(&right.provider_session_id))
        });
        Ok(sessions)
    }

    /// Lists registered workspaces.
    pub async fn workspace_list(&self) -> Result<Vec<Workspace>> {
        self.workspaces.list().await
    }

    /// Validates and registers a local workspace directory.
    pub async fn workspace_add(&self, path: &str) -> Result<Workspace> {
        self.workspaces.add(path).await
    }

    /// Registers a POSIX directory on a saved SSH host.
    pub async fn workspace_add_remote(
        &self,
        ssh_host_id: &str,
        remote_path: &str,
        name: Option<&str>,
    ) -> Result<Workspace> {
        self.workspaces
            .add_remote(ssh_host_id, remote_path, name)
            .await
    }

    /// Browses a directory on a saved SSH host.
    pub async fn ssh_list_dir(
        &self,
        host_id: &str,
        path: Option<&str>,
    ) -> Result<Vec<braid_protocol::RemoteDirEntry>> {
        ssh_for_host(&self.store, host_id)
            .await?
            .list_dir(path)
            .await
            .map_err(crate::ssh::map_ssh_error)
    }

    /// Creates a new directory on a saved SSH host and returns its canonical POSIX path.
    pub async fn ssh_create_dir(&self, host_id: &str, path: &str) -> Result<String> {
        ssh_for_host(&self.store, host_id)
            .await?
            .create_dir(path)
            .await
            .map_err(crate::ssh::map_ssh_error)
    }

    /// Streams a validated local attachment to an isolated directory on a saved SSH host
    /// (`$HOME/.braid/attachments/<ulid>/<safe_filename>`) and returns its canonical POSIX path.
    pub async fn ssh_upload_attachment(
        &self,
        ssh_host_id: &str,
        local_path: &str,
    ) -> Result<String> {
        let ssh = ssh_for_host(&self.store, ssh_host_id).await?;
        if !ssh.host().enabled {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "SSH 主机已停用，请在设置中启用。",
            ));
        }
        ssh.upload_attachment(Path::new(local_path))
            .await
            .map_err(crate::ssh::map_ssh_error)
    }

    /// Updates mutable workspace metadata (display name, default provider, pinned, archived).
    pub async fn workspace_update(
        &self,
        workspace_id: &str,
        patch: WorkspacePatch,
    ) -> Result<Workspace> {
        self.workspaces.update(workspace_id, patch).await
    }

    /// Re-checks whether a workspace directory is now a Git repository and persists changes.
    pub async fn workspace_refresh_git(&self, workspace_id: &str) -> Result<Workspace> {
        self.workspaces.refresh_git(workspace_id).await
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

    /// Launches the configured editor or reveal action. Returns a validated file for OS association.
    pub async fn task_open_file(
        &self,
        task_id: &str,
        path: Option<&str>,
        target: FileOpenTarget,
    ) -> Result<Option<PathBuf>> {
        self.task_open_file_with_external(task_id, path, target, false)
            .await
    }

    /// Opens or reveals a local file, optionally allowing desktop-explicit non-sensitive external files.
    pub async fn task_open_file_with_external(
        &self,
        task_id: &str,
        path: Option<&str>,
        target: FileOpenTarget,
        allow_explicit_external: bool,
    ) -> Result<Option<PathBuf>> {
        let task = self.sessions.get_task(task_id).await?;
        self.workspaces
            .open_task_file(&task, path, target, allow_explicit_external)
            .await
    }

    /// Reads an explicitly selected local image into a prompt attachment.
    pub async fn attachment_read_image(&self, path: &str) -> Result<AttachmentImageData> {
        crate::support::read_attachment_image(path).await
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

    /// Lists local Git branches and HEAD state for a registered Git workspace.
    pub async fn workspace_git_branches(&self, workspace_id: &str) -> Result<GitBranchList> {
        let workspace = self.require_git_workspace(workspace_id).await?;
        let git = WorkspaceBackend::for_workspace(&self.store, &workspace)
            .await?
            .git(self.git.as_ref())?;
        git.list_branches(Path::new(&workspace.path))
            .await
            .map_err(map_git_error)
    }

    /// Checks out an existing local branch (`create == false`) or creates and checks out
    /// a new local branch (`create == true`) inside a registered Git workspace.
    ///
    /// Rejects with `CONFLICT` when any non-worktree task in this workspace is currently active
    /// (`Starting`, `Running`, or `AwaitingApproval`) so live agent edits are never disrupted.
    pub async fn workspace_git_checkout(
        &self,
        workspace_id: &str,
        branch: &str,
        create: bool,
    ) -> Result<GitBranchList> {
        let workspace = self.require_git_workspace(workspace_id).await?;
        let git = WorkspaceBackend::for_workspace(&self.store, &workspace)
            .await?
            .git(self.git.as_ref())?;

        let tasks = self
            .store
            .tasks()
            .list(Some(TaskFilter {
                workspace_id: Some(workspace.id.clone()),
                provider: None,
                status: None,
                archived: None,
                query: None,
            }))
            .await
            .map_err(map_store_error)?;

        if let Some(active) = tasks.iter().find(|task| {
            task.worktree.is_none()
                && matches!(
                    task.status,
                    TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
                )
        }) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Workspace '{}' has active tasks ({}). Wait for them to finish or use a separate worktree.",
                    workspace.name, active.title
                ),
            ));
        }

        let updated = git
            .checkout_branch(Path::new(&workspace.path), branch, create)
            .await
            .map_err(map_git_error)?;
        self.workspaces.invalidate_file_cache(&workspace.id);
        Ok(updated)
    }

    async fn require_git_workspace(&self, workspace_id: &str) -> Result<Workspace> {
        if is_scratch_workspace_id(workspace_id) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Git branch operations are unavailable in scratch sessions.",
            ));
        }
        let mut workspace = self
            .store
            .workspaces()
            .get(workspace_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Workspace '{workspace_id}' not found"),
                )
            })?;
        if !workspace.is_git {
            let git = WorkspaceBackend::for_workspace(&self.store, &workspace)
                .await?
                .git(self.git.as_ref())?;
            if !git.is_repo(Path::new(&workspace.path)).await {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("Workspace '{}' is not a Git repository.", workspace.name),
                ));
            }
            if let Ok(updated) = self
                .store
                .workspaces()
                .set_is_git(&workspace.id, true)
                .await
            {
                workspace = updated;
            } else {
                workspace.is_git = true;
            }
        }
        Ok(workspace)
    }

    // -------------------------------------------------------------------------
    // Tasks (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Imports history without starting a session; the write survives an interrupted IPC waiter.
    pub async fn task_import_external_session(
        &self,
        input: ImportExternalSessionInput,
    ) -> Result<Task> {
        let sessions = Arc::clone(&self.sessions);
        let workspaces = Arc::clone(&self.workspaces);
        tokio::spawn(async move { sessions.import_external_session(input, &workspaces).await })
            .await
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
    }

    /// Synchronizes newly available turns from a task's native provider history.
    pub async fn task_sync_external(&self, task_id: &str) -> Result<Task> {
        let sessions = Arc::clone(&self.sessions);
        let task_id = task_id.to_owned();
        tokio::spawn(async move { sessions.sync_external(&task_id).await })
            .await
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?
    }

    /// Lists tasks matching the optional filter.
    pub async fn task_list(&self, filter: Option<TaskFilter>) -> Result<Vec<Task>> {
        self.sessions.list_tasks(filter).await
    }

    /// Fetches one task by ID.
    pub async fn task_get(&self, task_id: &str) -> Result<Task> {
        self.sessions.get_task(task_id).await
    }

    // Use the source configuration even when braid.json itself is untracked.
    async fn local_project(&self, id: &str) -> Result<(PathBuf, PathBuf)> {
        let task = self.task_get(id).await?;
        let ws = self
            .store
            .workspaces()
            .get(&task.workspace_id)
            .await
            .map_err(map_store_error)?
            .filter(|w| w.ssh_host_id.is_none() && !is_scratch_workspace_id(&w.id))
            .ok_or_else(|| BraidError::new(BraidError::CONFLICT, "Local projects only"))?;
        let mut root = PathBuf::from(ws.path);
        if ws.is_git
            && let Some(git) = &self.git
        {
            root = git.repo_root(&root).await.map_err(map_git_error)?;
        }
        let base = task
            .worktree
            .map(|wt| PathBuf::from(wt.path))
            .unwrap_or_else(|| root.clone());
        let path_error =
            |e: std::io::Error| BraidError::new(BraidError::INVALID_PATH, e.to_string());
        let cwd = tokio::fs::canonicalize(&task.cwd)
            .await
            .map_err(path_error)?;
        if !cwd.starts_with(tokio::fs::canonicalize(base).await.map_err(path_error)?) {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Task directory outside project",
            ));
        }
        Ok((root, PathBuf::from(task.cwd)))
    }

    /// Read the local project's configuration without executing it.
    pub async fn workspace_project_config(
        &self,
        id: &str,
    ) -> Result<Option<braid_protocol::ProjectConfigInfo>> {
        let (root, _) = self.local_project(id).await?;
        crate::project_config::info(&root).await
    }

    /// Run only a declared action matching the configuration reviewed by the user.
    pub async fn workspace_run_script(
        &self,
        id: &str,
        kind: braid_protocol::ProjectScriptKind,
        sha256: &str,
    ) -> Result<braid_protocol::ProjectScriptRunResult> {
        let (root, cwd) = self.local_project(id).await?;
        crate::project_config::run(&root, &cwd, kind, sha256).await
    }

    async fn local_github(&self, id: &str) -> Result<(&Git, PathBuf)> {
        let (_, cwd) = self.local_project(id).await?;
        let git = self
            .git
            .as_ref()
            .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, "Git unavailable"))?;
        Ok((git, cwd))
    }

    /// Inspect local GitHub and pull request state.
    pub async fn task_github_status(
        &self,
        task_id: &str,
    ) -> Result<braid_protocol::GitHubPrStatus> {
        let (git, cwd) = self.local_github(task_id).await?;
        Ok(crate::github::status(git, &cwd).await)
    }

    /// Read the bounded failure log of an Actions run.
    pub async fn task_github_check_log(
        &self,
        task_id: &str,
        target: braid_protocol::GitBranchTarget,
        run_id: String,
    ) -> Result<braid_protocol::GitHubCheckLogResult> {
        let (git, cwd) = self.local_github(task_id).await?;
        crate::github::log(git, &cwd, &target, &run_id).await
    }

    /// Publish a branch after the user confirms the displayed snapshot.
    pub async fn task_git_push(
        &self,
        task_id: &str,
        target: braid_protocol::GitBranchTarget,
    ) -> Result<braid_protocol::GitPushResult> {
        let (git, cwd) = self.local_github(task_id).await?;
        crate::github::push(git, &cwd, &target).await
    }

    /// Create a PR using the reviewed dialog fields.
    pub async fn task_github_create_pr(
        &self,
        task_id: &str,
        input: braid_protocol::CreatePrInput,
    ) -> Result<braid_protocol::CreatePrResult> {
        let (git, cwd) = self.local_github(task_id).await?;
        crate::github::create(git, &cwd, &input).await
    }

    /// Saves the initial prompt before launching its provider session in the background.
    pub async fn task_create(&self, input: CreateTaskInput) -> Result<Task> {
        self.registry.ensure_enabled(&input.provider)?;
        self.sessions.create_task(input).await
    }

    /// Forks a task's persisted history at an optional inclusive event cursor.
    pub async fn task_fork(&self, task_id: &str, up_to_seq: Option<u64>) -> Result<Task> {
        self.sessions.fork_task(task_id, up_to_seq).await
    }

    /// Requests an independent answer from an already connected session.
    pub async fn task_side_question(&self, task_id: &str, question: &str) -> Result<String> {
        self.sessions.task_side_question(task_id, question).await
    }

    /// Generates a read-only commit or PR draft from the task's Git diff and context (v1.53).
    pub async fn git_draft_generate(
        &self,
        input: braid_protocol::GitDraftInput,
    ) -> Result<braid_protocol::GitDraftResult> {
        crate::git_draft::generate(
            crate::git_draft::GitDraftContext {
                store: &self.store,
                git: self.git.as_ref(),
                registry: &self.registry,
                diffs: &self.diffs,
                lifecycle: &self.lifecycle,
            },
            input,
        )
        .await
    }

    #[cfg(test)]
    pub(crate) async fn git_draft_generate_with_timeout(
        &self,
        input: braid_protocol::GitDraftInput,
        timeout: Duration,
    ) -> Result<braid_protocol::GitDraftResult> {
        crate::git_draft::generate_with_timeout(
            crate::git_draft::GitDraftContext {
                store: &self.store,
                git: self.git.as_ref(),
                registry: &self.registry,
                diffs: &self.diffs,
                lifecycle: &self.lifecycle,
            },
            input,
            timeout,
        )
        .await
    }

    /// Requests an independent `/btw` answer across all agents using the dual-track engine:
    /// prefers native `side_question` on a live session and falls back to an isolated,
    /// read-only disposable session without mutating the main turn or SQLite (v1.49).
    pub async fn task_side_question_v2(
        &self,
        input: braid_protocol::SideQuestionInput,
    ) -> Result<braid_protocol::SideQuestionResult> {
        crate::side_question::ask_side_question(
            crate::side_question::SideQuestionContext {
                store: &self.store,
                registry: &self.registry,
                event_bus: &self.event_bus,
                sessions: &self.sessions,
                diffs: &self.diffs,
                lifecycle: &self.lifecycle,
            },
            input,
        )
        .await
    }

    #[cfg(test)]
    pub(crate) async fn task_side_question_v2_with_timeout(
        &self,
        input: braid_protocol::SideQuestionInput,
        timeout: Duration,
    ) -> Result<braid_protocol::SideQuestionResult> {
        crate::side_question::ask_side_question_with_timeout(
            crate::side_question::SideQuestionContext {
                store: &self.store,
                registry: &self.registry,
                event_bus: &self.event_bus,
                sessions: &self.sessions,
                diffs: &self.diffs,
                lifecycle: &self.lifecycle,
            },
            input,
            timeout,
        )
        .await
    }

    /// Generates an editable summary of the source task for a handoff.
    pub async fn task_handoff_preview(&self, task_id: &str) -> Result<HandoffPreview> {
        self.sessions.task_handoff_preview(task_id).await
    }

    /// Creates a linked task and starts its target provider with the edited summary.
    pub async fn task_handoff(&self, input: HandoffTaskInput) -> Result<Task> {
        self.sessions.task_handoff(input).await
    }

    /// Launches a detached independent code review task reusing the source task's working directory.
    pub async fn task_start_independent_review(
        &self,
        input: StartIndependentReviewInput,
    ) -> Result<Task> {
        crate::review::start_independent_review(
            crate::review::ReviewContext {
                store: &self.store,
                registry: &self.registry,
                event_bus: &self.event_bus,
                sessions: &self.sessions,
                diffs: &self.diffs,
                scheduler: &self.scheduler,
            },
            input,
        )
        .await
    }

    /// Queries native CLI resume metadata and pre-escaped command line for `task_id`.
    pub async fn task_cli_resume_info(&self, task_id: &str) -> Result<TaskCliResumeInfo> {
        crate::cli_resume::task_cli_resume_info(
            crate::cli_resume::CliResumeContext {
                store: &self.store,
                registry: &self.registry,
                event_bus: &self.event_bus,
                approvals: &self.approvals,
                questions: &self.questions,
                scheduler: &self.scheduler,
                sessions: &self.sessions,
            },
            task_id,
        )
        .await
    }

    /// Enforces mutual exclusion, releases any active Braid session handle for `task_id`,
    /// and returns native CLI resume information.
    pub async fn task_detach_for_cli(&self, task_id: &str) -> Result<TaskCliResumeInfo> {
        crate::cli_resume::task_detach_for_cli(
            crate::cli_resume::CliResumeContext {
                store: &self.store,
                registry: &self.registry,
                event_bus: &self.event_bus,
                approvals: &self.approvals,
                questions: &self.questions,
                scheduler: &self.scheduler,
                sessions: &self.sessions,
            },
            task_id,
        )
        .await
    }

    /// Detaches any active Braid session handle for `task_id` and launches the platform
    /// system terminal running its native CLI resume command.
    pub async fn task_open_in_external_terminal(&self, task_id: &str) -> Result<()> {
        crate::cli_resume::task_open_in_external_terminal(
            crate::cli_resume::CliResumeContext {
                store: &self.store,
                registry: &self.registry,
                event_bus: &self.event_bus,
                approvals: &self.approvals,
                questions: &self.questions,
                scheduler: &self.scheduler,
                sessions: &self.sessions,
            },
            task_id,
        )
        .await
    }

    #[cfg(test)]
    pub(crate) fn insert_live_session_for_test(
        &self,
        task_id: &str,
        session: Arc<dyn crate::provider::ProviderSession>,
    ) {
        self.live_sessions
            .write()
            .insert(task_id.to_owned(), session);
    }

    #[cfg(test)]
    pub(crate) fn has_live_session_for_test(&self, task_id: &str) -> bool {
        self.live_sessions.read().contains_key(task_id)
    }

    /// Replaces a historical prompt and starts its replacement turn.
    pub async fn task_edit_and_resend(&self, input: EditAndResendInput) -> Result<Task> {
        self.sessions.edit_and_resend(input).await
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

    /// Fetches the latest/tail page of persisted task events (v1.54).
    pub async fn task_events_tail(
        &self,
        task_id: &str,
        before_seq: Option<u64>,
        limit: Option<u32>,
    ) -> Result<TaskEventsTailPage> {
        self.sessions
            .task_events_tail(task_id, before_seq, limit)
            .await
    }

    /// Clears stale local SSH connection state, re-probes a saved host, and refreshes
    /// the status of registered remote providers that belong to this host (v1.54).
    pub async fn ssh_host_reconnect(&self, host_id: &str) -> Result<SshTestResult> {
        let host = self
            .store
            .ssh_hosts()
            .get(host_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("SSH host '{host_id}' was not found"),
                )
            })?;
        if !host.enabled {
            return Ok(SshTestResult {
                error: Some("该 SSH 主机已在设置中停用，请先启用后再重连。".into()),
                ..Default::default()
            });
        }
        let ssh = crate::ssh::Ssh::new(host).map_err(crate::ssh::map_ssh_error)?;
        let result = ssh.reconnect_test().await;
        if result.reachable {
            let mut providers = BTreeSet::new();
            if let Ok(tasks) = self.store.tasks().list(None).await {
                for task in tasks {
                    if crate::ssh::provider_host(&task.provider) == Some(host_id) {
                        providers.insert(task.provider);
                    }
                }
            }
            for provider_id in providers {
                if self.registry.is_enabled(&provider_id) {
                    // Best effort: update cached probe status so remote agents recover to Ready.
                    let _ = self.provider_probe(&provider_id).await;
                }
            }
        }
        Ok(result)
    }

    /// Starts a new prompt turn on an existing task.
    pub async fn task_prompt(&self, task_id: &str, content: Vec<ContentBlock>) -> Result<TurnId> {
        self.sessions.prompt(task_id, content).await
    }

    /// Reports whether the current session accepts native steering.
    pub async fn task_steering_turn(&self, task_id: &str) -> Result<Option<TurnId>> {
        self.sessions.steering_turn(task_id).await
    }

    /// Sends text to a running turn without starting or queueing a prompt.
    pub async fn task_steer(&self, task_id: &str, turn_id: &str, text: &str) -> Result<()> {
        self.sessions.steer(task_id, turn_id, text).await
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

    /// Changes the active reasoning effort of a task (`None` resets to model default).
    pub async fn task_set_effort(&self, task_id: &str, effort: Option<Effort>) -> Result<()> {
        self.sessions.set_effort(task_id, effort).await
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
    // Interactive Questionnaires (IPC v1.24 — WP-90)
    // -------------------------------------------------------------------------

    /// Lists all currently pending interactive questionnaires across all tasks.
    pub async fn question_list_pending(&self) -> Result<Vec<PendingQuestion>> {
        Ok(self.questions.list_pending())
    }

    /// Submits answers or dismisses a pending interactive questionnaire.
    pub async fn question_respond(
        &self,
        task_id: &str,
        request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        self.sessions
            .respond_question(task_id, request_id, answers, dismissed)
            .await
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

    /// Reads a workspace file, controlled artifact/attachment, another registered workspace file,
    /// or transcript-referenced non-sensitive external file for read-only preview.
    pub async fn file_read(&self, task_id: &str, path: &str) -> Result<FileReadResult> {
        self.diffs.file_read(task_id, path).await
    }

    /// Desktop-only explicit one-time read-only preview for non-sensitive external files.
    pub async fn file_read_external(&self, task_id: &str, path: &str) -> Result<FileReadResult> {
        self.diffs.file_read_external(task_id, path).await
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
        let _ownership = self.sessions.worktree_ownership.lock().await;
        let task = self.sessions.get_task(task_id).await?;
        if self.sessions.has_shared_worktree(&task).await? {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Cannot discard a worktree that other tasks are using.",
            ));
        }
        self.worktrees.discard(task_id, delete_branch).await
    }

    /// Commits changes inside a task's worktree.
    pub async fn worktree_commit(&self, task_id: &str, message: &str) -> Result<()> {
        let lock = self.sessions.task_lock(task_id);
        let _guard = lock.lock().await;
        self.worktrees.commit(task_id, message).await
    }

    /// Removes orphaned worktrees under Braid's managed worktree root and prunes stale Git metadata.
    pub async fn worktree_prune(&self) -> Result<WorktreePruneResult> {
        let _ownership = self.sessions.worktree_ownership.lock().await;
        self.worktrees.prune_orphans().await
    }

    // -------------------------------------------------------------------------
    // Settings & Diagnostics (IPC §6.1)
    // -------------------------------------------------------------------------

    /// Loads persisted application settings merged with defaults.
    pub async fn settings_get(&self) -> Result<Settings> {
        self.store.settings().get().await.map_err(map_store_error)
    }

    /// Persists application settings, wakes the scheduler if concurrency limits rose, and returns the saved value.
    pub async fn settings_set(&self, mut settings: Settings) -> Result<Settings> {
        for (name, value, min, max) in [
            ("fontSize", u32::from(settings.font_size), 11, 20),
            ("maxConcurrentTasks", settings.max_concurrent_tasks, 0, 20),
            ("idleReclaimMinutes", settings.idle_reclaim_minutes, 0, 1440),
            (
                "rawLogRetentionDays",
                settings.raw_log_retention_days,
                0,
                3650,
            ),
        ] {
            if !(min..=max).contains(&value) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("{name} must be between {min} and {max} (received {value})."),
                ));
            }
        }
        if let Some(raw) = settings.worktree_root.take() {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                crate::worktree::validate_worktree_root(trimmed).map_err(|_| BraidError::new(BraidError::INVALID_PATH, "Worktree root must be an absolute path without parent directory components."))?;
                settings.worktree_root = Some(trimmed.to_owned());
            }
        }
        self.store
            .settings()
            .set(&settings)
            .await
            .map_err(map_store_error)?;
        self.scheduler.notify_limits_changed();
        Ok(settings)
    }

    /// Returns the filesystem path to the task's raw JSON-RPC protocol log.
    pub async fn diagnostics_raw_log(&self, task_id: &str) -> Result<String> {
        self.sessions.diagnostics_raw_log(task_id).await
    }

    // -------------------------------------------------------------------------
    // Scheduled Tasks (IPC v1.9 — WP-61)
    // -------------------------------------------------------------------------

    /// Lists all persisted scheduled tasks.
    pub async fn schedule_list(&self) -> Result<Vec<ScheduledTask>> {
        self.schedules.list().await
    }

    /// Creates and schedules a new recurring or one-shot task.
    pub async fn schedule_create(&self, input: CreateScheduleInput) -> Result<ScheduledTask> {
        self.schedules.create(input).await
    }

    /// Partially updates a scheduled task and recalculates its next run time.
    pub async fn schedule_update(
        &self,
        schedule_id: &str,
        patch: UpdateSchedulePatch,
    ) -> Result<ScheduledTask> {
        self.schedules.update(schedule_id, patch).await
    }

    /// Deletes a scheduled task along with its run history.
    pub async fn schedule_delete(&self, schedule_id: &str) -> Result<()> {
        self.schedules.delete(schedule_id).await
    }

    /// Triggers a scheduled task immediately without altering its next scheduled time.
    pub async fn schedule_run_now(&self, schedule_id: &str) -> Result<ScheduledTaskRun> {
        self.schedules.run_now(schedule_id).await
    }

    /// Lists execution history records for a scheduled task.
    pub async fn schedule_runs(
        &self,
        schedule_id: &str,
        limit: Option<u32>,
    ) -> Result<Vec<ScheduledTaskRun>> {
        self.schedules.runs(schedule_id, limit).await
    }

    /// Executes one deterministic due-schedule scan pass at the given UTC millisecond timestamp.
    pub async fn schedule_tick_at(&self, now_ms: i64) -> Result<usize> {
        self.schedules.tick_once(now_ms).await
    }

    // -------------------------------------------------------------------------
    // Multi-Agent Comparisons (IPC v1.17 — WP-75)
    // -------------------------------------------------------------------------

    /// Lists all persisted multi-agent comparisons ordered by most recently updated first.
    pub async fn compare_list(&self) -> Result<Vec<Comparison>> {
        self.comparisons.list().await
    }

    /// Loads a single multi-agent comparison by ID.
    pub async fn compare_get(&self, comparison_id: &str) -> Result<Comparison> {
        self.comparisons.get(comparison_id).await
    }

    /// Creates and starts a 2..=4 candidate multi-agent comparison with atomic rollback on failure.
    pub async fn compare_create(&self, input: CreateComparisonInput) -> Result<Comparison> {
        self.comparisons.create(input).await
    }

    /// Safely merges the winning candidate first, then cleans up worktrees and archives losers.
    pub async fn compare_adopt(
        &self,
        input: AdoptComparisonInput,
    ) -> Result<AdoptComparisonResult> {
        self.comparisons.adopt(input).await
    }

    /// Stops and cleans up all candidates of a comparison and marks it as discarded.
    pub async fn compare_discard(
        &self,
        input: DiscardComparisonInput,
    ) -> Result<AdoptComparisonResult> {
        self.comparisons.discard(input).await
    }

    /// Deletes a comparison record and optionally deletes its associated candidate tasks.
    pub async fn compare_delete(
        &self,
        comparison_id: &str,
        delete_tasks: Option<bool>,
    ) -> Result<()> {
        self.comparisons.delete(comparison_id, delete_tasks).await
    }

    /// Aggregates read-only metrics and cached verification results for a comparison without
    /// executing any external scripts.
    pub async fn compare_verification_summary(
        &self,
        comparison_id: &str,
    ) -> Result<CompareVerificationReport> {
        crate::compare_verify::compare_verification_summary(
            crate::compare_verify::CompareVerifyContext {
                store: &self.store,
                git: self.git.as_ref(),
                event_bus: &self.event_bus,
            },
            comparison_id,
        )
        .await
    }

    /// Runs the project's validated `braid.json` `scripts.check` against selected or all
    /// eligible comparison candidates and persists the refreshed verification report.
    pub async fn compare_run_verification(
        &self,
        comparison_id: &str,
        candidate_task_ids: Option<Vec<TaskId>>,
    ) -> Result<CompareVerificationReport> {
        crate::compare_verify::compare_run_verification(
            crate::compare_verify::CompareVerifyContext {
                store: &self.store,
                git: self.git.as_ref(),
                event_bus: &self.event_bus,
            },
            comparison_id,
            candidate_task_ids,
        )
        .await
    }

    // -------------------------------------------------------------------------
    // Usage Analytics & Subscriptions (IPC v1.21 — WP-82)
    // -------------------------------------------------------------------------

    /// Aggregates Braid SQLite turns and optional read-only external logs into a usage report.
    pub async fn usage_analytics(
        &self,
        query: braid_protocol::UsageAnalyticsQuery,
    ) -> Result<braid_protocol::UsageAnalyticsReport> {
        crate::usage_analytics::generate_usage_analytics(&self.store, query).await
    }

    /// Lists all configured subscription plans.
    pub async fn usage_subscription_list(&self) -> Result<Vec<braid_protocol::UsageSubscription>> {
        crate::usage_analytics::list_subscriptions(&self.store).await
    }

    /// Validates and saves a subscription plan.
    pub async fn usage_subscription_save(
        &self,
        subscription: braid_protocol::UsageSubscription,
    ) -> Result<braid_protocol::UsageSubscription> {
        crate::usage_analytics::save_subscription(&self.store, subscription).await
    }

    /// Deletes a configured subscription plan by ID.
    pub async fn usage_subscription_delete(&self, id: &str) -> Result<()> {
        crate::usage_analytics::delete_subscription(&self.store, id).await
    }

    /// Lists subscription quota-cycle records, optionally filtered by subscription ID.
    pub async fn usage_cycle_list(
        &self,
        subscription_id: Option<String>,
    ) -> Result<Vec<braid_protocol::UsageCycleRecord>> {
        crate::usage_analytics::list_usage_cycles(&self.store, subscription_id.as_deref()).await
    }

    /// Validates and saves a quota-cycle record.
    pub async fn usage_cycle_save(
        &self,
        record: braid_protocol::UsageCycleRecord,
    ) -> Result<braid_protocol::UsageCycleRecord> {
        crate::usage_analytics::save_usage_cycle(&self.store, record).await
    }

    /// Deletes a quota-cycle record by ID.
    pub async fn usage_cycle_delete(&self, id: &str) -> Result<()> {
        crate::usage_analytics::delete_usage_cycle(&self.store, id).await
    }

    /// Estimates deduplicated local tokens inside an exact subscription cycle window.
    pub async fn usage_cycle_estimate_tokens(
        &self,
        query: braid_protocol::UsageCycleTokenEstimateQuery,
    ) -> Result<braid_protocol::UsageTotals> {
        crate::usage_analytics::estimate_usage_cycle_tokens(&self.store, query).await
    }

    /// Finds the latest locally recorded official quota percentage observed inside a cycle window.
    pub async fn usage_cycle_observed_quota(
        &self,
        query: braid_protocol::UsageCycleTokenEstimateQuery,
    ) -> Result<Option<braid_protocol::UsageCycleObservedQuota>> {
        crate::usage_analytics::find_observed_cycle_quota(&self.store, query).await
    }

    // -------------------------------------------------------------------------
    // Cross-Agent Collaboration Workflows (IPC v1.42 — WP-118)
    // -------------------------------------------------------------------------

    /// Lists all persisted cross-agent workflow runs with refreshed stage statuses and excerpts.
    pub async fn workflow_list(&self) -> Result<Vec<braid_protocol::WorkflowRun>> {
        crate::workflow::list_workflows(crate::workflow::WorkflowContext {
            store: &self.store,
            git: self.git.as_ref(),
            registry: &self.registry,
            event_bus: &self.event_bus,
            sessions: &self.sessions,
            diffs: &self.diffs,
        })
        .await
    }

    /// Creates a workflow run and launches its entry stage(s) as real Braid tasks.
    pub async fn workflow_create(
        &self,
        input: braid_protocol::CreateWorkflowRunInput,
    ) -> Result<braid_protocol::WorkflowRun> {
        crate::workflow::create_workflow(
            crate::workflow::WorkflowContext {
                store: &self.store,
                git: self.git.as_ref(),
                registry: &self.registry,
                event_bus: &self.event_bus,
                sessions: &self.sessions,
                diffs: &self.diffs,
            },
            input,
        )
        .await
    }

    /// Explicitly advances or re-triggers a stage in a workflow run.
    pub async fn workflow_advance(
        &self,
        input: braid_protocol::AdvanceWorkflowStageInput,
    ) -> Result<braid_protocol::WorkflowRun> {
        crate::workflow::advance_workflow(
            crate::workflow::WorkflowContext {
                store: &self.store,
                git: self.git.as_ref(),
                registry: &self.registry,
                event_bus: &self.event_bus,
                sessions: &self.sessions,
                diffs: &self.diffs,
            },
            input,
        )
        .await
    }

    /// Deletes a workflow orchestration record without deleting any linked tasks.
    pub async fn workflow_delete(&self, workflow_id: &str) -> Result<()> {
        crate::workflow::delete_workflow(&self.store, workflow_id).await
    }

    /// Lists user-defined reusable cross-agent collaboration templates (v1.47).
    pub async fn workflow_template_list(
        &self,
    ) -> Result<Vec<braid_protocol::CustomWorkflowTemplate>> {
        crate::workflow::list_workflow_templates(&self.store).await
    }

    /// Creates or updates a user-defined collaboration template (v1.47).
    pub async fn workflow_template_save(
        &self,
        input: braid_protocol::SaveCustomWorkflowTemplateInput,
    ) -> Result<braid_protocol::CustomWorkflowTemplate> {
        crate::workflow::save_workflow_template(&self.store, input).await
    }

    /// Deletes a user-defined collaboration template without affecting existing workflow runs (v1.47).
    pub async fn workflow_template_delete(&self, template_id: &str) -> Result<()> {
        crate::workflow::delete_workflow_template(&self.store, template_id).await
    }

    /// Exports a user-defined collaboration template as portable formatted JSON (v1.50).
    pub async fn workflow_template_export(&self, template_id: &str) -> Result<String> {
        crate::workflow::export_workflow_template(&self.store, template_id).await
    }

    /// Validates and imports a portable workflow template JSON document with a fresh ULID (v1.50).
    pub async fn workflow_template_import(
        &self,
        json: &str,
    ) -> Result<braid_protocol::CustomWorkflowTemplate> {
        crate::workflow::import_workflow_template(&self.store, json).await
    }

    /// Explicitly runs the project's `braid.json` `scripts.check` on a completed workflow stage (v1.50).
    pub async fn workflow_run_stage_check(
        &self,
        workflow_id: &str,
        stage_id: &str,
    ) -> Result<braid_protocol::WorkflowRun> {
        crate::workflow::run_stage_check(
            crate::workflow::WorkflowContext {
                store: &self.store,
                git: self.git.as_ref(),
                registry: &self.registry,
                event_bus: &self.event_bus,
                sessions: &self.sessions,
                diffs: &self.diffs,
            },
            workflow_id,
            stage_id,
        )
        .await
    }

    /// Computes a read-only local Agent quality report without triggering background polling.
    pub async fn agent_quality_report(
        &self,
        query: braid_protocol::AgentQualityQuery,
    ) -> Result<braid_protocol::AgentQualityReport> {
        crate::telemetry::generate_agent_quality_report(&self.store, &self.registry, query).await
    }

    // -------------------------------------------------------------------------
    // Custom Skin Package Engine (IPC v1.44 — WP-121)
    // -------------------------------------------------------------------------

    /// Lists the 5 built-in presets and all locally installed skins.
    pub async fn skin_list(&self) -> Result<Vec<braid_protocol::SkinSummary>> {
        crate::skins::list_skins(&self.store).await
    }

    /// Loads full inspected detail for a built-in or locally installed skin.
    pub async fn skin_get(&self, skin_id: &str) -> Result<braid_protocol::SkinDetail> {
        crate::skins::get_skin(&self.store, skin_id).await
    }

    /// Loads persisted skin settings, respecting `BRAID_SAFE_SKIN=1` startup fallback.
    pub async fn skin_settings_get(&self) -> Result<braid_protocol::SkinSettings> {
        crate::skins::get_skin_settings(&self.store).await
    }

    /// Validates and persists skin settings.
    pub async fn skin_settings_set(
        &self,
        settings: braid_protocol::SkinSettings,
    ) -> Result<braid_protocol::SkinSettings> {
        crate::skins::set_skin_settings(&self.store, settings).await
    }

    /// Safely validates and installs a `.braid-skin`/`.zip`, `.braid-theme.json`, or directory.
    pub async fn skin_install_from_path(&self, path: &str) -> Result<braid_protocol::SkinSummary> {
        crate::skins::install_skin_from_path(&self.store, path).await
    }

    /// Safely validates and installs a single-file JSON skin from raw JSON text.
    pub async fn skin_install_from_json(&self, json: &str) -> Result<braid_protocol::SkinSummary> {
        crate::skins::install_skin_from_json(&self.store, json).await
    }

    /// Safely validates and installs a `.braid-skin`/`.zip` archive directly from raw bytes.
    pub async fn skin_install_archive_bytes(
        &self,
        bytes: Vec<u8>,
    ) -> Result<braid_protocol::SkinSummary> {
        crate::skins::install_skin_archive_bytes(&self.store, bytes).await
    }

    /// Validates and saves a custom skin (`manifest` + optional `custom.css` + Base64 assets).
    pub async fn skin_save_custom(
        &self,
        input: braid_protocol::SaveCustomSkinInput,
    ) -> Result<braid_protocol::SkinSummary> {
        crate::skins::save_custom_skin(&self.store, input).await
    }

    /// Exports a built-in or installed skin to a portable `.braid-skin` ZIP archive.
    pub async fn skin_export(&self, skin_id: &str, dest_path: &str) -> Result<String> {
        crate::skins::export_skin(&self.store, skin_id, dest_path).await
    }

    /// Uninstalls a user-installed skin, automatically falling back to `"default"` if active.
    pub async fn skin_delete(&self, skin_id: &str) -> Result<()> {
        crate::skins::delete_skin(&self.store, skin_id).await
    }

    /// Reads a validated single asset from an installed skin package as Base64 + MIME.
    pub async fn skin_read_asset(
        &self,
        skin_id: &str,
        relative_path: &str,
    ) -> Result<braid_protocol::SkinAssetData> {
        crate::skins::read_skin_asset(&self.store, skin_id, relative_path).await
    }

    // -------------------------------------------------------------------------
    // Online Community Skin Store (IPC v1.45 — WP-122)
    // -------------------------------------------------------------------------

    /// Lists all configured skin registry sources (official built-in + custom HTTPS sources).
    pub async fn skin_registry_list_sources(
        &self,
    ) -> Result<Vec<braid_protocol::SkinRegistrySource>> {
        crate::skin_store::list_registry_sources(&self.store).await
    }

    /// Validates (HTTPS-only) and persists configured skin registry sources.
    pub async fn skin_registry_save_sources(
        &self,
        sources: Vec<braid_protocol::SkinRegistrySource>,
    ) -> Result<Vec<braid_protocol::SkinRegistrySource>> {
        crate::skin_store::save_registry_sources(&self.store, sources).await
    }

    /// Fetches remote skin catalogs on demand (zero background polling) and marks installed updates.
    pub async fn skin_registry_fetch(
        &self,
        source_id: Option<&str>,
    ) -> Result<braid_protocol::SkinRegistryCatalog> {
        crate::skin_store::fetch_registry_catalog(&self.store, source_id).await
    }

    /// Streams, SHA-256-verifies, and safely installs a remote `.braid-skin` package via WP-121.
    pub async fn skin_registry_install(
        &self,
        registry_id: &str,
        skin_id: &str,
    ) -> Result<braid_protocol::SkinSummary> {
        crate::skin_store::install_from_registry(&self.store, registry_id, skin_id).await
    }

    // -------------------------------------------------------------------------
    // Bots (WP-154 frozen v1.66 contract / WP-159 BotRunner facade)
    // -------------------------------------------------------------------------

    /// Lists lightweight Bot summaries without exposing `MEMORY.md` Markdown bodies.
    pub async fn bot_list(&self, include_archived: bool) -> Result<Vec<BotSummary>> {
        self.bots.bot_list(include_archived).await
    }

    /// Fetches one Bot profile by ID (excludes `MEMORY.md` Markdown body).
    pub async fn bot_get(&self, bot_id: &BotId) -> Result<BotProfile> {
        self.bots.bot_get(bot_id).await
    }

    /// Creates, updates, disables, archives, or restores a Bot profile.
    pub async fn bot_save(&self, input: BotSaveInput) -> Result<BotProfile> {
        self.bots.bot_save(input).await
    }

    /// Reads `<data_dir>/bots/<botId>/MEMORY.md` for the memory editor.
    pub async fn bot_memory_get(&self, bot_id: &BotId) -> Result<BotMemory> {
        self.bots.bot_memory_get(bot_id).await
    }

    /// Atomically saves or clears `<data_dir>/bots/<botId>/MEMORY.md`.
    pub async fn bot_memory_save(&self, input: BotMemorySaveInput) -> Result<BotMemory> {
        self.bots.bot_memory_save(input).await
    }

    /// Starts (or idempotently replays) a Bot delegation Run and drives the coordinator turn.
    pub async fn bot_run_start(&self, input: BotRunStartInput) -> Result<BotRun> {
        self.bots.bot_run_start(input).await
    }

    /// Lists paginated Bot Runs ordered `(created_at DESC, id DESC)`.
    pub async fn bot_run_list(
        &self,
        bot_id: &BotId,
        cursor: Option<BotRunCursor>,
        limit: Option<u32>,
    ) -> Result<BotRunPage> {
        self.bots.bot_run_list(bot_id, cursor, limit).await
    }

    /// Fetches one full Bot Run including latest steps, plan, and result.
    pub async fn bot_run_get(&self, run_id: &BotRunId) -> Result<BotRun> {
        self.bots.bot_run_get(run_id).await
    }

    /// Confirms an edited `awaitingPlan` Run, reserves all workers atomically, and dispatches them.
    pub async fn bot_plan_confirm(&self, input: BotPlanConfirmInput) -> Result<BotRun> {
        self.bots.bot_plan_confirm(input).await
    }

    /// Cancels one active Bot Run idempotently without overwriting finished step outcomes.
    pub async fn bot_run_cancel(&self, run_id: &BotRunId) -> Result<BotRun> {
        self.bots.bot_run_cancel(run_id).await
    }

    /// Cancels all active Bot Runs without affecting any ordinary non-Bot tasks.
    pub async fn bot_stop_all(&self) -> Result<BotStopReport> {
        self.bots.bot_stop_all().await
    }

    /// Explicitly accepts a `review` Bot Run while preserving execution evidence and verification status.
    pub async fn bot_run_accept(&self, input: BotRunAcceptInput) -> Result<BotRun> {
        self.bots.bot_run_accept(input).await
    }

    /// Re-probes or manually confirms stop for a `reconciling` Bot Run, releasing its active slot once resolved (contract v1.67).
    pub async fn bot_run_reconcile(&self, input: BotRunReconcileInput) -> Result<BotRun> {
        self.bots.bot_run_reconcile(input).await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use braid_protocol::{ApprovalPolicy, ProviderStatus};

    use super::*;
    use crate::error::BraidError;
    use crate::provider::{EventSink, ProviderSession, SessionSpec};

    #[derive(Default)]
    struct CountingProvider {
        probes: AtomicUsize,
        usage_queries: AtomicUsize,
    }

    #[async_trait]
    impl Provider for CountingProvider {
        fn id(&self) -> String {
            "counting".into()
        }

        fn display_name(&self) -> &str {
            "Counting Provider"
        }

        async fn probe(&self) -> ProviderInfo {
            self.probes.fetch_add(1, Ordering::Relaxed);
            ProviderInfo {
                id: self.id(),
                display_name: self.display_name().into(),
                status: ProviderStatus::Ready,
                version: None,
                executable: None,
                capabilities: braid_protocol::ProviderCapabilities {
                    load_session: false,
                    set_model: false,
                    set_mode: false,
                    images: false,
                    slash_commands: false,
                    plan: false,
                    usage: true,
                },
                status_detail: None,
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            panic!("disabled provider must not enumerate models")
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            self.usage_queries.fetch_add(1, Ordering::Relaxed);
            Ok(Some(ProviderUsage {
                items: vec![],
                fetched_at: 0,
            }))
        }

        async fn start(&self, _: SessionSpec, _: EventSink) -> Result<Box<dyn ProviderSession>> {
            panic!("disabled provider must not start a session")
        }

        async fn resume(
            &self,
            _: SessionSpec,
            _: &str,
            _: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            panic!("disabled provider must not resume a session")
        }
    }

    #[tokio::test]
    async fn disabled_provider_skips_cli_calls_and_conflicts_on_create_until_reenabled() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store, None);
        let provider = Arc::new(CountingProvider::default());
        core.register_provider(provider.clone());
        let id = provider.id();

        assert_eq!(
            core.provider_list().await.unwrap()[0].status,
            ProviderStatus::Ready
        );
        assert!(core.provider_usage(&id).await.unwrap().is_some());
        core.set_provider_enabled(&id, false);

        let disabled = &core.provider_list().await.unwrap()[0];
        assert_eq!(disabled.status, ProviderStatus::NotInstalled);
        assert_eq!(disabled.status_detail.as_deref(), Some("已停用"));
        assert!(!disabled.capabilities.usage);
        assert_eq!(core.provider_probe(&id).await.unwrap(), *disabled);
        assert!(
            core.provider_models(&id, Some(true))
                .await
                .unwrap()
                .is_empty()
        );
        assert!(core.provider_usage(&id).await.unwrap().is_none());
        assert_eq!(provider.probes.load(Ordering::Relaxed), 1);
        assert_eq!(provider.usage_queries.load(Ordering::Relaxed), 1);
        let error = core
            .task_create(CreateTaskInput {
                workspace_id: "missing".into(),
                provider: id.clone(),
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
            .unwrap_err();
        assert_eq!(error.code, BraidError::CONFLICT);
        assert!(core.task_list(None).await.unwrap().is_empty());

        core.set_provider_enabled(&id, true);
        assert_eq!(
            core.provider_list().await.unwrap()[0].status,
            ProviderStatus::Ready
        );
        assert_eq!(provider.probes.load(Ordering::Relaxed), 2);
        assert!(core.provider_usage(&id).await.unwrap().is_some());
        assert_eq!(provider.usage_queries.load(Ordering::Relaxed), 2);
        core.shutdown().await;
    }

    #[tokio::test]
    async fn settings_ranges_are_inclusive_and_invalid_patches_are_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let core = BraidCore::with_git(Store::open_in(dir.path()).await.unwrap(), None);
        let base = core.settings_get().await.unwrap();
        assert_eq!(base.raw_log_retention_days, 14);
        assert_eq!(base.max_concurrent_tasks, 0);
        for bad in [
            Settings {
                font_size: 10,
                ..base.clone()
            },
            Settings {
                font_size: 21,
                ..base.clone()
            },
            Settings {
                max_concurrent_tasks: 21,
                ..base.clone()
            },
            Settings {
                idle_reclaim_minutes: 1441,
                ..base.clone()
            },
            Settings {
                raw_log_retention_days: 3651,
                ..base.clone()
            },
        ] {
            assert!(
                core.settings_set(bad)
                    .await
                    .unwrap_err()
                    .message
                    .contains("between")
            );
            assert_eq!(core.settings_get().await.unwrap(), base);
        }
        core.settings_set(Settings {
            font_size: 11,
            idle_reclaim_minutes: 0,
            raw_log_retention_days: 0,
            ..base.clone()
        })
        .await
        .unwrap();
        core.settings_set(Settings {
            font_size: 20,
            max_concurrent_tasks: 20,
            idle_reclaim_minutes: 1440,
            raw_log_retention_days: 3650,
            ..base
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn settings_set_validates_worktree_root_and_updates_resolver() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store, None);

        let base = core.settings_get().await.unwrap();

        // Reject relative paths.
        let rel_err = core
            .settings_set(Settings {
                worktree_root: Some("relative/worktrees".into()),
                ..base.clone()
            })
            .await
            .unwrap_err();
        assert_eq!(rel_err.code, BraidError::INVALID_PATH);

        // Reject paths containing parent directory segments (`..`).
        let parent_dir_path = dir.path().join("wt").join("..").join("escape");
        let parent_err = core
            .settings_set(Settings {
                worktree_root: Some(parent_dir_path.to_string_lossy().into_owned()),
                ..base.clone()
            })
            .await
            .unwrap_err();
        assert_eq!(parent_err.code, BraidError::INVALID_PATH);

        // Accept valid absolute path (including spaces and CJK) and trim surrounding whitespace.
        let valid_dir = dir.path().join("自定义 工作树");
        let saved = core
            .settings_set(Settings {
                worktree_root: Some(format!("  {}  ", valid_dir.display())),
                ..base.clone()
            })
            .await
            .unwrap();
        assert_eq!(
            saved.worktree_root.as_deref(),
            Some(valid_dir.to_string_lossy().as_ref())
        );

        // When BRAID_WORKTREE_DIR is not set, WorktreeService resolves to the persisted setting.
        if std::env::var_os("BRAID_WORKTREE_DIR")
            .filter(|v| !v.is_empty())
            .is_none()
        {
            assert_eq!(core.worktrees().resolve_worktree_root().await, valid_dir);
        }

        // Blank string normalizes to None (reverts to default).
        let cleared = core
            .settings_set(Settings {
                worktree_root: Some("   ".into()),
                ..saved
            })
            .await
            .unwrap();
        assert_eq!(cleared.worktree_root, None);
        assert_eq!(core.settings_get().await.unwrap().worktree_root, None);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn workspace_refresh_git_detects_later_git_init_and_preserves_is_git_when_ssh_offline() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let empty_repo_dir = dir.path().join("空目录 repo");
        std::fs::create_dir_all(&empty_repo_dir).unwrap();

        let git = Git::detect().await.ok();
        let store = Store::open_in(&data_dir).await.unwrap();
        let core = BraidCore::with_git(store.clone(), git.clone());

        // 1. Registering an empty folder starts with is_git == false.
        let added = core
            .workspace_add(empty_repo_dir.to_str().unwrap())
            .await
            .unwrap();
        assert!(!added.is_git);

        // Refreshing before git init keeps is_git == false.
        let still_not_git = core.workspace_refresh_git(&added.id).await.unwrap();
        assert!(!still_not_git.is_git);

        // 2. Initialize a real Git repo (or create .git fallback if git binary is absent).
        if let Some(local_git) = &git {
            let status = std::process::Command::new(local_git.executable())
                .arg("init")
                .current_dir(&empty_repo_dir)
                .status()
                .expect("run git init");
            assert!(status.success(), "git init must succeed");
        } else {
            std::fs::create_dir_all(empty_repo_dir.join(".git")).unwrap();
        }

        // Calling workspace_refresh_git flips is_git to true and persists it in SQLite.
        let refreshed = core.workspace_refresh_git(&added.id).await.unwrap();
        assert!(refreshed.is_git);
        let persisted = store.workspaces().get(&added.id).await.unwrap().unwrap();
        assert!(persisted.is_git);

        // 3. Scratch workspace is skipped cleanly.
        let scratch = core
            .workspace_refresh_git(crate::workspace::SCRATCH_WORKSPACE_ID)
            .await
            .unwrap();
        assert_eq!(scratch.id, crate::workspace::SCRATCH_WORKSPACE_ID);
        assert!(!scratch.is_git);

        // 4. require_git_workspace also persists is_git = true if a workspace row was stale.
        store
            .workspaces()
            .set_is_git(&added.id, false)
            .await
            .unwrap();
        assert!(
            !store
                .workspaces()
                .get(&added.id)
                .await
                .unwrap()
                .unwrap()
                .is_git
        );
        if git.is_some() {
            let _ = core.workspace_git_branches(&added.id).await.unwrap();
            assert!(
                store
                    .workspaces()
                    .get(&added.id)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_git
            );
        }

        // 5. Offline / disabled SSH host MUST NOT clobber an existing is_git == true workspace.
        let offline_host = braid_protocol::SshHostConfig {
            id: "offline-dev".into(),
            name: "Offline Dev".into(),
            host: "127.0.0.1".into(),
            port: Some(1),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec!["-o".into(), "ConnectTimeout=1".into()],
            default_remote_root: Some("/home/dev".into()),
            agy_command: None,
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
            claude_command: None,
        };
        store.ssh_hosts().save(&offline_host).await.unwrap();
        let remote_ws = Workspace {
            id: "ws-remote-git".into(),
            name: "Remote Git".into(),
            path: "/home/dev/project".into(),
            ssh_host_id: Some("offline-dev".into()),
            is_git: true,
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
        store.workspaces().insert(&remote_ws).await.unwrap();

        let after_offline = core.workspace_refresh_git(&remote_ws.id).await.unwrap();
        assert!(
            after_offline.is_git,
            "unreachable SSH host must not overwrite is_git=true with false"
        );
        assert!(
            store
                .workspaces()
                .get(&remote_ws.id)
                .await
                .unwrap()
                .unwrap()
                .is_git
        );

        // Disabled SSH host also preserves is_git == true without spawning SSH.
        let mut disabled_host = offline_host;
        disabled_host.enabled = false;
        store.ssh_hosts().save(&disabled_host).await.unwrap();
        let after_disabled = core.workspace_refresh_git(&remote_ws.id).await.unwrap();
        assert!(after_disabled.is_git);

        core.shutdown().await;
    }

    struct DynamicBuiltinProvider {
        id: &'static str,
        display_name: &'static str,
        installed: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl Provider for DynamicBuiltinProvider {
        fn id(&self) -> String {
            self.id.into()
        }

        fn display_name(&self) -> &str {
            self.display_name
        }

        async fn probe(&self) -> ProviderInfo {
            let installed = self.installed.load(Ordering::Relaxed);
            ProviderInfo {
                id: self.id(),
                display_name: self.display_name().into(),
                status: if installed {
                    ProviderStatus::Ready
                } else {
                    ProviderStatus::NotInstalled
                },
                version: installed.then(|| "1.0.0".into()),
                executable: installed.then(|| self.id.into()),
                capabilities: braid_protocol::ProviderCapabilities {
                    load_session: installed,
                    set_model: installed,
                    set_mode: false,
                    images: false,
                    slash_commands: false,
                    plan: false,
                    usage: false,
                },
                status_detail: (!installed).then(|| "未安装".into()),
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(vec![])
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(&self, _: SessionSpec, _: EventSink) -> Result<Box<dyn ProviderSession>> {
            unreachable!()
        }

        async fn resume(
            &self,
            _: SessionSpec,
            _: &str,
            _: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            unreachable!()
        }
    }

    #[tokio::test]
    async fn uninstalled_builtin_auto_disables_respects_manual_config_and_recovers_on_reprobe() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let kimi = Arc::new(DynamicBuiltinProvider {
            id: "kimi",
            display_name: "Kimi Code",
            installed: std::sync::atomic::AtomicBool::new(false),
        });
        let minimax = Arc::new(DynamicBuiltinProvider {
            id: "minimax",
            display_name: "MiniMax Code",
            installed: std::sync::atomic::AtomicBool::new(false),
        });
        let custom = Arc::new(DynamicBuiltinProvider {
            id: "acp:deepseek",
            display_name: "DeepSeek Harness",
            installed: std::sync::atomic::AtomicBool::new(false),
        });
        core.register_provider(kimi.clone());
        core.register_provider(minimax.clone());
        core.register_provider(custom.clone());

        // Pre-seed explicit user config `enabled: true` for minimax -> must NOT be auto-disabled.
        store
            .provider_configs()
            .set(
                "minimax",
                &serde_json::to_value(ProviderConfig {
                    enabled: true,
                    ..ProviderConfig::default()
                })
                .unwrap(),
            )
            .await
            .unwrap();

        let list = core.provider_list().await.unwrap();
        let kimi_info = list.iter().find(|p| p.id == "kimi").unwrap();
        let minimax_info = list.iter().find(|p| p.id == "minimax").unwrap();
        let custom_info = list.iter().find(|p| p.id == "acp:deepseek").unwrap();

        // 1. Uninstalled built-in with no explicit config auto-disables and persists `enabled: false`.
        assert_eq!(kimi_info.status, ProviderStatus::NotInstalled);
        assert_eq!(kimi_info.status_detail.as_deref(), Some("已停用"));
        assert!(!core.is_provider_enabled("kimi"));
        let persisted_kimi = store.provider_configs().get("kimi").await.unwrap().unwrap();
        assert_eq!(persisted_kimi["enabled"], serde_json::Value::Bool(false));
        assert_eq!(
            persisted_kimi[AUTO_DISABLED_UNINSTALLED_KEY],
            serde_json::Value::Bool(true)
        );

        // 2. Explicitly enabled built-in and custom ACP agents are NOT auto-disabled.
        assert!(core.is_provider_enabled("minimax"));
        assert_ne!(minimax_info.status_detail.as_deref(), Some("已停用"));
        assert!(core.is_provider_enabled("acp:deepseek"));
        assert_ne!(custom_info.status_detail.as_deref(), Some("已停用"));

        // 3. Re-probing auto-disabled kimi while still uninstalled keeps it disabled.
        let still_missing = core.provider_probe("kimi").await.unwrap();
        assert_eq!(still_missing.status_detail.as_deref(), Some("已停用"));
        assert!(!core.is_provider_enabled("kimi"));

        // 4. Once kimi is installed, explicit reprobe automatically re-enables it.
        kimi.installed.store(true, Ordering::Relaxed);
        let recovered = core.provider_probe("kimi").await.unwrap();
        assert_eq!(recovered.status, ProviderStatus::Ready);
        assert!(core.is_provider_enabled("kimi"));
        let updated_kimi = store.provider_configs().get("kimi").await.unwrap().unwrap();
        assert_eq!(updated_kimi["enabled"], serde_json::Value::Bool(true));
        assert!(updated_kimi.get(AUTO_DISABLED_UNINSTALLED_KEY).is_none());

        // 5. Manually disabled built-in stays disabled even when installed and re-probed.
        store
            .provider_configs()
            .set(
                "kimi",
                &serde_json::to_value(ProviderConfig {
                    enabled: false,
                    ..ProviderConfig::default()
                })
                .unwrap(),
            )
            .await
            .unwrap();
        core.set_provider_enabled("kimi", false);
        let manual_disabled = core.provider_probe("kimi").await.unwrap();
        assert_eq!(manual_disabled.status_detail.as_deref(), Some("已停用"));
        assert!(!core.is_provider_enabled("kimi"));

        core.shutdown().await;
    }

    #[tokio::test]
    async fn ssh_host_reconnect_rejects_missing_and_disabled_hosts_without_spawning() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::new(store.clone()).await;

        let missing = core.ssh_host_reconnect("missing-host").await.unwrap_err();
        assert_eq!(missing.code, BraidError::NOT_FOUND);

        store
            .ssh_hosts()
            .save(&braid_protocol::SshHostConfig {
                id: "disabled-host".into(),
                name: "Disabled".into(),
                host: "disabled.invalid".into(),
                port: None,
                user: None,
                identity_file: None,
                extra_ssh_args: vec![],
                default_remote_root: None,
                agy_command: None,
                codex_command: None,
                opencode_command: None,
                pi_command: None,
                enabled: false,
                claude_command: None,
            })
            .await
            .unwrap();
        let disabled = core.ssh_host_reconnect("disabled-host").await.unwrap();
        assert!(!disabled.reachable);
        assert!(disabled.error.unwrap().contains("停用"));
        core.shutdown().await;
    }
}
