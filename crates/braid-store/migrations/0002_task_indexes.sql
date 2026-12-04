CREATE INDEX tasks_by_workspace ON tasks (workspace_id);
CREATE INDEX tasks_by_recency ON tasks (pinned DESC, updated_at DESC, id);
