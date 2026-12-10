use std::collections::HashMap;

use braid_protocol::{Comparison, ComparisonEntry, ComparisonStatus};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};

use crate::{Database, Result, StoreError, enum_column, enum_text, require_row};

const COMPARISON_COLUMNS: &str = "id, workspace_id, title, prompt_preview, base_branch, \
    use_worktree, status, winner_task_id, created_at, updated_at";

/// Persists multi-agent comparisons and their ordered candidate task entries.
pub struct Comparisons<'a>(pub(crate) &'a Database);

impl Comparisons<'_> {
    /// Lists all comparisons ordered by most recently updated first, with entries ordered by `position ASC`.
    pub async fn list(&self) -> Result<Vec<Comparison>> {
        self.0
            .run(|db| {
                let sql = format!(
                    "SELECT {COMPARISON_COLUMNS} FROM comparisons
                     ORDER BY updated_at DESC, id ASC"
                );
                let mut stmt = db.prepare(&sql)?;
                let mut comparisons: Vec<Comparison> = stmt
                    .query_map([], map_comparison_without_entries)?
                    .collect::<rusqlite::Result<_>>()?;
                if comparisons.is_empty() {
                    return Ok(comparisons);
                }

                let mut entry_stmt = db.prepare(
                    "SELECT comparison_id, task_id, position, label
                     FROM comparison_tasks
                     ORDER BY comparison_id ASC, position ASC",
                )?;
                let mut entries_by_comparison: HashMap<String, Vec<ComparisonEntry>> =
                    HashMap::new();
                let entry_rows = entry_stmt.query_map([], |row| {
                    let comparison_id: String = row.get("comparison_id")?;
                    let entry = map_entry(row)?;
                    Ok((comparison_id, entry))
                })?;
                for row in entry_rows {
                    let (comparison_id, entry) = row?;
                    entries_by_comparison
                        .entry(comparison_id)
                        .or_default()
                        .push(entry);
                }

                for comparison in &mut comparisons {
                    if let Some(entries) = entries_by_comparison.remove(&comparison.id) {
                        comparison.entries = entries;
                    }
                }
                Ok(comparisons)
            })
            .await
    }

    /// Loads one comparison by ID along with its candidate entries ordered by `position ASC`.
    pub async fn get(&self, id: &str) -> Result<Option<Comparison>> {
        let id = id.to_owned();
        self.0.run(move |db| get_comparison_in(db, &id)).await
    }

    /// Inserts a comparison and all of its `entries` atomically in a single SQLite transaction.
    pub async fn insert(&self, comparison: &Comparison) -> Result<()> {
        let comparison = comparison.clone();
        self.0
            .run(move |db| {
                let status = enum_text(&comparison.status)?;
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute(
                    "INSERT INTO comparisons (
                        id, workspace_id, title, prompt_preview, base_branch,
                        use_worktree, status, winner_task_id, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        comparison.id,
                        comparison.workspace_id,
                        comparison.title,
                        comparison.prompt_preview,
                        comparison.base_branch,
                        comparison.use_worktree,
                        status,
                        comparison.winner_task_id,
                        comparison.created_at,
                        comparison.updated_at,
                    ],
                )?;
                for entry in &comparison.entries {
                    tx.execute(
                        "INSERT INTO comparison_tasks (comparison_id, task_id, position, label)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![
                            comparison.id,
                            entry.task_id,
                            i64::from(entry.position),
                            entry.label,
                        ],
                    )?;
                }
                tx.commit()?;
                Ok(())
            })
            .await
    }

    /// Updates `status`, `winner_task_id`, and `updated_at` for an existing comparison and returns the updated row.
    pub async fn update_status(
        &self,
        id: &str,
        status: ComparisonStatus,
        winner_task_id: Option<String>,
        updated_at: i64,
    ) -> Result<Comparison> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                let status_str = enum_text(&status)?;
                let changed = db.execute(
                    "UPDATE comparisons
                     SET status = ?1,
                         winner_task_id = ?2,
                         updated_at = max(updated_at, ?3)
                     WHERE id = ?4",
                    params![status_str, winner_task_id, updated_at, id],
                )?;
                require_row(changed, "comparison", id.clone())?;
                get_comparison_in(db, &id)?.ok_or(StoreError::NotFound {
                    entity: "comparison",
                    id,
                })
            })
            .await
    }

    /// Deletes a comparison row (`comparison_tasks` rows cascade automatically). Returns whether a row existed.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.to_owned();
        self.0
            .run(move |db| Ok(db.execute("DELETE FROM comparisons WHERE id = ?1", [id])? > 0))
            .await
    }
}

