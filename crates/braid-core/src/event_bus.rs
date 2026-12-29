//! Central event bus: delta coalescing, store-first persistence, state machine, and broadcast.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use braid_git::Git;
use braid_protocol::{
    DiffStats, ItemId, NoticeLevel, Notification, PendingApproval, PendingQuestion, ProviderInfo,
    QuestionItem, QuestionReplyMode, ScheduledTask, StopReason, Task, TaskEvent, TaskEventEnvelope,
    TaskId, TaskPatch, TaskStatus, TokenUsage, TurnId,
};
use braid_store::{EventInput, Store, TaskRuntimePatch};
use parking_lot::{Mutex, RwLock};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::{debug, warn};

use crate::approval::ApprovalBroker;
use crate::error::{BraidError, Result};
use crate::lifecycle::{CrashDecision, SessionLifecycle};
use crate::provider::{EventSink, ProviderSession, SinkMessage};
use crate::question::{QuestionBroker, is_recoverable_pending_question_rejection};
use crate::registry::ProviderRegistry;
use crate::scheduler::TaskScheduler;
use crate::support::{extract_fallback_title, map_store_error, now_ms};
use crate::workspace::is_scratch_workspace_id;

/// Default broadcast channel capacity for [`CoreEvent`] subscribers.
pub const DEFAULT_BROADCAST_CAPACITY: usize = 4096;
/// Default delta coalescing window (40ms).
pub const DEFAULT_DELTA_WINDOW: Duration = Duration::from_millis(40);
/// Maximum time `handle_turn_completed` waits synchronously for local Git end-tree snapshot + diff
/// before immediately transitioning the task to `Idle` and letting the diff finish in background.
const TURN_DIFF_LOCAL_FAST_WAIT: Duration = Duration::from_millis(1500);
/// Maximum synchronous wait for SSH remote Git end-tree snapshot + diff before transitioning to `Idle`.
const TURN_DIFF_REMOTE_FAST_WAIT: Duration = Duration::from_millis(300);
/// Effective context window ceiling for Antigravity (`agy` and `ssh:*:agy`) sessions.
pub const AGY_EFFECTIVE_CONTEXT_WINDOW: u64 = 512_000;

fn is_agy_provider(provider: &str) -> bool {
    provider == "agy" || provider.ends_with(":agy")
}

/// High-level events pushed from [`crate::BraidCore`] to UI / IPC subscribers.
#[derive(Debug, Clone, PartialEq)]
pub enum CoreEvent {
    /// A persisted task event with store-assigned sequence number and timestamp.
    TaskEvent(TaskEventEnvelope),
    /// Task metadata or lifecycle state changed.
    TaskUpdated(Task),
    /// Provider probe information or status changed.
    ProviderUpdated(ProviderInfo),
    /// User-facing notification toast payload.
    Notification(Notification),
    /// A scheduled task was created, updated, or completed a run.
    ScheduleUpdated(ScheduledTask),
    /// A scheduled task was deleted.
    ScheduleDeleted(String),
}

/// Per-task ephemeral metadata tracked across turns for title fallback, context calibration, and crash handling.
#[derive(Debug, Default)]
pub(crate) struct TaskTrackingMeta {
    pub has_explicit_title: bool,
    pub has_suggested_title: bool,
    pub has_fallback_title: bool,
    pub first_prompt_fallback: Option<String>,
    pub active_turn_id: Option<TurnId>,
    persisted_start: Option<TurnId>,
    recoverable_turn_rejection: Option<TurnId>,
    ssh_disconnect_turn: Option<TurnId>,
    pub provider: Option<String>,
}

/// Shared session map held by both `SessionManager` and `EventBus`.
pub(crate) type SessionMap = Arc<RwLock<HashMap<TaskId, Arc<dyn ProviderSession>>>>;
/// Shared per-task metadata map.
pub(crate) type TaskMetaMap = Arc<Mutex<HashMap<TaskId, TaskTrackingMeta>>>;
type PendingSnapshotMap = Arc<Mutex<HashMap<TaskId, Vec<(u64, watch::Receiver<bool>)>>>>;

static NEXT_SNAPSHOT_ID: AtomicU64 = AtomicU64::new(1);

/// RAII guard tracking an in-flight background Git snapshot (`baseline_tree` or `end_tree`)
/// for a task so destructive operations like `edit_and_resend(revert_files = true)` can wait
/// for snapshot persistence without blocking normal turn completion.
pub(crate) struct PendingSnapshotGuard {
    map: PendingSnapshotMap,
    task_id: TaskId,
    id: u64,
    done_tx: watch::Sender<bool>,
}

impl Drop for PendingSnapshotGuard {
    fn drop(&mut self) {
        let _ = self.done_tx.send(true);
        let mut map = self.map.lock();
        if let Some(entries) = map.get_mut(&self.task_id) {
            entries.retain(|(entry_id, _)| *entry_id != self.id);
            if entries.is_empty() {
                map.remove(&self.task_id);
            }
        }
    }
}

fn register_pending_snapshot(map: &PendingSnapshotMap, task_id: &str) -> PendingSnapshotGuard {
    let id = NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::Relaxed);
    let (done_tx, done_rx) = watch::channel(false);
    map.lock()
        .entry(task_id.to_owned())
        .or_default()
        .push((id, done_rx));
    PendingSnapshotGuard {
        map: Arc::clone(map),
        task_id: task_id.to_owned(),
        id,
        done_tx,
    }
}

