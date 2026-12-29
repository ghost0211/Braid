//! Session lifecycle recovery, crash circuit breaking, context summary fallback,
//! and idle session reclamation.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use braid_protocol::{
    ContentBlock, NoticeLevel, Settings, Task, TaskEvent, TaskId, TaskStatus, TurnId,
};
use braid_store::{Store, TaskRuntimePatch};
use parking_lot::Mutex;

use crate::error::Result;
use crate::event_bus::{EventBus, SessionMap};
use crate::scheduler::TaskScheduler;
use crate::support::map_store_error;

/// Notice persisted when recovering interrupted tasks after an application restart.
pub const INTERRUPTED_RECOVERY_NOTICE: &str = "应用重启，上一轮可能未完成";

/// Default maximum number of consecutive active-turn crashes before tripping the circuit breaker.
pub const DEFAULT_MAX_CONSECUTIVE_CRASHES: u32 = 3;

/// Default number of recent conversation messages included in fallback context summaries.
pub const DEFAULT_SUMMARY_MESSAGES: usize = 8;

/// Default maximum Unicode characters retained per summarized message.
pub const DEFAULT_SUMMARY_MAX_CHARS_PER_MESSAGE: usize = 280;

/// Default maximum total Unicode characters for an injected context summary block.
pub const DEFAULT_SUMMARY_MAX_TOTAL_CHARS: usize = 2_400;

/// Default background interval for checking idle sessions eligible for reclamation.
pub const DEFAULT_RECLAIM_CHECK_INTERVAL: Duration = Duration::from_secs(30);

/// Marker header prepended to fallback context summary blocks so subsequent summaries
/// do not recursively nest prior summaries.
pub const CONTEXT_SUMMARY_HEADER: &str = "[会话恢复上下文摘要]";

const EVENT_PAGE_LIMIT: u32 = 1_000;

/// Tunable parameters controlling crash circuit breaking, summary fallback, and idle reclamation.
#[derive(Debug, Clone)]
pub struct LifecycleConfig {
    /// Consecutive active-turn crash count at which automatic retry stops (default `3`).
    pub max_consecutive_crashes: u32,
    /// Number of most recent user/assistant messages summarized on fallback session creation.
    pub summary_message_limit: usize,
    /// Character cap for each message snippet inside a fallback context summary.
    pub summary_max_chars_per_message: usize,
    /// Total character cap for the entire fallback context summary block.
    pub summary_max_total_chars: usize,
    /// Background polling interval for idle session reclamation.
    pub reclaim_check_interval: Duration,
    /// Optional idle timeout override used in tests when `settings.idle_reclaim_minutes > 0`.
    pub idle_timeout_override: Option<Duration>,
    /// When `true`, recoverable active-turn crashes below the circuit-breaker threshold
    /// automatically schedule a background retry. Defaults to `false` so tasks stay in
    /// `Failed` awaiting explicit `task_retry` per `02-architecture.md` §4.2.
    pub auto_retry_on_crash: bool,
}

impl Default for LifecycleConfig {
    fn default() -> Self {
        Self {
            max_consecutive_crashes: DEFAULT_MAX_CONSECUTIVE_CRASHES,
            summary_message_limit: DEFAULT_SUMMARY_MESSAGES,
            summary_max_chars_per_message: DEFAULT_SUMMARY_MAX_CHARS_PER_MESSAGE,
            summary_max_total_chars: DEFAULT_SUMMARY_MAX_TOTAL_CHARS,
            reclaim_check_interval: DEFAULT_RECLAIM_CHECK_INTERVAL,
            idle_timeout_override: None,
            auto_retry_on_crash: false,
        }
    }
}

/// Outcome returned when recording an active-turn crash for a task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CrashDecision {
    /// Total consecutive crashes since the last successful turn completion.
    pub consecutive_crashes: u32,
    /// Configured threshold that trips the circuit breaker.
    pub max_consecutive_crashes: u32,
    /// `true` once `consecutive_crashes >= max_consecutive_crashes`.
    pub breaker_tripped: bool,
    /// `true` while automatic retry is still permitted (`!breaker_tripped`).
    pub can_auto_retry: bool,
}

