use braid_protocol::{ScheduledTask, ScheduledTaskRun};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};

use crate::{
    Database, Result, enum_column, enum_text, json_column, optional_enum_column, require_row,
};

const DEFAULT_RUN_LIMIT: u32 = 50;
const MAX_RUN_LIMIT: u32 = 500;

const SCHEDULE_COLUMNS: &str = "id, title, prompt, workspace_id, provider, model, effort, \
    approval_policy, repeat_kind, time_of_day, days_of_week_json, interval_minutes, run_at, \
    timezone_offset_minutes, enabled, notify_mode, new_chat_each_run, last_task_id, last_run_at, \
    last_run_status, next_run_at, created_at, updated_at";

const RUN_COLUMNS: &str =
    "id, schedule_id, task_id, triggered_by, status, error, started_at, finished_at";

/// Persists scheduled task definitions and their execution history.
pub struct Schedules<'a>(pub(crate) &'a Database);

impl Schedules<'_> {
    /// Lists all scheduled tasks, ordering enabled upcoming tasks first and newest updates next.
    pub async fn list(&self) -> Result<Vec<ScheduledTask>> {
        self.0
            .run(|db| {
                let sql = format!(
                    "SELECT {SCHEDULE_COLUMNS} FROM scheduled_tasks
                     ORDER BY enabled DESC,
                              CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END ASC,
                              next_run_at ASC,
                              updated_at DESC,
                              id ASC"
                );
                let mut stmt = db.prepare(&sql)?;
                let rows = stmt.query_map([], map_schedule)?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Loads one scheduled task by ID.
    pub async fn get(&self, id: &str) -> Result<Option<ScheduledTask>> {
        let id = id.to_owned();
        self.0.run(move |db| get_schedule_in(db, &id)).await
    }

    /// Inserts a newly created scheduled task.
    pub async fn insert(&self, schedule: &ScheduledTask) -> Result<()> {
        let schedule = schedule.clone();
        self.0
            .run(move |db| {
                let approval_policy = enum_text(&schedule.approval_policy)?;
                let repeat_kind = enum_text(&schedule.repeat_kind)?;
                let notify_mode = enum_text(&schedule.notify_mode)?;
                let effort = schedule.effort.as_ref().map(enum_text).transpose()?;
                let days_json = serde_json::to_string(&schedule.days_of_week)?;
                db.execute(
                    "INSERT INTO scheduled_tasks (
                        id, title, prompt, workspace_id, provider, model, effort,
                        approval_policy, repeat_kind, time_of_day, days_of_week_json,
                        interval_minutes, run_at, timezone_offset_minutes, enabled,
                        notify_mode, new_chat_each_run, last_task_id, last_run_at,
                        last_run_status, next_run_at, created_at, updated_at
                    ) VALUES (
                        ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                        ?8, ?9, ?10, ?11,
                        ?12, ?13, ?14, ?15,
                        ?16, ?17, ?18, ?19,
                        ?20, ?21, ?22, ?23
                    )",
                    params![
                        schedule.id,
                        schedule.title,
                        schedule.prompt,
                        schedule.workspace_id,
                        schedule.provider,
                        schedule.model,
                        effort,
                        approval_policy,
                        repeat_kind,
                        schedule.time_of_day,
                        days_json,
                        schedule.interval_minutes.map(i64::from),
                        schedule.run_at,
                        schedule.timezone_offset_minutes,
                        schedule.enabled,
                        notify_mode,
                        schedule.new_chat_each_run,
                        schedule.last_task_id,
                        schedule.last_run_at,
                        schedule.last_run_status,
                        schedule.next_run_at,
                        schedule.created_at,
                        schedule.updated_at,
                    ],
                )?;
                Ok(())
            })
            .await
    }

    /// Replaces mutable fields of an existing scheduled task and returns the saved row.
    pub async fn update(&self, schedule: &ScheduledTask) -> Result<ScheduledTask> {
        let schedule = schedule.clone();
        self.0
            .run(move |db| {
                let approval_policy = enum_text(&schedule.approval_policy)?;
                let repeat_kind = enum_text(&schedule.repeat_kind)?;
                let notify_mode = enum_text(&schedule.notify_mode)?;
                let effort = schedule.effort.as_ref().map(enum_text).transpose()?;
                let days_json = serde_json::to_string(&schedule.days_of_week)?;
                let changed = db.execute(
                    "UPDATE scheduled_tasks
                     SET title = ?1,
                         prompt = ?2,
                         workspace_id = ?3,
                         provider = ?4,
                         model = ?5,
                         effort = ?6,
                         approval_policy = ?7,
                         repeat_kind = ?8,
                         time_of_day = ?9,
                         days_of_week_json = ?10,
                         interval_minutes = ?11,
                         run_at = ?12,
                         timezone_offset_minutes = ?13,
                         enabled = ?14,
                         notify_mode = ?15,
                         new_chat_each_run = ?16,
                         next_run_at = ?17,
                         updated_at = max(updated_at, ?18)
                     WHERE id = ?19",
                    params![
                        schedule.title,
                        schedule.prompt,
                        schedule.workspace_id,
                        schedule.provider,
                        schedule.model,
                        effort,
                        approval_policy,
                        repeat_kind,
                        schedule.time_of_day,
                        days_json,
                        schedule.interval_minutes.map(i64::from),
                        schedule.run_at,
                        schedule.timezone_offset_minutes,
                        schedule.enabled,
                        notify_mode,
                        schedule.new_chat_each_run,
                        schedule.next_run_at,
                        schedule.updated_at,
                        schedule.id,
                    ],
                )?;
                require_row(changed, "scheduled_task", schedule.id.clone())?;
                get_schedule_in(db, &schedule.id)?.ok_or(crate::StoreError::NotFound {
                    entity: "scheduled_task",
                    id: schedule.id,
                })
            })
            .await
    }

    /// Deletes a scheduled task and cascades deletion to all of its run history records.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.to_owned();
        self.0
            .run(move |db| Ok(db.execute("DELETE FROM scheduled_tasks WHERE id = ?1", [id])? > 0))
            .await
    }

    /// Lists enabled schedules whose `next_run_at <= now_ms`.
    pub async fn list_due(&self, now_ms: i64) -> Result<Vec<ScheduledTask>> {
        self.0
            .run(move |db| {
                let sql = format!(
                    "SELECT {SCHEDULE_COLUMNS} FROM scheduled_tasks
                     WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?1
                     ORDER BY next_run_at ASC, id ASC"
                );
                let mut stmt = db.prepare(&sql)?;
                let rows = stmt.query_map([now_ms], map_schedule)?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Atomically advances a due schedule's `next_run_at` (or disables it for `once`) and inserts
    /// a `running` execution record in one immediate SQLite transaction to prevent duplicate fires.
    pub async fn claim_due_run(
        &self,
        schedule_id: &str,
        expected_next_run_at: i64,
        now_ms: i64,
        next_run_at_after: Option<i64>,
        disable_after: bool,
        run_id: &str,
    ) -> Result<Option<(ScheduledTask, ScheduledTaskRun)>> {
        let schedule_id = schedule_id.to_owned();
        let run_id = run_id.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let changed = tx.execute(
                    "UPDATE scheduled_tasks
                     SET next_run_at = ?1,
                         enabled = CASE WHEN ?2 THEN 0 ELSE enabled END,
                         last_run_at = ?3,
                         last_run_status = 'running',
                         updated_at = ?3
                     WHERE id = ?4
                       AND enabled = 1
                       AND next_run_at = ?5
                       AND next_run_at <= ?3",
                    params![
                        next_run_at_after,
                        disable_after,
                        now_ms,
                        schedule_id,
                        expected_next_run_at,
                    ],
                )?;
                if changed == 0 {
                    tx.commit()?;
                    return Ok(None);
                }

                let run = ScheduledTaskRun {
                    id: run_id,
                    schedule_id: schedule_id.clone(),
                    task_id: None,
                    triggered_by: "schedule".to_owned(),
                    status: "running".to_owned(),
                    error: None,
                    started_at: now_ms,
                    finished_at: None,
                };
                insert_run_in(&tx, &run)?;
                let updated = get_schedule_in(&tx, &schedule_id)?.ok_or_else(|| {
                    crate::StoreError::NotFound {
                        entity: "scheduled_task",
                        id: schedule_id.clone(),
                    }
                })?;
                tx.commit()?;
                Ok(Some((updated, run)))
            })
            .await
    }

    /// Records a manual (`run_now`) execution without altering `next_run_at` or `enabled`.
    pub async fn begin_manual_run(
        &self,
        schedule_id: &str,
        now_ms: i64,
        run_id: &str,
    ) -> Result<(ScheduledTask, ScheduledTaskRun)> {
        let schedule_id = schedule_id.to_owned();
        let run_id = run_id.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let changed = tx.execute(
                    "UPDATE scheduled_tasks
                     SET last_run_at = ?1,
                         last_run_status = 'running',
                         updated_at = ?1
                     WHERE id = ?2",
                    params![now_ms, schedule_id],
                )?;
                require_row(changed, "scheduled_task", schedule_id.clone())?;

                let run = ScheduledTaskRun {
                    id: run_id,
                    schedule_id: schedule_id.clone(),
                    task_id: None,
                    triggered_by: "manual".to_owned(),
                    status: "running".to_owned(),
                    error: None,
                    started_at: now_ms,
                    finished_at: None,
                };
                insert_run_in(&tx, &run)?;
                let updated = get_schedule_in(&tx, &schedule_id)?.ok_or_else(|| {
                    crate::StoreError::NotFound {
                        entity: "scheduled_task",
                        id: schedule_id.clone(),
                    }
                })?;
                tx.commit()?;
                Ok((updated, run))
            })
            .await
    }

    /// Links the dispatched task to a running record without marking it complete.
    pub async fn attach_run_task(
        &self,
        schedule_id: &str,
        run_id: &str,
        task_id: &str,
    ) -> Result<Option<ScheduledTask>> {
        let schedule_id = schedule_id.to_owned();
        let run_id = run_id.to_owned();
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let changed = tx.execute(
                    "UPDATE scheduled_task_runs SET task_id = ?1
                     WHERE id = ?2 AND schedule_id = ?3 AND status = 'running'",
                    params![task_id, run_id, schedule_id],
                )?;
                if changed != 0 {
                    tx.execute(
                        "UPDATE scheduled_tasks SET last_task_id = ?1
                         WHERE id = ?2 AND ?3 = (SELECT id FROM scheduled_task_runs
                             WHERE schedule_id = ?2 ORDER BY rowid DESC LIMIT 1)",
                        params![task_id, schedule_id, run_id],
                    )?;
                }
                let schedule = get_schedule_in(&tx, &schedule_id)?;
                tx.commit()?;
                Ok(schedule)
            })
            .await
    }

    /// Fails interrupted runs from the previous app process and returns affected schedules.
    pub async fn fail_stale_running_runs(
        &self,
        finished_at: i64,
        error_message: &str,
    ) -> Result<Vec<ScheduledTask>> {
        let error_message = error_message.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let schedules = {
                    let sql = format!(
                        "UPDATE scheduled_tasks
                         SET last_run_status = 'failed', updated_at = max(updated_at, ?1)
                         WHERE 'running' = (SELECT status FROM scheduled_task_runs
                             WHERE schedule_id = scheduled_tasks.id ORDER BY rowid DESC LIMIT 1)
                         RETURNING {SCHEDULE_COLUMNS}"
                    );
                    let mut stmt = tx.prepare(&sql)?;
                    let rows = stmt.query_map([finished_at], map_schedule)?;
                    rows.collect::<rusqlite::Result<_>>()?
                };
                tx.execute(
                    "UPDATE scheduled_task_runs SET status = 'failed', error = ?1, finished_at = ?2
                     WHERE status = 'running'",
                    params![error_message, finished_at],
                )?;
                tx.commit()?;
                Ok(schedules)
            })
            .await
    }

    /// Finalizes a running record and updates the schedule summary for its latest claim.
    pub async fn finish_run(
        &self,
        schedule_id: &str,
        run_id: &str,
        task_id: Option<&str>,
        status: &str,
        error: Option<&str>,
        finished_at: i64,
    ) -> Result<(Option<ScheduledTask>, Option<ScheduledTaskRun>)> {
        let schedule_id = schedule_id.to_owned();
        let run_id = run_id.to_owned();
        let task_id = task_id.map(str::to_owned);
        let status = status.to_owned();
        let error = error.map(str::to_owned);
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let changed = tx.execute(
                    "UPDATE scheduled_task_runs
                     SET task_id = COALESCE(?1, task_id),
                         status = ?2,
                         error = ?3,
                         finished_at = ?4
                     WHERE id = ?5 AND schedule_id = ?6 AND status = 'running'",
                    params![task_id, status, error, finished_at, run_id, schedule_id],
                )?;
                if changed == 0 {
                    tx.commit()?;
                    return Ok((None, None));
                }
                tx.execute(
                    "UPDATE scheduled_tasks
                     SET last_task_id = COALESCE(?1, last_task_id),
                         last_run_status = ?2,
                         updated_at = max(updated_at, ?3)
                     WHERE id = ?4 AND ?5 = (SELECT id FROM scheduled_task_runs
                         WHERE schedule_id = ?4 ORDER BY rowid DESC LIMIT 1)",
                    params![task_id, status, finished_at, schedule_id, run_id],
                )?;
                let schedule = get_schedule_in(&tx, &schedule_id)?;
                let run = get_run_in(&tx, &run_id)?;
                tx.commit()?;
                Ok((schedule, run))
            })
            .await
    }

    /// Lists execution history records for one scheduled task, newest first.
    pub async fn list_runs(
        &self,
        schedule_id: &str,
        limit: Option<u32>,
    ) -> Result<Vec<ScheduledTaskRun>> {
        let schedule_id = schedule_id.to_owned();
        let limit = limit.unwrap_or(DEFAULT_RUN_LIMIT).clamp(1, MAX_RUN_LIMIT);
        self.0
            .run(move |db| {
                let sql = format!(
                    "SELECT {RUN_COLUMNS} FROM scheduled_task_runs
                     WHERE schedule_id = ?1
                     ORDER BY started_at DESC, id DESC
                     LIMIT ?2"
                );
                let mut stmt = db.prepare(&sql)?;
                let rows = stmt.query_map(params![schedule_id, i64::from(limit)], map_run)?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }
}

fn get_schedule_in(db: &Connection, id: &str) -> Result<Option<ScheduledTask>> {
    let sql = format!("SELECT {SCHEDULE_COLUMNS} FROM scheduled_tasks WHERE id = ?1");
    Ok(db.query_row(&sql, [id], map_schedule).optional()?)
}

fn get_run_in(db: &Connection, id: &str) -> Result<Option<ScheduledTaskRun>> {
    let sql = format!("SELECT {RUN_COLUMNS} FROM scheduled_task_runs WHERE id = ?1");
    Ok(db.query_row(&sql, [id], map_run).optional()?)
}

fn insert_run_in(db: &Connection, run: &ScheduledTaskRun) -> Result<()> {
    db.execute(
        "INSERT INTO scheduled_task_runs (
            id, schedule_id, task_id, triggered_by, status, error, started_at, finished_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            run.id,
            run.schedule_id,
            run.task_id,
            run.triggered_by,
            run.status,
            run.error,
            run.started_at,
            run.finished_at,
        ],
    )?;
    Ok(())
}