enum BusCommand {
    PublishImmediate {
        task_id: TaskId,
        turn_id: Option<TurnId>,
        event: TaskEvent,
        reply: oneshot::Sender<Result<TaskEventEnvelope>>,
    },
    DiscardPending {
        task_id: TaskId,
        reply: oneshot::Sender<()>,
    },
    FlushAll {
        reply: oneshot::Sender<()>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingDeltaKind {
    Message,
    Reasoning,
}

struct PendingDelta {
    turn_id: Option<TurnId>,
    item_id: ItemId,
    kind: PendingDeltaKind,
    text: String,
    ts: i64,
    deadline: Instant,
}

impl PendingDelta {
    fn into_event_input(self) -> EventInput {
        let event = match self.kind {
            PendingDeltaKind::Message => TaskEvent::MessageDelta {
                item_id: self.item_id,
                text: self.text,
            },
            PendingDeltaKind::Reasoning => TaskEvent::ReasoningDelta {
                item_id: self.item_id,
                text: self.text,
            },
        };
        (self.turn_id, event, self.ts)
    }
}

/// Coordinates all incoming provider [`SinkMessage`]s, coalesces high-frequency deltas,
/// persists events to [`Store`] before broadcasting [`CoreEvent`]s, and drives the task state machine.
pub struct EventBus {
    sink_tx: mpsc::UnboundedSender<SinkMessage>,
    cmd_tx: mpsc::UnboundedSender<BusCommand>,
    broadcast_tx: broadcast::Sender<CoreEvent>,
    task_meta: TaskMetaMap,
    pending_snapshots: PendingSnapshotMap,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl EventBus {
    /// Spawns a new `EventBus` with a configurable delta coalescing window.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn_with_window(
        store: Store,
        git: Option<Git>,
        registry: Arc<ProviderRegistry>,
        approvals: Arc<ApprovalBroker>,
        questions: Arc<QuestionBroker>,
        sessions: SessionMap,
        lifecycle: Arc<SessionLifecycle>,
        scheduler: Arc<TaskScheduler>,
        auto_retry_tx: Option<mpsc::UnboundedSender<TaskId>>,
        broadcast_tx: broadcast::Sender<CoreEvent>,
        delta_window: Duration,
    ) -> Self {
        let (sink_tx, sink_rx) = mpsc::unbounded_channel();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let task_meta: TaskMetaMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_snapshots: PendingSnapshotMap = Arc::new(Mutex::new(HashMap::new()));

        let worker_ctx = WorkerContext {
            store,
            git,
            registry,
            approvals,
            questions,
            sessions,
            lifecycle,
            scheduler,
            auto_retry_tx,
            broadcast_tx: broadcast_tx.clone(),
            task_meta: Arc::clone(&task_meta),
            pending_snapshots: Arc::clone(&pending_snapshots),
            delta_window,
            pending_deltas: HashMap::new(),
        };

        let handle = tokio::spawn(worker_ctx.run(sink_rx, cmd_rx));

        Self {
            sink_tx,
            cmd_tx,
            broadcast_tx,
            task_meta,
            pending_snapshots,
            worker: Mutex::new(Some(handle)),
        }
    }

    /// Creates an [`EventSink`] bound to a specific task ID.
    pub fn create_sink(&self, task_id: TaskId) -> EventSink {
        EventSink::new(task_id, self.sink_tx.clone())
    }

    /// Subscribes to the [`CoreEvent`] broadcast stream.
    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.broadcast_tx.subscribe()
    }

    /// Broadcasts a [`CoreEvent::TaskUpdated`] directly (used for synchronous metadata updates).
    pub(crate) fn broadcast_task_updated(&self, task: Task) {
        let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
    }

    /// Broadcasts a [`CoreEvent::Notification`] directly (for worktree/lifecycle user feedback).
    pub(crate) fn broadcast_notification(&self, notification: Notification) {
        let _ = self
            .broadcast_tx
            .send(CoreEvent::Notification(notification));
    }

    /// Broadcasts a [`CoreEvent::ScheduleUpdated`] event when a scheduled task changes.
    pub(crate) fn broadcast_schedule_updated(&self, schedule: ScheduledTask) {
        let _ = self.broadcast_tx.send(CoreEvent::ScheduleUpdated(schedule));
    }

    /// Broadcasts a [`CoreEvent::ScheduleDeleted`] event when a scheduled task is removed.
    pub(crate) fn broadcast_schedule_deleted(&self, schedule_id: String) {
        let _ = self
            .broadcast_tx
            .send(CoreEvent::ScheduleDeleted(schedule_id));
    }

    /// Records initial title and provider metadata when a task is created.
    pub(crate) fn init_task_meta(
        &self,
        task_id: &str,
        has_explicit_title: bool,
        has_fallback_title: bool,
        provider: Option<String>,
    ) {
        let mut map = self.task_meta.lock();
        map.insert(
            task_id.to_owned(),
            TaskTrackingMeta {
                has_explicit_title,
                has_fallback_title,
                provider,
                ..Default::default()
            },
        );
    }

    /// Marks that the user explicitly updated the task's title.
    pub(crate) fn mark_explicit_title(&self, task_id: &str) {
        let mut map = self.task_meta.lock();
        map.entry(task_id.to_owned())
            .or_default()
            .has_explicit_title = true;
    }

    /// Returns whether the first user prompt on an untitled task may immediately populate a fallback title.
    pub(crate) fn should_apply_prompt_fallback(
        &self,
        task_id: &str,
        is_default_title: bool,
    ) -> bool {
        if !is_default_title {
            return false;
        }
        let map = self.task_meta.lock();
        match map.get(task_id) {
            Some(entry) => {
                !entry.has_explicit_title && !entry.has_suggested_title && !entry.has_fallback_title
            }
            None => true,
        }
    }

    /// Marks that a fallback title from the first prompt has already been applied without locking out AI upgrades.
    pub(crate) fn mark_fallback_title(&self, task_id: &str) {
        let mut map = self.task_meta.lock();
        let entry = map.entry(task_id.to_owned()).or_default();
        entry.has_fallback_title = true;
        entry.first_prompt_fallback = None;
    }

    /// Records the active turn and captures the first prompt's fallback title candidate.
    pub(crate) fn note_turn_started(
        &self,
        task_id: &str,
        turn_id: TurnId,
        turn_idx: u32,
        fallback_title: Option<String>,
    ) {
        let mut map = self.task_meta.lock();
        let entry = map.entry(task_id.to_owned()).or_default();
        entry.active_turn_id = Some(turn_id);
        if turn_idx == 0 {
            if !entry.has_explicit_title
                && !entry.has_suggested_title
                && !entry.has_fallback_title
                && entry.first_prompt_fallback.is_none()
            {
                entry.first_prompt_fallback = fallback_title;
            }
        } else {
            entry.first_prompt_fallback = None;
        }
    }

    /// Clears the active turn marker for a task.
    pub(crate) fn clear_active_turn(&self, task_id: &str) {
        if let Some(entry) = self.task_meta.lock().get_mut(task_id) {
            entry.active_turn_id = None;
        }
    }

    /// Returns the currently tracked active turn ID for `task_id`, if any.
    pub(crate) fn active_turn_id(&self, task_id: &str) -> Option<TurnId> {
        self.task_meta
            .lock()
            .get(task_id)
            .and_then(|entry| entry.active_turn_id.clone())
    }

    /// Publishes a user prompt saved before provider startup and suppresses the provider's echo.
    pub(crate) fn broadcast_prepared_turn(&self, envelope: TaskEventEnvelope, turn_id: TurnId) {
        self.task_meta
            .lock()
            .entry(envelope.task_id.clone())
            .or_default()
            .persisted_start = Some(turn_id);
        let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(envelope));
    }

    /// Clears the prepared-turn marker once its provider echo is no longer expected.
    pub(crate) fn clear_prepared_turn(&self, task_id: &str, turn_id: &str) {
        if let Some(entry) = self.task_meta.lock().get_mut(task_id)
            && entry.persisted_start.as_deref() == Some(turn_id)
        {
            entry.persisted_start = None;
        }
    }

    /// Removes all tracked metadata for a deleted task.
    pub(crate) fn remove_task_meta(&self, task_id: &str) {
        self.task_meta.lock().remove(task_id);
    }

