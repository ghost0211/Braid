//! Concurrency scheduler enforcing global (`settings.max_concurrent_tasks`) and
//! per-provider (`provider_configs.maxConcurrentTasks`) active task limits with a FIFO queue.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use braid_protocol::{ContentBlock, ProviderId, TaskId, TurnId};
use braid_store::Store;
use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::Notify;

use crate::error::Result;
use crate::support::map_store_error;

/// A task turn waiting in the concurrency scheduler's FIFO queue.
#[derive(Debug, Clone)]
pub struct QueuedTask {
    /// Target task ID.
    pub task_id: TaskId,
    /// Provider bound to the task.
    pub provider_id: ProviderId,
    /// Pre-allocated turn ID for `task_prompt` calls (`None` for queued `task_create`).
    pub turn_id: Option<TurnId>,
    /// Prompt payload to dispatch once admitted.
    pub content: Vec<ContentBlock>,
    /// Whether the task has not yet had its initial provider session started.
    pub is_new_task: bool,
}

/// Result of requesting an execution slot from [`TaskScheduler`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcquireOutcome {
    /// A concurrency slot was granted immediately; caller may start executing now.
    Acquired,
    /// Concurrency limit was reached; the task was placed into the FIFO queue.
    /// `ahead` is the 1-based count of blocking tasks ahead of this entry.
    Queued { ahead: usize },
}

/// Point-in-time counts of active and queued tasks tracked by [`TaskScheduler`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SchedulerSnapshot {
    pub active_count: usize,
    pub queued_count: usize,
}

#[derive(Debug)]
struct QueueEntry {
    task: QueuedTask,
    waiting_on_global: bool,
}

#[derive(Debug, Default)]
struct SchedulerState {
    active: HashMap<TaskId, ProviderId>,
    queue: VecDeque<QueueEntry>,
    shutting_down: bool,
}

/// Enforces global and per-provider concurrency caps with FIFO queueing and automatic wakeup.
pub struct TaskScheduler {
    store: Store,
    state: Mutex<SchedulerState>,
    wakeup: Arc<Notify>,
}

impl TaskScheduler {
    /// Creates a new scheduler backed by `store` for dynamic limit reads.
    pub fn new(store: Store) -> Self {
        Self {
            store,
            state: Mutex::new(SchedulerState::default()),
            wakeup: Arc::new(Notify::new()),
        }
    }

    /// Formats the user-facing Notice text emitted when a task enters the concurrency queue.
    pub fn queue_notice_message(ahead: usize) -> String {
        format!("排队中，前面还有 {ahead} 个")
    }

    /// Attempts to acquire an execution slot for `task`.
    ///
    /// Reads the latest global (`settings.max_concurrent_tasks`) and per-provider
    /// (`provider_configs.maxConcurrentTasks`) limits from SQLite before atomically
    /// either admitting the task into the active set or appending it to the FIFO queue.
    pub async fn try_acquire_or_enqueue(&self, task: QueuedTask) -> Result<AcquireOutcome> {
        let global_limit = self.load_global_limit().await?;
        let provider_limit = self.load_provider_limit(&task.provider_id).await?;

        let mut state = self.state.lock();
        if state.shutting_down {
            // During shutdown, allow caller cleanup without queueing new work.
            return Ok(AcquireOutcome::Acquired);
        }

        if state.active.contains_key(&task.task_id) {
            return Ok(AcquireOutcome::Acquired);
        }

        // Remove any stale duplicate queued entry for the same task defensively.
        state
            .queue
            .retain(|entry| entry.task.task_id != task.task_id);

        let global_blocked = global_limit.is_some_and(|max| state.active.len() >= max);
        let provider_active = state
            .active
            .values()
            .filter(|pid| pid.as_str() == task.provider_id.as_str())
            .count();
        let provider_blocked = provider_limit.is_some_and(|max| provider_active >= max);

        // Preserve strict FIFO ordering without starving unrelated providers:
        // - If another queued task is waiting on the global cap, queue behind it so we don't jump the line.
        // - If another queued task of the same provider is already waiting, queue behind it too.
        let queued_same_provider = state
            .queue
            .iter()
            .filter(|entry| entry.task.provider_id == task.provider_id)
            .count();
        let queue_waiting_on_global =
            global_limit.is_some() && state.queue.iter().any(|entry| entry.waiting_on_global);

        if !global_blocked
            && !provider_blocked
            && !queue_waiting_on_global
            && queued_same_provider == 0
        {
            state
                .active
                .insert(task.task_id.clone(), task.provider_id.clone());
            return Ok(AcquireOutcome::Acquired);
        }

        let waiting_on_global = global_blocked || queue_waiting_on_global;
        let ahead = if waiting_on_global {
            state.queue.len() + 1
        } else {
            queued_same_provider + 1
        };

        let should_kick_wakeup = !global_blocked && queue_waiting_on_global;
        state.queue.push_back(QueueEntry {
            task,
            waiting_on_global,
        });
        drop(state);

        if should_kick_wakeup {
            self.wakeup.notify_one();
        }
        Ok(AcquireOutcome::Queued { ahead })
    }

