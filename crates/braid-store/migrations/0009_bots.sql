-- Migration 0009: Braid Bots persistence, atomic reservation, quota ledger, and redacted audit.
-- Preserves Bot history on workspace deletion and Step results on Task deletion (no ON DELETE CASCADE
-- from workspaces or tasks).

CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    name TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    workspace_name TEXT,
    ssh_host_id TEXT,
    workspace_missing INTEGER NOT NULL DEFAULT 0 CHECK (workspace_missing IN (0, 1)),
    config_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    memory_revision TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bots_workspace
    ON bots (workspace_id);

CREATE INDEX IF NOT EXISTS idx_bots_archived_updated
    ON bots (archived, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS bot_runs (
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id),
    request_id TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    mode TEXT NOT NULL CHECK (mode IN ('answer', 'plan')),
    goal TEXT NOT NULL,
    profile_revision INTEGER NOT NULL CHECK (profile_revision >= 1),
    memory_revision TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    base_branch TEXT,
    status TEXT NOT NULL CHECK (
        status IN (
            'planning',
            'awaitingPlan',
            'executing',
            'cancelling',
            'reconciling',
            'review',
            'accepted',
            'partial',
            'failed',
            'cancelled',
            'interrupted'
        )
    ),
    reason_code TEXT,
    error TEXT,
    frozen_config_json TEXT,
    plan_json TEXT,
    confirmed_digest TEXT,
    raw_plan_output TEXT,
    result_json TEXT,
    cancel_requested_at INTEGER,
    cancel_reason_code TEXT,
    accepted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (bot_id, request_id)
);

-- Enforces at most one slot-occupying Run per Bot (matching BotRunStatus::occupies_slot()).
CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_runs_active_slot
    ON bot_runs (bot_id)
    WHERE status IN ('planning', 'awaitingPlan', 'executing', 'cancelling', 'reconciling');

CREATE INDEX IF NOT EXISTS idx_bot_runs_bot_created
    ON bot_runs (bot_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_bot_runs_status_updated
    ON bot_runs (status, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS bot_steps (
    id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL REFERENCES bot_runs(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES bots(id),
    kind TEXT NOT NULL CHECK (kind IN ('coordinator', 'worker')),
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    plan_item_id TEXT,
    title TEXT NOT NULL,
    target_json TEXT NOT NULL,
    task_id TEXT,
    turn_id TEXT,
    after_seq INTEGER NOT NULL DEFAULT 0 CHECK (after_seq BETWEEN 0 AND 9007199254740991),
    status TEXT NOT NULL CHECK (
        status IN (
            'reserved',
            'preparing',
            'running',
            'waitingApproval',
            'waitingQuestion',
            'cancelling',
            'reconciling',
            'completed',
            'incomplete',
            'failed',
            'cancelled',
            'blocked',
            'interrupted'
        )
    ),
    stop_reason TEXT,
    reason_code TEXT,
    waiting_request_id TEXT,
    usage_json TEXT,
    usage_known INTEGER NOT NULL DEFAULT 0 CHECK (usage_known IN (0, 1)),
    usage_settled INTEGER NOT NULL DEFAULT 0 CHECK (usage_settled IN (0, 1)),
    settled_tokens INTEGER NOT NULL DEFAULT 0 CHECK (settled_tokens >= 0),
    summary TEXT,
    error TEXT,
    task_missing INTEGER NOT NULL DEFAULT 0 CHECK (task_missing IN (0, 1)),
    worktree_path TEXT,
    worktree_branch TEXT,
    diff_json TEXT,
    billing_day TEXT,
    launch_claimed INTEGER NOT NULL DEFAULT 0 CHECK (launch_claimed IN (0, 1)),
    launch_claimed_at INTEGER,
    cancel_requested_at INTEGER,
    started_at INTEGER,
    finished_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (run_id, ordinal)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_steps_task_id
    ON bot_steps (task_id)
    WHERE task_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_steps_run_plan_item
    ON bot_steps (run_id, plan_item_id)
    WHERE plan_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bot_steps_run_ordinal
    ON bot_steps (run_id, ordinal ASC);

CREATE INDEX IF NOT EXISTS idx_bot_steps_bot_billing_day
    ON bot_steps (bot_id, billing_day, status);

-- Redacted audit log: strictly stores IDs, action tags, revisions, reason codes, and timestamps.
-- Never stores prompts, rules, memory markdown, or raw model output.
CREATE TABLE IF NOT EXISTS bot_audit (
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id),
    run_id TEXT REFERENCES bot_runs(id) ON DELETE SET NULL,
    step_id TEXT REFERENCES bot_steps(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    revision INTEGER,
    reason_code TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_audit_bot_created
    ON bot_audit (bot_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_bot_audit_run_created
    ON bot_audit (run_id, created_at DESC, id DESC)
    WHERE run_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS bots_mark_workspace_missing
AFTER DELETE ON workspaces
BEGIN
    UPDATE bots
    SET workspace_missing = 1
    WHERE workspace_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS bot_steps_mark_task_missing
AFTER DELETE ON tasks
BEGIN
    UPDATE bot_steps
    SET task_missing = 1
    WHERE task_id = OLD.id;
END;
