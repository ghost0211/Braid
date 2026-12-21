//! Pure Gregorian calendar scheduling math and background scheduled task runner.

use std::sync::Arc;
use std::time::Duration;

use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateScheduleInput, CreateTaskInput, Notification,
    ProviderStatus, ScheduleNotifyMode, ScheduleRepeatKind, ScheduledTask, ScheduledTaskRun,
    StopReason, Task, TaskEvent, TaskStatus, UpdateSchedulePatch, Workspace,
};
use braid_store::Store;
use tokio::sync::{Mutex, OnceCell, broadcast, watch};
use tokio::task::{JoinHandle, JoinSet};
use tracing::{debug, warn};
use ulid::Ulid;

use crate::error::{BraidError, Result};
use crate::event_bus::{CoreEvent, EventBus};
use crate::registry::ProviderRegistry;
use crate::session::SessionManager;
use crate::support::{map_store_error, now_ms};
use crate::workspace::{SCRATCH_WORKSPACE_ID, is_scratch_workspace_id};

/// Default interval between background scans for due scheduled tasks (15 seconds).
pub const DEFAULT_SCHEDULE_POLL_INTERVAL: Duration = Duration::from_secs(15);

const MS_PER_MINUTE: i64 = 60_000;
const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;
const MIN_INTERVAL_MINUTES: u32 = 5;
const DEFAULT_TIME_OF_DAY: &str = "09:00";
const DEFAULT_SCHEDULE_TITLE: &str = "定时任务";

/// Converts a proleptic Gregorian civil date `(year, month 1..=12, day 1..=31)` into
/// days since Unix epoch `1970-01-01` (Howard Hinnant's algorithm).
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Converts days since Unix epoch `1970-01-01` into proleptic Gregorian `(year, month, day)`
/// (Howard Hinnant's algorithm).
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

/// Returns ISO weekday (`1` = Monday .. `7` = Sunday) for days since `1970-01-01` (Thursday = 4).
pub fn weekday_from_days(days: i64) -> u8 {
    ((days + 3).rem_euclid(7) + 1) as u8
}

/// Parses a 24-hour `"HH:MM"` string into `(hour, minute)`.
pub fn parse_time_of_day(raw: &str) -> Result<(u32, u32)> {
    let trimmed = raw.trim();
    let Some((h_str, m_str)) = trimmed.split_once(':') else {
        return Err(BraidError::new(
            "invalid_input",
            format!("时间格式无效：'{raw}'，请使用 HH:MM（24 小时制）"),
        ));
    };
    let hour: u32 = h_str.parse().map_err(|_| {
        BraidError::new(
            "invalid_input",
            format!("时间格式无效：'{raw}'，请使用 HH:MM（24 小时制）"),
        )
    })?;
    let minute: u32 = m_str.parse().map_err(|_| {
        BraidError::new(
            "invalid_input",
            format!("时间格式无效：'{raw}'，请使用 HH:MM（24 小时制）"),
        )
    })?;
    if hour > 23 || minute > 59 {
        return Err(BraidError::new(
            "invalid_input",
            format!("时间超出范围：'{raw}'，小时需在 00-23、分钟需在 00-59"),
        ));
    }
    Ok((hour, minute))
}

/// Computes the next UTC epoch millisecond timestamp strictly greater than `now_ms`
/// when `schedule` should trigger, or `None` when disabled or expired.
pub fn compute_next_run_at(schedule: &ScheduledTask, now_ms: i64) -> Option<i64> {
    if !schedule.enabled {
        return None;
    }

    let offset_ms = i64::from(schedule.timezone_offset_minutes.clamp(-840, 840)) * MS_PER_MINUTE;
    let local_ms = now_ms.saturating_add(offset_ms);
    let local_day = local_ms.div_euclid(MS_PER_DAY);
    let local_ms_of_day = local_ms.rem_euclid(MS_PER_DAY);

    let (hour, minute) = parse_time_of_day(&schedule.time_of_day).unwrap_or((9, 0));
    let target_ms_of_day = (i64::from(hour) * 60 + i64::from(minute)) * MS_PER_MINUTE;

    match schedule.repeat_kind {
        ScheduleRepeatKind::Daily => {
            let day = if target_ms_of_day > local_ms_of_day {
                local_day
            } else {
                local_day + 1
            };
            Some(day * MS_PER_DAY + target_ms_of_day - offset_ms)
        }
        ScheduleRepeatKind::Weekdays => {
            let mut day = if target_ms_of_day > local_ms_of_day {
                local_day
            } else {
                local_day + 1
            };
            while matches!(weekday_from_days(day), 6 | 7) {
                day += 1;
            }
            Some(day * MS_PER_DAY + target_ms_of_day - offset_ms)
        }
        ScheduleRepeatKind::Weekly => {
            let mut days = normalize_days_of_week(&schedule.days_of_week);
            if days.is_empty() {
                let fallback_day = if schedule.created_at > 0 {
                    schedule
                        .created_at
                        .saturating_add(offset_ms)
                        .div_euclid(MS_PER_DAY)
                } else {
                    local_day
                };
                days.push(weekday_from_days(fallback_day));
            }
            for delta in 0..=7 {
                let day = local_day + delta;
                if days.contains(&weekday_from_days(day)) {
                    let candidate = day * MS_PER_DAY + target_ms_of_day - offset_ms;
                    if candidate > now_ms {
                        return Some(candidate);
                    }
                }
            }
            None
        }
        ScheduleRepeatKind::Hourly => {
            let local_hour_start = local_ms.div_euclid(MS_PER_HOUR) * MS_PER_HOUR;
            let mut candidate_local = local_hour_start + i64::from(minute) * MS_PER_MINUTE;
            if candidate_local <= local_ms {
                candidate_local += MS_PER_HOUR;
            }
            Some(candidate_local - offset_ms)
        }
        ScheduleRepeatKind::IntervalMinutes => {
            let minutes = i64::from(
                schedule
                    .interval_minutes
                    .unwrap_or(60)
                    .max(MIN_INTERVAL_MINUTES),
            );
            Some(now_ms.saturating_add(minutes * MS_PER_MINUTE))
        }
        ScheduleRepeatKind::Once => schedule.run_at.filter(|&ts| ts > now_ms),
    }
}