#[derive(Debug, Default)]
struct TaskLifecycleState {
    last_activity: Option<Instant>,
    consecutive_crashes: u32,
    last_crashed_turn_id: Option<TurnId>,
    pending_context_summary: bool,
    no_auto_retry_turn: Option<TurnId>,
}

/// Coordinates startup interrupted-task recovery, lazy-resume fallback summaries,
/// per-task consecutive crash tracking, and idle session activity timestamps.
pub struct SessionLifecycle {
    config: LifecycleConfig,
    tasks: Mutex<HashMap<TaskId, TaskLifecycleState>>,
}

impl SessionLifecycle {
    /// Creates a new lifecycle tracker with the supplied configuration.
    pub fn new(config: LifecycleConfig) -> Self {
        let mut config = config;
        if config.max_consecutive_crashes == 0 {
            config.max_consecutive_crashes = DEFAULT_MAX_CONSECUTIVE_CRASHES;
        }
        Self {
            config,
            tasks: Mutex::new(HashMap::new()),
        }
    }

    /// Returns the active [`LifecycleConfig`].
    pub fn config(&self) -> &LifecycleConfig {
        &self.config
    }

    /// Marks `task_id` as having just observed activity.
    pub fn touch_activity(&self, task_id: &str) {
        self.touch_activity_at(task_id, Instant::now());
    }

    /// Marks `task_id` as active at a specific [`Instant`] (useful for deterministic unit tests).
    pub(crate) fn touch_activity_at(&self, task_id: &str, instant: Instant) {
        let mut map = self.tasks.lock();
        map.entry(task_id.to_owned()).or_default().last_activity = Some(instant);
    }

    /// Clears the recorded last-activity timestamp (e.g. after reclaiming or dropping a session).
    pub fn clear_activity(&self, task_id: &str) {
        if let Some(state) = self.tasks.lock().get_mut(task_id) {
            state.last_activity = None;
        }
    }

    /// Returns the last observed activity timestamp for `task_id`, if any.
    pub fn last_activity(&self, task_id: &str) -> Option<Instant> {
        self.tasks
            .lock()
            .get(task_id)
            .and_then(|state| state.last_activity)
    }

    /// Records an active-turn crash for `task_id`, deduplicating repeated notifications
    /// for the same `turn_id`, and returns the updated [`CrashDecision`].
    pub fn record_crash(&self, task_id: &str, turn_id: Option<&str>) -> CrashDecision {
        let max = self.config.max_consecutive_crashes;
        let mut map = self.tasks.lock();
        let entry = map.entry(task_id.to_owned()).or_default();

        let duplicate_turn = turn_id.is_some()
            && entry.last_crashed_turn_id.as_deref() == turn_id
            && entry.consecutive_crashes > 0;
        if !duplicate_turn {
            entry.consecutive_crashes = entry.consecutive_crashes.saturating_add(1);
            entry.last_crashed_turn_id = turn_id.map(str::to_owned);
        }

        let count = entry.consecutive_crashes;
        let breaker_tripped = count >= max;
        let auto_retry_suppressed = entry
            .no_auto_retry_turn
            .as_deref()
            .is_some_and(|managed| turn_id.is_none() || turn_id == Some(managed));
        CrashDecision {
            consecutive_crashes: count,
            max_consecutive_crashes: max,
            breaker_tripped,
            can_auto_retry: !breaker_tripped && !auto_retry_suppressed,
        }
    }

    /// Disables implicit automatic crash retry for a managed Bot first turn.
    pub(crate) fn disable_auto_retry_for_turn(&self, task_id: &str, turn_id: &str) {
        let mut map = self.tasks.lock();
        map.entry(task_id.to_owned())
            .or_default()
            .no_auto_retry_turn = Some(turn_id.to_owned());
    }