    /// Flushes any pending deltas for `task_id`, persists `event`, applies state-machine
    /// transitions, broadcasts the resulting [`CoreEvent`]s, and returns the persisted envelope.
    pub(crate) async fn publish_immediate(
        &self,
        task_id: TaskId,
        turn_id: Option<TurnId>,
        event: TaskEvent,
    ) -> Result<TaskEventEnvelope> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(BusCommand::PublishImmediate {
                task_id,
                turn_id,
                event,
                reply: tx,
            })
            .map_err(|_| BraidError::new(BraidError::INTERNAL, "EventBus worker has stopped"))?;
        rx.await
            .map_err(|_| BraidError::new(BraidError::INTERNAL, "EventBus worker dropped reply"))?
    }

    /// Drops buffered deltas for a task about to be deleted so stale flushes do not race delete.
    pub(crate) async fn discard_pending(&self, task_id: TaskId) {
        let (tx, rx) = oneshot::channel();
        if self
            .cmd_tx
            .send(BusCommand::DiscardPending { task_id, reply: tx })
            .is_ok()
        {
            let _ = rx.await;
        }
    }

    /// Applies queued provider events and flushes buffered deltas before returning.
    pub async fn flush(&self) {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(BusCommand::FlushAll { reply: tx }).is_ok() {
            let _ = rx.await;
        }
    }

    /// Registers an in-flight background Git snapshot for `task_id`.
    pub(crate) fn track_pending_snapshot(&self, task_id: &str) -> PendingSnapshotGuard {
        register_pending_snapshot(&self.pending_snapshots, task_id)
    }

    /// Waits for all in-flight background Git snapshots for `task_id` to finish persisting.
    pub(crate) async fn wait_pending_snapshots(&self, task_id: &str) {
        loop {
            let receivers: Vec<watch::Receiver<bool>> = {
                let map = self.pending_snapshots.lock();
                match map.get(task_id) {
                    Some(entries) if !entries.is_empty() => {
                        entries.iter().map(|(_, rx)| rx.clone()).collect()
                    }
                    _ => return,
                }
            };
            for mut rx in receivers {
                let _ = rx.wait_for(|done| *done).await;
            }
        }
    }

    /// Gracefully flushes remaining events and stops the background worker task.
    pub async fn shutdown(&self) {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(BusCommand::Shutdown { reply: tx }).is_ok() {
            let _ = rx.await;
        }
        let handle = self.worker.lock().take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }
}

struct WorkerContext {
    store: Store,
    git: Option<Git>,
    registry: Arc<ProviderRegistry>,
    approvals: Arc<ApprovalBroker>,
    questions: Arc<QuestionBroker>,
    sessions: SessionMap,
    lifecycle: Arc<SessionLifecycle>,
    scheduler: Arc<TaskScheduler>,
    auto_retry_tx: Option<mpsc::UnboundedSender<TaskId>>,
    broadcast_tx: broadcast::Sender<CoreEvent>,
    task_meta: TaskMetaMap,
    pending_snapshots: PendingSnapshotMap,
    delta_window: Duration,
    pending_deltas: HashMap<TaskId, PendingDelta>,
}

impl WorkerContext {
    async fn run(
        mut self,
        mut sink_rx: mpsc::UnboundedReceiver<SinkMessage>,
        mut cmd_rx: mpsc::UnboundedReceiver<BusCommand>,
    ) {
        let mut sink_open = true;
        let mut cmd_open = true;

        while sink_open || cmd_open {
            let next_deadline = self.earliest_deadline();

            tokio::select! {
                cmd = cmd_rx.recv(), if cmd_open => {
                    match cmd {
                        Some(BusCommand::PublishImmediate { task_id, turn_id, event, reply }) => {
                            let res = self.process_event(task_id, turn_id, event).await;
                            let _ = reply.send(res);
                        }
                        Some(BusCommand::DiscardPending { task_id, reply }) => {
                            self.pending_deltas.remove(&task_id);
                            let _ = reply.send(());
                        }
                        Some(BusCommand::FlushAll { reply }) => {
                            // Drain the events already queued without waiting for ongoing streams.
                            for _ in 0..sink_rx.len() {
                                if let Ok(msg) = sink_rx.try_recv() {
                                    self.handle_sink_message(msg).await;
                                }
                            }
                            self.flush_all_deltas().await;
                            let _ = reply.send(());
                        }
                        Some(BusCommand::Shutdown { reply }) => {
                            while let Ok(msg) = sink_rx.try_recv() {
                                self.handle_sink_message(msg).await;
                            }
                            self.flush_all_deltas().await;
                            let _ = reply.send(());
                            return;
                        }
                        None => {
                            cmd_open = false;
                        }
                    }
                }
                msg = sink_rx.recv(), if sink_open => {
                    match msg {
                        Some(msg) => {
                            self.handle_sink_message(msg).await;
                        }
                        None => {
                            sink_open = false;
                        }
                    }
                }
                () = async {
                    if let Some(deadline) = next_deadline {
                        tokio::time::sleep_until(deadline).await;
                    }
                }, if next_deadline.is_some() => {
                    self.flush_expired_deltas().await;
                }
            }
        }

        self.flush_all_deltas().await;
    }

    fn earliest_deadline(&self) -> Option<Instant> {
        self.pending_deltas.values().map(|d| d.deadline).min()
    }

    async fn handle_sink_message(&mut self, msg: SinkMessage) {
        let SinkMessage {
            task_id,
            turn_id,
            event,
        } = msg;

        match event {
            TaskEvent::TurnStarted { ref turn_id, .. }
                if self
                    .task_meta
                    .lock()
                    .get(&task_id)
                    .and_then(|meta| meta.persisted_start.as_ref())
                    == Some(turn_id) => {}
            TaskEvent::MessageDelta { item_id, text } => {
                self.lifecycle.touch_activity(&task_id);
                self.buffer_delta(task_id, turn_id, item_id, PendingDeltaKind::Message, text)
                    .await;
            }
            TaskEvent::ReasoningDelta { item_id, text } => {
                self.lifecycle.touch_activity(&task_id);
                self.buffer_delta(task_id, turn_id, item_id, PendingDeltaKind::Reasoning, text)
                    .await;
            }
            other => {
                if let Err(err) = self.process_event(task_id.clone(), turn_id, other).await {
                    debug!(task_id = %task_id, error = %err, "Failed to persist task event");
                }
            }
        }
    }

    async fn buffer_delta(
        &mut self,
        task_id: TaskId,
        turn_id: Option<TurnId>,
        item_id: ItemId,
        kind: PendingDeltaKind,
        text: String,
    ) {
        let now = Instant::now();
        let should_flush_existing = match self.pending_deltas.get(&task_id) {
            Some(existing) => {
                existing.kind != kind
                    || existing.item_id != item_id
                    || existing.turn_id != turn_id
                    || now >= existing.deadline
            }
            None => false,
        };

        if should_flush_existing {
            self.flush_task_delta(&task_id).await;
        }

        if let Some(existing) = self.pending_deltas.get_mut(&task_id) {
            existing.text.push_str(&text);
            return;
        }

        let deadline = Instant::now() + self.delta_window;
        self.pending_deltas.insert(
            task_id,
            PendingDelta {
                turn_id,
                item_id,
                kind,
                text,
                ts: now_ms(),
                deadline,
            },
        );
    }