fn normalize_days_of_week(days: &[u8]) -> Vec<u8> {
    let mut normalized: Vec<u8> = days
        .iter()
        .copied()
        .filter(|&d| (1..=7).contains(&d))
        .collect();
    normalized.sort_unstable();
    normalized.dedup();
    normalized
}

fn derive_schedule_title(explicit: Option<&str>, prompt: &str) -> String {
    if let Some(trimmed) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return trimmed.to_owned();
    }
    for line in prompt.lines() {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            return collapsed.chars().take(40).collect();
        }
    }
    DEFAULT_SCHEDULE_TITLE.to_owned()
}

fn normalize_workspace_id(raw: Option<String>) -> Option<String> {
    raw.map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty() && !is_scratch_workspace_id(v))
}

fn normalize_optional_str(raw: Option<String>) -> Option<String> {
    raw.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

/// Manages scheduled task CRUD, manual runs, and the background Tokio trigger loop.
#[derive(Clone)]
pub struct ScheduleRunner {
    store: Store,
    registry: Arc<ProviderRegistry>,
    event_bus: Arc<EventBus>,
    sessions: Arc<SessionManager>,
    shutdown_rx: watch::Receiver<bool>,
    watchers: Arc<Mutex<JoinSet<()>>>,
    recovered: Arc<OnceCell<()>>,
}

struct DispatchedRun {
    task_id: String,
    after_seq: u64,
    turn_id: Option<String>,
}

impl DispatchedRun {
    fn matches_turn(&self, turn_id: &str) -> bool {
        self.turn_id.as_deref().is_none_or(|id| id == turn_id)
    }

    fn terminal_task(&self, task: &Task) -> Option<RunCompletion> {
        if task.id != self.task_id
            || (self.turn_id.is_some() && task.last_event_seq <= self.after_seq)
        {
            return None;
        }
        let (status, error) = match task.status {
            TaskStatus::Failed => ("failed", Some("会话执行失败")),
            TaskStatus::Cancelled => ("cancelled", None),
            TaskStatus::Disconnected => ("failed", Some("会话已断开")),
            _ => return None,
        };
        Some(RunCompletion {
            status,
            error: error.map(str::to_owned),
            finished_at: task.updated_at,
        })
    }
}

struct RunCompletion {
    status: &'static str,
    error: Option<String>,
    finished_at: i64,
}

impl RunCompletion {
    fn from_turn(reason: StopReason, finished_at: i64) -> Self {
        let (status, error) = match reason {
            StopReason::Cancelled => ("cancelled", None),
            StopReason::Error => ("failed", Some("会话执行失败".to_owned())),
            StopReason::EndTurn | StopReason::MaxTokens | StopReason::Refusal => {
                ("succeeded", None)
            }
        };
        Self {
            status,
            error,
            finished_at,
        }
    }
}

impl ScheduleRunner {
    /// Creates a new schedule runner sharing core persistence and session services.
    pub(crate) fn new(
        store: Store,
        registry: Arc<ProviderRegistry>,
        event_bus: Arc<EventBus>,
        sessions: Arc<SessionManager>,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Self {
        Self {
            store,
            registry,
            event_bus,
            sessions,
            shutdown_rx,
            watchers: Arc::new(Mutex::new(JoinSet::new())),
            recovered: Arc::new(OnceCell::new()),
        }
    }

    /// Spawns the background Tokio scheduling loop that scans for due tasks until `shutdown_rx` signals `true`.
    pub(crate) fn spawn_loop(
        &self,
        poll_interval: Duration,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> JoinHandle<()> {
        let runner = self.clone();
        let interval = poll_interval.max(Duration::from_millis(10));
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // Consume immediate first tick so startup finishes registering providers before the first scan.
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
                        match runner.tick_once(now_ms()).await {
                            Ok(count) if count > 0 => {
                                debug!(triggered = count, "Executed due scheduled tasks");
                            }
                            Ok(_) => {}
                            Err(err) => {
                                warn!(error = %err, "Scheduled task scan tick failed");
                            }
                        }
                    }
                }
            }
        })
    }

    /// Marks executions interrupted by the previous app process as failed once per startup.
    pub(crate) async fn recover_interrupted_runs(&self) -> Result<()> {
        self.recovered
            .get_or_try_init(|| async {
                let schedules = self
                    .store
                    .schedules()
                    .fail_stale_running_runs(now_ms(), "应用退出时任务尚未完成")
                    .await
                    .map_err(map_store_error)?;
                for schedule in schedules {
                    self.event_bus.broadcast_schedule_updated(schedule);
                }
                Ok(())
            })
            .await
            .copied()
    }

    /// Waits for running listeners to observe the shared shutdown signal.
    pub(crate) async fn join_watchers(&self) {
        let mut watchers = self.watchers.lock().await;
        while watchers.join_next().await.is_some() {}
    }

    /// Lists all persisted scheduled tasks.
    pub async fn list(&self) -> Result<Vec<ScheduledTask>> {
        self.store.schedules().list().await.map_err(map_store_error)
    }

    /// Validates, persists, and schedules a new scheduled task.
    pub async fn create(&self, input: CreateScheduleInput) -> Result<ScheduledTask> {
        let prompt = input.prompt.trim().to_owned();
        if prompt.is_empty() {
            return Err(BraidError::new("invalid_input", "任务说明不能为空"));
        }

        let workspace_id = normalize_workspace_id(input.workspace_id);
        if let Some(ws_id) = workspace_id.as_deref() {
            self.require_workspace(ws_id).await?;
        }

        let raw_time = input
            .time_of_day
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_TIME_OF_DAY);
        let (hour, minute) = parse_time_of_day(raw_time)?;
        let time_of_day = format!("{hour:02}:{minute:02}");

        let now = now_ms();
        let offset_minutes = input.timezone_offset_minutes.clamp(-840, 840);
        let enabled = input.enabled.unwrap_or(true);
        let mut days_of_week = normalize_days_of_week(input.days_of_week.as_deref().unwrap_or(&[]));
        if input.repeat_kind == ScheduleRepeatKind::Weekly && days_of_week.is_empty() {
            let local_day =
                (now + i64::from(offset_minutes) * MS_PER_MINUTE).div_euclid(MS_PER_DAY);
            days_of_week.push(weekday_from_days(local_day));
        }

        let interval_minutes = match input.repeat_kind {
            ScheduleRepeatKind::IntervalMinutes => Some(
                input
                    .interval_minutes
                    .unwrap_or(60)
                    .max(MIN_INTERVAL_MINUTES),
            ),
            ScheduleRepeatKind::Hourly => Some(60),
            _ => input.interval_minutes.map(|v| v.max(MIN_INTERVAL_MINUTES)),
        };

        if input.repeat_kind == ScheduleRepeatKind::Once && enabled && input.run_at.is_none() {
            return Err(BraidError::new(
                "invalid_input",
                "一次性定时任务需要指定运行时间",
            ));
        }

        let mut schedule = ScheduledTask {
            id: Ulid::generate().to_string(),
            title: derive_schedule_title(input.title.as_deref(), &prompt),
            prompt,
            workspace_id,
            provider: normalize_optional_str(input.provider),
            model: normalize_optional_str(input.model),
            effort: input.effort,
            approval_policy: input.approval_policy.unwrap_or(ApprovalPolicy::Ask),
            repeat_kind: input.repeat_kind,
            time_of_day,
            days_of_week,
            interval_minutes,
            run_at: input.run_at,
            timezone_offset_minutes: offset_minutes,
            enabled,
            notify_mode: input.notify_mode.unwrap_or(ScheduleNotifyMode::Important),
            new_chat_each_run: input.new_chat_each_run.unwrap_or(true),
            last_task_id: None,
            last_run_at: None,
            last_run_status: None,
            next_run_at: None,
            created_at: now,
            updated_at: now,
        };
        schedule.next_run_at = compute_next_run_at(&schedule, now);

        self.store
            .schedules()
            .insert(&schedule)
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_schedule_updated(schedule.clone());
        Ok(schedule)
    }

    /// Applies a partial update to an existing scheduled task and recalculates `next_run_at`.
    pub async fn update(
        &self,
        schedule_id: &str,
        patch: UpdateSchedulePatch,
    ) -> Result<ScheduledTask> {
        let mut schedule = self
            .store
            .schedules()
            .get(schedule_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Scheduled task '{schedule_id}' not found"),
                )
            })?;

        if let Some(prompt) = patch.prompt {
            let trimmed = prompt.trim().to_owned();
            if trimmed.is_empty() {
                return Err(BraidError::new("invalid_input", "任务说明不能为空"));
            }
            schedule.prompt = trimmed;
        }
        if let Some(title) = patch.title {
            schedule.title = derive_schedule_title(Some(&title), &schedule.prompt);
        }
        if let Some(workspace_id) = patch.workspace_id {
            let normalized = normalize_workspace_id(workspace_id);
            if let Some(ws_id) = normalized.as_deref() {
                self.require_workspace(ws_id).await?;
            }
            schedule.workspace_id = normalized;
        }
        if let Some(provider) = patch.provider {
            schedule.provider = normalize_optional_str(provider);
        }
        if let Some(model) = patch.model {
            schedule.model = normalize_optional_str(model);
        }
        if let Some(effort) = patch.effort {
            schedule.effort = effort;
        }
        if let Some(policy) = patch.approval_policy {
            schedule.approval_policy = policy;
        }
        if let Some(repeat_kind) = patch.repeat_kind {
            schedule.repeat_kind = repeat_kind;
        }
        if let Some(raw_time) = patch.time_of_day {
            let (hour, minute) = parse_time_of_day(&raw_time)?;
            schedule.time_of_day = format!("{hour:02}:{minute:02}");
        }
        if let Some(days) = patch.days_of_week {
            schedule.days_of_week = normalize_days_of_week(&days);
        }
        if let Some(interval) = patch.interval_minutes {
            schedule.interval_minutes = interval.map(|v| v.max(MIN_INTERVAL_MINUTES));
        }
        if let Some(run_at) = patch.run_at {
            schedule.run_at = run_at;
        }
        if let Some(offset) = patch.timezone_offset_minutes {
            schedule.timezone_offset_minutes = offset.clamp(-840, 840);
        }
        if let Some(enabled) = patch.enabled {
            schedule.enabled = enabled;
        }
        if let Some(notify_mode) = patch.notify_mode {
            schedule.notify_mode = notify_mode;
        }
        if let Some(new_chat_each_run) = patch.new_chat_each_run {
            schedule.new_chat_each_run = new_chat_each_run;
        }

        let now = now_ms();
        if schedule.repeat_kind == ScheduleRepeatKind::Weekly && schedule.days_of_week.is_empty() {
            let local_day = (now + i64::from(schedule.timezone_offset_minutes) * MS_PER_MINUTE)
                .div_euclid(MS_PER_DAY);
            schedule.days_of_week.push(weekday_from_days(local_day));
        }
        if schedule.repeat_kind == ScheduleRepeatKind::IntervalMinutes {
            schedule.interval_minutes = Some(
                schedule
                    .interval_minutes
                    .unwrap_or(60)
                    .max(MIN_INTERVAL_MINUTES),
            );
        }
        if schedule.repeat_kind == ScheduleRepeatKind::Once
            && schedule.enabled
            && schedule.run_at.is_none()
        {
            return Err(BraidError::new(
                "invalid_input",
                "一次性定时任务需要指定运行时间",
            ));
        }

        schedule.next_run_at = compute_next_run_at(&schedule, now);
        schedule.updated_at = now;

        let saved = self
            .store
            .schedules()
            .update(&schedule)
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_schedule_updated(saved.clone());
        Ok(saved)
    }

    /// Deletes a scheduled task and its run history.
    pub async fn delete(&self, schedule_id: &str) -> Result<()> {
        let deleted = self
            .store
            .schedules()
            .delete(schedule_id)
            .await
            .map_err(map_store_error)?;
        if !deleted {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Scheduled task '{schedule_id}' not found"),
            ));
        }
        self.event_bus
            .broadcast_schedule_deleted(schedule_id.to_owned());
        Ok(())
    }

    /// Lists historical runs for a scheduled task.
    pub async fn runs(
        &self,
        schedule_id: &str,
        limit: Option<u32>,
    ) -> Result<Vec<ScheduledTaskRun>> {
        let exists = self
            .store
            .schedules()
            .get(schedule_id)
            .await
            .map_err(map_store_error)?
            .is_some();
        if !exists {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Scheduled task '{schedule_id}' not found"),
            ));
        }
        self.store
            .schedules()
            .list_runs(schedule_id, limit)
            .await
            .map_err(map_store_error)
    }

    /// Triggers a scheduled task immediately without modifying its regular `next_run_at` cadence.
    pub async fn run_now(&self, schedule_id: &str) -> Result<ScheduledTaskRun> {
        self.recover_interrupted_runs().await?;
        let now = now_ms();
        let run_id = Ulid::generate().to_string();
        let (schedule, run) = self
            .store
            .schedules()
            .begin_manual_run(schedule_id, now, &run_id)
            .await
            .map_err(map_store_error)?;
        self.event_bus.broadcast_schedule_updated(schedule.clone());
        Ok(self.execute_claimed_run(&schedule, run).await)
    }

    /// Scans for all enabled schedules due at or before `now` and executes each at most once.
    pub async fn tick_once(&self, now: i64) -> Result<usize> {
        self.recover_interrupted_runs().await?;
        let due_list = self
            .store
            .schedules()
            .list_due(now)
            .await
            .map_err(map_store_error)?;
        let mut triggered = 0;

        for due in due_list {
            let Some(expected_next) = due.next_run_at else {
                continue;
            };
            let disable_after = due.repeat_kind == ScheduleRepeatKind::Once;
            let next_after = if disable_after {
                None
            } else {
                compute_next_run_at(&due, now)
            };
            let run_id = Ulid::generate().to_string();
            let claimed = self
                .store
                .schedules()
                .claim_due_run(
                    &due.id,
                    expected_next,
                    now,
                    next_after,
                    disable_after,
                    &run_id,
                )
                .await
                .map_err(map_store_error)?;

            if let Some((claimed_schedule, run)) = claimed {
                self.event_bus
                    .broadcast_schedule_updated(claimed_schedule.clone());
                let _ = self.execute_claimed_run(&claimed_schedule, run).await;
                triggered += 1;
            }
        }

        Ok(triggered)
    }

    async fn execute_claimed_run(
        &self,
        schedule: &ScheduledTask,
        mut run: ScheduledTaskRun,
    ) -> ScheduledTaskRun {
        if schedule.notify_mode == ScheduleNotifyMode::All {
            self.event_bus.broadcast_notification(Notification {
                kind: "info".into(),
                task_id: schedule.last_task_id.clone().unwrap_or_default(),
                message: format!("定时任务「{}」开始执行", schedule.title),
            });
        }

        let events = self.event_bus.subscribe();
        let dispatched = match self.dispatch_schedule_execution(schedule).await {
            Ok(dispatched) => dispatched,
            Err(err) => {
                warn!(schedule_id = %schedule.id, error = %err, "Scheduled task dispatch failed");
                let completion = RunCompletion {
                    status: "failed",
                    error: Some(err.message),
                    finished_at: now_ms(),
                };
                return self.complete_run(schedule, run, completion).await;
            }
        };

        run.task_id = Some(dispatched.task_id.clone());
        match self
            .store
            .schedules()
            .attach_run_task(&schedule.id, &run.id, &dispatched.task_id)
            .await
        {
            Ok(Some(saved)) => self.event_bus.broadcast_schedule_updated(saved),
            Ok(None) => return run, // The schedule was deleted during dispatch.
            Err(err) => {
                warn!(run_id = %run.id, error = %err, "Failed to link dispatched task to schedule run")
            }
        }

        let runner = self.clone();
        let schedule = schedule.clone();
        let tracked_run = run.clone();
        let mut watchers = self.watchers.lock().await;
        while watchers.try_join_next().is_some() {}
        watchers.spawn(async move {
            if let Some(completion) = runner.watch_run(dispatched, events).await {
                runner
                    .complete_run(&schedule, tracked_run, completion)
                    .await;
            }
        });
        run
    }

    async fn watch_run(
        &self,
        dispatched: DispatchedRun,
        mut events: broadcast::Receiver<CoreEvent>,
    ) -> Option<RunCompletion> {
        let mut shutdown = self.shutdown_rx.clone();
        let mut last_error = None;
        while !*shutdown.borrow() {
            tokio::select! {
                biased;
                _ = shutdown.changed() => return None,
                event = events.recv() => match event {
                    Ok(CoreEvent::TaskEvent(env))
                        if env.task_id == dispatched.task_id && env.seq > dispatched.after_seq =>
                    {
                        match env.event {
                            TaskEvent::TurnCompleted { turn_id, stop_reason, .. }
                                if dispatched.matches_turn(&turn_id) =>
                            {
                                return Some(RunCompletion::from_turn(stop_reason, env.ts));
                            }
                            TaskEvent::Error { message, .. } => last_error = Some((message, env.ts)),
                            _ => {}
                        }
                    }
                    Ok(CoreEvent::TaskUpdated(task)) => {
                        if let Some(mut completion) = dispatched.terminal_task(&task) {
                            if let Some((message, timestamp)) = last_error
                                && task.status == TaskStatus::Failed
                            {
                                completion.error = Some(message);
                                completion.finished_at = timestamp;
                            }
                            return Some(completion);
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Turn rows retain the exact completion time even if the event was dropped.
                        if let Ok(turns) = self.store.turns().list_by_task(&dispatched.task_id).await
                            && let Some(turn) = turns.into_iter().find(|turn| dispatched.matches_turn(&turn.id))
                            && let (Some(reason), Some(ended_at)) = (turn.stop_reason, turn.ended_at)
                        {
                            return Some(RunCompletion::from_turn(reason, ended_at));
                        }
                        if let Ok(task) = self.sessions.get_task(&dispatched.task_id).await
                            && let Some(completion) = dispatched.terminal_task(&task)
                        {
                            return Some(completion);
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => return None,
                    _ => {}
                }
            }
        }
        None
    }

    async fn complete_run(
        &self,
        schedule: &ScheduledTask,
        mut run: ScheduledTaskRun,
        completion: RunCompletion,
    ) -> ScheduledTaskRun {
        match self
            .store
            .schedules()
            .finish_run(
                &schedule.id,
                &run.id,
                run.task_id.as_deref(),
                completion.status,
                completion.error.as_deref(),
                completion.finished_at,
            )
            .await
        {
            Ok((saved_schedule, Some(saved_run))) => {
                if let Some(saved) = saved_schedule {
                    self.event_bus.broadcast_schedule_updated(saved);
                }
                run = saved_run;
                if schedule.notify_mode != ScheduleNotifyMode::Silent {
                    let (kind, result) = match run.status.as_str() {
                        "failed" => (
                            "error",
                            format!("执行失败：{}", run.error.as_deref().unwrap_or_default()),
                        ),
                        "cancelled" => ("info", "已取消".to_owned()),
                        _ => ("info", "已完成".to_owned()),
                    };
                    self.event_bus.broadcast_notification(Notification {
                        kind: kind.into(),
                        task_id: run
                            .task_id
                            .clone()
                            .or_else(|| schedule.last_task_id.clone())
                            .unwrap_or_default(),
                        message: format!("定时任务「{}」{result}", schedule.title),
                    });
                }
            }
            Ok((_, None)) => {}
            Err(err) => {
                warn!(run_id = %run.id, error = %err, "Failed to save scheduled run completion")
            }
        }
        run
    }

    async fn dispatch_schedule_execution(&self, schedule: &ScheduledTask) -> Result<DispatchedRun> {
        let content = vec![ContentBlock::Text {
            text: schedule.prompt.clone(),
        }];

        // Reuse the previous conversation when configured and still present & unarchived.
        if !schedule.new_chat_each_run
            && let Some(last_task_id) = schedule.last_task_id.as_deref()
            && let Some(existing) = self
                .store
                .tasks()
                .get(last_task_id)
                .await
                .map_err(map_store_error)?
            && !existing.archived
        {
            self.registry.ensure_enabled(&existing.provider)?;
            let (turn_id, after_seq) = self
                .sessions
                .prompt_with_cursor(&existing.id, content)
                .await?;
            return Ok(DispatchedRun {
                task_id: existing.id,
                after_seq,
                turn_id: Some(turn_id),
            });
        }

        let workspace = match schedule.workspace_id.as_deref() {
            Some(ws_id) if !is_scratch_workspace_id(ws_id) => {
                Some(self.require_workspace(ws_id).await?)
            }
            _ => None,
        };
        let provider_id = self
            .resolve_provider(schedule.provider.as_deref(), workspace.as_ref())
            .await?;
        self.registry.ensure_enabled(&provider_id)?;

        let task = self
            .sessions
            .create_task(CreateTaskInput {
                workspace_id: workspace
                    .as_ref()
                    .map(|ws| ws.id.clone())
                    .unwrap_or_else(|| SCRATCH_WORKSPACE_ID.to_owned()),
                provider: provider_id,
                model: schedule.model.clone(),
                mode: None,
                effort: schedule.effort.clone(),
                approval_policy: schedule.approval_policy.clone(),
                use_worktree: false,
                base_branch: None,
                title: Some(schedule.title.clone()),
                initial_prompt: content,
            })
            .await?;

        Ok(DispatchedRun {
            task_id: task.id,
            after_seq: 0,
            turn_id: None,
        })
    }

    async fn require_workspace(&self, workspace_id: &str) -> Result<Workspace> {
        self.store
            .workspaces()
            .get(workspace_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Workspace '{workspace_id}' not found"),
                )
            })
    }

    async fn resolve_provider(
        &self,
        explicit: Option<&str>,
        workspace: Option<&Workspace>,
    ) -> Result<String> {
        if let Some(provider_id) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(provider_id.to_owned());
        }

        let providers = self.registry.list().await;
        let is_scratch = workspace.is_none();
        let is_eligible = |id: &str, status: &ProviderStatus| {
            if !self.registry.is_enabled(id) || *status != ProviderStatus::Ready {
                return false;
            }
            if is_scratch {
                return true;
            }
            match workspace.and_then(|ws| ws.ssh_host_id.as_deref()) {
                Some(host_id) => id.starts_with(&format!("ssh:{host_id}:")),
                None => !id.starts_with("ssh:"),
            }
        };

        if let Some(ws_default) = workspace.and_then(|ws| ws.default_provider.as_deref())
            && providers
                .iter()
                .any(|info| info.id == ws_default && is_eligible(&info.id, &info.status))
        {
            return Ok(ws_default.to_owned());
        }

        if workspace.and_then(|ws| ws.ssh_host_id.as_deref()).is_none()
            && let Ok(settings) = self.store.settings().get().await
            && let Some(default_provider) = settings.default_provider.as_deref()
            && providers
                .iter()
                .any(|info| info.id == default_provider && is_eligible(&info.id, &info.status))
        {
            return Ok(default_provider.to_owned());
        }

        providers
            .iter()
            .find(|info| !info.id.starts_with("ssh:") && is_eligible(&info.id, &info.status))
            .or_else(|| {
                providers
                    .iter()
                    .find(|info| is_eligible(&info.id, &info.status))
            })
            .map(|info| info.id.clone())
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    "没有可用的 Agent Provider，请先在设置中启用并登录至少一个 Provider。",
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use braid_protocol::{
        ApprovalPolicy, ScheduleNotifyMode, ScheduleRepeatKind, ScheduledTask, UpdateSchedulePatch,
    };

    use super::*;

    fn utc_ms(year: i64, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> i64 {
        let days = days_from_civil(year, month, day);
        days * MS_PER_DAY
            + (i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second)) * 1_000
    }

    fn local_ms(
        year: i64,
        month: u32,
        day: u32,
        hour: u32,
        minute: u32,
        offset_minutes: i32,
    ) -> i64 {
        utc_ms(year, month, day, hour, minute, 0) - i64::from(offset_minutes) * MS_PER_MINUTE
    }

    fn base_schedule(repeat_kind: ScheduleRepeatKind) -> ScheduledTask {
        ScheduledTask {
            id: "sched-test".into(),
            title: "测试任务".into(),
            prompt: "执行测试".into(),
            workspace_id: None,
            provider: Some("mock".into()),
            model: None,
            effort: None,
            approval_policy: ApprovalPolicy::FullAuto,
            repeat_kind,
            time_of_day: "09:00".into(),
            days_of_week: vec![],
            interval_minutes: None,
            run_at: None,
            timezone_offset_minutes: 0,
            enabled: true,
            notify_mode: ScheduleNotifyMode::Important,
            new_chat_each_run: true,
            last_task_id: None,
            last_run_at: None,
            last_run_status: None,
            next_run_at: None,
            created_at: utc_ms(2026, 12, 7, 0, 0, 0),
            updated_at: utc_ms(2026, 12, 7, 0, 0, 0),
        }
    }

    #[test]
    fn gregorian_calendar_roundtrip_and_leap_years() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(weekday_from_days(0), 4); // 1970-01-01 Thursday

        // 2024 is a leap year: Feb 29 -> Mar 1 is +1 day.
        let feb29_2024 = days_from_civil(2024, 2, 29);
        assert_eq!(civil_from_days(feb29_2024), (2024, 2, 29));
        assert_eq!(civil_from_days(feb29_2024 + 1), (2024, 3, 1));
        assert_eq!(weekday_from_days(feb29_2024), 4); // 2024-02-29 Thursday

        // 2025 is not a leap year: Feb 28 -> Mar 1 is +1 day.
        let feb28_2025 = days_from_civil(2025, 2, 28);
        assert_eq!(civil_from_days(feb28_2025 + 1), (2025, 3, 1));

        // 2100 is divisible by 100 but not 400 (non-leap year).
        let feb28_2100 = days_from_civil(2100, 2, 28);
        assert_eq!(civil_from_days(feb28_2100 + 1), (2100, 3, 1));

        // 2000 is divisible by 400 (leap year).
        let feb29_2000 = days_from_civil(2000, 2, 29);
        assert_eq!(civil_from_days(feb29_2000), (2000, 2, 29));
        assert_eq!(civil_from_days(feb29_2000 + 1), (2000, 3, 1));
    }

    #[test]
    fn compute_next_run_daily_across_timezones_and_leap_day() {
        // UTC+8 (+480): 2024-02-28 23:30 local -> next daily 09:00 is 2024-02-29 09:00 local.
        let mut sched = base_schedule(ScheduleRepeatKind::Daily);
        sched.timezone_offset_minutes = 480;
        sched.time_of_day = "09:00".into();

        let now_before_leap = local_ms(2024, 2, 28, 23, 30, 480);
        let expected_leap = local_ms(2024, 2, 29, 9, 0, 480);
        assert_eq!(
            compute_next_run_at(&sched, now_before_leap),
            Some(expected_leap)
        );

        // On 2024-02-29 08:59 local -> same day 09:00.
        let now_same_day = local_ms(2024, 2, 29, 8, 59, 480);
        assert_eq!(
            compute_next_run_at(&sched, now_same_day),
            Some(expected_leap)
        );

        // On 2024-02-29 09:00 local (exact match) -> next day 2024-03-01 09:00 local.
        assert_eq!(
            compute_next_run_at(&sched, expected_leap),
            Some(local_ms(2024, 3, 1, 9, 0, 480))
        );

        // UTC-5 (-300): 2026-12-07 20:30 local (which is already 2026-12-08 01:30 UTC).
        sched.timezone_offset_minutes = -300;
        sched.time_of_day = "21:00".into();
        let ny_evening = local_ms(2026, 12, 7, 20, 30, -300);
        assert_eq!(
            compute_next_run_at(&sched, ny_evening),
            Some(local_ms(2026, 12, 7, 21, 0, -300))
        );
        let ny_after = local_ms(2026, 12, 7, 21, 5, -300);
        assert_eq!(
            compute_next_run_at(&sched, ny_after),
            Some(local_ms(2026, 12, 8, 21, 0, -300))
        );
    }

    #[test]
    fn compute_next_run_weekdays_skips_weekend() {
        let mut sched = base_schedule(ScheduleRepeatKind::Weekdays);
        sched.timezone_offset_minutes = 480;
        sched.time_of_day = "09:00".into();

        // 2026-12-04 is Friday. After 09:00 -> jumps over Sat (5) & Sun (6) to Mon 2026-12-07 09:00.
        let fri_evening = local_ms(2026, 12, 4, 18, 0, 480);
        assert_eq!(
            compute_next_run_at(&sched, fri_evening),
            Some(local_ms(2026, 12, 7, 9, 0, 480))
        );

        // Saturday morning -> Monday 09:00.
        let sat_morning = local_ms(2026, 12, 5, 8, 0, 480);
        assert_eq!(
            compute_next_run_at(&sched, sat_morning),
            Some(local_ms(2026, 12, 7, 9, 0, 480))
        );

        // Monday before 09:00 -> same Monday 09:00.
        let mon_early = local_ms(2026, 12, 7, 8, 30, 480);
        assert_eq!(
            compute_next_run_at(&sched, mon_early),
            Some(local_ms(2026, 12, 7, 9, 0, 480))
        );
    }

    #[test]
    fn compute_next_run_weekly_across_weeks_and_fallback_weekday() {
        let mut sched = base_schedule(ScheduleRepeatKind::Weekly);
        sched.timezone_offset_minutes = 480;
        sched.time_of_day = "10:00".into();
        sched.days_of_week = vec![1, 5]; // Mon & Fri

        // Monday 2026-12-07 10:30 -> Friday 2026-12-11 10:00.
        let mon_after = local_ms(2026, 12, 7, 10, 30, 480);
        assert_eq!(
            compute_next_run_at(&sched, mon_after),
            Some(local_ms(2026, 12, 11, 10, 0, 480))
        );

        // Friday 2026-12-11 10:00 (exact) -> next Monday 2026-12-14 10:00.
        let fri_exact = local_ms(2026, 12, 11, 10, 0, 480);
        assert_eq!(
            compute_next_run_at(&sched, fri_exact),
            Some(local_ms(2026, 12, 14, 10, 0, 480))
        );

        // Empty days_of_week falls back to created_at weekday (2026-12-07 = Monday).
        sched.days_of_week = vec![];
        sched.created_at = local_ms(2026, 12, 7, 12, 0, 480);
        assert_eq!(
            compute_next_run_at(&sched, mon_after),
            Some(local_ms(2026, 12, 14, 10, 0, 480))
        );
    }

    #[test]
    fn compute_next_run_hourly_interval_once_and_disabled() {
        // Hourly aligned to minute :15 across midnight.
        let mut hourly = base_schedule(ScheduleRepeatKind::Hourly);
        hourly.timezone_offset_minutes = -300;
        hourly.time_of_day = "09:15".into();
        let before_min = local_ms(2026, 12, 7, 23, 10, -300);
        assert_eq!(
            compute_next_run_at(&hourly, before_min),
            Some(local_ms(2026, 12, 7, 23, 15, -300))
        );
        let after_min = local_ms(2026, 12, 7, 23, 15, -300);
        assert_eq!(
            compute_next_run_at(&hourly, after_min),
            Some(local_ms(2026, 12, 8, 0, 15, -300))
        );

        // IntervalMinutes enforces minimum 5 minutes.
        let mut interval = base_schedule(ScheduleRepeatKind::IntervalMinutes);
        interval.interval_minutes = Some(2);
        let now = utc_ms(2026, 12, 7, 12, 0, 0);
        assert_eq!(
            compute_next_run_at(&interval, now),
            Some(now + 5 * MS_PER_MINUTE)
        );
        interval.interval_minutes = Some(30);
        assert_eq!(
            compute_next_run_at(&interval, now),
            Some(now + 30 * MS_PER_MINUTE)
        );

        // Once: future vs past.
        let mut once = base_schedule(ScheduleRepeatKind::Once);
        once.run_at = Some(now + 60_000);
        assert_eq!(compute_next_run_at(&once, now), Some(now + 60_000));
        once.run_at = Some(now);
        assert_eq!(compute_next_run_at(&once, now), None);
        once.run_at = Some(now - 1_000);
        assert_eq!(compute_next_run_at(&once, now), None);

        // Disabled always returns None.
        once.run_at = Some(now + 60_000);
        once.enabled = false;
        assert_eq!(compute_next_run_at(&once, now), None);
    }

    #[test]
    fn update_schedule_patch_distinguishes_omitted_vs_null() {
        let patch: UpdateSchedulePatch = serde_json::from_str(
            r#"{"workspaceId": null, "model": "gemini-4-neon", "enabled": false}"#,
        )
        .unwrap();
        assert_eq!(patch.workspace_id, Some(None));
        assert_eq!(patch.provider, None);
        assert_eq!(patch.model, Some(Some("gemini-4-neon".into())));
        assert_eq!(patch.enabled, Some(false));
    }
}