fn map_schedule(row: &Row<'_>) -> rusqlite::Result<ScheduledTask> {
    let interval_raw: Option<i64> = row.get("interval_minutes")?;
    let interval_minutes = interval_raw
        .map(|val| {
            u32::try_from(val).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(11, val))
        })
        .transpose()?;
    Ok(ScheduledTask {
        id: row.get("id")?,
        title: row.get("title")?,
        prompt: row.get("prompt")?,
        workspace_id: row.get("workspace_id")?,
        provider: row.get("provider")?,
        model: row.get("model")?,
        effort: optional_enum_column(row, "effort")?,
        approval_policy: enum_column(row, "approval_policy")?,
        repeat_kind: enum_column(row, "repeat_kind")?,
        time_of_day: row.get("time_of_day")?,
        days_of_week: json_column(row, "days_of_week_json")?,
        interval_minutes,
        run_at: row.get("run_at")?,
        timezone_offset_minutes: row.get("timezone_offset_minutes")?,
        enabled: row.get("enabled")?,
        notify_mode: enum_column(row, "notify_mode")?,
        new_chat_each_run: row.get("new_chat_each_run")?,
        last_task_id: row.get("last_task_id")?,
        last_run_at: row.get("last_run_at")?,
        last_run_status: row.get("last_run_status")?,
        next_run_at: row.get("next_run_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn map_run(row: &Row<'_>) -> rusqlite::Result<ScheduledTaskRun> {
    Ok(ScheduledTaskRun {
        id: row.get("id")?,
        schedule_id: row.get("schedule_id")?,
        task_id: row.get("task_id")?,
        triggered_by: row.get("triggered_by")?,
        status: row.get("status")?,
        error: row.get("error")?,
        started_at: row.get("started_at")?,
        finished_at: row.get("finished_at")?,
    })
}

#[cfg(test)]
mod tests {
    use braid_protocol::{
        ApprovalPolicy, Effort, ScheduleNotifyMode, ScheduleRepeatKind, ScheduledTask,
    };

    use crate::{Result, Store, db};

    fn sample_schedule(id: &str) -> ScheduledTask {
        ScheduledTask {
            id: id.into(),
            title: format!("定时巡检 {id}"),
            prompt: "检查仓库近期改动并汇总风险点".into(),
            workspace_id: Some("ws-1".into()),
            provider: Some("agy".into()),
            model: Some("claude-sonnet".into()),
            effort: Some(Effort::High),
            approval_policy: ApprovalPolicy::AutoEdit,
            repeat_kind: ScheduleRepeatKind::Weekly,
            time_of_day: "09:30".into(),
            days_of_week: vec![1, 3, 5],
            interval_minutes: None,
            run_at: None,
            timezone_offset_minutes: 480,
            enabled: true,
            notify_mode: ScheduleNotifyMode::Important,
            new_chat_each_run: true,
            last_task_id: None,
            last_run_at: None,
            last_run_status: None,
            next_run_at: Some(1_000),
            created_at: 500,
            updated_at: 500,
        }
    }

    #[tokio::test]
    async fn migration_0006_is_idempotent_from_version_five() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db_path = dir.path().join("braid.db");
        let v5 = db::open_version_five(&db_path)?;
        v5.execute_batch(
            "INSERT INTO workspaces (id, name, path, is_git, default_provider, created_at, ssh_host_id, pinned, archived)
             VALUES ('ws-1', '主项目', 'D:/proj/Braid', 1, 'agy', 100, NULL, 1, 0);",
        )?;
        drop(v5);

        for attempt in 0..2 {
            let store = Store::open_in(dir.path()).await?;
            let ws = store.workspaces().get("ws-1").await?.unwrap();
            assert_eq!(ws.name, "主项目");
            assert!(ws.pinned);

            if attempt == 0 {
                store
                    .schedules()
                    .insert(&sample_schedule("sched-1"))
                    .await?;
            } else {
                let loaded = store.schedules().get("sched-1").await?.unwrap();
                assert_eq!(loaded.title, "定时巡检 sched-1");
                assert_eq!(loaded.days_of_week, vec![1, 3, 5]);
            }

            store
                .db
                .run(|conn| {
                    let version: u32 =
                        conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
                    assert_eq!(version, 6);
                    Ok(())
                })
                .await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn schedule_crud_atomic_claim_and_cascade_delete() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.schedules();

        assert!(repo.list().await?.is_empty());

        let mut sched = sample_schedule("sched-a");
        repo.insert(&sched).await?;
        assert_eq!(repo.get("sched-a").await?, Some(sched.clone()));

        let mut paused = sample_schedule("sched-b");
        paused.enabled = false;
        paused.next_run_at = None;
        repo.insert(&paused).await?;

        let all = repo.list().await?;
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, "sched-a");
        assert_eq!(all[1].id, "sched-b");

        // Due query only includes enabled schedules with next_run_at <= now.
        assert!(repo.list_due(999).await?.is_empty());
        assert_eq!(repo.list_due(1_000).await?.len(), 1);

        // First atomic claim succeeds and advances next_run_at; duplicate claim returns None.
        let claimed = repo
            .claim_due_run("sched-a", 1_000, 1_050, Some(2_000), false, "run-1")
            .await?;
        let (claimed_sched, run1) = claimed.expect("first claim should win");
        assert_eq!(claimed_sched.next_run_at, Some(2_000));
        assert_eq!(claimed_sched.last_run_status.as_deref(), Some("running"));
        assert_eq!(run1.triggered_by, "schedule");
        assert_eq!(run1.status, "running");

        let duplicate = repo
            .claim_due_run("sched-a", 1_000, 1_060, Some(2_000), false, "run-dup")
            .await?;
        assert!(duplicate.is_none());

        let (finished_sched, finished_run) = repo
            .finish_run("sched-a", "run-1", Some("task-1"), "succeeded", None, 1_200)
            .await?;
        assert_eq!(
            finished_sched.unwrap().last_task_id.as_deref(),
            Some("task-1")
        );
        assert_eq!(finished_run.unwrap().status, "succeeded");

        // Manual run does not alter next_run_at (still 2_000).
        let (manual_sched, run2) = repo.begin_manual_run("sched-a", 1_500, "run-2").await?;
        assert_eq!(manual_sched.next_run_at, Some(2_000));
        assert_eq!(run2.triggered_by, "manual");
        repo.finish_run("sched-a", "run-2", Some("task-2"), "succeeded", None, 1_600)
            .await?;

        let runs = repo.list_runs("sched-a", None).await?;
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].id, "run-2");
        assert_eq!(runs[1].id, "run-1");

        // Update schedule metadata.
        sched.title = "已更新定时任务".into();
        sched.next_run_at = Some(3_000);
        sched.updated_at = 2_000;
        let updated = repo.update(&sched).await?;
        assert_eq!(updated.title, "已更新定时任务");
        assert_eq!(repo.get("sched-a").await?.unwrap().next_run_at, Some(3_000));

        // Cascade delete removes scheduled_task_runs rows too.
        assert!(repo.delete("sched-a").await?);
        assert!(!repo.delete("sched-a").await?);
        assert!(repo.list_runs("sched-a", None).await?.is_empty());

        let remaining_runs: i64 = store
            .db
            .run(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM scheduled_task_runs WHERE schedule_id = 'sched-a'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .await?;
        assert_eq!(remaining_runs, 0);
        Ok(())
    }
}
