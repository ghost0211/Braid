CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    workspace_id TEXT,
    provider TEXT,
    model TEXT,
    effort TEXT,
    approval_policy TEXT NOT NULL,
    repeat_kind TEXT NOT NULL,
    time_of_day TEXT NOT NULL,
    days_of_week_json TEXT NOT NULL,
    interval_minutes INTEGER,
    run_at INTEGER,
    timezone_offset_minutes INTEGER NOT NULL,
    enabled INTEGER NOT NULL,
    notify_mode TEXT NOT NULL,
    new_chat_each_run INTEGER NOT NULL,
    last_task_id TEXT,
    last_run_at INTEGER,
    last_run_status TEXT,
    next_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS scheduled_tasks_by_next_run
    ON scheduled_tasks (enabled, next_run_at)
    WHERE enabled = 1 AND next_run_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS scheduled_task_runs (
    id TEXT PRIMARY KEY NOT NULL,
    schedule_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
    task_id TEXT,
    triggered_by TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS scheduled_task_runs_by_schedule
    ON scheduled_task_runs (schedule_id, started_at DESC);
