CREATE TABLE workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    is_git INTEGER NOT NULL,
    default_provider TEXT,
    settings_json TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    mode TEXT,
    effort TEXT,
    approval_policy TEXT NOT NULL,
    status TEXT NOT NULL,
    unread INTEGER NOT NULL,
    cwd TEXT NOT NULL,
    worktree_json TEXT,
    provider_session_id TEXT,
    diff_json TEXT NOT NULL,
    pinned INTEGER NOT NULL,
    archived INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_event_seq BETWEEN 0 AND 9007199254740991)
);

CREATE TABLE turns (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL CHECK (idx >= 0),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    stop_reason TEXT,
    baseline_tree TEXT,
    end_tree TEXT,
    usage_json TEXT,
    UNIQUE (task_id, idx)
);

CREATE TABLE events (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
    ts INTEGER NOT NULL,
    turn_id TEXT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (task_id, seq)
) WITHOUT ROWID;

CREATE TABLE settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
);

CREATE TABLE provider_configs (
    provider_id TEXT PRIMARY KEY NOT NULL,
    config_json TEXT NOT NULL
);
