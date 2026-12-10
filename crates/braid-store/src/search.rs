use braid_protocol::{ContentBlock, PlanStatus, SearchHit, TaskEvent};
use rusqlite::{Connection, params};

use crate::{Database, Result, json_column};

const DEFAULT_LIMIT: u32 = 30;
const MAX_LIMIT: u32 = 100;
const BACKFILL_BATCH: usize = 256;

pub(crate) async fn find(
    db: &Database,
    query: &str,
    workspace_id: Option<&str>,
    limit: Option<u32>,
) -> Result<Vec<SearchHit>> {
    let query = query.trim().chars().take(160).collect::<String>();
    let limit = limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT) as usize;
    if query.is_empty() || limit == 0 || query.contains('\0') {
        return Ok(Vec::new());
    }
    let workspace_id = workspace_id.map(str::to_owned);
    db.run(move |connection| {
        let indexed = query.chars().count() >= 3;
        let pattern = if indexed {
            // Quote the input so FTS operators are ordinary text.
            format!("\"{}\"", query.replace('"', "\"\""))
        } else {
            query
        };
        let find_hits = |table: &str, is_message: bool| -> Result<Vec<SearchHit>> {
            let mut search = if indexed {
                // Each FTS cursor can return newest documents first and stop at the limit.
                connection.prepare_cached(&format!(
                    "SELECT t.id, t.title, d.seq, snippet({table}, 0, '', '', '…', 24)
                     FROM {table} JOIN search_documents d ON d.id = {table}.rowid
                     JOIN tasks t ON t.id = d.task_id
                     WHERE {table} MATCH ?1 AND (?2 IS NULL OR t.workspace_id = ?2)
                     AND (d.seq IS NOT NULL) = ?4
                     ORDER BY {table}.rowid DESC LIMIT ?3",
                ))?
            } else {
                // The trigram index cannot match one or two characters.
                connection.prepare_cached(
                    "SELECT t.id, t.title, d.seq,
                            substr(d.text, max(1, instr(lower(d.text), lower(?1)) - 40), 120)
                     FROM search_documents d JOIN tasks t ON t.id = d.task_id
                     WHERE instr(lower(d.text), lower(?1)) > 0
                       AND (?2 IS NULL OR t.workspace_id = ?2)
                       AND (d.seq IS NOT NULL) = ?4
                     ORDER BY d.id DESC LIMIT ?3",
                )?
            };
            let rows =
                search.query_map(params![pattern, workspace_id, limit, is_message], |row| {
                    let snippet: String = row.get(3)?;
                    Ok(SearchHit {
                        task_id: row.get(0)?,
                        task_title: row.get(1)?,
                        seq: row.get(2)?,
                        snippet: compact(&snippet),
                    })
                })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        };
        let mut hits = find_hits("search_titles", false)?;
        if limit == 1 && !hits.is_empty() {
            return Ok(hits);
        }
        let messages = find_hits("search_messages", true)?;
        // Keep message hits visible even when many task titles match.
        hits.truncate(limit - messages.len().min(limit / 2));
        hits.extend(messages.into_iter().take(limit - hits.len()));
        Ok(hits)
    })
    .await
}

pub(crate) fn index_events<'a>(
    db: &Connection,
    task_id: &str,
    events: impl IntoIterator<Item = (u64, &'a TaskEvent)>,
) -> Result<Option<String>> {
    let mut activity = None;
    let mut events = events.into_iter().peekable();
    while let Some((seq, event)) = events.next() {
        let next = if let TaskEvent::MessageDelta { item_id, text } = event {
            // Re-index once for consecutive deltas of a message in this batch.
            let mut chunk = text.clone();
            while let Some((
                _,
                TaskEvent::MessageDelta {
                    item_id: next_id,
                    text,
                },
            )) = events.peek()
            {
                if next_id != item_id {
                    break;
                }
                chunk.push_str(text);
                events.next();
            }
            index_message(db, task_id, seq, item_id, &chunk)?
        } else {
            index_event(db, task_id, seq, event)?
        };
        activity = next.or(activity);
    }
    Ok(activity)
}