    /// Releases the active concurrency slot held by `task_id` and wakes the scheduler loop
    /// if queued tasks are waiting. Returns `true` if `task_id` held an active slot.
    pub fn release(&self, task_id: &str) -> bool {
        let (released, should_notify) = {
            let mut state = self.state.lock();
            let released = state.active.remove(task_id).is_some();
            let should_notify = released && !state.shutting_down && !state.queue.is_empty();
            (released, should_notify)
        };
        if should_notify {
            self.wakeup.notify_one();
        }
        released
    }

    /// Removes `task_id` from the FIFO queue if currently queued.
    /// Returns `true` when the task was queued and has been dequeued.
    pub fn cancel_queued(&self, task_id: &str) -> bool {
        let mut state = self.state.lock();
        let before = state.queue.len();
        state.queue.retain(|entry| entry.task.task_id != task_id);
        state.queue.len() != before
    }

    /// Removes `task_id` from the FIFO queue ONLY when its queued entry matches `turn_id`.
    /// Prevents stale turn-scoped cancellation requests from dequeuing a later user turn.
    pub fn cancel_queued_turn(&self, task_id: &str, turn_id: &str) -> bool {
        let mut state = self.state.lock();
        let before = state.queue.len();
        state.queue.retain(|entry| {
            !(entry.task.task_id == task_id && entry.task.turn_id.as_deref() == Some(turn_id))
        });
        state.queue.len() != before
    }

    /// Returns `true` if `task_id` is currently waiting in the FIFO queue for `turn_id`.
    pub fn is_queued_turn(&self, task_id: &str, turn_id: &str) -> bool {
        self.state.lock().queue.iter().any(|entry| {
            entry.task.task_id == task_id && entry.task.turn_id.as_deref() == Some(turn_id)
        })
    }

    /// Returns the queued `turn_id` for `task_id`, if any entry is currently queued.
    pub fn queued_turn_id(&self, task_id: &str) -> Option<TurnId> {
        self.state
            .lock()
            .queue
            .iter()
            .find(|entry| entry.task.task_id == task_id)
            .and_then(|entry| entry.task.turn_id.clone())
    }

    /// Removes `task_id` from both the queue and the active set (used on task deletion).
    /// Wakes waiting tasks if an active slot was freed.
    pub fn remove_task(&self, task_id: &str) {
        let should_notify = {
            let mut state = self.state.lock();
            state.queue.retain(|entry| entry.task.task_id != task_id);
            let released = state.active.remove(task_id).is_some();
            released && !state.shutting_down && !state.queue.is_empty()
        };
        if should_notify {
            self.wakeup.notify_one();
        }
    }

    /// Returns `true` if `task_id` is currently waiting in the FIFO queue.
    pub fn is_queued(&self, task_id: &str) -> bool {
        self.state
            .lock()
            .queue
            .iter()
            .any(|entry| entry.task.task_id == task_id)
    }

    /// Returns `true` if `task_id` currently holds an active execution slot.
    pub fn is_active(&self, task_id: &str) -> bool {
        self.state.lock().active.contains_key(task_id)
    }

    /// Returns `true` if `task_id` is either active or queued in the scheduler.
    pub fn is_tracked(&self, task_id: &str) -> bool {
        let state = self.state.lock();
        state.active.contains_key(task_id)
            || state
                .queue
                .iter()
                .any(|entry| entry.task.task_id == task_id)
    }

    /// Returns current active and queued task counts.
    pub fn snapshot(&self) -> SchedulerSnapshot {
        let state = self.state.lock();
        SchedulerSnapshot {
            active_count: state.active.len(),
            queued_count: state.queue.len(),
        }
    }

    /// Signals the scheduler wakeup loop after settings or provider concurrency limits change.
    pub fn notify_limits_changed(&self) {
        let has_waiting = {
            let state = self.state.lock();
            !state.shutting_down && !state.queue.is_empty()
        };
        if has_waiting {
            self.wakeup.notify_one();
        }
    }

