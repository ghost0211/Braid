use braid_protocol::{TaskEvent, TaskEventEnvelope, TurnId};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::{Database, Result, StoreError, json_column, search};

const MAX_SEQUENCE: u64 = (1 << 53) - 1;

/// A pending event's optional turn ID, payload, and millisecond timestamp.
pub type EventInput = (Option<TurnId>, TaskEvent, i64);

/// The append-only event log for each task.
pub struct Events<'a>(pub(crate) &'a Database);

impl Events<'_> {
    /// Commits a batch in input order and returns envelopes with their assigned sequence numbers.
    /// Empty batches are a no-op. Once queued, a batch can commit even if its caller is cancelled.
    pub async fn append(
        &self,
        task_id: &str,
        events: Vec<EventInput>,
    ) -> Result<Vec<TaskEventEnvelope>> {
        if events.is_empty() {
            return Ok(Vec::new());
        }
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                // Reserve the write lock before reading the cursor, even with another Store open.
                let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let previous: Option<u64> = transaction
                    .query_row(
                        "SELECT last_event_seq FROM tasks WHERE id = ?1",
                        [&task_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                let Some(previous) = previous else {
                    return Err(StoreError::NotFound {
                        entity: "task",
                        id: task_id,
                    });
                };
                let last = previous
                    .checked_add(events.len() as u64)
                    .filter(|&seq| seq <= MAX_SEQUENCE)
                    .ok_or_else(|| StoreError::SequenceExhausted(task_id.clone()))?;
                let mut appended = Vec::with_capacity(events.len());
                {
                    let mut statement = transaction.prepare_cached(
                        "INSERT INTO events (task_id, seq, ts, turn_id, type, payload)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    )?;
                    for (seq, (turn_id, event, ts)) in (previous + 1..=last).zip(events) {
                        let payload = serde_json::to_value(&event)?;
                        let kind = payload
                            .get("type")
                            .and_then(serde_json::Value::as_str)
                            .ok_or(StoreError::JsonShape("an event type tag"))?;
                        statement.execute(params![
                            task_id,
                            seq,
                            ts,
                            turn_id,
                            kind,
                            serde_json::to_string(&payload)?
                        ])?;
                        appended.push(TaskEventEnvelope {
                            task_id: task_id.clone(),
                            seq,
                            ts,
                            turn_id,
                            event,
                        });
                    }
                }
                let activity = search::index_events(
                    &transaction,
                    &task_id,
                    appended.iter().map(|entry| (entry.seq, &entry.event)),
                )?;
                transaction.execute(
                    "UPDATE tasks SET last_event_seq = ?2,
                        last_activity = coalesce(?3, last_activity) WHERE id = ?1",
                    params![task_id, last, activity],
                )?;
                transaction.commit()?;
                Ok(appended)
            })
            .await
    }

    /// Returns up to `limit` events strictly after the given sequence, in ascending order.
    pub async fn after(
        &self,
        task_id: &str,
        after_seq: u64,
        limit: u32,
    ) -> Result<Vec<TaskEventEnvelope>> {
        if limit == 0 || after_seq >= MAX_SEQUENCE {
            return Ok(Vec::new());
        }
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                let mut statement = db.prepare_cached(
                    "SELECT * FROM events WHERE task_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
                )?;
                let rows = statement.query_map(params![task_id, after_seq, limit], |row| {
                    Ok(TaskEventEnvelope {
                        task_id: row.get("task_id")?,
                        seq: row.get("seq")?,
                        ts: row.get("ts")?,
                        turn_id: row.get("turn_id")?,
                        event: json_column(row, "payload")?,
                    })
                })?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }
}
