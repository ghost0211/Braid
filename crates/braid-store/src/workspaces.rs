use braid_protocol::{ApprovalPolicy, Effort, Workspace, WorkspacePatch};
use rusqlite::{OptionalExtension, Row, params};
use serde_json::{Map, Value};

use crate::{Database, Result, StoreError, optional_json_column, require_row};

const KEY_DEFAULT_MODEL: &str = "defaultModel";
const KEY_DEFAULT_EFFORT: &str = "defaultEffort";
const KEY_DEFAULT_APPROVAL_POLICY: &str = "defaultApprovalPolicy";
const KEY_DEFAULT_USE_WORKTREE: &str = "defaultUseWorktree";
const KEY_ADDITIONAL_PATHS: &str = "additionalPaths";

#[derive(Default)]
struct WorkspaceDefaultOverrides {
    default_model: Option<String>,
    default_effort: Option<Effort>,
    default_approval_policy: Option<ApprovalPolicy>,
    default_use_worktree: Option<bool>,
    additional_paths: Vec<String>,
}

fn parse_workspace_defaults(settings_json: Option<&str>) -> WorkspaceDefaultOverrides {
    let Some(raw) = settings_json else {
        return WorkspaceDefaultOverrides::default();
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
        return WorkspaceDefaultOverrides::default();
    };
    let default_model = map
        .get(KEY_DEFAULT_MODEL)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let default_effort = map
        .get(KEY_DEFAULT_EFFORT)
        .cloned()
        .and_then(|value| serde_json::from_value::<Effort>(value).ok());
    let default_approval_policy = map
        .get(KEY_DEFAULT_APPROVAL_POLICY)
        .cloned()
        .and_then(|value| serde_json::from_value::<ApprovalPolicy>(value).ok());
    let default_use_worktree = map.get(KEY_DEFAULT_USE_WORKTREE).and_then(Value::as_bool);
    let additional_paths = map
        .get(KEY_ADDITIONAL_PATHS)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    WorkspaceDefaultOverrides {
        default_model,
        default_effort,
        default_approval_policy,
        default_use_worktree,
        additional_paths,
    }
}

fn build_insert_settings_json(workspace: &Workspace) -> Result<Option<String>> {
    let mut map = Map::new();
    if let Some(model) = workspace
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        map.insert(
            KEY_DEFAULT_MODEL.to_owned(),
            Value::String(model.to_owned()),
        );
    }
    if let Some(effort) = &workspace.default_effort {
        map.insert(KEY_DEFAULT_EFFORT.to_owned(), serde_json::to_value(effort)?);
    }
    if let Some(policy) = &workspace.default_approval_policy {
        map.insert(
            KEY_DEFAULT_APPROVAL_POLICY.to_owned(),
            serde_json::to_value(policy)?,
        );
    }
    if let Some(use_worktree) = workspace.default_use_worktree {
        map.insert(
            KEY_DEFAULT_USE_WORKTREE.to_owned(),
            Value::Bool(use_worktree),
        );
    }
    let additional: Vec<Value> = workspace
        .additional_paths
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .map(|p| Value::String(p.to_owned()))
        .collect();
    if !additional.is_empty() {
        map.insert(KEY_ADDITIONAL_PATHS.to_owned(), Value::Array(additional));
    }
    if map.is_empty() {
        Ok(None)
    } else {
        Ok(Some(serde_json::to_string(&Value::Object(map))?))
    }
}

fn patch_settings_json(existing: Option<&str>, patch: &WorkspacePatch) -> Result<Option<String>> {
    let mut map = existing
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|val| match val {
            Value::Object(obj) => Some(obj),
            _ => None,
        })
        .unwrap_or_default();

    if let Some(default_model) = &patch.default_model {
        match default_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(model) => {
                map.insert(
                    KEY_DEFAULT_MODEL.to_owned(),
                    Value::String(model.to_owned()),
                );
            }
            None => {
                map.remove(KEY_DEFAULT_MODEL);
            }
        }
    }
    if let Some(default_effort) = &patch.default_effort {
        match default_effort {
            Some(effort) => {
                map.insert(KEY_DEFAULT_EFFORT.to_owned(), serde_json::to_value(effort)?);
            }
            None => {
                map.remove(KEY_DEFAULT_EFFORT);
            }
        }
    }
    if let Some(default_policy) = &patch.default_approval_policy {
        match default_policy {
            Some(policy) => {
                map.insert(
                    KEY_DEFAULT_APPROVAL_POLICY.to_owned(),
                    serde_json::to_value(policy)?,
                );
            }
            None => {
                map.remove(KEY_DEFAULT_APPROVAL_POLICY);
            }
        }
    }
    if let Some(default_use_worktree) = &patch.default_use_worktree {
        match default_use_worktree {
            Some(flag) => {
                map.insert(KEY_DEFAULT_USE_WORKTREE.to_owned(), Value::Bool(*flag));
            }
            None => {
                map.remove(KEY_DEFAULT_USE_WORKTREE);
            }
        }
    }
    if let Some(additional_paths) = &patch.additional_paths {
        let cleaned: Vec<Value> = additional_paths
            .iter()
            .map(|p| p.trim())
            .filter(|p| !p.is_empty())
            .map(|p| Value::String(p.to_owned()))
            .collect();
        if cleaned.is_empty() {
            map.remove(KEY_ADDITIONAL_PATHS);
        } else {
            map.insert(KEY_ADDITIONAL_PATHS.to_owned(), Value::Array(cleaned));
        }
    }

    if map.is_empty() {
        Ok(None)
    } else {
        Ok(Some(serde_json::to_string(&Value::Object(map))?))
    }
}