    /// Clears the per-turn automatic crash-retry suppression (e.g. after user takeover on a new turn).
    pub(crate) fn clear_no_auto_retry(&self, task_id: &str) {
        if let Some(entry) = self.tasks.lock().get_mut(task_id) {
            entry.no_auto_retry_turn = None;
        }
    }

    /// Returns `true` when implicit automatic retry is explicitly disabled for `task_id`
    /// (and optionally the specific `turn_id`).
    pub(crate) fn is_auto_retry_disabled(&self, task_id: &str, turn_id: Option<&str>) -> bool {
        self.tasks.lock().get(task_id).is_some_and(|entry| {
            entry
                .no_auto_retry_turn
                .as_deref()
                .is_some_and(|managed| turn_id.is_none() || turn_id == Some(managed))
        })
    }

    /// Resets the consecutive crash counter after a turn completes successfully.
    pub fn record_turn_success(&self, task_id: &str) {
        if let Some(entry) = self.tasks.lock().get_mut(task_id) {
            entry.consecutive_crashes = 0;
            entry.last_crashed_turn_id = None;
        }
    }

    /// Returns the current consecutive crash count for `task_id`.
    pub fn consecutive_crashes(&self, task_id: &str) -> u32 {
        self.tasks
            .lock()
            .get(task_id)
            .map_or(0, |entry| entry.consecutive_crashes)
    }

    /// Returns `true` when `task_id` has reached the consecutive crash threshold.
    pub fn is_crash_circuit_open(&self, task_id: &str) -> bool {
        self.consecutive_crashes(task_id) >= self.config.max_consecutive_crashes
    }

    /// Returns `true` while automatic retry is still allowed for `task_id`.
    pub fn can_auto_retry(&self, task_id: &str) -> bool {
        !self.is_crash_circuit_open(task_id) && !self.is_auto_retry_disabled(task_id, None)
    }

    /// Marks that the next dispatched prompt for `task_id` should prepend a recent-history
    /// context summary (because session resume was unsupported or failed).
    pub fn mark_pending_context_summary(&self, task_id: &str) {
        let mut map = self.tasks.lock();
        map.entry(task_id.to_owned())
            .or_default()
            .pending_context_summary = true;
    }

    /// Consumes and returns whether a fallback context summary should be prepended to the
    /// next prompt for `task_id`.
    pub fn take_pending_context_summary(&self, task_id: &str) -> bool {
        let mut map = self.tasks.lock();
        if let Some(entry) = map.get_mut(task_id) {
            let pending = entry.pending_context_summary;
            entry.pending_context_summary = false;
            pending
        } else {
            false
        }
    }

    /// Removes all in-memory lifecycle tracking for a deleted task.
    pub fn remove_task(&self, task_id: &str) {
        self.tasks.lock().remove(task_id);
    }

    /// Computes the effective idle timeout from `settings`.
    ///
    /// Returns `None` when `settings.idle_reclaim_minutes == 0` (feature disabled).
    pub fn effective_idle_timeout(&self, settings: &Settings) -> Option<Duration> {
        if settings.idle_reclaim_minutes == 0 {
            return None;
        }
        Some(
            self.config.idle_timeout_override.unwrap_or_else(|| {
                Duration::from_secs(u64::from(settings.idle_reclaim_minutes) * 60)
            }),
        )
    }

    /// Returns live session task IDs whose last recorded activity is at least `timeout` old.
    pub fn reclaim_candidates(
        &self,
        live_session_ids: &[TaskId],
        timeout: Duration,
    ) -> Vec<TaskId> {
        let now = Instant::now();
        let map = self.tasks.lock();
        live_session_ids
            .iter()
            .filter(|task_id| {
                map.get(task_id.as_str())
                    .and_then(|state| state.last_activity)
                    .is_some_and(|last| now.saturating_duration_since(last) >= timeout)
            })
            .cloned()
            .collect()
    }

