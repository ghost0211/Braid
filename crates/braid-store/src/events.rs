use braid_protocol::{
    ContentBlock, Task, TaskEvent, TaskEventEnvelope, TaskEventsTailPage, TaskStatus,
    TaskTurnSummary, TurnId,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::{Database, Result, StoreError, Turn, enum_text, json_column, search, tasks, turns};

const MAX_SEQUENCE: u64 = (1 << 53) - 1;
/// Upper bound on extra events prepended when aligning a tail page boundary back to
/// the owning `TurnStarted` event so streamed code blocks and tool calls are never cut in half.
const MAX_TURN_ALIGNMENT_EXTRA: u64 = 10_000;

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

    /// Atomically creates a turn row, appends its `TurnStarted` event, indexes search
    /// documents, and transitions the task to `Starting` (`unread = false`) in a single
    /// SQLite write transaction.
    pub async fn prepare_turn(
        &self,
        task_id: &str,
        turn_id: &str,
        content: Vec<ContentBlock>,
        started_at: i64,
    ) -> Result<(Turn, TaskEventEnvelope, Task)> {
        let task_id = task_id.to_owned();
        let turn_id = turn_id.to_owned();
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
                let seq = previous
                    .checked_add(1)
                    .filter(|&seq| seq <= MAX_SEQUENCE)
                    .ok_or_else(|| StoreError::SequenceExhausted(task_id.clone()))?;
                let turn = turns::insert_turn(&transaction, &task_id, &turn_id, started_at)?;
                let event = TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                };
                let payload_json = serde_json::to_string(&event)?;
                transaction
                    .prepare_cached(
                        "INSERT INTO events (task_id, seq, ts, turn_id, type, payload)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    )?
                    .execute(params![
                        &task_id,
                        seq,
                        started_at,
                        &turn_id,
                        "turnStarted",
                        payload_json
                    ])?;
                let envelope = TaskEventEnvelope {
                    task_id: task_id.clone(),
                    seq,
                    ts: started_at,
                    turn_id: Some(turn_id),
                    event,
                };
                let activity = search::index_events(
                    &transaction,
                    &task_id,
                    std::iter::once((envelope.seq, &envelope.event)),
                )?;
                let starting_status = enum_text(&TaskStatus::Starting)?;
                let updated_task = transaction.query_row(
                    "UPDATE tasks
                     SET last_event_seq = ?2,
                         last_activity = coalesce(?3, last_activity),
                         status = ?4,
                         unread = 0,
                         updated_at = max(updated_at, ?5)
                     WHERE id = ?1
                     RETURNING *",
                    params![&task_id, seq, activity, starting_status, started_at],
                    tasks::task_from_row,
                )?;
                transaction.commit()?;
                Ok((turn, envelope, updated_task))
            })
            .await
    }

    /// Returns `questionRequested` and `questionResolved` events strictly after the latest
    /// `turnStarted` event above `min_seq` (or strictly after `min_seq` when none exists),
    /// in ascending sequence order.
    ///
    /// Step 1 reads only `(seq, type)` and never touches `payload`, avoiding SQLite
    /// overflow-page reads and JSON deserialization for large image/tool payloads.
    pub async fn trailing_question_events_after_last_turn(
        &self,
        task_id: &str,
        min_seq: u64,
    ) -> Result<Vec<TaskEventEnvelope>> {
        if min_seq >= MAX_SEQUENCE {
            return Ok(Vec::new());
        }
        let task_id = task_id.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
                let last_turn_seq: Option<u64> = {
                    let mut statement = tx.prepare_cached(
                        "SELECT seq FROM events
                         WHERE task_id = ?1 AND seq > ?2 AND type = 'turnStarted'
                         ORDER BY seq DESC
                         LIMIT 1",
                    )?;
                    statement
                        .query_row(params![&task_id, min_seq], |row| row.get(0))
                        .optional()?
                };
                let effective_after =
                    last_turn_seq.map_or(min_seq, |turn_seq| turn_seq.max(min_seq));
                let envelopes = {
                    let mut statement = tx.prepare_cached(
                        "SELECT task_id, seq, ts, turn_id, payload FROM events
                         WHERE task_id = ?1 AND seq > ?2
                           AND type IN ('questionRequested', 'questionResolved')
                         ORDER BY seq ASC",
                    )?;
                    let rows = statement.query_map(params![&task_id, effective_after], |row| {
                        Ok(TaskEventEnvelope {
                            task_id: row.get("task_id")?,
                            seq: row.get("seq")?,
                            ts: row.get("ts")?,
                            turn_id: row.get("turn_id")?,
                            event: json_column(row, "payload")?,
                        })
                    })?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                };
                tx.commit()?;
                Ok(envelopes)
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

    /// Returns up to `limit` latest events before `before_seq` (exclusive), in ascending order.
    ///
    /// Uses the `(task_id, seq)` primary key index in descending order and fetches one
    /// extra row to report `has_more` without a second query. On initial tail fetches
    /// (`before_seq.is_none()`), also queries lightweight `turnStarted` summaries so the
    /// frontend timeline rail displays all historical turns without hydrating older events.
    pub async fn tail(
        &self,
        task_id: &str,
        before_seq: Option<u64>,
        limit: usize,
    ) -> Result<TaskEventsTailPage> {
        if limit == 0 {
            return Ok(TaskEventsTailPage {
                events: Vec::new(),
                has_more: false,
                earliest_seq: None,
                turn_summaries: None,
            });
        }
        let task_id = task_id.to_owned();
        let fetch = limit.saturating_add(1).min(i64::MAX as usize) as i64;
        let before = before_seq.map(|seq| seq.min(MAX_SEQUENCE) as i64);
        let include_turn_summaries = before.is_none();
        self.0
            .run(move |db| {
                let mut statement = db.prepare_cached(
                    "SELECT task_id, seq, ts, turn_id, payload FROM events
                     WHERE task_id = ?1 AND (?2 IS NULL OR seq < ?2)
                     ORDER BY seq DESC LIMIT ?3",
                )?;
                let mut rows = statement.query(params![task_id, before, fetch])?;
                let mut events = Vec::new();
                while let Some(row) = rows.next()? {
                    events.push(TaskEventEnvelope {
                        task_id: row.get("task_id")?,
                        seq: row.get("seq")?,
                        ts: row.get("ts")?,
                        turn_id: row.get("turn_id")?,
                        event: json_column(row, "payload")?,
                    });
                }
                let mut has_more = events.len() > limit;
                if has_more {
                    events.truncate(limit);
                }
                events.reverse();
                // Never slice a page mid-turn (e.g. halfway through a multi-hundred-delta
                // streamed code block or tool loop, which would invert Markdown fences or
                // orphan tool updates). When older events exist and the page does not begin
                // on `TurnStarted`, expand backwards to the owning `TurnStarted` event.
                if has_more
                    && let Some(first) = events.first()
                    && !matches!(first.event, TaskEvent::TurnStarted { .. })
                {
                    let first_seq = first.seq;
                    let turn_start_seq: Option<u64> = db
                        .prepare_cached(
                            "SELECT max(seq) FROM events
                             WHERE task_id = ?1 AND type = 'turnStarted' AND seq < ?2",
                        )?
                        .query_row(params![task_id, first_seq as i64], |row| row.get(0))
                        .optional()?
                        .flatten();
                    if let Some(start_seq) = turn_start_seq
                        && first_seq.saturating_sub(start_seq) <= MAX_TURN_ALIGNMENT_EXTRA
                    {
                        let mut prefix_stmt = db.prepare_cached(
                            "SELECT task_id, seq, ts, turn_id, payload FROM events
                             WHERE task_id = ?1 AND seq >= ?2 AND seq < ?3
                             ORDER BY seq ASC",
                        )?;
                        let mut prefix_rows = prefix_stmt.query(params![
                            task_id,
                            start_seq as i64,
                            first_seq as i64
                        ])?;
                        let mut prefix = Vec::new();
                        while let Some(row) = prefix_rows.next()? {
                            prefix.push(TaskEventEnvelope {
                                task_id: row.get("task_id")?,
                                seq: row.get("seq")?,
                                ts: row.get("ts")?,
                                turn_id: row.get("turn_id")?,
                                event: json_column(row, "payload")?,
                            });
                        }
                        if !prefix.is_empty() {
                            prefix.extend(events);
                            events = prefix;
                            has_more = db
                                .prepare_cached(
                                    "SELECT 1 FROM events WHERE task_id = ?1 AND seq < ?2 LIMIT 1",
                                )?
                                .query_row(params![task_id, start_seq as i64], |_| Ok(true))
                                .optional()?
                                .unwrap_or(false);
                        }
                    }
                }
                let earliest_seq = events.first().map(|event| event.seq);
                let turn_summaries = if include_turn_summaries {
                    let mut turn_stmt = db.prepare_cached(
                        "SELECT seq, ts, turn_id, payload FROM events
                         WHERE task_id = ?1 AND type = 'turnStarted'
                         ORDER BY seq ASC",
                    )?;
                    let mut turn_rows = turn_stmt.query([&task_id])?;
                    let mut summaries = Vec::new();
                    while let Some(row) = turn_rows.next()? {
                        let seq: u64 = row.get("seq")?;
                        let ts: i64 = row.get("ts")?;
                        let row_turn_id: Option<String> = row.get("turn_id")?;
                        let event: TaskEvent = json_column(row, "payload")?;
                        if let TaskEvent::TurnStarted { turn_id, content } = event {
                            let (preview, has_image) = summarize_turn_content(&content);
                            summaries.push(TaskTurnSummary {
                                seq,
                                turn_id: if turn_id.is_empty() {
                                    row_turn_id.unwrap_or_else(|| format!("seq-{seq}"))
                                } else {
                                    turn_id
                                },
                                ts,
                                preview,
                                has_image,
                            });
                        }
                    }
                    Some(summaries)
                } else {
                    None
                };
                Ok(TaskEventsTailPage {
                    events,
                    has_more,
                    earliest_seq,
                    turn_summaries,
                })
            })
            .await
    }

    /// Returns persisted structured path-bearing events and reconstructed streamed agent messages
    /// for `task_id` whose content contains `needle` (case-insensitive substring match, typically
    /// the target file's basename).
    ///
    /// Filtering inside SQLite avoids loading or deserializing unrelated large events (such as
    /// inline screenshots) on long conversations, while grouping `messageDelta` chunks by `itemId`
    /// ensures file paths split across streaming deltas are still matched accurately.
    pub async fn matching_path_reference_events(
        &self,
        task_id: &str,
        needle: &str,
        limit: u32,
    ) -> Result<(Vec<TaskEventEnvelope>, Vec<String>)> {
        let needle = needle.trim();
        if limit == 0 || needle.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        let task_id = task_id.to_owned();
        let needle = needle.to_owned();
        self.0
            .run(move |db| {
                let mut structured_stmt = db.prepare_cached(
                    "SELECT task_id, seq, ts, turn_id, payload FROM events
                     WHERE task_id = ?1
                       AND type IN ('fileChanged', 'toolCallStarted', 'toolCallUpdated', 'turnStarted', 'turnSteered')
                       AND instr(lower(payload), lower(?2)) > 0
                     ORDER BY seq DESC
                     LIMIT ?3",
                )?;
                let structured = structured_stmt
                    .query_map(params![&task_id, &needle, limit], |row| {
                        Ok(TaskEventEnvelope {
                            task_id: row.get("task_id")?,
                            seq: row.get("seq")?,
                            ts: row.get("ts")?,
                            turn_id: row.get("turn_id")?,
                            event: json_column(row, "payload")?,
                        })
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;

                let mut message_stmt = db.prepare_cached(
                    "SELECT full_text FROM (
                         SELECT item_id, group_concat(chunk, '') AS full_text, max(seq) AS last_seq
                         FROM (
                             SELECT seq,
                                    json_extract(payload, '$.itemId') AS item_id,
                                    json_extract(payload, '$.text') AS chunk
                             FROM events
                             WHERE task_id = ?1 AND type = 'messageDelta'
                             ORDER BY seq ASC
                         )
                         WHERE item_id IS NOT NULL AND chunk IS NOT NULL
                         GROUP BY item_id
                     )
                     WHERE instr(lower(full_text), lower(?2)) > 0
                     ORDER BY last_seq DESC
                     LIMIT ?3",
                )?;
                let messages = message_stmt
                    .query_map(params![&task_id, &needle, limit], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;

                Ok((structured, messages))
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

fn summarize_turn_content(content: &[ContentBlock]) -> (String, bool) {
    let mut parts = Vec::new();
    let mut has_image = false;
    for block in content {
        match block {
            ContentBlock::Text { text } => {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed);
                }
            }
            ContentBlock::FileRef { path, .. } => {
                let trimmed = path.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed);
                }
            }
            ContentBlock::Image { .. } => {
                has_image = true;
            }
        }
    }
    let joined = parts.join(" ");
    let collapsed = joined.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX_PREVIEW_CHARS: usize = 240;
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(MAX_PREVIEW_CHARS).collect();
    let preview = if chars.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    };
    (preview, has_image)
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

    #[tokio::test]
    async fn prepare_turn_is_atomic_and_updates_turns_events_search_and_task() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        let mut initial_task = task("target", "project");
        initial_task.status = TaskStatus::Idle;
        initial_task.unread = true;
        initial_task.updated_at = 100;
        store.tasks().insert(&initial_task).await?;

        let content_1 = vec![ContentBlock::Text {
            text: "请帮我分析长会话发送卡顿根因".into(),
        }];
        let (turn_1, env_1, updated_1) = store
            .events()
            .prepare_turn("target", "turn-1", content_1.clone(), 500)
            .await?;

        assert_eq!(turn_1.id, "turn-1");
        assert_eq!(turn_1.task_id, "target");
        assert_eq!(turn_1.idx, 0);
        assert_eq!(turn_1.started_at, 500);
        assert!(turn_1.ended_at.is_none());

        assert_eq!(env_1.task_id, "target");
        assert_eq!(env_1.seq, 1);
        assert_eq!(env_1.ts, 500);
        assert_eq!(env_1.turn_id.as_deref(), Some("turn-1"));
        assert_eq!(
            env_1.event,
            TaskEvent::TurnStarted {
                turn_id: "turn-1".into(),
                content: content_1,
            }
        );

        assert_eq!(updated_1.status, TaskStatus::Starting);
        assert!(!updated_1.unread);
        assert_eq!(updated_1.last_event_seq, 1);
        assert_eq!(updated_1.updated_at, 500);

        let snapshot = store.tasks().get_with_activity("target").await?.unwrap();
        assert_eq!(snapshot.task, updated_1);
        assert_eq!(
            snapshot.last_activity.as_deref(),
            Some("请帮我分析长会话发送卡顿根因")
        );
        assert_eq!(
            store.search("长会话发送卡顿", None, None).await?.len(),
            1,
            "prepare_turn must index prompt text into search_documents"
        );

        // Second prepared turn with image-only content preserves previous last_activity and increments idx/seq.
        let (turn_2, env_2, updated_2) = store
            .events()
            .prepare_turn(
                "target",
                "turn-2",
                vec![ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "AAAA".into(),
                }],
                600,
            )
            .await?;
        assert_eq!(turn_2.idx, 1);
        assert_eq!(env_2.seq, 2);
        assert_eq!(updated_2.last_event_seq, 2);
        assert_eq!(updated_2.status, TaskStatus::Starting);
        assert!(!updated_2.unread);
        assert_eq!(updated_2.updated_at, 600);
        let snapshot_2 = store.tasks().get_with_activity("target").await?.unwrap();
        assert_eq!(
            snapshot_2.last_activity.as_deref(),
            Some("请帮我分析长会话发送卡顿根因")
        );

        let turns = store.turns().list_by_task("target").await?;
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].id, "turn-1");
        assert_eq!(turns[1].id, "turn-2");
        let events = store.events().after("target", 0, 10).await?;
        assert_eq!(events, vec![env_1, env_2]);
        Ok(())
    }

    #[tokio::test]
    async fn prepare_turn_rejects_missing_task_and_rolls_back_on_error() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        let mut initial_task = task("target", "project");
        initial_task.status = TaskStatus::Idle;
        initial_task.unread = true;
        store.tasks().insert(&initial_task).await?;

        // Missing task -> NotFound with zero dirty rows.
        let missing = store
            .events()
            .prepare_turn(
                "missing-task",
                "turn-ghost",
                vec![ContentBlock::Text {
                    text: "ghost prompt".into(),
                }],
                500,
            )
            .await;
        assert!(matches!(
            missing,
            Err(StoreError::NotFound { entity: "task", ref id }) if id == "missing-task"
        ));
        assert!(store.turns().list_by_task("missing-task").await?.is_empty());
        assert!(
            store
                .events()
                .after("missing-task", 0, 10)
                .await?
                .is_empty()
        );
        assert!(store.search("ghost prompt", None, None).await?.is_empty());

        // First turn succeeds; duplicate turn_id must fail and leave task/events/search untouched.
        store
            .events()
            .prepare_turn(
                "target",
                "turn-dup",
                vec![ContentBlock::Text {
                    text: "first valid prompt".into(),
                }],
                500,
            )
            .await?;
        store
            .tasks()
            .update_runtime(
                "target",
                crate::TaskRuntimePatch {
                    status: Some(TaskStatus::Idle),
                    unread: Some(true),
                    ..Default::default()
                },
            )
            .await?;
        let task_before = store.tasks().get("target").await?.unwrap();
        let events_before = store.events().after("target", 0, 10).await?;
        let turns_before = store.turns().list_by_task("target").await?;

        let dup = store
            .events()
            .prepare_turn(
                "target",
                "turn-dup",
                vec![ContentBlock::Text {
                    text: "rolled back prompt".into(),
                }],
                900,
            )
            .await;
        assert!(dup.is_err(), "duplicate turn_id must fail atomically");
        assert_eq!(store.tasks().get("target").await?, Some(task_before));
        assert_eq!(store.events().after("target", 0, 10).await?, events_before);
        assert_eq!(store.turns().list_by_task("target").await?, turns_before);
        assert!(
            store
                .search("rolled back prompt", None, None)
                .await?
                .is_empty()
        );
        Ok(())
    }

    #[tokio::test]
    async fn trailing_question_events_after_last_turn_handles_boundaries_and_fallback() -> Result<()>
    {
        use braid_protocol::QuestionReplyMode;

        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("target", "project")).await?;

        // Turn 1 had a PromptReply question, then Turn 2 superseded it with no new questions.
        store
            .events()
            .append(
                "target",
                vec![
                    (
                        Some("t1".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "t1".into(),
                            content: vec![ContentBlock::Text { text: "q1".into() }],
                        },
                        10,
                    ),
                    (
                        Some("t1".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "old-q".into(),
                            item_id: Some("call-old".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        11,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "t2".into(),
                            content: vec![ContentBlock::Text { text: "q2".into() }],
                        },
                        20,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::MessageDelta {
                            item_id: "m2".into(),
                            text: "done".into(),
                        },
                        21,
                    ),
                ],
            )
            .await?;

        assert!(
            store
                .events()
                .trailing_question_events_after_last_turn("target", 0)
                .await?
                .is_empty(),
            "questions before the latest turnStarted must not be returned"
        );

        // Append questionRequested (PromptReply + BlockingRpc) and questionResolved after t2.
        store
            .events()
            .append(
                "target",
                vec![
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-prompt".into(),
                            item_id: Some("call-1".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        22,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-blocking".into(),
                            item_id: Some("call-1".into()),
                            title: None,
                            mode: QuestionReplyMode::BlockingRpc,
                            questions: vec![],
                        },
                        23,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionResolved {
                            request_id: "q-blocking".into(),
                            answers: vec![],
                            dismissed: false,
                        },
                        24,
                    ),
                ],
            )
            .await?;

        let trailing = store
            .events()
            .trailing_question_events_after_last_turn("target", 0)
            .await?;
        assert_eq!(
            trailing.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![5, 6, 7]
        );

        // When min_seq > last turnStarted (seq 3), there is no turnStarted above min_seq ->
        // falls back strictly to seq > min_seq.
        let fallback = store
            .events()
            .trailing_question_events_after_last_turn("target", 5)
            .await?;
        assert_eq!(
            fallback.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![6, 7],
            "must exclude events at or before min_seq when falling back"
        );

        assert!(
            store
                .events()
                .trailing_question_events_after_last_turn("target", MAX_SEQUENCE)
                .await?
                .is_empty()
        );
        Ok(())
    }

    #[tokio::test]
    async fn trailing_question_events_skips_large_base64_and_tool_payloads() -> Result<()> {
        use braid_protocol::{ToolOutput, ToolStatus};
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("heavy", "project")).await?;

        // Seed 12 turns with 1 MiB Base64 screenshots and 1,500 large tool outputs (~18 MiB).
        let big_image = "A".repeat(1024 * 1024);
        let big_tool_out = "x".repeat(4096);
        let mut ts = 1_000_i64;
        for turn_idx in 0..12_usize {
            let turn_id = format!("turn-{turn_idx}");
            let mut batch = Vec::with_capacity(130);
            batch.push((
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content: vec![
                        ContentBlock::Text {
                            text: format!("Turn {turn_idx} screenshot"),
                        },
                        ContentBlock::Image {
                            mime_type: "image/png".into(),
                            data_base64: big_image.clone(),
                        },
                    ],
                },
                ts,
            ));
            ts += 1;
            for tool_idx in 0..125_usize {
                let item_id = format!("t{turn_idx}-tool-{tool_idx}");
                batch.push((
                    Some(turn_id.clone()),
                    TaskEvent::ToolCallUpdated {
                        item_id,
                        status: ToolStatus::Completed,
                        title: Some("run".into()),
                        output: Some(ToolOutput::Text {
                            text: big_tool_out.clone(),
                        }),
                        locations: None,
                    },
                    ts,
                ));
                ts += 1;
            }
            batch.push((
                Some(turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 10,
                },
                ts,
            ));
            ts += 1;
            store.events().append("heavy", batch).await?;
        }

        let last_seq = store.tasks().get("heavy").await?.unwrap().last_event_seq;
        let min_seq = last_seq.saturating_sub(2000);

        let started = Instant::now();
        let trailing = store
            .events()
            .trailing_question_events_after_last_turn("heavy", min_seq)
            .await?;
        let elapsed = started.elapsed();
        eprintln!(
            "trailing_question_events_after_last_turn over {last_seq} heavy events took {elapsed:?}"
        );
        assert!(trailing.is_empty());
        assert!(
            elapsed < Duration::from_millis(100),
            "query took {elapsed:?}; must avoid deserializing large payloads"
        );
        Ok(())
    }

    #[tokio::test]
    async fn event_tail_handles_empty_short_and_has_more_boundaries() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("empty", "project")).await?;
        store.tasks().insert(&task("short", "project")).await?;

        let empty = store.events().tail("empty", None, 250).await?;
        assert!(empty.events.is_empty());
        assert!(!empty.has_more);
        assert_eq!(empty.earliest_seq, None);
        let zero = store.events().tail("empty", None, 0).await?;
        assert!(zero.events.is_empty());
        assert!(!zero.has_more);
        assert_eq!(zero.earliest_seq, None);

        let mut batch = Vec::new();
        for seq in 1..=5_u64 {
            batch.push((
                None,
                TaskEvent::MessageDelta {
                    item_id: "m1".into(),
                    text: format!("chunk-{seq}"),
                },
                100 + seq as i64,
            ));
        }
        store.events().append("short", batch).await?;

        // Fewer events than limit -> complete ascending page, no more.
        let all = store.events().tail("short", None, 25).await?;
        assert_eq!(
            all.events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            vec![1, 2, 3, 4, 5]
        );
        assert!(!all.has_more);
        assert_eq!(all.earliest_seq, Some(1));

        // Exactly limit -> has_more must stay false (no off-by-one from the probe row).
        let exact = store.events().tail("short", None, 5).await?;
        assert_eq!(exact.events.len(), 5);
        assert!(!exact.has_more);
        assert_eq!(exact.earliest_seq, Some(1));

        // Limit below total -> newest N events, has_more true.
        let latest = store.events().tail("short", None, 2).await?;
        assert_eq!(
            latest
                .events
                .iter()
                .map(|event| event.seq)
                .collect::<Vec<_>>(),
            vec![4, 5]
        );
        assert!(latest.has_more);
        assert_eq!(latest.earliest_seq, Some(4));

        // `before_seq` is exclusive; boundaries before the first event yield empty pages.
        let middle = store.events().tail("short", Some(4), 2).await?;
        assert_eq!(
            middle
                .events
                .iter()
                .map(|event| event.seq)
                .collect::<Vec<_>>(),
            vec![2, 3]
        );
        assert!(middle.has_more);
        assert_eq!(middle.earliest_seq, Some(2));

        let first = store.events().tail("short", Some(2), 5).await?;
        assert_eq!(
            first
                .events
                .iter()
                .map(|event| event.seq)
                .collect::<Vec<_>>(),
            vec![1]
        );
        assert!(!first.has_more);
        assert_eq!(first.earliest_seq, Some(1));

        let before_first = store.events().tail("short", Some(1), 5).await?;
        assert!(before_first.events.is_empty());
        assert!(!before_first.has_more);
        assert_eq!(before_first.earliest_seq, None);
        Ok(())
    }

    #[tokio::test]
    async fn event_tail_pages_backwards_without_gaps_or_duplicates_across_many_pages() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("long", "project")).await?;

        let mut batch = Vec::new();
        for seq in 1..=23_u64 {
            batch.push((
                None,
                TaskEvent::MessageDelta {
                    item_id: "msg".into(),
                    text: format!("segment-{seq}"),
                },
                1_000 + seq as i64,
            ));
        }
        store.events().append("long", batch).await?;

        let mut pages = Vec::new();
        let mut cursor: Option<u64> = None;
        loop {
            let page = store.events().tail("long", cursor, 7).await?;
            assert!(
                page.events.windows(2).all(|pair| pair[0].seq < pair[1].seq),
                "each tail page must be ascending"
            );
            assert_eq!(
                page.earliest_seq,
                page.events.first().map(|event| event.seq)
            );
            let last = page.events.first().map(|event| event.seq);
            pages.push(page);
            if !pages.last().unwrap().has_more {
                break;
            }
            cursor = last;
        }
        assert_eq!(pages.len(), 4);
        assert_eq!(pages[0].events.len(), 7);
        assert_eq!(pages[3].events.len(), 2);
        assert!(!pages[3].has_more);

        // Reversing page collection order (newest -> oldest) yields one continuous ascending
        // range when earlier pages are prepended to the loaded tail.
        let ordered = pages
            .iter()
            .rev()
            .flat_map(|page| page.events.iter().map(|event| event.seq))
            .collect::<Vec<u64>>();
        assert_eq!(ordered, (1..=23).collect::<Vec<u64>>());
        let unique = ordered
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(unique.len(), 23);
        Ok(())
    }

    #[tokio::test]
    async fn event_tail_includes_complete_turn_summaries_only_on_initial_fetch() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("timeline", "project")).await?;

        let mut batch = Vec::new();
        for turn in 1..=5_u64 {
            let turn_id = format!("turn-{turn}");
            let content = if turn == 3 {
                vec![ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=".into(),
                }]
            } else {
                vec![
                    ContentBlock::Text {
                        text: format!("  第 {turn} 轮\n问题  "),
                    },
                    ContentBlock::FileRef {
                        path: format!("src/mod_{turn}.rs"),
                        range: None,
                    },
                ]
            };
            batch.push((
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
                10_000 + turn as i64 * 1_000,
            ));
            for chunk in 1..=3_u64 {
                batch.push((
                    Some(turn_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: format!("msg-{turn}"),
                        text: format!("reply-{turn}-{chunk}"),
                    },
                    10_000 + turn as i64 * 1_000 + chunk as i64,
                ));
            }
        }
        store.events().append_history("timeline", batch).await?;

        // Tail limit 4 only covers turn 5, yet initial fetch must return all 5 turn summaries.
        let initial = store.events().tail("timeline", None, 4).await?;
        assert!(initial.has_more);
        assert_eq!(initial.events.len(), 4);
        let summaries = initial
            .turn_summaries
            .expect("initial tail fetch should include complete turn summaries");
        assert_eq!(summaries.len(), 5);
        assert_eq!(summaries[0].turn_id, "turn-1");
        assert_eq!(summaries[0].seq, 1);
        assert_eq!(summaries[0].preview, "第 1 轮 问题 src/mod_1.rs");
        assert!(!summaries[0].has_image);
        assert_eq!(summaries[2].turn_id, "turn-3");
        assert_eq!(summaries[2].preview, "");
        assert!(summaries[2].has_image);
        assert_eq!(summaries[4].turn_id, "turn-5");

        // Subsequent older page fetches omit `turn_summaries` to avoid redundant queries.
        let older = store
            .events()
            .tail("timeline", initial.earliest_seq, 4)
            .await?;
        assert!(older.turn_summaries.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn event_tail_aligns_page_start_to_complete_turn_so_streamed_code_blocks_never_split()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store.workspaces().insert(&workspace("project")).await?;
        store.tasks().insert(&task("fenced", "project")).await?;

        let mut batch = vec![
            // Turn 1: short earlier turn (seq 1..=2)
            (
                Some("turn-1".into()),
                TaskEvent::TurnStarted {
                    turn_id: "turn-1".into(),
                    content: vec![ContentBlock::Text {
                        text: "第一轮".into(),
                    }],
                },
                1_000,
            ),
            (
                Some("turn-1".into()),
                TaskEvent::MessageDelta {
                    item_id: "msg-1".into(),
                    text: "好的".into(),
                },
                1_001,
            ),
            // Turn 2: long streamed reply spanning > 250 deltas with opening/closing Markdown fences.
            (
                Some("turn-2".into()),
                TaskEvent::TurnStarted {
                    turn_id: "turn-2".into(),
                    content: vec![ContentBlock::Text {
                        text: "第二轮长代码块".into(),
                    }],
                },
                2_000,
            ),
            (
                Some("turn-2".into()),
                TaskEvent::MessageDelta {
                    item_id: "msg-2".into(),
                    text: "```markdown\n".into(),
                },
                2_001,
            ),
        ];
        for line in 1..=300_u64 {
            batch.push((
                Some("turn-2".into()),
                TaskEvent::MessageDelta {
                    item_id: "msg-2".into(),
                    text: format!("line {line}\n"),
                },
                2_001 + line as i64,
            ));
        }
        batch.push((
            Some("turn-2".into()),
            TaskEvent::MessageDelta {
                item_id: "msg-2".into(),
                text: "```\n\n**收尾说明**".into(),
            },
            2_400,
        ));
        store.events().append_history("fenced", batch).await?;

        // Even with limit=250 (< 303 events in turn-2), initial tail must align back to turn-2's
        // TurnStarted (seq 3) so the opening fence is never truncated, while turn-1 stays paged.
        let initial = store.events().tail("fenced", None, 250).await?;
        assert!(initial.has_more);
        assert_eq!(initial.earliest_seq, Some(3));
        assert!(matches!(
            initial.events.first().map(|e| &e.event),
            Some(TaskEvent::TurnStarted { turn_id, .. }) if turn_id == "turn-2"
        ));
        let reconstructed: String = initial
            .events
            .iter()
            .filter_map(|e| match &e.event {
                TaskEvent::MessageDelta { item_id, text } if item_id == "msg-2" => {
                    Some(text.as_str())
                }
                _ => None,
            })
            .collect();
        assert!(reconstructed.starts_with("```markdown\n"));
        assert!(reconstructed.ends_with("```\n\n**收尾说明**"));

        // Paging backwards from earliest_seq=3 returns complete turn-1 without gaps or duplicates.
        let older = store
            .events()
            .tail("fenced", initial.earliest_seq, 250)
            .await?;
        assert!(!older.has_more);
        assert_eq!(older.earliest_seq, Some(1));
        assert_eq!(
            older.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![1, 2]
        );
        Ok(())
    }
}