    /// Waits until a slot release, limit change, or shutdown signals the scheduler.
    pub async fn wait_for_wakeup(&self) {
        self.wakeup.notified().await;
    }

    /// Pops all queued tasks that can now be admitted under the latest global and
    /// per-provider limits, preserving FIFO order and moving them atomically into `active`.
    pub async fn pop_admissible(&self) -> Vec<QueuedTask> {
        let queued_providers: Vec<ProviderId> = {
            let state = self.state.lock();
            if state.shutting_down || state.queue.is_empty() {
                return Vec::new();
            }
            let mut seen = HashSet::new();
            state
                .queue
                .iter()
                .filter_map(|entry| {
                    if seen.insert(entry.task.provider_id.clone()) {
                        Some(entry.task.provider_id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };

        let global_limit = self.load_global_limit().await.ok().flatten();
        let mut provider_limits: HashMap<ProviderId, Option<usize>> =
            HashMap::with_capacity(queued_providers.len());
        for provider_id in queued_providers {
            let limit = self.load_provider_limit(&provider_id).await.ok().flatten();
            provider_limits.insert(provider_id, limit);
        }

        let mut state = self.state.lock();
        if state.shutting_down || state.queue.is_empty() {
            return Vec::new();
        }

        let mut admitted = Vec::new();
        let mut idx = 0usize;
        while idx < state.queue.len() {
            if let Some(max_global) = global_limit
                && state.active.len() >= max_global
            {
                break;
            }

            let provider_id = &state.queue[idx].task.provider_id;
            let provider_ok = match provider_limits.get(provider_id).copied().flatten() {
                Some(max_provider) => {
                    let running_for_provider = state
                        .active
                        .values()
                        .filter(|active_pid| active_pid.as_str() == provider_id.as_str())
                        .count();
                    running_for_provider < max_provider
                }
                None => true,
            };

            if provider_ok {
                if let Some(entry) = state.queue.remove(idx) {
                    state
                        .active
                        .insert(entry.task.task_id.clone(), entry.task.provider_id.clone());
                    admitted.push(entry.task);
                }
            } else {
                idx += 1;
            }
        }

        admitted
    }

    /// Marks the scheduler as shutting down, clears pending state, and wakes any waiter.
    pub fn shutdown(&self) {
        {
            let mut state = self.state.lock();
            state.shutting_down = true;
            state.queue.clear();
            state.active.clear();
        }
        self.wakeup.notify_waiters();
    }

    async fn load_global_limit(&self) -> Result<Option<usize>> {
        let settings = self.store.settings().get().await.map_err(map_store_error)?;
        Ok((settings.max_concurrent_tasks > 0).then_some(settings.max_concurrent_tasks as usize))
    }

    async fn load_provider_limit(&self, provider_id: &str) -> Result<Option<usize>> {
        let raw = self
            .store
            .provider_configs()
            .get(provider_id)
            .await
            .map_err(map_store_error)?;
        Ok(raw.as_ref().and_then(parse_provider_concurrency_limit))
    }
}

/// Extracts optional per-provider concurrency cap from `provider_configs.config_json`.
///
/// Accepts `maxConcurrentTasks` (preferred camelCase) or `max_concurrent_tasks`.
/// Missing, `null`, or `0` values mean no extra per-provider restriction.
pub fn parse_provider_concurrency_limit(config_json: &Value) -> Option<usize> {
    let raw = config_json
        .get("maxConcurrentTasks")
        .or_else(|| config_json.get("max_concurrent_tasks"))?;
    let val = raw.as_u64()?;
    (val > 0).then_some(val as usize)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn queued(task_id: &str, provider_id: &str) -> QueuedTask {
        QueuedTask {
            task_id: task_id.to_owned(),
            provider_id: provider_id.to_owned(),
            turn_id: Some(format!("turn-{task_id}")),
            content: vec![ContentBlock::Text {
                text: format!("prompt-{task_id}"),
            }],
            is_new_task: false,
        }
    }

    #[tokio::test]
    async fn enforces_global_fifo_queue_and_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let mut settings = store.settings().get().await.unwrap();
        settings.max_concurrent_tasks = 2;
        store.settings().set(&settings).await.unwrap();

        let scheduler = TaskScheduler::new(store);

        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("t1", "mock"))
                .await
                .unwrap(),
            AcquireOutcome::Acquired
        );
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("t2", "mock"))
                .await
                .unwrap(),
            AcquireOutcome::Acquired
        );
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("t3", "mock"))
                .await
                .unwrap(),
            AcquireOutcome::Queued { ahead: 1 }
        );
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("t4", "mock"))
                .await
                .unwrap(),
            AcquireOutcome::Queued { ahead: 2 }
        );
        assert_eq!(
            scheduler.snapshot(),
            SchedulerSnapshot {
                active_count: 2,
                queued_count: 2
            }
        );

        // Cancel t3 while queued -> t3 leaves queue immediately.
        assert!(scheduler.cancel_queued("t3"));
        assert!(!scheduler.is_queued("t3"));
        assert!(!scheduler.cancel_queued("t3"));

        // Release t1 -> t4 is admitted next.
        assert!(scheduler.release("t1"));
        let admitted = scheduler.pop_admissible().await;
        assert_eq!(admitted.len(), 1);
        assert_eq!(admitted[0].task_id, "t4");
        assert!(scheduler.is_active("t4"));
        assert_eq!(
            scheduler.snapshot(),
            SchedulerSnapshot {
                active_count: 2,
                queued_count: 0
            }
        );
    }

    #[tokio::test]
    async fn enforces_per_provider_limit_without_starving_other_providers() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let mut settings = store.settings().get().await.unwrap();
        settings.max_concurrent_tasks = 2;
        store.settings().set(&settings).await.unwrap();
        store
            .provider_configs()
            .set("agy", &json!({ "maxConcurrentTasks": 1 }))
            .await
            .unwrap();

        let scheduler = TaskScheduler::new(store);

        // First agy and first codex run concurrently (global 2/2, agy 1/1).
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("a1", "agy"))
                .await
                .unwrap(),
            AcquireOutcome::Acquired
        );
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("c1", "codex"))
                .await
                .unwrap(),
            AcquireOutcome::Acquired
        );

        // Second agy and second codex queue in FIFO order.
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("a2", "agy"))
                .await
                .unwrap(),
            AcquireOutcome::Queued { ahead: 1 }
        );
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("c2", "codex"))
                .await
                .unwrap(),
            AcquireOutcome::Queued { ahead: 2 }
        );

        // Releasing codex frees global capacity; agy is still at 1/1 so c2 is admitted instead of starving.
        assert!(scheduler.release("c1"));
        let admitted = scheduler.pop_admissible().await;
        assert_eq!(admitted.len(), 1);
        assert_eq!(admitted[0].task_id, "c2");
        assert!(scheduler.is_queued("a2"));

        // Releasing a1 now admits a2.
        assert!(scheduler.release("a1"));
        let admitted2 = scheduler.pop_admissible().await;
        assert_eq!(admitted2.len(), 1);
        assert_eq!(admitted2[0].task_id, "a2");
    }

    #[test]
    fn parses_provider_concurrency_limit_variants() {
        assert_eq!(
            parse_provider_concurrency_limit(&json!({ "maxConcurrentTasks": 3 })),
            Some(3)
        );
        assert_eq!(
            parse_provider_concurrency_limit(&json!({ "max_concurrent_tasks": 2 })),
            Some(2)
        );
        assert_eq!(
            parse_provider_concurrency_limit(&json!({ "maxConcurrentTasks": 0 })),
            None
        );
        assert_eq!(
            parse_provider_concurrency_limit(&json!({ "processMode": "shared" })),
            None
        );
    }

    #[tokio::test]
    async fn cancel_queued_turn_only_removes_matching_turn_id() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let mut settings = store.settings().get().await.unwrap();
        settings.max_concurrent_tasks = 1;
        store.settings().set(&settings).await.unwrap();

        let scheduler = TaskScheduler::new(store);
        assert_eq!(
            scheduler
                .try_acquire_or_enqueue(queued("busy", "mock"))
                .await
                .unwrap(),
            AcquireOutcome::Acquired
        );
        let mut user_turn = queued("t1", "mock");
        user_turn.turn_id = Some("turn-user-2".into());
        assert_eq!(
            scheduler.try_acquire_or_enqueue(user_turn).await.unwrap(),
            AcquireOutcome::Queued { ahead: 1 }
        );

        // Stale cancel for turn-bot-1 must NOT remove turn-user-2.
        assert!(!scheduler.cancel_queued_turn("t1", "turn-bot-1"));
        assert!(scheduler.is_queued_turn("t1", "turn-user-2"));
        assert_eq!(
            scheduler.queued_turn_id("t1").as_deref(),
            Some("turn-user-2")
        );

        // Exact match removes turn-user-2 cleanly.
        assert!(scheduler.cancel_queued_turn("t1", "turn-user-2"));
        assert!(!scheduler.is_queued("t1"));
    }
}
