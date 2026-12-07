use braid_protocol::Workspace;
use rusqlite::{OptionalExtension, Row, params};
use serde_json::Value;

use crate::{Database, Result, StoreError, optional_json_column, require_row};

/// Workspace and workspace-specific settings storage.
pub struct Workspaces<'a>(pub(crate) &'a Database);

impl Workspaces<'_> {
    /// Lists workspaces in creation order.
    pub async fn list(&self) -> Result<Vec<Workspace>> {
        self.0
            .run(|db| {
                let mut statement =
                    db.prepare("SELECT * FROM workspaces ORDER BY created_at, id")?;
                let rows = statement.query_map([], workspace_from_row)?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Returns the workspace if it exists.
    pub async fn get(&self, id: &str) -> Result<Option<Workspace>> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                Ok(db
                    .query_row(
                        "SELECT * FROM workspaces WHERE id = ?1",
                        [id],
                        workspace_from_row,
                    )
                    .optional()?)
            })
            .await
    }

    /// Creates a workspace. The path is unique within the local machine or a single SSH host.
    pub async fn insert(&self, workspace: &Workspace) -> Result<()> {
        let workspace = workspace.clone();
        self.0
            .run(move |db| {
                db.execute(
                    "INSERT INTO workspaces (id, name, path, is_git, default_provider, created_at, ssh_host_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        workspace.id,
                        workspace.name,
                        workspace.path,
                        workspace.is_git,
                        workspace.default_provider,
                        workspace.created_at,
                        workspace.ssh_host_id
                    ],
                )?;
                Ok(())
            })
            .await
    }

    /// Deletes an empty workspace and returns whether it existed.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.to_owned();
        self.0
            .run(move |db| Ok(db.execute("DELETE FROM workspaces WHERE id = ?1", [id])? > 0))
            .await
    }

    /// Reads the JSON settings of an existing workspace.
    pub async fn get_settings(&self, id: &str) -> Result<Option<Value>> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                db.query_row(
                    "SELECT settings_json FROM workspaces WHERE id = ?1",
                    [&id],
                    |row| optional_json_column(row, "settings_json"),
                )
                .optional()?
                .ok_or(StoreError::NotFound {
                    entity: "workspace",
                    id,
                })
            })
            .await
    }

    /// Replaces the JSON settings of an existing workspace.
    pub async fn update_settings(&self, id: &str, settings: &Value) -> Result<()> {
        let id = id.to_owned();
        let settings = settings.clone();
        self.0
            .run(move |db| {
                let changed = db.execute(
                    "UPDATE workspaces SET settings_json = ?2 WHERE id = ?1",
                    params![id, serde_json::to_string(&settings)?],
                )?;
                require_row(changed, "workspace", id)
            })
            .await
    }
}

fn workspace_from_row(row: &Row<'_>) -> rusqlite::Result<Workspace> {
    Ok(Workspace {
        id: row.get("id")?,
        name: row.get("name")?,
        path: row.get("path")?,
        ssh_host_id: row.get("ssh_host_id")?,
        is_git: row.get("is_git")?,
        default_provider: row.get("default_provider")?,
        created_at: row.get("created_at")?,
    })
}
