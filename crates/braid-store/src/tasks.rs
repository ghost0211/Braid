use braid_protocol::{DiffStats, Effort, Task, TaskFilter, TaskPatch, TaskSnapshot, TaskStatus};
use rusqlite::{OptionalExtension, Row, params};

use crate::{
    Database, Result, StoreError, enum_column, enum_text, json_column, optional_enum_column,
    optional_json_column,
};

/// Task fields updated by the session manager. Nested options can clear matching database fields.
#[derive(Debug, Clone, Default)]
pub struct TaskRuntimePatch {
    pub status: Option<TaskStatus>,
    pub model: Option<Option<String>>,
    pub mode: Option<Option<String>>,
    pub effort: Option<Option<Effort>>,
    pub provider_session_id: Option<Option<String>>,
    pub diff_stats: Option<DiffStats>,
    pub unread: Option<bool>,
}

/// Task metadata storage.
pub struct Tasks<'a>(pub(crate) &'a Database);

impl Tasks<'_> {
    /// Lists tasks matching all supplied filters, with pinned and recently updated tasks first.
    /// The query matches a literal substring of the title with ASCII case folding.
    pub async fn list(&self, filter: Option<TaskFilter>) -> Result<Vec<Task>> {
        Ok(self
            .list_with_activity(filter)
            .await?
            .into_iter()
            .map(|snapshot| snapshot.task)
            .collect())
    }

    /// Lists matching tasks with their latest activity in the same database read.
    pub async fn list_with_activity(
        &self,
        filter: Option<TaskFilter>,
    ) -> Result<Vec<TaskSnapshot>> {
        self.0
            .run(move |db| {
                let filter = filter.unwrap_or(TaskFilter {
                    workspace_id: None,
                    provider: None,
                    status: None,
                    archived: None,
                    query: None,
                });
                let status = filter.status.as_ref().map(enum_text).transpose()?;
                let mut statement = db.prepare(
                    "SELECT * FROM tasks
                 WHERE (?1 IS NULL OR workspace_id = ?1) AND (?2 IS NULL OR provider = ?2)
                   AND (?3 IS NULL OR status = ?3) AND (?4 IS NULL OR archived = ?4)
                   AND (?5 IS NULL OR instr(lower(title), lower(?5)) > 0)
                 ORDER BY pinned DESC, updated_at DESC, id",
                )?;
                let rows = statement.query_map(
                    params![
                        filter.workspace_id,
                        filter.provider,
                        status,
                        filter.archived,
                        filter.query
                    ],
                    snapshot_from_row,
                )?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Returns the task if it exists.
    pub async fn get(&self, id: &str) -> Result<Option<Task>> {
        Ok(self
            .get_with_activity(id)
            .await?
            .map(|snapshot| snapshot.task))
    }

    /// Returns a task snapshot with its latest activity, if it exists.
    pub async fn get_with_activity(&self, id: &str) -> Result<Option<TaskSnapshot>> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                Ok(db
                    .query_row("SELECT * FROM tasks WHERE id = ?1", [id], snapshot_from_row)
                    .optional()?)
            })
            .await
    }

    /// Adds stored activity to task metadata without changing the metadata or event cursor.
    pub async fn with_activity(&self, task: Task) -> Result<TaskSnapshot> {
        self.0
            .run(move |db| {
                let last_activity = db
                    .query_row(
                        "SELECT last_activity FROM tasks WHERE id = ?1",
                        [&task.id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .flatten();
                Ok(TaskSnapshot {
                    task,
                    last_activity,
                })
            })
            .await
    }

    /// Creates a task with no event history and an initial `last_event_seq` of zero.
    pub async fn insert(&self, task: &Task) -> Result<()> {
        if task.last_event_seq != 0 {
            return Err(StoreError::InvalidInitialSequence);
        }
        let task = task.clone();
        self.0.run(move |db| {
            db.execute(
                "INSERT INTO tasks (id, workspace_id, title, provider, model, mode, effort,
                    approval_policy, status, unread, cwd, worktree_json, provider_session_id,
                    diff_json, pinned, archived, created_at, updated_at, parent_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
                params![task.id, task.workspace_id, task.title, task.provider, task.model, task.mode,
                    task.effort.as_ref().map(enum_text).transpose()?, enum_text(&task.approval_policy)?,
                    enum_text(&task.status)?, task.unread, task.cwd,
                    task.worktree.as_ref().map(serde_json::to_string).transpose()?,
                    task.provider_session_id, serde_json::to_string(&task.diff_stats)?,
                    task.pinned, task.archived, task.created_at, task.updated_at,
                    task.parent.as_ref().map(serde_json::to_string).transpose()?],
            )?;
            Ok(())
        }).await
    }

    /// Applies an IPC metadata patch and returns the updated task.
    pub async fn update(&self, id: &str, patch: TaskPatch) -> Result<Task> {
        let id = id.to_owned();
        self.0.run(move |db| {
            // Avoid changing the recency of a task on an empty patch.
            let updated = db.query_row(
                "UPDATE tasks SET title = coalesce(?2, title), pinned = coalesce(?3, pinned),
                    archived = coalesce(?4, archived), unread = coalesce(?5, unread),
                    approval_policy = coalesce(?6, approval_policy),
                    updated_at = CASE WHEN ?2 IS NULL AND ?3 IS NULL AND ?4 IS NULL AND ?5 IS NULL AND ?6 IS NULL
                        THEN updated_at ELSE max(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)) END
                 WHERE id = ?1 RETURNING *",
                params![id, patch.title, patch.pinned, patch.archived, patch.unread,
                    patch.approval_policy.as_ref().map(enum_text).transpose()?],
                task_from_row,
            ).optional()?;
            updated.ok_or(StoreError::NotFound { entity: "task", id })
        }).await
    }

    /// Atomically updates session state without overwriting metadata or the event cursor.
    pub async fn update_runtime(&self, id: &str, patch: TaskRuntimePatch) -> Result<Task> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                let effort_set = patch.effort.is_some();
                let effort_value = patch.effort.flatten().as_ref().map(enum_text).transpose()?;
                let updated = db
                    .query_row(
                        "UPDATE tasks SET status = coalesce(?2, status),
                    model = CASE WHEN ?3 THEN ?4 ELSE model END,
                    mode = CASE WHEN ?5 THEN ?6 ELSE mode END,
                    effort = CASE WHEN ?7 THEN ?8 ELSE effort END,
                    provider_session_id = CASE WHEN ?9 THEN ?10 ELSE provider_session_id END,
                    diff_json = coalesce(?11, diff_json), unread = coalesce(?12, unread),
                    updated_at = CASE WHEN ?2 IS NULL AND NOT (?3 OR ?5 OR ?7 OR ?9)
                        AND ?11 IS NULL AND ?12 IS NULL THEN updated_at
                        ELSE max(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)) END
                 WHERE id = ?1 RETURNING *",
                        params![
                            id,
                            patch.status.as_ref().map(enum_text).transpose()?,
                            patch.model.is_some(),
                            patch.model.flatten(),
                            patch.mode.is_some(),
                            patch.mode.flatten(),
                            effort_set,
                            effort_value,
                            patch.provider_session_id.is_some(),
                            patch.provider_session_id.flatten(),
                            patch
                                .diff_stats
                                .as_ref()
                                .map(serde_json::to_string)
                                .transpose()?,
                            patch.unread
                        ],
                        task_from_row,
                    )
                    .optional()?;
                updated.ok_or(StoreError::NotFound { entity: "task", id })
            })
            .await
    }

    /// Deletes the task and cascades to its turns and events. Returns whether the task existed.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.to_owned();
        self.0
            .run(move |db| Ok(db.execute("DELETE FROM tasks WHERE id = ?1", [id])? > 0))
            .await
    }

    /// Clears a task's worktree metadata after discard, resets `cwd` to `cwd`,
    /// clears `provider_session_id`, and resets `diff_json` to zero stats.
    pub async fn clear_worktree(&self, id: &str, cwd: &str) -> Result<Task> {
        let id = id.to_owned();
        let cwd = cwd.to_owned();
        let empty_diff = serde_json::to_string(&DiffStats {
            files: 0,
            additions: 0,
            deletions: 0,
        })?;
        self.0
            .run(move |db| {
                let updated = db
                    .query_row(
                        "UPDATE tasks SET cwd = ?2, worktree_json = NULL,
                            provider_session_id = NULL, diff_json = ?3,
                            updated_at = max(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
                         WHERE id = ?1 RETURNING *",
                        params![id, cwd, empty_diff],
                        task_from_row,
                    )
                    .optional()?;
                updated.ok_or(StoreError::NotFound { entity: "task", id })
            })
            .await
    }
}

fn snapshot_from_row(row: &Row<'_>) -> rusqlite::Result<TaskSnapshot> {
    Ok(TaskSnapshot {
        task: task_from_row(row)?,
        last_activity: row.get("last_activity")?,
    })
}

pub(crate) fn task_from_row(row: &Row<'_>) -> rusqlite::Result<Task> {
    Ok(Task {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        title: row.get("title")?,
        provider: row.get("provider")?,
        model: row.get("model")?,
        mode: row.get("mode")?,
        effort: optional_enum_column(row, "effort")?,
        approval_policy: enum_column(row, "approval_policy")?,
        status: enum_column(row, "status")?,
        unread: row.get("unread")?,
        cwd: row.get("cwd")?,
        worktree: optional_json_column(row, "worktree_json")?,
        provider_session_id: row.get("provider_session_id")?,
        diff_stats: json_column(row, "diff_json")?,
        pinned: row.get("pinned")?,
        archived: row.get("archived")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        last_event_seq: row.get("last_event_seq")?,
        parent: optional_json_column(row, "parent_json")?,
    })
}
