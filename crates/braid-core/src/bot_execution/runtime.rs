//! Standalone wired runtime assembling real core services (`EventBus`, `TaskScheduler`,
//! `SessionLifecycle`, `WorktreeService`, `SessionManager`, `BotStepExecutor`) for isolated
//! integration tests and modular embedding without modifying `core.rs`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use braid_git::Git;
use braid_protocol::TaskId;
use braid_store::{BotClock, Store};
use parking_lot::{Mutex, RwLock};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinHandle;
use tracing::warn;

use crate::approval::ApprovalBroker;
use crate::bot_execution::executor::BotStepExecutor;
use crate::event_bus::{
    CoreEvent, DEFAULT_BROADCAST_CAPACITY, DEFAULT_DELTA_WINDOW, EventBus, SessionMap,
};
use crate::lifecycle::{LifecycleConfig, SessionLifecycle};
use crate::provider::Provider;
use crate::question::QuestionBroker;
use crate::registry::{DEFAULT_CACHE_TTL, ProviderRegistry};
use crate::scheduler::TaskScheduler;
use crate::session::SessionManager;
use crate::workspace::WorkspaceService;
use crate::worktree::WorktreeService;

/// Configuration options for [`BotExecutionRuntime`].
#[derive(Debug, Clone)]
pub struct BotExecutionRuntimeConfig {
    pub worktree_root: Option<PathBuf>,
    pub broadcast_capacity: usize,
    pub delta_window: Duration,
    pub lifecycle_config: LifecycleConfig,
    pub liveness_poll_interval: Duration,
}

impl Default for BotExecutionRuntimeConfig {
    fn default() -> Self {
        Self {
            worktree_root: None,
            broadcast_capacity: DEFAULT_BROADCAST_CAPACITY,
            delta_window: DEFAULT_DELTA_WINDOW,
            lifecycle_config: LifecycleConfig::default(),
            liveness_poll_interval: crate::bot_execution::types::DEFAULT_LIVENESS_POLL_INTERVAL,
        }
    }
}

/// Self-contained core runtime wiring real `SessionManager`, `EventBus`, `WorktreeService`,
/// `TaskScheduler`, `SessionLifecycle`, `ApprovalBroker`, `QuestionBroker`, and [`BotStepExecutor`].
pub struct BotExecutionRuntime {
    store: Store,
    registry: Arc<ProviderRegistry>,
    approvals: Arc<ApprovalBroker>,
    questions: Arc<QuestionBroker>,
    event_bus: Arc<EventBus>,
    sessions: Arc<SessionManager>,
    workspaces: Arc<WorkspaceService>,
    worktrees: Arc<WorktreeService>,
    lifecycle: Arc<SessionLifecycle>,
    scheduler: Arc<TaskScheduler>,
    executor: BotStepExecutor,
    bg_shutdown_tx: watch::Sender<bool>,
    bg_handles: Mutex<Vec<JoinHandle<()>>>,
}

impl Drop for BotExecutionRuntime {
    fn drop(&mut self) {
        let _ = self.bg_shutdown_tx.send(true);
        self.scheduler.shutdown();
    }
}

impl BotExecutionRuntime {
    /// Builds a wired runtime with real scheduler wakeup and optional auto-retry background loops.
    pub fn new(
        store: Store,
        git: Option<Git>,
        config: BotExecutionRuntimeConfig,
        clock: Option<Arc<dyn BotClock>>,
    ) -> Self {
        let capacity = config.broadcast_capacity.max(16);
        let (broadcast_tx, _) = broadcast::channel(capacity);
        let live_sessions: SessionMap = Arc::new(RwLock::new(HashMap::new()));
        let registry = Arc::new(ProviderRegistry::with_cache_ttl(
            broadcast_tx.clone(),
            DEFAULT_CACHE_TTL,
        ));
        let approvals = Arc::new(ApprovalBroker::new());
        let questions = Arc::new(QuestionBroker::new());
        let lifecycle = Arc::new(SessionLifecycle::new(config.lifecycle_config));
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
            config.delta_window,
        ));
        let worktrees = Arc::new(WorktreeService::new(
            store.clone(),
            git.clone(),
            Arc::clone(&event_bus),
            Arc::clone(&approvals),
            Arc::clone(&live_sessions),
            config.worktree_root,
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
        let workspaces = Arc::new(WorkspaceService::new(store.clone(), git));
        let (bg_shutdown_tx, bg_shutdown_rx) = watch::channel(false);

        let mut bg_handles = Vec::with_capacity(2);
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

        let mut executor = BotStepExecutor::new(Arc::clone(&sessions))
            .with_liveness_poll_interval(config.liveness_poll_interval);
        if let Some(clock) = clock {
            executor = executor.with_clock(clock);
        }

        Self {
            store,
            registry,
            approvals,
            questions,
            event_bus,
            sessions,
            workspaces,
            worktrees,
            lifecycle,
            scheduler,
            executor,
            bg_shutdown_tx,
            bg_handles: Mutex::new(bg_handles),
        }
    }

    pub fn register_provider(&self, provider: Arc<dyn Provider>) {
        self.registry.register(provider);
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    pub fn registry(&self) -> &Arc<ProviderRegistry> {
        &self.registry
    }

    pub fn approvals(&self) -> &Arc<ApprovalBroker> {
        &self.approvals
    }

    pub fn questions(&self) -> &Arc<QuestionBroker> {
        &self.questions
    }

    pub fn event_bus(&self) -> &Arc<EventBus> {
        &self.event_bus
    }

    pub fn sessions(&self) -> &Arc<SessionManager> {
        &self.sessions
    }

    pub fn workspaces(&self) -> &Arc<WorkspaceService> {
        &self.workspaces
    }

    pub fn worktrees(&self) -> &Arc<WorktreeService> {
        &self.worktrees
    }

    pub fn lifecycle(&self) -> &Arc<SessionLifecycle> {
        &self.lifecycle
    }

    pub fn scheduler(&self) -> &Arc<TaskScheduler> {
        &self.scheduler
    }

    pub fn executor(&self) -> &BotStepExecutor {
        &self.executor
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.event_bus.subscribe()
    }

    /// Gracefully stops background loops, live sessions, and the event bus.
    pub async fn shutdown(&self) {
        let _ = self.bg_shutdown_tx.send(true);
        self.scheduler.shutdown();
        let handles: Vec<JoinHandle<()>> = self.bg_handles.lock().drain(..).collect();
        for handle in handles {
            let _ = handle.await;
        }
        self.sessions.shutdown_all().await;
        self.event_bus.shutdown().await;
    }
}