fn index_message(
    db: &Connection,
    task_id: &str,
    seq: u64,
    item_id: &str,
    text: &str,
) -> Result<Option<String>> {
    if text.is_empty() {
        return Ok(None);
    }
    // Keep a single document per message so a match can span deltas and committed batches.
    let tail: String = db
        .prepare_cached(
            "INSERT INTO search_documents(task_id, entry, seq, text) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(task_id, entry) DO UPDATE SET text = search_documents.text || excluded.text
         RETURNING substr(text, -640)",
        )?
        .query_row(
            params![task_id, format!("message:{item_id}"), seq, text],
            |row| row.get(0),
        )?;
    Ok(tail
        .lines()
        .rev()
        .map(compact)
        .find(|line| !line.is_empty()))
}

fn index_event(
    db: &Connection,
    task_id: &str,
    seq: u64,
    event: &TaskEvent,
) -> Result<Option<String>> {
    let activity = match event {
        TaskEvent::TurnStarted { content, .. } => {
            let text = content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            if !text.trim().is_empty() {
                db.prepare_cached(
                    "INSERT INTO search_documents(task_id, entry, seq, text) VALUES (?1, ?2, ?3, ?4)",
                )?
                .execute(params![task_id, format!("prompt:{seq}"), seq, text])?;
            }
            text
        }
        TaskEvent::ReasoningDelta { .. } => "正在思考…".into(),
        TaskEvent::ToolCallStarted { title, .. }
        | TaskEvent::ToolCallUpdated {
            title: Some(title), ..
        } => title.clone(),
        TaskEvent::FileChanged { path, .. } => format!("改动 {path}"),
        TaskEvent::PlanUpdated { entries } => entries
            .iter()
            .find(|entry| entry.status == PlanStatus::InProgress)
            .map_or_else(|| "计划已更新".into(), |entry| entry.content.clone()),
        TaskEvent::PermissionRequested { title, .. } => format!("等待审批：{title}"),
        TaskEvent::PermissionResolved { by_policy, .. } => if *by_policy {
            "由审批策略自动处理"
        } else {
            "审批已处理"
        }
        .into(),
        TaskEvent::QuestionRequested {
            title, questions, ..
        } => {
            let summary = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    questions
                        .first()
                        .map(|q| q.prompt.trim())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or("请回答问题");
            format!("等待回答：{summary}")
        }
        TaskEvent::QuestionResolved {
            answers, dismissed, ..
        } => {
            if *dismissed {
                "已跳过问卷".into()
            } else {
                let first = answers
                    .iter()
                    .find_map(|answer| {
                        if !answer.selected_labels.is_empty() {
                            Some(answer.selected_labels.join("、"))
                        } else {
                            answer
                                .custom_text
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string)
                        }
                    })
                    .unwrap_or_default();
                if first.is_empty() {
                    "已提交问卷回答".into()
                } else {
                    format!("已回答：{first}")
                }
            }
        }
        TaskEvent::Error { message, .. } | TaskEvent::Notice { message, .. } => message.clone(),
        _ => return Ok(None),
    };
    let activity = compact(&activity);
    Ok((!activity.is_empty()).then_some(activity))
}

fn compact(text: &str) -> String {
    text.split_whitespace()
        .flat_map(|word| word.chars().chain([' ']))
        .take(160)
        .collect::<String>()
        .trim_end()
        .to_owned()
}

pub(crate) fn backfill(db: &Connection) -> Result<()> {
    let mut statement = db.prepare(
        "SELECT task_id, seq, payload FROM events
         WHERE type IN ('turnStarted', 'messageDelta', 'reasoningDelta', 'toolCallStarted',
                        'toolCallUpdated', 'fileChanged', 'planUpdated', 'permissionRequested',
                        'permissionResolved', 'questionRequested', 'questionResolved',
                        'error', 'notice')
         ORDER BY task_id, seq",
    )?;
    let mut events = statement.query([])?;
    let mut task_id = String::new();
    let mut batch = Vec::with_capacity(BACKFILL_BATCH);
    let flush = |task_id: &str, batch: &[(u64, TaskEvent)]| -> Result<()> {
        if let Some(activity) =
            index_events(db, task_id, batch.iter().map(|(seq, event)| (*seq, event)))?
        {
            db.prepare_cached("UPDATE tasks SET last_activity = ?2 WHERE id = ?1")?
                .execute(params![task_id, activity])?;
        }
        Ok(())
    };
    while let Some(row) = events.next()? {
        let id: String = row.get(0)?;
        if id != task_id || batch.len() == BACKFILL_BATCH {
            flush(&task_id, &batch)?;
            task_id = id;
            batch.clear();
        }
        batch.push((row.get(1)?, json_column(row, "payload")?));
    }
    flush(&task_id, &batch)
}

#[cfg(test)]
mod tests;
