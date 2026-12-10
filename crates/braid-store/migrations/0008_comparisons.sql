CREATE TABLE IF NOT EXISTS comparisons (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt_preview TEXT NOT NULL,
    base_branch TEXT,
    use_worktree INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    winner_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comparisons_updated
    ON comparisons (updated_at DESC, id);

CREATE TABLE IF NOT EXISTS comparison_tasks (
    comparison_id TEXT NOT NULL REFERENCES comparisons(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    label TEXT NOT NULL,
    PRIMARY KEY (comparison_id, task_id),
    UNIQUE (comparison_id, position)
);

CREATE INDEX IF NOT EXISTS idx_comparison_tasks_task
    ON comparison_tasks (task_id);