    /// Checks whether a single task is still eligible for idle reclaim according to its
    /// recorded last activity timestamp.
    pub fn is_idle_expired(&self, task_id: &str, timeout: Duration) -> bool {
        self.tasks
            .lock()
            .get(task_id)
            .and_then(|state| state.last_activity)
            .is_some_and(|last| Instant::now().saturating_duration_since(last) >= timeout)
    }

    /// Builds the user-facing Notice text when the crash circuit breaker trips.
    pub fn circuit_breaker_notice(decision: CrashDecision) -> String {
        format!(
            "会话进程已连续崩溃 {} 次，已停止自动重试。请检查原始日志或 Agent 配置后再手动重试。",
            decision.consecutive_crashes
        )
    }

    /// Builds the user-facing Notice text when idle reclamation disconnects a session.
    pub fn idle_reclaim_notice(idle_reclaim_minutes: u32) -> String {
        format!(
            "会话空闲超过 {} 分钟，已自动回收释放资源；发送消息时将自动恢复。",
            idle_reclaim_minutes
        )
    }

    /// Recovers persisted tasks left in active states (`Starting`, `Running`, `AwaitingApproval`)
    /// without a live in-memory session or active scheduler entry: transitions each to
    /// `Disconnected`, persists and broadcasts `TaskEvent::Notice` ("应用重启，上一轮可能未完成"),
    /// and broadcasts `CoreEvent::TaskUpdated`.
    pub(crate) async fn recover_interrupted_tasks(
        &self,
        store: &Store,
        event_bus: &EventBus,
        live_sessions: &SessionMap,
        scheduler: &TaskScheduler,
    ) -> Result<Vec<Task>> {
        let tasks = store.tasks().list(None).await.map_err(map_store_error)?;
        let mut recovered = Vec::new();

        for task in tasks {
            let needs_recovery = matches!(
                task.status,
                TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
            ) && !live_sessions.read().contains_key(&task.id)
                && !scheduler.is_tracked(&task.id);
            if !needs_recovery {
                continue;
            }

            let updated = store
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

            event_bus
                .publish_immediate(
                    task.id.clone(),
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: INTERRUPTED_RECOVERY_NOTICE.to_owned(),
                    },
                )
                .await?;

            // Re-read so `last_event_seq` reflects the persisted recovery Notice.
            let latest = store
                .tasks()
                .get(&task.id)
                .await
                .map_err(map_store_error)?
                .unwrap_or(updated);
            event_bus.broadcast_task_updated(latest.clone());
            recovered.push(latest);
        }

