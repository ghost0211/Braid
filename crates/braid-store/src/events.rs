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
        let history_updated_at = record_turns
            .then(|| events.iter().map(|(_, _, ts)| *ts).max())
            .flatten();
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
                        last_activity = coalesce(?3, last_activity),
                        updated_at = CASE WHEN ?4 IS NULL THEN updated_at
                            ELSE max(updated_at, ?4) END
                        WHERE id = ?1",
                    params![task_id, last, activity, history_updated_at],
                )?;
                transaction.commit()?;
                Ok(appended)
            })
            .await
    }

    /// Atomically replaces a task's tail starting at a `TurnStarted` event.
    ///
    /// The target turn and every later event are removed, the supplied events are
    /// inserted from the same sequence, turn rows and search documents are rebuilt, and
    /// `updated_at` strictly advances. A missing `turns` row for the target event (old
    /// databases) is tolerated because the event log is authoritative.
    pub async fn replace_tail_history(
        &self,
        task_id: &str,
        target_seq: u64,
        events: Vec<EventInput>,
        updated_at: i64,
    ) -> Result<Vec<TaskEventEnvelope>> {
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if target_seq == 0 {
                    return Err(StoreError::NotFound {
                        entity: "turn start event",
                        id: format!("{task_id}:{target_seq}"),
                    });
                }
                let idx: Option<u32> = transaction
                    .query_row(
                        "SELECT turns.idx FROM events LEFT JOIN turns
                         ON turns.task_id = events.task_id AND turns.id = events.turn_id
                         WHERE events.task_id = ?1 AND events.seq = ?2
                           AND events.type = 'turnStarted'",
                        params![task_id, target_seq],
                        |row| row.get(0),
                    )
                    .optional()?
                    .ok_or_else(|| StoreError::NotFound {
                        entity: "turn start event",
                        id: format!("{task_id}:{target_seq}"),
                    })?;
                if let Some(idx) = idx {
                    turns::truncate_from(&transaction, &task_id, idx)?;
                }
                transaction.execute(
                    "DELETE FROM events WHERE task_id = ?1 AND seq >= ?2",
                    params![task_id, target_seq],
                )?;

                let previous = target_seq - 1;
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

                // A message document can span batches, so rebuild every event document
                // for the task instead of guessing where the replaced tail began.
                transaction.execute(
                    "DELETE FROM search_documents WHERE task_id = ?1 AND seq IS NOT NULL",
                    [&task_id],
                )?;
                let activity = {
                    let mut statement = transaction.prepare(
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
                            &transaction,
                            &task_id,
                            batch.iter().map(|(seq, event)| (*seq, event)),
                        )?
                        .or(activity);
                        batch.clear();
                    }
                };
                transaction.execute(
                    "UPDATE tasks SET last_event_seq = ?2, last_activity = ?3,
                        updated_at = max(updated_at + 1, ?4) WHERE id = ?1",
                    params![task_id, last, activity, updated_at],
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

    /// Lists persisted `usageUpdated` events within `[from_ms, to_ms]` joined with their task provider.
    pub async fn list_usage_updated_in_range(
        &self,
        from_ms: i64,
        to_ms: i64,
    ) -> Result<Vec<(String, i64, braid_protocol::ProviderUsage)>> {
        self.0
            .run(move |db| {
                let mut statement = db.prepare_cached(
                    "SELECT t.provider, e.ts, e.payload
                     FROM events e
                     JOIN tasks t ON t.id = e.task_id
                     WHERE e.type = 'usageUpdated' AND e.ts >= ?1 AND e.ts <= ?2
                     ORDER BY e.ts ASC, e.seq ASC",
                )?;
                let mut rows = statement.query(params![from_ms, to_ms])?;
                let mut out = Vec::new();
                while let Some(row) = rows.next()? {
                    let provider: String = row.get(0)?;
                    let ts: i64 = row.get(1)?;
                    let payload: String = row.get(2)?;
                    if let Ok(TaskEvent::UsageUpdated { usage }) =
                        serde_json::from_str::<TaskEvent>(&payload)
                    {
                        out.push((provider, ts, usage));
                    }
                }
                Ok(out)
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
    use braid_protocol::{ContentBlock, StopReason};

    fn completed_turn(turn: &str, prompt: &str, reply: &str, ts: i64) -> Vec<EventInput> {
        vec![
            (
                Some(turn.into()),
                TaskEvent::TurnStarted {
                    turn_id: turn.into(),
                    content: vec![ContentBlock::Text {
                        text: prompt.into(),
                    }],
                },
                ts,
            ),
            (
                Some(turn.into()),
                TaskEvent::MessageDelta {
                    item_id: format!("{turn}-message"),
                    text: reply.into(),
                },
                ts + 1,
            ),
            (
                Some(turn.into()),
                TaskEvent::TurnCompleted {
                    turn_id: turn.into(),
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 1,
                },
                ts + 2,
            ),
        ]
    }

    #[tokio::test]
    async fn replaces_the_tail_atomically_and_strictly_advances_updated_at() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("target", "project")).await?;
        let mut history = completed_turn("keep", "保留的提问", "保留的回答", 10);
        history.extend(completed_turn("drop", "旧尾轮提问", "旧尾轮回答", 20));
        store.events().append_history("target", history).await?;
        let before = store.tasks().get("target").await?.unwrap();
        assert_eq!(before.last_event_seq, 6);
        assert_eq!(
            before.updated_at, 22,
            "history appends must advance updated_at to the newest event"
        );
        assert_eq!(store.search("旧尾轮回答", None, None).await?.len(), 1);

        let appended = store
            .events()
            .replace_tail_history(
                "target",
                4,
                completed_turn("refresh", "旧尾轮提问", "刷新后的完整回答", 100),
                5,
            )
            .await?;
        assert_eq!(
            appended.iter().map(|event| event.seq).collect::<Vec<_>>(),
            [4, 5, 6]
        );
        assert_eq!(appended[0].turn_id.as_deref(), Some("refresh"));

        let turns = store.turns().list_by_task("target").await?;
        assert_eq!(
            turns
                .iter()
                .map(|turn| (turn.id.as_str(), turn.idx))
                .collect::<Vec<_>>(),
            [("keep", 0), ("refresh", 1)]
        );
        assert!(turns[1].ended_at.is_some());
        let after = store.tasks().get("target").await?.unwrap();
        assert_eq!(after.last_event_seq, 6);
        assert_eq!(
            after.updated_at, 23,
            "a same-length replacement must still advance updated_at"
        );
        assert_eq!(
            store
                .tasks()
                .get_with_activity("target")
                .await?
                .unwrap()
                .last_activity
                .as_deref(),
            Some("刷新后的完整回答")
        );
        assert!(store.search("旧尾轮回答", None, None).await?.is_empty());
        assert_eq!(store.search("刷新后的完整回答", None, None).await?.len(), 1);
        assert_eq!(store.search("保留的回答", None, None).await?.len(), 1);

        store
            .events()
            .replace_tail_history(
                "target",
                4,
                completed_turn("refresh2", "旧尾轮提问", "再次刷新", 200),
                10_000,
            )
            .await?;
        assert_eq!(
            store.tasks().get("target").await?.unwrap().updated_at,
            10_000
        );
        Ok(())
    }

    #[tokio::test]
    async fn replace_tail_history_rolls_back_when_the_batch_cannot_apply() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("target", "project")).await?;
        let mut history = completed_turn("keep", "保留的提问", "保留的回答", 10);
        history.extend(completed_turn("drop", "旧尾轮提问", "旧尾轮回答", 20));
        store.events().append_history("target", history).await?;
        let events_before = store.events().after("target", 0, 100).await?;
        let task_before = store.tasks().get("target").await?.unwrap();
        let turns_before = store.turns().list_by_task("target").await?;

        let result = store
            .events()
            .replace_tail_history(
                "target",
                4,
                vec![(
                    Some("ghost".into()),
                    TaskEvent::TurnCompleted {
                        turn_id: "ghost".into(),
                        stop_reason: StopReason::EndTurn,
                        usage: None,
                        duration_ms: 1,
                    },
                    100,
                )],
                999,
            )
            .await;

        assert!(result.is_err(), "an orphan completion event must fail");
        assert_eq!(store.events().after("target", 0, 100).await?, events_before);
        assert_eq!(store.tasks().get("target").await?, Some(task_before));
        assert_eq!(store.turns().list_by_task("target").await?, turns_before);
        Ok(())
    }

    #[tokio::test]
    async fn replace_tail_history_tolerates_events_without_turn_rows() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("target", "project")).await?;
        // Simulates an old database whose turns table was not backfilled.
        store
            .events()
            .append("target", completed_turn("legacy", "旧提问", "旧回复", 10))
            .await?;
        assert!(store.turns().list_by_task("target").await?.is_empty());

        let appended = store
            .events()
            .replace_tail_history(
                "target",
                1,
                completed_turn("fresh", "旧提问", "新回复", 50),
                60,
            )
            .await?;
        assert_eq!(appended.len(), 3);
        let turns = store.turns().list_by_task("target").await?;
        assert_eq!(
            turns
                .iter()
                .map(|turn| (turn.id.as_str(), turn.idx))
                .collect::<Vec<_>>(),
            [("fresh", 0)]
        );
        assert!(turns[0].ended_at.is_some());
        let after = store.tasks().get("target").await?.unwrap();
        assert_eq!(after.last_event_seq, 3);
        assert_eq!(after.updated_at, 60);
        assert!(store.search("旧回复", None, None).await?.is_empty());
        assert_eq!(store.search("新回复", None, None).await?.len(), 1);
        Ok(())
    }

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
