use braid_protocol::{TaskEvent, TaskEventEnvelope, TurnId};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::{Database, Result, StoreError, json_column, search, turns};

const MAX_SEQUENCE: u64 = (1 << 53) - 1;

/// A pending event's optional turn ID, payload, and millisecond timestamp.
pub type EventInput = (Option<TurnId>, TaskEvent, i64);

/// The persisted event log for each task.
pub struct Events<'a>(pub(crate) &'a Database);

impl Events<'_> {
    /// Commits a batch in input order and returns envelopes with their assigned sequence numbers.
    /// Empty batches are a no-op. Once queued, a batch can commit even if its caller is cancelled.
    pub async fn append(
        &self,
        task_id: &str,
        events: Vec<EventInput>,
    ) -> Result<Vec<TaskEventEnvelope>> {
        self.append_batch(task_id, events, false).await
    }

    /// Records historical (or pre-dispatch) turns and their events in one transaction.
    pub async fn append_history(
        &self,
        task_id: &str,
        events: Vec<EventInput>,
    ) -> Result<Vec<TaskEventEnvelope>> {
        self.append_batch(task_id, events, true).await
    }

    async fn append_batch(
        &self,
        task_id: &str,
        events: Vec<EventInput>,
        record_turns: bool,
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
                        if record_turns {
                            match &event {
                                TaskEvent::TurnStarted { turn_id, .. } => {
                                    turns::insert_turn(&transaction, &task_id, turn_id, ts)?;
                                }
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason,
                                    usage,
                                    ..
                                } => {
                                    turns::finish_turn(
                                        &transaction,
                                        turn_id,
                                        ts,
                                        stop_reason,
                                        usage.as_ref(),
                                    )?;
                                }
                                _ => {}
                            }
                        }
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

    /// Atomically removes a user turn and the rest of the event log, resetting the cursor.
    pub async fn truncate_from_turn(&self, task_id: &str, target_seq: u64) -> Result<()> {
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let idx = tx
                    .query_row(
                        "SELECT turns.idx FROM events JOIN turns
                 ON turns.task_id = events.task_id AND turns.id = events.turn_id
                 WHERE events.task_id = ?1 AND events.seq = ?2 AND events.type = 'turnStarted'",
                        params![task_id, target_seq],
                        |row| row.get(0),
                    )
                    .optional()?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "turn start event",
                        id: format!("{task_id}:{target_seq}"),
                    })?;
                tx.execute(
                    "DELETE FROM events WHERE task_id = ?1 AND seq >= ?2",
                    params![task_id, target_seq],
                )?;
                turns::truncate_from(&tx, &task_id, idx)?;

                // A message document can span batches. Rebuild from the retained prefix so
                // both search and the sidebar activity agree with the new history.
                tx.execute(
                    "DELETE FROM search_documents WHERE task_id = ?1 AND seq IS NOT NULL",
                    [&task_id],
                )?;
                let activity = {
                    let mut statement = tx.prepare(
                        "SELECT seq, payload FROM events WHERE task_id = ?1 AND type IN (
                        'turnStarted', 'messageDelta', 'reasoningDelta', 'toolCallStarted',
                        'toolCallUpdated', 'fileChanged', 'planUpdated', 'permissionRequested',
                        'permissionResolved', 'error', 'notice'
                    ) ORDER BY seq",
                    )?;
                    let mut rows = statement.query([&task_id])?;
                    let mut batch = Vec::with_capacity(256);
                    let mut activity = None;
                    loop {
                        for _ in 0..256 {
                            let Some(row) = rows.next()? else { break };
                            batch.push((row.get(0)?, json_column(row, "payload")?));
                        }
                        if batch.is_empty() {
                            break activity;
                        }
                        activity = search::index_events(
                            &tx,
                            &task_id,
                            batch.iter().map(|(seq, event)| (*seq, event)),
                        )?
                        .or(activity);
                        batch.clear();
                    }
                };
                tx.execute(
                    "UPDATE tasks SET last_event_seq = coalesce(
                    (SELECT max(seq) FROM events WHERE task_id = ?1), 0
                ), last_activity = ?2 WHERE id = ?1",
                    params![task_id, activity],
                )?;
                tx.commit()?;
                Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Store,
        tests::{task, workspace},
    };
    use braid_protocol::ContentBlock;

    #[tokio::test]
    async fn truncates_turns_events_cursor_and_search_in_one_transaction() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("target", "project")).await?;
        store.tasks().insert(&task("other", "project")).await?;
        for (id, turn, text) in [
            ("target", "keep", "keep this context"),
            ("target", "drop", "remove this context"),
            ("other", "untouched", "other context"),
        ] {
            store.turns().insert(id, turn, 1).await?;
            store
                .events()
                .append(
                    id,
                    vec![
                        (
                            Some(turn.into()),
                            TaskEvent::TurnStarted {
                                turn_id: turn.into(),
                                content: vec![ContentBlock::Text { text: text.into() }],
                            },
                            1,
                        ),
                        (
                            Some(turn.into()),
                            TaskEvent::MessageDelta {
                                item_id: format!("reply-{turn}"),
                                text: text.into(),
                            },
                            2,
                        ),
                    ],
                )
                .await?;
        }
        assert!(
            store
                .events()
                .truncate_from_turn("target", 2)
                .await
                .is_err()
        );
        assert_eq!(store.events().after("target", 0, 10).await?.len(), 4);
        store.events().truncate_from_turn("target", 3).await?;
        assert_eq!(store.turns().list_by_task("target").await?[0].id, "keep");
        assert_eq!(store.turns().list_by_task("target").await?.len(), 1);
        assert_eq!(store.turns().list_by_task("other").await?.len(), 1);
        let snapshot = store.tasks().get_with_activity("target").await?.unwrap();
        assert_eq!(snapshot.task.last_event_seq, 2);
        assert_eq!(snapshot.last_activity.as_deref(), Some("keep this context"));
        assert!(store.search("remove this", None, None).await?.is_empty());
        assert!(!store.search("keep this", None, None).await?.is_empty());
        assert_eq!(
            store.turns().insert("target", "replacement", 3).await?.idx,
            1
        );
        let appended = store
            .events()
            .append(
                "target",
                vec![(
                    Some("replacement".into()),
                    TaskEvent::TurnStarted {
                        turn_id: "replacement".into(),
                        content: Vec::new(),
                    },
                    3,
                )],
            )
            .await?;
        assert_eq!(appended[0].seq, 3);
        store.events().truncate_from_turn("target", 1).await?;
        assert_eq!(
            store.tasks().get("target").await?.unwrap().last_event_seq,
            0
        );
        assert!(store.turns().list_by_task("target").await?.is_empty());
        Ok(())
    }
}