    async fn flush_expired_deltas(&mut self) {
        let now = Instant::now();
        let expired: Vec<TaskId> = self
            .pending_deltas
            .iter()
            .filter(|(_, delta)| delta.deadline <= now)
            .map(|(task_id, _)| task_id.clone())
            .collect();
        for task_id in expired {
            self.flush_task_delta(&task_id).await;
        }
    }

    async fn flush_all_deltas(&mut self) {
        let keys: Vec<TaskId> = self.pending_deltas.keys().cloned().collect();
        for task_id in keys {
            self.flush_task_delta(&task_id).await;
        }
    }

    async fn flush_task_delta(&mut self, task_id: &str) {
        let Some(delta) = self.pending_deltas.remove(task_id) else {
            return;
        };
        let input = delta.into_event_input();
        match self.store.events().append(task_id, vec![input]).await {
            Ok(envelopes) => {
                for env in envelopes {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env));
                }
            }
            Err(err) => {
                debug!(task_id = %task_id, error = %err, "Failed to flush coalesced delta");
            }
        }
    }

    /// Flushes any pending delta for `task_id`, appends `event` to the store, updates
    /// state machine / side effects before broadcasting `CoreEvent::TaskEvent` so readers
    /// observing the event see consistent DB state, and then broadcasts all resulting events.
    async fn process_event(
        &mut self,
        task_id: TaskId,
        turn_id: Option<TurnId>,
        mut event: TaskEvent,
    ) -> Result<TaskEventEnvelope> {
        let mut crash_decision: Option<CrashDecision> = None;
        let ssh_disconnect = if let TaskEvent::Error { ref message, .. } = event {
            self.task_provider(&task_id)
                .await
                .as_deref()
                .is_some_and(|provider| crate::ssh::is_ssh_disconnect_error(provider, message))
        } else {
            false
        };
        if ssh_disconnect {
            // A remote SSH agent dying from a network drop / sleep/wake is a recoverable
            // transport interruption, not a permanent task failure. Persist a clear notice
            // and let the next prompt resume from the retained provider session ID.
            event = TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message: crate::ssh::SSH_DISCONNECT_NOTICE.to_owned(),
            };
        } else if let TaskEvent::Error {
            ref message,
            ref mut recoverable,
            ..
        } = event
        {
            if is_recoverable_pending_question_rejection(message) {
                *recoverable = true;
                let effective_turn = turn_id.clone().or_else(|| {
                    self.task_meta
                        .lock()
                        .get(&task_id)
                        .and_then(|entry| entry.active_turn_id.clone())
                });
                if let Some(tid) = effective_turn {
                    self.task_meta
                        .lock()
                        .entry(task_id.clone())
                        .or_default()
                        .recoverable_turn_rejection = Some(tid);
                }
            } else {
                let active_turn_present = self
                    .task_meta
                    .lock()
                    .get(&task_id)
                    .is_some_and(|entry| entry.active_turn_id.is_some());
                let is_idle_exit = !active_turn_present
                    && matches!(
                        self.store.tasks().get(&task_id).await.ok().flatten(),
                        Some(ref t) if matches!(t.status, TaskStatus::Idle | TaskStatus::Disconnected)
                    );
                if !is_idle_exit {
                    let effective_turn = turn_id.clone().or_else(|| {
                        self.task_meta
                            .lock()
                            .get(&task_id)
                            .and_then(|entry| entry.active_turn_id.clone())
                    });
                    let decision = self
                        .lifecycle
                        .record_crash(&task_id, effective_turn.as_deref());
                    if decision.breaker_tripped {
                        *recoverable = false;
                    }
                    crash_decision = Some(decision);
                }
            }
        } else if !matches!(event, TaskEvent::Notice { .. }) {
            self.lifecycle.touch_activity(&task_id);
        }

        if let TaskEvent::ContextUpdated {
            ref mut context_window,
            ..
        } = event
            && *context_window > AGY_EFFECTIVE_CONTEXT_WINDOW
        {
            let provider = self.task_provider(&task_id).await;
            if provider.as_deref().is_some_and(is_agy_provider) {
                *context_window = AGY_EFFECTIVE_CONTEXT_WINDOW;
            }
        }

        let ts = now_ms();
        let mut batch: Vec<EventInput> = Vec::with_capacity(2);
        let has_flushed_delta = if let Some(delta) = self.pending_deltas.remove(&task_id) {
            batch.push(delta.into_event_input());
            true
        } else {
            false
        };
        batch.push((turn_id, event, ts));

        let mut envelopes = self
            .store
            .events()
            .append(&task_id, batch)
            .await
            .map_err(map_store_error)?;

        let primary_env = envelopes.pop().ok_or_else(|| {
            BraidError::new(BraidError::INTERNAL, "Store returned empty event batch")
        })?;

        if has_flushed_delta {
            for delta_env in envelopes {
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(delta_env));
            }
        }

        // Apply state transitions and side effects before broadcasting `primary_env`
        // so subscribers reacting to the event immediately observe up-to-date task/approval state.
        self.apply_side_effects(&primary_env, crash_decision).await;
        Ok(primary_env)
    }

    async fn apply_side_effects(
        &mut self,
        env: &TaskEventEnvelope,
        crash_decision: Option<CrashDecision>,
    ) {
        let task_id = &env.task_id;

        match &env.event {
            TaskEvent::SessionStarted {
                provider_session_id,
                current_model,
                current_mode,
                ..
            } => {
                let patch = TaskRuntimePatch {
                    provider_session_id: Some(Some(provider_session_id.clone())),
                    model: current_model.clone().map(Some),
                    mode: current_mode.clone().map(Some),
                    ..Default::default()
                };
                let updated = self.store.tasks().update_runtime(task_id, patch).await.ok();
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
            }

            TaskEvent::TurnStarted { turn_id, content } => {
                {
                    let mut meta = self.task_meta.lock();
                    let entry = meta.entry(task_id.clone()).or_default();
                    entry.active_turn_id = Some(turn_id.clone());
                    if !entry.has_explicit_title
                        && !entry.has_suggested_title
                        && !entry.has_fallback_title
                        && entry.first_prompt_fallback.is_none()
                    {
                        entry.first_prompt_fallback = extract_fallback_title(content);
                    }
                }

                let updated = match self.store.tasks().get(task_id).await {
                    Ok(Some(task))
                        if matches!(
                            task.status,
                            TaskStatus::Starting | TaskStatus::Idle | TaskStatus::Cancelled
                        ) =>
                    {
                        self.store
                            .tasks()
                            .update_runtime(
                                task_id,
                                TaskRuntimePatch {
                                    status: Some(TaskStatus::Running),
                                    unread: Some(false),
                                    ..Default::default()
                                },
                            )
                            .await
                            .ok()
                    }
                    _ => None,
                };

                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
            }

            TaskEvent::ToolCallStarted { item_id, kind, .. } => {
                self.approvals
                    .record_tool_kind(task_id, item_id, kind.clone());
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            }

            TaskEvent::PermissionRequested {
                request_id,
                item_id,
                title,
                detail,
                options,
            } => {
                self.handle_permission_requested(
                    env,
                    request_id,
                    item_id.as_deref(),
                    title,
                    detail.as_deref(),
                    options,
                )
                .await;
            }

            TaskEvent::QuestionRequested {
                request_id,
                item_id,
                title,
                mode,
                questions,
            } => {
                self.handle_question_requested(
                    env,
                    request_id,
                    item_id.as_deref(),
                    title.as_deref(),
                    *mode,
                    questions,
                )
                .await;
            }

            TaskEvent::QuestionResolved { request_id, .. } => {
                let _ = self.questions.remove_pending(task_id, request_id);
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            }

            TaskEvent::TitleSuggested { title } => {
                let trimmed = title.trim();
                let allow_update = if trimmed.is_empty() {
                    false
                } else {
                    let mut meta = self.task_meta.lock();
                    let entry = meta.entry(task_id.clone()).or_default();
                    if entry.has_explicit_title {
                        false
                    } else {
                        entry.has_suggested_title = true;
                        entry.first_prompt_fallback = None;
                        true
                    }
                };
                let updated = if allow_update {
                    self.store
                        .tasks()
                        .update(
                            task_id,
                            TaskPatch {
                                title: Some(trimmed.to_owned()),
                                pinned: None,
                                archived: None,
                                unread: None,
                                approval_policy: None,
                            },
                        )
                        .await
                        .ok()
                } else {
                    None
                };

                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
            }

            TaskEvent::ModelChanged { model } => {
                let updated = match self.store.tasks().get(task_id).await {
                    Ok(Some(task)) if task.model.as_deref() != Some(model.as_str()) => self
                        .store
                        .tasks()
                        .update_runtime(
                            task_id,
                            TaskRuntimePatch {
                                model: Some(Some(model.clone())),
                                ..Default::default()
                            },
                        )
                        .await
                        .ok(),
                    _ => None,
                };
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
            }

            TaskEvent::ModeChanged { mode } => {
                let updated = match self.store.tasks().get(task_id).await {
                    Ok(Some(task)) if task.mode.as_deref() != Some(mode.as_str()) => self
                        .store
                        .tasks()
                        .update_runtime(
                            task_id,
                            TaskRuntimePatch {
                                mode: Some(Some(mode.clone())),
                                ..Default::default()
                            },
                        )
                        .await
                        .ok(),
                    _ => None,
                };
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
            }

            TaskEvent::CommandsAvailable { commands } => {
                if !commands.is_empty()
                    && let Ok(Some(task)) = self.store.tasks().get(task_id).await
                {
                    if is_scratch_workspace_id(&task.workspace_id) {
                        self.registry
                            .update_commands_cache(&task.provider, None, commands.clone());
                    } else {
                        self.registry.update_commands_cache(
                            &task.provider,
                            Some(Path::new(&task.cwd)),
                            commands.clone(),
                        );
                        if let Ok(Some(ws)) = self.store.workspaces().get(&task.workspace_id).await
                            && ws.path != task.cwd
                        {
                            self.registry.update_commands_cache(
                                &task.provider,
                                Some(Path::new(&ws.path)),
                                commands.clone(),
                            );
                        }
                    }
                }
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            }

            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason,
                usage,
                ..
            } => {
                let (updated, turn_crash) = self
                    .handle_turn_completed(task_id, turn_id, stop_reason, usage.clone(), env.ts)
                    .await;
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
                // Release the concurrency slot only after DB status & end_tree snapshot are committed
                // so newly woken queued tasks see the predecessor already Idle/Cancelled/Failed.
                self.scheduler.release(task_id);
                if let Some(decision) = turn_crash {
                    self.handle_crash_post_actions(task_id, decision).await;
                }
            }

            TaskEvent::Error { message, .. } => {
                if is_recoverable_pending_question_rejection(message) {
                    let updated = self
                        .handle_recoverable_question_rejection(task_id, env.ts)
                        .await;
                    let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                    if let Some(task) = updated {
                        let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                    }
                    self.scheduler.release(task_id);
                    let _ = self
                        .broadcast_tx
                        .send(CoreEvent::Notification(Notification {
                            kind: "warning".into(),
                            task_id: task_id.clone(),
                            message: "当前有待回答问卷，请移除图片附件后以纯文本回复。".into(),
                        }));
                    return;
                }
                let (updated, became_failed) =
                    self.handle_error(task_id, env.ts, crash_decision).await;
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
                self.scheduler.release(task_id);
                if became_failed {
                    let _ = self
                        .broadcast_tx
                        .send(CoreEvent::Notification(Notification {
                            kind: "error".into(),
                            task_id: task_id.clone(),
                            message: message.clone(),
                        }));
                    if let Some(decision) = crash_decision {
                        self.handle_crash_post_actions(task_id, decision).await;
                    }
                }
            }

            TaskEvent::Notice { message, .. } if message == crate::ssh::SSH_DISCONNECT_NOTICE => {
                let updated = self
                    .handle_ssh_disconnected(task_id, env.turn_id.as_deref(), env.ts)
                    .await;
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
                if let Some(task) = updated {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(task));
                }
                self.scheduler.release(task_id);
            }

            _ => {
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            }
        }
    }

    /// Releases the dead remote session handle and gracefully returns the task to `Idle`
    /// while retaining its persisted `provider_session_id` and full history.
    async fn handle_ssh_disconnected(
        &self,
        task_id: &str,
        envelope_turn_id: Option<&str>,
        ts: i64,
    ) -> Option<Task> {
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        let active_turn = {
            let mut meta = self.task_meta.lock();
            let entry = meta.entry(task_id.to_owned()).or_default();
            let active = entry.active_turn_id.take();
            let guarded = active
                .clone()
                .or_else(|| envelope_turn_id.map(str::to_owned));
            if guarded.is_some() {
                entry.ssh_disconnect_turn = guarded;
            }
            active
        };
        if let Some(turn_id) = active_turn {
            let _ = self
                .store
                .turns()
                .finish(&turn_id, ts, StopReason::Error, None)
                .await;
        }
        let removed_session = { self.sessions.write().remove(task_id) };
        if let Some(session) = removed_session
            && let Err(err) = session.shutdown().await
        {
            warn!(task_id, error = %err, "Failed to shut down disconnected SSH session");
        }
        self.lifecycle.clear_activity(task_id);
        self.store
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
            .ok()
    }

    async fn handle_permission_requested(
        &mut self,
        env: &TaskEventEnvelope,
        request_id: &str,
        item_id: Option<&str>,
        title: &str,
        detail: Option<&str>,
        options: &[braid_protocol::PermissionOption],
    ) {
        let task_id = &env.task_id;
        let Ok(Some(task)) = self.store.tasks().get(task_id).await else {
            let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            return;
        };

        if let Some(option_id) = self
            .approvals
            .evaluate_auto_approve(&task, item_id, title, options)
        {
            let resolved_event = TaskEvent::PermissionResolved {
                request_id: request_id.to_owned(),
                option_id: option_id.clone(),
                by_policy: true,
            };
            let resolved_env = self
                .store
                .events()
                .append(
                    task_id,
                    vec![(env.turn_id.clone(), resolved_event, now_ms())],
                )
                .await
                .ok()
                .and_then(|mut batch| batch.pop());

            let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            if let Some(resolved_env) = resolved_env {
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(resolved_env));
            }

            if let Some(session) = self.sessions.read().get(task_id).cloned() {
                let req_id = request_id.to_owned();
                let opt_id = option_id;
                let tid = task_id.clone();
                tokio::spawn(async move {
                    if let Err(err) = session.respond_permission(&req_id, &opt_id).await {
                        warn!(
                            task_id = %tid,
                            request_id = %req_id,
                            error = %err,
                            "Auto-approved permission response failed"
                        );
                    }
                });
            }
            return;
        }

        let pending = PendingApproval {
            task_id: task.id.clone(),
            task_title: task.title.clone(),
            provider: task.provider.clone(),
            request_id: request_id.to_owned(),
            title: title.to_owned(),
            detail: detail.map(str::to_owned),
            options: options.to_vec(),
            requested_at: env.ts,
        };
        self.approvals.add_pending(pending, env.turn_id.clone());

        let updated = self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::AwaitingApproval),
                    ..Default::default()
                },
            )
            .await
            .ok();

        let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
        if let Some(updated_task) = updated {
            let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(updated_task));
        }
        let _ = self
            .broadcast_tx
            .send(CoreEvent::Notification(Notification {
                kind: "approval".into(),
                task_id: task.id,
                message: title.to_owned(),
            }));
    }

    async fn handle_question_requested(
        &mut self,
        env: &TaskEventEnvelope,
        request_id: &str,
        item_id: Option<&str>,
        title: Option<&str>,
        mode: QuestionReplyMode,
        questions: &[QuestionItem],
    ) {
        let task_id = &env.task_id;
        let Ok(Some(task)) = self.store.tasks().get(task_id).await else {
            let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
            return;
        };

        let pending = PendingQuestion {
            task_id: task.id.clone(),
            task_title: task.title.clone(),
            provider: task.provider.clone(),
            request_id: request_id.to_owned(),
            item_id: item_id.map(str::to_owned),
            title: title.map(str::to_owned),
            mode,
            questions: questions.to_vec(),
            requested_at: env.ts,
        };
        self.questions.add_pending(pending, env.turn_id.clone());

        let summary = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                questions
                    .first()
                    .map(|q| q.prompt.trim())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("需要回答交互式问卷")
            .to_owned();

        let updated = if mode == QuestionReplyMode::BlockingRpc {
            self.store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        status: Some(TaskStatus::AwaitingApproval),
                        ..Default::default()
                    },
                )
                .await
                .ok()
        } else {
            None
        };

        let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(env.clone()));
        if let Some(updated_task) = updated {
            let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(updated_task));
        }
        let _ = self
            .broadcast_tx
            .send(CoreEvent::Notification(Notification {
                kind: "approval".into(),
                task_id: task.id,
                message: summary,
            }));
    }

    async fn handle_turn_completed(
        &self,
        task_id: &str,
        turn_id: &str,
        stop_reason: &StopReason,
        usage: Option<TokenUsage>,
        ts: i64,
    ) -> (Option<Task>, Option<CrashDecision>) {
        self.approvals.clear_task_pending(task_id);
        // Only clear BlockingRpc questions on turn end; PromptReply questions remain
        // pending across end_turn until the user submits or sends a text reply.
        self.questions.clear_task_blocking(task_id);
        let ssh_disconnect_turn = {
            let mut meta = self.task_meta.lock();
            meta.get_mut(task_id).is_some_and(|entry| {
                if entry.ssh_disconnect_turn.as_deref() == Some(turn_id) {
                    entry.ssh_disconnect_turn = None;
                    true
                } else {
                    false
                }
            })
        };
        self.lifecycle.touch_activity(task_id);
        let recoverable_rejection = {
            let mut meta = self.task_meta.lock();
            if let Some(entry) = meta.get_mut(task_id) {
                entry.active_turn_id = None;
                let matched = entry.recoverable_turn_rejection.as_deref() == Some(turn_id);
                if matched {
                    entry.recoverable_turn_rejection = None;
                }
                matched
            } else {
                false
            }
        };

        if let Err(err) = self
            .store
            .turns()
            .finish(turn_id, ts, stop_reason.clone(), usage)
            .await
        {
            debug!(task_id = %task_id, turn_id = %turn_id, error = %err, "Failed to finish turn row");
        }

        let Some(task) = self.store.tasks().get(task_id).await.ok().flatten() else {
            return (None, None);
        };

        // Kick off end_tree snapshot + cumulative DiffStats off the EventBus worker.
        // Fast local repos finish well within 300ms and commit atomically with `Idle`;
        // large Windows/SSH repos transition to `Idle` immediately after 300ms and push
        // a follow-up `TaskUpdated` once the background snapshot finishes.
        let diff_stats = self
            .snapshot_and_compute_diff_nonblocking(&task, turn_id)
            .await;

        // Apply fallback title after the first turn only if not already set on creation/prompt or by AI.
        let fallback_title = {
            let mut meta = self.task_meta.lock();
            let entry = meta.entry(task_id.to_owned()).or_default();
            if !entry.has_explicit_title && !entry.has_suggested_title && !entry.has_fallback_title
            {
                let title = entry.first_prompt_fallback.take();
                if title.is_some() {
                    entry.has_fallback_title = true;
                }
                title
            } else {
                entry.first_prompt_fallback = None;
                None
            }
        };
        if let Some(title) = fallback_title
            && task.title != title
        {
            let _ = self
                .store
                .tasks()
                .update(
                    task_id,
                    TaskPatch {
                        title: Some(title),
                        pinned: None,
                        archived: None,
                        unread: None,
                        approval_policy: None,
                    },
                )
                .await;
        }

        let mut turn_crash = None;
        let next_status = match stop_reason {
            StopReason::Cancelled => TaskStatus::Cancelled,
            StopReason::Error if recoverable_rejection || ssh_disconnect_turn => TaskStatus::Idle,
            StopReason::Error => {
                turn_crash = Some(self.lifecycle.record_crash(task_id, Some(turn_id)));
                TaskStatus::Failed
            }
            StopReason::EndTurn | StopReason::MaxTokens | StopReason::Refusal => {
                self.lifecycle.record_turn_success(task_id);
                TaskStatus::Idle
            }
        };

        let updated = match self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    status: Some(next_status),
                    diff_stats,
                    unread: Some(true),
                    ..Default::default()
                },
            )
            .await
        {
            Ok(task) => Some(task),
            Err(err) => {
                warn!(
                    task_id = %task_id,
                    turn_id = %turn_id,
                    error = %err,
                    "Failed to persist post-turn runtime status update"
                );
                None
            }
        };
        (updated, turn_crash)
    }

    async fn snapshot_and_compute_diff_nonblocking(
        &self,
        task: &Task,
        turn_id: &str,
    ) -> Option<DiffStats> {
        let workspace = self
            .store
            .workspaces()
            .get(&task.workspace_id)
            .await
            .ok()
            .flatten()?;
        if task.worktree.is_none() && !workspace.is_git {
            return None;
        }
        let backend =
            crate::workspace_backend::WorkspaceBackend::for_workspace(&self.store, &workspace)
                .await
                .ok()?;
        let wait_limit = match backend {
            crate::workspace_backend::WorkspaceBackend::Local => TURN_DIFF_LOCAL_FAST_WAIT,
            crate::workspace_backend::WorkspaceBackend::Remote(_) => TURN_DIFF_REMOTE_FAST_WAIT,
        };
        let git = backend.git(self.git.as_ref()).ok()?;

        let first_baseline = self
            .store
            .turns()
            .list_by_task(&task.id)
            .await
            .ok()
            .and_then(|turns| turns.into_iter().find_map(|turn| turn.baseline_tree));

        let store = self.store.clone();
        let broadcast_tx = self.broadcast_tx.clone();
        let task_id = task.id.clone();
        let cwd = std::path::PathBuf::from(&task.cwd);
        let turn_id_owned = turn_id.to_owned();
        let (fast_tx, fast_rx) = oneshot::channel::<Option<DiffStats>>();
        let snapshot_guard = register_pending_snapshot(&self.pending_snapshots, &task.id);

        tokio::spawn(async move {
            let _snapshot_guard = snapshot_guard;
            let (end_tree, summaries) = match git
                .snapshot_and_diff_summary(&cwd, first_baseline.as_ref())
                .await
            {
                Ok(pair) => pair,
                Err(err) => {
                    warn!(
                        task_id = %task_id,
                        turn_id = %turn_id_owned,
                        error = %err,
                        "Failed to snapshot end_tree and compute diff stats"
                    );
                    let _ = fast_tx.send(None);
                    return;
                }
            };

            if let Err(err) = store
                .turns()
                .set_trees(&turn_id_owned, None, Some(&end_tree))
                .await
            {
                debug!(
                    task_id = %task_id,
                    turn_id = %turn_id_owned,
                    error = %err,
                    "Failed to persist end_tree"
                );
            }

            let diff_stats = summaries.map(|items| {
                let mut additions: u32 = 0;
                let mut deletions: u32 = 0;
                for item in &items {
                    additions = additions.saturating_add(item.additions);
                    deletions = deletions.saturating_add(item.deletions);
                }
                DiffStats {
                    files: items.len() as u32,
                    additions,
                    deletions,
                }
            });

            if let Err(Some(stats)) = fast_tx.send(diff_stats) {
                // `handle_turn_completed` already transitioned the task to Idle after
                // the fast-wait window; publish only the refreshed diff stats now.
                if let Ok(updated) = store
                    .tasks()
                    .update_runtime(
                        &task_id,
                        TaskRuntimePatch {
                            diff_stats: Some(stats),
                            ..Default::default()
                        },
                    )
                    .await
                {
                    let _ = broadcast_tx.send(CoreEvent::TaskUpdated(updated));
                }
            }
        });

        match tokio::time::timeout(wait_limit, fast_rx).await {
            Ok(Ok(stats)) => stats,
            Ok(Err(_)) | Err(_) => None,
        }
    }

    async fn handle_recoverable_question_rejection(&self, task_id: &str, ts: i64) -> Option<Task> {
        let active_turn = self
            .task_meta
            .lock()
            .get_mut(task_id)
            .and_then(|entry| entry.active_turn_id.take());
        if let Some(turn_id) = active_turn {
            let _ = self
                .store
                .turns()
                .finish(&turn_id, ts, StopReason::Cancelled, None)
                .await;
        }
        self.lifecycle.touch_activity(task_id);
        // Keep the live provider session intact and transition back to Idle so the user
        // can remove the image and answer the pending questionnaire immediately.
        self.store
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
            .ok()
    }

    async fn handle_error(
        &self,
        task_id: &str,
        ts: i64,
        crash_decision: Option<CrashDecision>,
    ) -> (Option<Task>, bool) {
        self.approvals.clear_task_pending(task_id);
        self.questions.clear_task_blocking(task_id);
        let active_turn = self
            .task_meta
            .lock()
            .get_mut(task_id)
            .and_then(|entry| entry.active_turn_id.take());

        let Some(task) = self.store.tasks().get(task_id).await.ok().flatten() else {
            self.sessions.write().remove(task_id);
            self.lifecycle.clear_activity(task_id);
            return (None, false);
        };

        if matches!(task.status, TaskStatus::Idle | TaskStatus::Disconnected)
            && active_turn.is_none()
            && crash_decision.is_none()
        {
            // Idle process exit transitions Idle -> Disconnected and drops stale session handle.
            self.sessions.write().remove(task_id);
            self.lifecycle.clear_activity(task_id);
            let updated = if task.status == TaskStatus::Disconnected {
                Some(task)
            } else {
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
                    .ok()
            };
            return (updated, false);
        }

        if let Some(turn_id) = active_turn {
            let _ = self
                .store
                .turns()
                .finish(&turn_id, ts, StopReason::Error, None)
                .await;
        }

        self.sessions.write().remove(task_id);
        self.lifecycle.clear_activity(task_id);

        let updated = self
            .store
            .tasks()
            .update_runtime(
                task_id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Failed),
                    unread: Some(true),
                    ..Default::default()
                },
            )
            .await
            .ok();
        (updated, true)
    }

    async fn task_provider(&self, task_id: &str) -> Option<String> {
        if let Some(provider) = self
            .task_meta
            .lock()
            .get(task_id)
            .and_then(|entry| entry.provider.clone())
        {
            return Some(provider);
        }
        let provider = self
            .store
            .tasks()
            .get(task_id)
            .await
            .ok()
            .flatten()
            .map(|task| task.provider);
        if let Some(ref provider_id) = provider {
            self.task_meta
                .lock()
                .entry(task_id.to_owned())
                .or_default()
                .provider = Some(provider_id.clone());
        }
        provider
    }

    async fn handle_crash_post_actions(&self, task_id: &str, decision: CrashDecision) {
        if decision.breaker_tripped {
            let notice_msg = SessionLifecycle::circuit_breaker_notice(decision);
            if let Ok(mut batch) = self
                .store
                .events()
                .append(
                    task_id,
                    vec![(
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Error,
                            message: notice_msg.clone(),
                        },
                        now_ms(),
                    )],
                )
                .await
                && let Some(notice_env) = batch.pop()
            {
                let _ = self.broadcast_tx.send(CoreEvent::TaskEvent(notice_env));
                if let Ok(Some(latest)) = self.store.tasks().get(task_id).await {
                    let _ = self.broadcast_tx.send(CoreEvent::TaskUpdated(latest));
                }
            }
            let _ = self
                .broadcast_tx
                .send(CoreEvent::Notification(Notification {
                    kind: "error".into(),
                    task_id: task_id.to_owned(),
                    message: notice_msg,
                }));
        } else if self.lifecycle.config().auto_retry_on_crash
            && decision.can_auto_retry
            && let Some(tx) = &self.auto_retry_tx
        {
            let _ = tx.send(task_id.to_owned());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::LifecycleConfig;
    use braid_protocol::{ApprovalPolicy, Workspace};

    async fn setup_event_bus() -> (tempfile::TempDir, Store, EventBus) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(&dir.path().join("data"))
            .await
            .expect("open store");
        let (broadcast_tx, _) = broadcast::channel(64);
        let registry = Arc::new(ProviderRegistry::new(broadcast_tx.clone()));
        let approvals = Arc::new(ApprovalBroker::new());
        let questions = Arc::new(QuestionBroker::new());
        let sessions: SessionMap = Arc::new(RwLock::new(HashMap::new()));
        let lifecycle = Arc::new(SessionLifecycle::new(LifecycleConfig::default()));
        let scheduler = Arc::new(TaskScheduler::new(store.clone()));
        let bus = EventBus::spawn_with_window(
            store.clone(),
            None,
            registry,
            approvals,
            questions,
            sessions,
            lifecycle,
            scheduler,
            None,
            broadcast_tx,
            Duration::from_millis(5),
        );
        (dir, store, bus)
    }

    async fn insert_test_task(store: &Store, id: &str, provider: &str, title: &str) {
        let now = now_ms();
        let ws_id = "ws-test";
        if store.workspaces().get(ws_id).await.unwrap().is_none() {
            store
                .workspaces()
                .insert(&Workspace {
                    id: ws_id.into(),
                    name: "test".into(),
                    path: "/tmp/test".into(),
                    ssh_host_id: None,
                    is_git: false,
                    default_provider: None,
                    pinned: false,
                    archived: false,
                    created_at: now,
                    default_model: None,
                    default_effort: None,
                    default_approval_policy: None,
                    default_use_worktree: None,
                    additional_paths: Vec::new(),
                })
                .await
                .unwrap();
        }
        store
            .tasks()
            .insert(&Task {
                id: id.into(),
                workspace_id: ws_id.into(),
                title: title.into(),
                provider: provider.into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                status: TaskStatus::Running,
                unread: false,
                cwd: "/tmp/test".into(),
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
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn calibrates_agy_and_remote_agy_context_window_to_512k_without_touching_codex() {
        let (_dir, store, bus) = setup_event_bus().await;
        let mut rx = bus.subscribe();

        insert_test_task(&store, "task-agy", "agy", "agy task").await;
        insert_test_task(&store, "task-ssh-agy", "ssh:host1:agy", "remote agy task").await;
        insert_test_task(&store, "task-codex-272k", "codex", "codex 272k").await;
        insert_test_task(&store, "task-codex-1m", "codex", "codex 1m").await;
        insert_test_task(
            &store,
            "task-ssh-codex",
            "ssh:host1:codex",
            "remote codex 1m",
        )
        .await;

        let cases = [
            ("task-agy", 1_048_576_u64, AGY_EFFECTIVE_CONTEXT_WINDOW),
            ("task-agy", 256_000_u64, 256_000_u64),
            ("task-ssh-agy", 1_048_576_u64, AGY_EFFECTIVE_CONTEXT_WINDOW),
            ("task-codex-272k", 272_000_u64, 272_000_u64),
            ("task-codex-1m", 1_000_000_u64, 1_000_000_u64),
            ("task-ssh-codex", 1_000_000_u64, 1_000_000_u64),
        ];

        for (task_id, raw_window, expected_window) in cases {
            let env = bus
                .publish_immediate(
                    task_id.into(),
                    Some("turn-1".into()),
                    TaskEvent::ContextUpdated {
                        used_tokens: 16_400,
                        context_window: raw_window,
                        instructions_tokens: None,
                        last_usage: None,
                    },
                )
                .await
                .unwrap();

            assert!(
                matches!(
                    env.event,
                    TaskEvent::ContextUpdated {
                        context_window,
                        ..
                    } if context_window == expected_window
                ),
                "returned envelope mismatch for {task_id} (raw={raw_window})"
            );

            let broadcast = rx.recv().await.unwrap();
            assert!(
                matches!(
                    broadcast,
                    CoreEvent::TaskEvent(TaskEventEnvelope {
                        event: TaskEvent::ContextUpdated { context_window, .. },
                        ..
                    }) if context_window == expected_window
                ),
                "broadcast mismatch for {task_id} (raw={raw_window})"
            );

            let persisted = store.events().after(task_id, 0, 100).await.unwrap();
            let last = persisted.last().unwrap();
            assert!(
                matches!(
                    last.event,
                    TaskEvent::ContextUpdated {
                        context_window,
                        ..
                    } if context_window == expected_window
                ),
                "persisted mismatch for {task_id} (raw={raw_window})"
            );
        }

        bus.shutdown().await;
    }

    #[tokio::test]
    async fn title_suggested_upgrades_fallback_title_but_respects_explicit_title() {
        let (_dir, store, bus) = setup_event_bus().await;
        insert_test_task(&store, "task-title", "agy", "首条提示词摘要").await;
        bus.init_task_meta("task-title", false, true, Some("agy".into()));

        bus.publish_immediate(
            "task-title".into(),
            None,
            TaskEvent::TitleSuggested {
                title: "AI 精炼标题".into(),
            },
        )
        .await
        .unwrap();
        let after_ai = store.tasks().get("task-title").await.unwrap().unwrap();
        assert_eq!(after_ai.title, "AI 精炼标题");

        bus.mark_explicit_title("task-title");
        store
            .tasks()
            .update(
                "task-title",
                TaskPatch {
                    title: Some("用户手动标题".into()),
                    pinned: None,
                    archived: None,
                    unread: None,
                    approval_policy: None,
                },
            )
            .await
            .unwrap();

        bus.publish_immediate(
            "task-title".into(),
            None,
            TaskEvent::TitleSuggested {
                title: "后续 AI 标题不应覆盖".into(),
            },
        )
        .await
        .unwrap();
        let after_explicit = store.tasks().get("task-title").await.unwrap().unwrap();
        assert_eq!(after_explicit.title, "用户手动标题");

        bus.shutdown().await;
    }

    #[tokio::test]
    async fn wait_pending_snapshots_blocks_until_background_guard_drops() {
        let (_dir, _store, bus) = setup_event_bus().await;
        let bus = Arc::new(bus);

        // No pending snapshots returns immediately.
        tokio::time::timeout(
            Duration::from_millis(100),
            bus.wait_pending_snapshots("task-snap"),
        )
        .await
        .expect("empty pending snapshot list should return immediately");

        let guard = bus.track_pending_snapshot("task-snap");
        let completed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let completed_worker = Arc::clone(&completed);
        tokio::spawn(async move {
            let _guard = guard;
            tokio::time::sleep(Duration::from_millis(40)).await;
            completed_worker.store(true, Ordering::Release);
        });

        bus.wait_pending_snapshots("task-snap").await;
        assert!(
            completed.load(Ordering::Acquire),
            "wait_pending_snapshots must wait until the guard finishes and drops"
        );
        assert!(bus.pending_snapshots.lock().is_empty());

        bus.shutdown().await;
    }
}