fn get_comparison_in(db: &Connection, id: &str) -> Result<Option<Comparison>> {
    let sql = format!("SELECT {COMPARISON_COLUMNS} FROM comparisons WHERE id = ?1");
    let Some(mut comparison) = db
        .query_row(&sql, [id], map_comparison_without_entries)
        .optional()?
    else {
        return Ok(None);
    };

    let mut stmt = db.prepare(
        "SELECT task_id, position, label
         FROM comparison_tasks
         WHERE comparison_id = ?1
         ORDER BY position ASC",
    )?;
    let entries = stmt
        .query_map([id], map_entry)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    comparison.entries = entries;
    Ok(Some(comparison))
}

fn map_comparison_without_entries(row: &Row<'_>) -> rusqlite::Result<Comparison> {
    Ok(Comparison {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        title: row.get("title")?,
        prompt_preview: row.get("prompt_preview")?,
        base_branch: row.get("base_branch")?,
        use_worktree: row.get("use_worktree")?,
        status: enum_column(row, "status")?,
        winner_task_id: row.get("winner_task_id")?,
        entries: Vec::new(),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn map_entry(row: &Row<'_>) -> rusqlite::Result<ComparisonEntry> {
    let position: i64 = row.get("position")?;
    Ok(ComparisonEntry {
        task_id: row.get("task_id")?,
        position: u32::try_from(position).unwrap_or(0),
        label: row.get("label")?,
    })
}

#[cfg(test)]
mod tests {
    use braid_protocol::{Comparison, ComparisonEntry, ComparisonStatus};

    use crate::{
        Result, Store, StoreError, db,
        tests::{task, workspace},
    };

    fn sample_comparison(
        id: &str,
        workspace_id: &str,
        updated_at: i64,
        entries: Vec<ComparisonEntry>,
    ) -> Comparison {
        Comparison {
            id: id.into(),
            workspace_id: workspace_id.into(),
            title: format!("对比 {id}"),
            prompt_preview: "比较不同实现方案的性能与可读性".into(),
            base_branch: Some("main".into()),
            use_worktree: true,
            status: ComparisonStatus::Active,
            winner_task_id: None,
            entries,
            created_at: updated_at - 10,
            updated_at,
        }
    }

    #[tokio::test]
    async fn migration_0008_upgrades_v7_preserves_data_and_enforces_fks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db_path = dir.path().join("braid.db");
        let old = db::open_version_seven(&db_path)?;
        old.execute_batch(
            "INSERT INTO workspaces (id, name, path, is_git, created_at)
             VALUES ('ws-1', '旧项目', 'D:/旧 项目', 1, 100);
             INSERT INTO tasks (id, workspace_id, title, provider, approval_policy, status,
                 unread, cwd, diff_json, pinned, archived, created_at, updated_at)
             VALUES ('t-1', 'ws-1', '既有任务', 'agy', 'ask', 'idle', 0, 'D:/旧 项目',
                 '{\"files\":0,\"additions\":0,\"deletions\":0}', 0, 0, 100, 120);",
        )?;
        drop(old);

        for attempt in 0..2 {
            let store = Store::open_in(dir.path()).await?;
            assert_eq!(
                store.workspaces().get("ws-1").await?.unwrap().name,
                "旧项目"
            );
            assert_eq!(store.tasks().get("t-1").await?.unwrap().title, "既有任务");

            if attempt == 0 {
                let t2 = task("t-2", "ws-1");
                store.tasks().insert(&t2).await?;
                let cmp = sample_comparison(
                    "cmp-v8",
                    "ws-1",
                    500,
                    vec![
                        ComparisonEntry {
                            task_id: "t-1".into(),
                            position: 0,
                            label: "agy".into(),
                        },
                        ComparisonEntry {
                            task_id: "t-2".into(),
                            position: 1,
                            label: "codex".into(),
                        },
                    ],
                );
                store.comparisons().insert(&cmp).await?;
            } else {
                let loaded = store.comparisons().get("cmp-v8").await?.unwrap();
                assert_eq!(loaded.entries.len(), 2);
                assert_eq!(loaded.entries[0].task_id, "t-1");
                assert_eq!(loaded.entries[1].task_id, "t-2");
            }

            store
                .db
                .run(|conn| {
                    let version: u32 =
                        conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
                    assert_eq!(version, 8);
                    let fk: u32 = conn.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
                    assert_eq!(fk, 1);
                    Ok(())
                })
                .await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn comparisons_crud_ordering_and_task_deletion_cascades() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("ws-1")).await?;
        store.tasks().insert(&task("t-a", "ws-1")).await?;
        store.tasks().insert(&task("t-b", "ws-1")).await?;
        store.tasks().insert(&task("t-c", "ws-1")).await?;

        assert!(store.comparisons().list().await?.is_empty());
        assert_eq!(store.comparisons().get("missing").await?, None);
        assert!(!store.comparisons().delete("missing").await?);

        // Insert out of position order to verify list/get always sort entries by position ASC.
        let older = sample_comparison(
            "cmp-older",
            "ws-1",
            1_000,
            vec![
                ComparisonEntry {
                    task_id: "t-b".into(),
                    position: 1,
                    label: "Codex".into(),
                },
                ComparisonEntry {
                    task_id: "t-a".into(),
                    position: 0,
                    label: "agy".into(),
                },
            ],
        );
        let newer = sample_comparison(
            "cmp-newer",
            "ws-1",
            2_000,
            vec![
                ComparisonEntry {
                    task_id: "t-a".into(),
                    position: 0,
                    label: "agy".into(),
                },
                ComparisonEntry {
                    task_id: "t-c".into(),
                    position: 1,
                    label: "Mock".into(),
                },
            ],
        );
        store.comparisons().insert(&older).await?;
        store.comparisons().insert(&newer).await?;

        let list = store.comparisons().list().await?;
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, "cmp-newer");
        assert_eq!(list[1].id, "cmp-older");
        assert_eq!(
            list[1]
                .entries
                .iter()
                .map(|e| (e.position, e.task_id.as_str()))
                .collect::<Vec<_>>(),
            vec![(0, "t-a"), (1, "t-b")]
        );

        // Adopt t-a as winner of cmp-older, bumping updated_at ahead of cmp-newer.
        let adopted = store
            .comparisons()
            .update_status(
                "cmp-older",
                ComparisonStatus::Adopted,
                Some("t-a".into()),
                3_000,
            )
            .await?;
        assert_eq!(adopted.status, ComparisonStatus::Adopted);
        assert_eq!(adopted.winner_task_id.as_deref(), Some("t-a"));
        assert_eq!(store.comparisons().list().await?[0].id, "cmp-older");

        // Deleting winning task t-a cascades out of comparison_tasks AND sets winner_task_id to NULL.
        assert!(store.tasks().delete("t-a").await?);
        let after_delete = store.comparisons().get("cmp-older").await?.unwrap();
        assert_eq!(after_delete.winner_task_id, None);
        assert_eq!(after_delete.entries.len(), 1);
        assert_eq!(after_delete.entries[0].task_id, "t-b");

        let newer_after = store.comparisons().get("cmp-newer").await?.unwrap();
        assert_eq!(newer_after.entries.len(), 1);
        assert_eq!(newer_after.entries[0].task_id, "t-c");

        // Deleting comparison cascades its comparison_tasks rows cleanly.
        assert!(store.comparisons().delete("cmp-older").await?);
        assert_eq!(store.comparisons().get("cmp-older").await?, None);
        assert!(matches!(
            store
                .comparisons()
                .update_status("cmp-older", ComparisonStatus::Discarded, None, 4_000)
                .await,
            Err(StoreError::NotFound {
                entity: "comparison",
                ..
            })
        ));

        // Foreign key violation rejected when workspace does not exist.
        let bad_ws = sample_comparison("cmp-bad", "missing-ws", 5_000, vec![]);
        assert!(matches!(
            store.comparisons().insert(&bad_ws).await,
            Err(StoreError::Sqlite(_))
        ));

        // Deleting remaining tasks lets the workspace be removed, which cascades remaining comparisons.
        assert!(store.tasks().delete("t-b").await?);
        assert!(store.tasks().delete("t-c").await?);
        assert!(store.workspaces().delete("ws-1").await?);
        assert!(store.comparisons().list().await?.is_empty());
        Ok(())
    }
}
