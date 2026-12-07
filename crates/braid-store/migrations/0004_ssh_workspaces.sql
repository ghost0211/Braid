CREATE TABLE ssh_hosts (
    id TEXT PRIMARY KEY NOT NULL,
    config_json TEXT NOT NULL
);

CREATE TABLE workspaces_new (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    is_git INTEGER NOT NULL,
    default_provider TEXT,
    settings_json TEXT,
    created_at INTEGER NOT NULL,
    ssh_host_id TEXT
);

INSERT INTO workspaces_new (id, name, path, is_git, default_provider, settings_json, created_at)
SELECT id, name, path, is_git, default_provider, settings_json, created_at FROM workspaces;

DROP TABLE workspaces;
ALTER TABLE workspaces_new RENAME TO workspaces;

CREATE UNIQUE INDEX workspaces_local_path ON workspaces(path) WHERE ssh_host_id IS NULL;
CREATE UNIQUE INDEX workspaces_remote_path ON workspaces(ssh_host_id, path) WHERE ssh_host_id IS NOT NULL;
