use braid_protocol::{StopReason, TaskId, TokenUsage, TurnId};
use rusqlite::{Connection, Row, params};

use crate::{Database, Result, enum_text, optional_enum_column, optional_json_column, require_row};

/// A stored prompt turn with its completion details and Git snapshots.
#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
    pub id: TurnId,
    pub task_id: TaskId,
    pub idx: u32,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub stop_reason: Option<StopReason>,
    pub baseline_tree: Option<String>,
    pub end_tree: Option<String>,
    pub usage: Option<TokenUsage>,
}

/// Removes the target turn and all subsequent turns in the caller's transaction.
pub(crate) fn truncate_from(db: &Connection, task_id: &str, idx: u32) -> Result<()> {
    db.execute(
        "DELETE FROM turns WHERE task_id = ?1 AND idx >= ?2",
        params![task_id, idx],
    )?;
    Ok(())
}

pub(crate) fn insert_turn(
    db: &Connection,
    task_id: &str,
    turn_id: &str,
    started_at: i64,
) -> Result<Turn> {
    Ok(db.query_row(
        "INSERT INTO turns (id, task_id, idx, started_at)
         SELECT ?1, ?2, coalesce(max(idx) + 1, 0), ?3 FROM turns WHERE task_id = ?2
         RETURNING *",
        params![turn_id, task_id, started_at],
        turn_from_row,
    )?)
}

pub(crate) fn finish_turn(
    db: &Connection,
    id: &str,
    ended_at: i64,
    reason: &StopReason,
    usage: Option<&TokenUsage>,
) -> Result<()> {
    let changed = db.execute(
        "UPDATE turns SET ended_at = ?2, stop_reason = ?3, usage_json = ?4 WHERE id = ?1",
        params![
            id,
            ended_at,
            enum_text(reason)?,
            usage.map(serde_json::to_string).transpose()?
        ],
    )?;
    require_row(changed, "turn", id.to_owned())
}

/// Turn metadata and Git snapshot storage.
pub struct Turns<'a>(pub(crate) &'a Database);

impl Turns<'_> {
    /// Starts a turn and assigns the next zero-based index within the task.
    pub async fn insert(&self, task_id: &str, turn_id: &str, started_at: i64) -> Result<Turn> {
        let task_id = task_id.to_owned();
        let turn_id = turn_id.to_owned();
        self.0
            .run(move |db| insert_turn(db, &task_id, &turn_id, started_at))
            .await
    }

    /// Records when and why a turn ended and its optional token usage.
    pub async fn finish(
        &self,
        id: &str,
        ended_at: i64,
        reason: StopReason,
        usage: Option<TokenUsage>,
    ) -> Result<()> {
        let id = id.to_owned();
        self.0
            .run(move |db| finish_turn(db, &id, ended_at, &reason, usage.as_ref()))
            .await
    }

    /// Lists the task's turns in index order.
    pub async fn list_by_task(&self, task_id: &str) -> Result<Vec<Turn>> {
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                let mut statement =
                    db.prepare("SELECT * FROM turns WHERE task_id = ?1 ORDER BY idx")?;
                let rows = statement.query_map([task_id], turn_from_row)?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Stores the supplied tree hashes. Omitted hashes retain their existing value.
    pub async fn set_trees(
        &self,
        id: &str,
        baseline_tree: Option<&str>,
        end_tree: Option<&str>,
    ) -> Result<()> {
        let id = id.to_owned();
        let baseline_tree = baseline_tree.map(str::to_owned);
        let end_tree = end_tree.map(str::to_owned);
        self.0
            .run(move |db| {
                let changed = db.execute(
                    "UPDATE turns SET baseline_tree = coalesce(?2, baseline_tree),
                    end_tree = coalesce(?3, end_tree) WHERE id = ?1",
                    params![id, baseline_tree, end_tree],
                )?;
                require_row(changed, "turn", id)
            })
            .await
    }
}

fn turn_from_row(row: &Row<'_>) -> rusqlite::Result<Turn> {
    Ok(Turn {
        id: row.get("id")?,
        task_id: row.get("task_id")?,
        idx: row.get("idx")?,
        started_at: row.get("started_at")?,
        ended_at: row.get("ended_at")?,
        stop_reason: optional_enum_column(row, "stop_reason")?,
        baseline_tree: row.get("baseline_tree")?,
        end_tree: row.get("end_tree")?,
        usage: optional_json_column(row, "usage_json")?,
    })
}