/// Workspace and workspace-specific settings storage.
pub struct Workspaces<'a>(pub(crate) &'a Database);

impl Workspaces<'_> {
    /// Lists workspaces with pinned projects first, then in creation order.
    pub async fn list(&self) -> Result<Vec<Workspace>> {
        self.0
            .run(|db| {
                let mut statement =
                    db.prepare("SELECT * FROM workspaces ORDER BY pinned DESC, created_at, id")?;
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
                let settings_json = build_insert_settings_json(&workspace)?;
                db.execute(
                    "INSERT INTO workspaces (id, name, path, is_git, default_provider, settings_json, pinned, archived, created_at, ssh_host_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        workspace.id,
                        workspace.name,
                        workspace.path,
                        workspace.is_git,
                        workspace.default_provider,
                        settings_json,
                        workspace.pinned,
                        workspace.archived,
                        workspace.created_at,
                        workspace.ssh_host_id
                    ],
                )?;
                Ok(())
            })
            .await
    }

    /// Applies a metadata patch and returns the updated workspace.
    pub async fn update(&self, id: &str, patch: WorkspacePatch) -> Result<Workspace> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                let touch_settings = patch.default_model.is_some()
                    || patch.default_effort.is_some()
                    || patch.default_approval_policy.is_some()
                    || patch.default_use_worktree.is_some()
                    || patch.additional_paths.is_some();

                let next_settings_json = if touch_settings {
                    let existing_row: Option<Option<String>> = db
                        .query_row(
                            "SELECT settings_json FROM workspaces WHERE id = ?1",
                            [&id],
                            |row| row.get("settings_json"),
                        )
                        .optional()?;
                    let Some(existing_json) = existing_row else {
                        return Err(StoreError::NotFound {
                            entity: "workspace",
                            id,
                        });
                    };
                    patch_settings_json(existing_json.as_deref(), &patch)?
                } else {
                    None
                };

                let default_provider_set = patch.default_provider.is_some();
                let default_provider_value = patch.default_provider.flatten();
                let updated = db
                    .query_row(
                        "UPDATE workspaces SET
                            name = coalesce(?2, name),
                            default_provider = CASE WHEN ?3 THEN ?4 ELSE default_provider END,
                            pinned = coalesce(?5, pinned),
                            archived = coalesce(?6, archived),
                            settings_json = CASE WHEN ?7 THEN ?8 ELSE settings_json END
                         WHERE id = ?1 RETURNING *",
                        params![
                            id,
                            patch.name,
                            default_provider_set,
                            default_provider_value,
                            patch.pinned,
                            patch.archived,
                            touch_settings,
                            next_settings_json,
                        ],
                        workspace_from_row,
                    )
                    .optional()?;
                updated.ok_or(StoreError::NotFound {
                    entity: "workspace",
                    id,
                })
            })
            .await
    }

    /// Updates only the `is_git` flag of an existing workspace and returns the updated row.
    pub async fn set_is_git(&self, id: &str, is_git: bool) -> Result<Workspace> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                let updated = db
                    .query_row(
                        "UPDATE workspaces SET is_git = ?2 WHERE id = ?1 RETURNING *",
                        params![id, is_git],
                        workspace_from_row,
                    )
                    .optional()?;
                updated.ok_or(StoreError::NotFound {
                    entity: "workspace",
                    id,
                })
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
    let settings_json: Option<String> = row.get("settings_json")?;
    let defaults = parse_workspace_defaults(settings_json.as_deref());
    Ok(Workspace {
        id: row.get("id")?,
        name: row.get("name")?,
        path: row.get("path")?,
        ssh_host_id: row.get("ssh_host_id")?,
        is_git: row.get("is_git")?,
        default_provider: row.get("default_provider")?,
        pinned: row.get("pinned")?,
        archived: row.get("archived")?,
        created_at: row.get("created_at")?,
        default_model: defaults.default_model,
        default_effort: defaults.default_effort,
        default_approval_policy: defaults.default_approval_policy,
        default_use_worktree: defaults.default_use_worktree,
        additional_paths: defaults.additional_paths,
    })
}