        Ok(recovered)
    }

    /// Reconstructs a concise context summary of the task's most recent `N` user and assistant
    /// messages from persisted SQLite events.
    ///
    /// Returns `Ok(None)` when the task has no prior textual messages to summarize.
    pub async fn build_context_summary(
        &self,
        store: &Store,
        task_id: &str,
    ) -> Result<Option<(String, usize)>> {
        self.build_context_summary_excluding(store, task_id, None)
            .await
    }

    /// Reconstructs a context summary while omitting an in-flight turn that was persisted
    /// before its provider session started, so the current prompt is not injected twice.
    pub async fn build_context_summary_excluding(
        &self,
        store: &Store,
        task_id: &str,
        exclude_turn_id: Option<&str>,
    ) -> Result<Option<(String, usize)>> {
        if self.config.summary_message_limit == 0 {
            return Ok(None);
        }

        let mut after_seq = 0u64;
        let mut all_events = Vec::new();
        loop {
            let page = store
                .events()
                .after(task_id, after_seq, EVENT_PAGE_LIMIT)
                .await
                .map_err(map_store_error)?;
            let count = page.len();
            if let Some(last) = page.last() {
                after_seq = last.seq;
            }
            all_events.extend(page);
            if count < EVENT_PAGE_LIMIT as usize {
                break;
            }
        }

        Ok(summarize_events(
            &all_events,
            exclude_turn_id,
            self.config.summary_message_limit,
            self.config.summary_max_chars_per_message,
            self.config.summary_max_total_chars,
        ))
    }

    /// Prepends a formatted context summary block before the caller's prompt content.
    pub fn prepend_context_summary(
        summary: String,
        mut content: Vec<ContentBlock>,
    ) -> Vec<ContentBlock> {
        let mut combined = Vec::with_capacity(content.len() + 1);
        combined.push(ContentBlock::Text { text: summary });
        combined.append(&mut content);
        combined
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MessageRole {
    User,
    Assistant,
}

#[derive(Debug)]
struct HistoryEntry {
    role: MessageRole,
    item_id: Option<String>,
    text: String,
}

fn summarize_events(
    events: &[braid_protocol::TaskEventEnvelope],
    exclude_turn_id: Option<&str>,
    max_messages: usize,
    max_chars_per_message: usize,
    max_total_chars: usize,
) -> Option<(String, usize)> {
    let mut history: Vec<HistoryEntry> = Vec::new();
    let mut assistant_index: HashMap<String, usize> = HashMap::new();

    for env in events {
        if exclude_turn_id.is_some_and(|turn_id| {
            env.turn_id.as_deref() == Some(turn_id)
                || matches!(&env.event, TaskEvent::TurnStarted { turn_id: event_turn, .. } if event_turn == turn_id)
        }) {
            continue;
        }
        match &env.event {
            TaskEvent::TurnStarted { content, .. } => {
                let text = extract_user_content_text(content);
                if !text.is_empty() {
                    history.push(HistoryEntry {
                        role: MessageRole::User,
                        item_id: None,
                        text,
                    });
                }
            }
            TaskEvent::MessageDelta { item_id, text } => {
                if let Some(&idx) = assistant_index.get(item_id) {
                    if let Some(entry) = history.get_mut(idx) {
                        entry.text.push_str(text);
                    }
                } else {
                    let idx = history.len();
                    assistant_index.insert(item_id.clone(), idx);
                    history.push(HistoryEntry {
                        role: MessageRole::Assistant,
                        item_id: Some(item_id.clone()),
                        text: text.clone(),
                    });
                }
            }
            _ => {}
        }
    }

    let cleaned: Vec<(MessageRole, String)> = history
        .into_iter()
        .filter_map(|entry| {
            let _ = entry.item_id;
            let collapsed = collapse_whitespace(&entry.text);
            if collapsed.is_empty() {
                None
            } else {
                Some((entry.role, collapsed))
            }
        })
        .collect();

    if cleaned.is_empty() {
        return None;
    }

    let start = cleaned.len().saturating_sub(max_messages);
    let recent = &cleaned[start..];

    let mut lines = Vec::with_capacity(recent.len() + 3);
    lines.push(CONTEXT_SUMMARY_HEADER.to_owned());
    lines.push(format!(
        "以下为本任务此前最近 {} 条对话摘要，请基于此上下文继续处理用户接下来的请求：",
        recent.len()
    ));

    let mut used_chars = lines.iter().map(|line| line.chars().count()).sum::<usize>();
    let mut included = 0usize;

    for (idx, (role, text)) in recent.iter().enumerate() {
        let label = match role {
            MessageRole::User => "用户",
            MessageRole::Assistant => "助手",
        };
        let snippet = truncate_chars(text, max_chars_per_message);
        let line = format!("{}. {}：{}", idx + 1, label, snippet);
        let line_len = line.chars().count() + 1;
        if included > 0 && used_chars + line_len > max_total_chars {
            break;
        }
        used_chars += line_len;
        lines.push(line);
        included += 1;
    }

    if included == 0 {
        return None;
    }

    // Update header count if total-char cap truncated some lines.
    if included != recent.len() {
        lines[1] = format!(
            "以下为本任务此前最近 {} 条对话摘要，请基于此上下文继续处理用户接下来的请求：",
            included
        );
    }
    lines.push("---".to_owned());

    Some((lines.join("\n"), included))
}

fn extract_user_content_text(content: &[ContentBlock]) -> String {
    let mut parts = Vec::new();
    for block in content {
        match block {
            ContentBlock::Text { text } => {
                let trimmed = text.trim();
                // Skip previously injected context summary blocks to avoid recursive nesting.
                if trimmed.is_empty() || trimmed.starts_with(CONTEXT_SUMMARY_HEADER) {
                    continue;
                }
                parts.push(trimmed.to_owned());
            }
            ContentBlock::FileRef { path, range } => match range {
                Some((start, end)) => parts.push(format!("@{path}:{start}-{end}")),
                None => parts.push(format!("@{path}")),
            },
            ContentBlock::Image { mime_type, .. } => {
                parts.push(format!("[图片:{mime_type}]"));
            }
        }
    }
    parts.join(" ")
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

#[cfg(test)]
mod tests {
    use braid_protocol::{
        ApprovalPolicy, BoardViewMode, ConversationDensity, Density, DiffViewMode, MergeStrategy,
        TaskEventEnvelope, Theme,
    };

    use super::*;

    fn sample_settings(idle_reclaim_minutes: u32) -> Settings {
        Settings {
            theme: Theme::System,
            density: Density::Compact,
            font_size: 13,
            enter_to_send: true,
            default_provider: None,
            default_approval_policy: ApprovalPolicy::Ask,
            max_concurrent_tasks: 0,
            idle_reclaim_minutes,
            external_editor: None,
            raw_log_retention_days: 14,
            locale: "zh-CN".into(),
            onboarded: false,
            close_to_tray: true,
            conversation_density: ConversationDensity::Compact,
            default_board_view: BoardViewMode::Columns,
            default_diff_mode: DiffViewMode::Unified,
            default_use_worktree: false,
            default_merge_strategy: MergeStrategy::NoFf,
            auto_check_updates: true,
            default_model: None,
            default_effort: None,
            worktree_root: None,
            custom_shortcuts: std::collections::BTreeMap::new(),
        }
    }

    #[test]
    fn crash_counter_trips_at_three_deduplicates_turn_and_resets_on_success() {
        let lifecycle = SessionLifecycle::new(LifecycleConfig::default());

        let d1 = lifecycle.record_crash("t1", Some("turn-1"));
        assert_eq!(d1.consecutive_crashes, 1);
        assert!(!d1.breaker_tripped);
        assert!(d1.can_auto_retry);

        // Duplicate error for the same turn does not double-count.
        let d1_dup = lifecycle.record_crash("t1", Some("turn-1"));
        assert_eq!(d1_dup.consecutive_crashes, 1);
        assert!(!d1_dup.breaker_tripped);

        let d2 = lifecycle.record_crash("t1", Some("turn-2"));
        assert_eq!(d2.consecutive_crashes, 2);
        assert!(!d2.breaker_tripped);
        assert!(lifecycle.can_auto_retry("t1"));

        let d3 = lifecycle.record_crash("t1", Some("turn-3"));
        assert_eq!(d3.consecutive_crashes, 3);
        assert!(d3.breaker_tripped);
        assert!(!d3.can_auto_retry);
        assert!(lifecycle.is_crash_circuit_open("t1"));

        // Completing a turn resets the crash counter and re-enables auto-retry.
        lifecycle.record_turn_success("t1");
        assert_eq!(lifecycle.consecutive_crashes("t1"), 0);
        assert!(!lifecycle.is_crash_circuit_open("t1"));
        assert!(lifecycle.can_auto_retry("t1"));
    }

    #[test]
    fn effective_idle_timeout_disables_when_zero_and_respects_override() {
        let default_lc = SessionLifecycle::new(LifecycleConfig::default());
        assert_eq!(default_lc.effective_idle_timeout(&sample_settings(0)), None);
        assert_eq!(
            default_lc.effective_idle_timeout(&sample_settings(15)),
            Some(Duration::from_secs(15 * 60))
        );

        let override_lc = SessionLifecycle::new(LifecycleConfig {
            idle_timeout_override: Some(Duration::from_millis(200)),
            ..Default::default()
        });
        assert_eq!(
            override_lc.effective_idle_timeout(&sample_settings(0)),
            None
        );
        assert_eq!(
            override_lc.effective_idle_timeout(&sample_settings(1)),
            Some(Duration::from_millis(200))
        );
    }

    #[test]
    fn summarize_events_coalesces_deltas_skips_prior_summaries_and_takes_last_n() {
        let make_env = |seq: u64, event: TaskEvent| TaskEventEnvelope {
            task_id: "t1".into(),
            seq,
            ts: seq as i64 * 100,
            turn_id: Some(format!("turn-{seq}")),
            event,
        };

        let events = vec![
            make_env(
                1,
                TaskEvent::TurnStarted {
                    turn_id: "turn-1".into(),
                    content: vec![
                        ContentBlock::Text {
                            text: format!("{CONTEXT_SUMMARY_HEADER}\n旧摘要\n---"),
                        },
                        ContentBlock::Text {
                            text: "记住暗号 MANGO-1".into(),
                        },
                    ],
                },
            ),
            make_env(
                2,
                TaskEvent::MessageDelta {
                    item_id: "m1".into(),
                    text: "已记住 ".into(),
                },
            ),
            make_env(
                3,
                TaskEvent::MessageDelta {
                    item_id: "m1".into(),
                    text: "MANGO-1。".into(),
                },
            ),
            make_env(
                4,
                TaskEvent::TurnStarted {
                    turn_id: "turn-2".into(),
                    content: vec![
                        ContentBlock::Text {
                            text: "修改端口为 8080".into(),
                        },
                        ContentBlock::FileRef {
                            path: "src/config.rs".into(),
                            range: Some((10, 20)),
                        },
                    ],
                },
            ),
            make_env(
                5,
                TaskEvent::MessageDelta {
                    item_id: "m2".into(),
                    text: "端口已改为 8080。".into(),
                },
            ),
        ];

        let (summary, count) = summarize_events(&events, None, 3, 200, 2_000).expect("summary");
        assert_eq!(count, 3);
        assert!(summary.starts_with(CONTEXT_SUMMARY_HEADER));
        assert!(!summary.contains("旧摘要"));
        assert!(summary.contains("已记住 MANGO-1。"));
        assert!(summary.contains("修改端口为 8080 @src/config.rs:10-20"));
        assert!(summary.contains("端口已改为 8080。"));
    }

    #[test]
    fn reclaim_candidates_returns_only_expired_sessions() {
        let lifecycle = SessionLifecycle::new(LifecycleConfig::default());
        let now = Instant::now();
        let old = now.checked_sub(Duration::from_secs(120)).unwrap_or(now);

        lifecycle.touch_activity_at("expired-task", old);
        lifecycle.touch_activity_at("fresh-task", now);

        let candidates = lifecycle.reclaim_candidates(
            &[
                "expired-task".into(),
                "fresh-task".into(),
                "untracked".into(),
            ],
            Duration::from_secs(60),
        );
        assert_eq!(candidates, vec!["expired-task".to_owned()]);
    }

    #[test]
    fn managed_turn_suppresses_auto_retry_until_cleared_on_takeover() {
        let lifecycle = SessionLifecycle::new(LifecycleConfig {
            auto_retry_on_crash: true,
            ..Default::default()
        });
        lifecycle.disable_auto_retry_for_turn("bot-task", "turn-managed");
        assert!(!lifecycle.can_auto_retry("bot-task"));

        let crash = lifecycle.record_crash("bot-task", Some("turn-managed"));
        assert!(!crash.breaker_tripped);
        assert!(!crash.can_auto_retry);

        // User starts a follow-up turn -> clears suppression and allows normal crash policy.
        lifecycle.clear_no_auto_retry("bot-task");
        lifecycle.record_turn_success("bot-task");
        assert!(lifecycle.can_auto_retry("bot-task"));
        let crash2 = lifecycle.record_crash("bot-task", Some("turn-user-2"));
        assert!(crash2.can_auto_retry);
    }
}
