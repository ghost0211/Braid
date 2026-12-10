//! Read-only usage analytics queries over Braid's SQLite database and external SQLite stores.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_protocol::{TaskEvent, TaskId, TokenUsage, WorkspaceId};
use rusqlite::{Connection, OpenFlags};

use crate::{Database, Result, json_column, optional_json_column};

/// A single persisted Braid turn enriched with its owning task, workspace, and attributed model.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredTurnUsage {
    pub task_id: TaskId,
    pub workspace_id: WorkspaceId,
    pub workspace_name: String,
    pub provider: String,
    pub model: String,
    pub turn_id: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub duration_ms: u64,
    pub usage: Option<TokenUsage>,
    pub provider_session_id: Option<String>,
}

/// Snapshot of Braid SQLite turns and known provider session IDs used for analytics and dedup.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredUsageSnapshot {
    pub turns: Vec<StoredTurnUsage>,
    /// Unique `(provider, provider_session_id)` pairs stored in Braid tasks/events.
    pub known_sessions: Vec<(String, String)>,
}

/// One completed assistant message parsed read-only from an external OpenCode SQLite database.
#[derive(Debug, Clone, PartialEq)]
pub struct ExternalOpenCodeRecord {
    pub session_id: String,
    pub timestamp_ms: i64,
    pub model: String,
    pub usage: TokenUsage,
    pub duration_ms: u64,
    pub cwd: Option<String>,
}

/// Read-only usage analytics repository over `braid.db`.
pub struct Analytics<'a>(pub(crate) &'a Database);

#[derive(Debug, Clone)]
struct TaskMeta {
    workspace_id: WorkspaceId,
    workspace_name: String,
    provider: String,
    model: Option<String>,
    provider_session_id: Option<String>,
}

#[derive(Debug, Clone)]
struct CompletedEventInfo {
    ts: i64,
    duration_ms: u64,
    usage: Option<TokenUsage>,
}

impl Analytics<'_> {
    /// Collects all persisted turns with accurate per-turn model attribution from `events`
    /// (`sessionStarted`, `modelChanged`, `turnStarted`, `turnCompleted`) and known session IDs.
    pub async fn collect_usage(&self) -> Result<StoredUsageSnapshot> {
        self.0.run(|db| collect_usage_sync(db)).await
    }
}

fn collect_usage_sync(db: &Connection) -> Result<StoredUsageSnapshot> {
    let mut task_meta: HashMap<String, TaskMeta> = HashMap::new();
    let mut known_sessions: BTreeSet<(String, String)> = BTreeSet::new();

    {
        let mut stmt = db.prepare(
            "SELECT t.id, t.workspace_id, coalesce(w.name, t.workspace_id) AS workspace_name,
                    t.provider, t.model, t.provider_session_id
             FROM tasks t
             LEFT JOIN workspaces w ON w.id = t.workspace_id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                TaskMeta {
                    workspace_id: row.get(1)?,
                    workspace_name: row.get(2)?,
                    provider: row.get(3)?,
                    model: row.get(4)?,
                    provider_session_id: row.get(5)?,
                },
            ))
        })?;
        for row in rows {
            let (task_id, meta) = row?;
            if let Some(session_id) = meta
                .provider_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                known_sessions.insert((meta.provider.clone(), session_id.to_owned()));
            }
            task_meta.insert(task_id, meta);
        }
    }

    // Walk lifecycle events in strict sequence order per task to attribute each turn's model
    // accurately even when the user switches models mid-conversation.
    let mut active_model_by_task: HashMap<String, String> = HashMap::new();
    let mut turn_model: HashMap<(String, String), String> = HashMap::new();
    let mut turn_started_ts: HashMap<(String, String), i64> = HashMap::new();
    let mut turn_completed: HashMap<(String, String), CompletedEventInfo> = HashMap::new();
    let mut completed_order: Vec<(String, String)> = Vec::new();

    {
        let mut stmt = db.prepare(
            "SELECT task_id, ts, turn_id, payload
             FROM events
             WHERE type IN ('sessionStarted', 'modelChanged', 'turnStarted', 'turnCompleted')
             ORDER BY task_id ASC, seq ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
                json_column::<TaskEvent>(row, "payload")?,
            ))
        })?;

        for row in rows {
            let (task_id, ts, envelope_turn_id, event) = row?;
            match event {
                TaskEvent::SessionStarted {
                    provider_session_id,
                    current_model,
                    ..
                } => {
                    let trimmed_sid = provider_session_id.trim();
                    if !trimmed_sid.is_empty()
                        && let Some(meta) = task_meta.get(&task_id)
                    {
                        known_sessions.insert((meta.provider.clone(), trimmed_sid.to_owned()));
                    }
                    if let Some(model) = current_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        active_model_by_task.insert(task_id, model.to_owned());
                    }
                }
                TaskEvent::ModelChanged { model } => {
                    let trimmed = model.trim();
                    if !trimmed.is_empty() {
                        active_model_by_task.insert(task_id, trimmed.to_owned());
                    }
                }
                TaskEvent::TurnStarted { turn_id, .. } => {
                    let tid = if turn_id.trim().is_empty() {
                        envelope_turn_id.unwrap_or_default()
                    } else {
                        turn_id
                    };
                    if !tid.is_empty() {
                        let key = (task_id.clone(), tid);
                        turn_started_ts.entry(key.clone()).or_insert(ts);
                        if let Some(model) = active_model_by_task.get(&task_id) {
                            turn_model.insert(key, model.clone());
                        }
                    }
                }
                TaskEvent::TurnCompleted {
                    turn_id,
                    usage,
                    duration_ms,
                    ..
                } => {
                    let tid = if turn_id.trim().is_empty() {
                        envelope_turn_id.unwrap_or_default()
                    } else {
                        turn_id
                    };
                    if !tid.is_empty() {
                        let key = (task_id.clone(), tid);
                        if let Some(model) = active_model_by_task.get(&task_id) {
                            turn_model.insert(key.clone(), model.clone());
                        }
                        if !turn_completed.contains_key(&key) {
                            completed_order.push(key.clone());
                        }
                        turn_completed.insert(
                            key,
                            CompletedEventInfo {
                                ts,
                                duration_ms,
                                usage,
                            },
                        );
                    }
                }
                _ => {}
            }
        }
    }

    let mut turns: Vec<StoredTurnUsage> = Vec::new();
    let mut seen_turns: HashSet<(String, String)> = HashSet::new();

    {
        let mut stmt = db.prepare(
            "SELECT id, task_id, started_at, ended_at, usage_json
             FROM turns
             ORDER BY started_at ASC, idx ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<i64>>(3)?,
                optional_json_column::<TokenUsage>(row, "usage_json")?,
            ))
        })?;

        for row in rows {
            let (turn_id, task_id, started_at, ended_at, turn_usage) = row?;
            let Some(meta) = task_meta.get(&task_id) else {
                continue;
            };
            let key = (task_id.clone(), turn_id.clone());
            seen_turns.insert(key.clone());

            let completed = turn_completed.get(&key);
            let usage = turn_usage.or_else(|| completed.and_then(|c| c.usage.clone()));
            let resolved_ended_at = ended_at.or_else(|| completed.map(|c| c.ts));
            let duration_ms = completed
                .map(|c| c.duration_ms)
                .filter(|&d| d > 0)
                .unwrap_or_else(|| {
                    resolved_ended_at
                        .map(|end| end.saturating_sub(started_at).max(0) as u64)
                        .unwrap_or(0)
                });
            let model = turn_model
                .get(&key)
                .cloned()
                .or_else(|| {
                    meta.model
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                })
                .unwrap_or_else(|| "unknown".into());

            turns.push(StoredTurnUsage {
                task_id,
                workspace_id: meta.workspace_id.clone(),
                workspace_name: meta.workspace_name.clone(),
                provider: meta.provider.clone(),
                model,
                turn_id,
                started_at,
                ended_at: resolved_ended_at,
                duration_ms,
                usage,
                provider_session_id: meta.provider_session_id.clone(),
            });
        }
    }

    // Fallback for legacy databases where events exist without corresponding `turns` rows.
    for key in completed_order {
        if seen_turns.contains(&key) {
            continue;
        }
        let Some(meta) = task_meta.get(&key.0) else {
            continue;
        };
        let Some(completed) = turn_completed.get(&key) else {
            continue;
        };
        let started_at = turn_started_ts.get(&key).copied().unwrap_or(completed.ts);
        let duration_ms = if completed.duration_ms > 0 {
            completed.duration_ms
        } else {
            completed.ts.saturating_sub(started_at).max(0) as u64
        };
        let model = turn_model
            .get(&key)
            .cloned()
            .or_else(|| {
                meta.model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| "unknown".into());

        turns.push(StoredTurnUsage {
            task_id: key.0,
            workspace_id: meta.workspace_id.clone(),
            workspace_name: meta.workspace_name.clone(),
            provider: meta.provider.clone(),
            model,
            turn_id: key.1,
            started_at,
            ended_at: Some(completed.ts),
            duration_ms,
            usage: completed.usage.clone(),
            provider_session_id: meta.provider_session_id.clone(),
        });
    }

    turns.sort_by_key(|turn| (turn.started_at, turn.ended_at.unwrap_or(turn.started_at)));

    Ok(StoredUsageSnapshot {
        turns,
        known_sessions: known_sessions.into_iter().collect(),
    })
}

/// Resolves the current user's home directory via `directories` for external read-only log lookup.
pub fn default_user_home_dir() -> Option<PathBuf> {
    directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf())
}

/// Opens an external OpenCode SQLite database strictly read-only with a 75ms busy timeout
/// and extracts completed assistant message token records.
///
/// Missing, locked, or malformed databases silently degrade to an empty list and never create
/// or modify any file on disk.
pub fn read_opencode_db_readonly(db_path: &Path) -> Vec<ExternalOpenCodeRecord> {
    if !db_path.is_file() {
        return Vec::new();
    }
    let Ok(db) = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return Vec::new();
    };
    let _ = db.busy_timeout(Duration::from_millis(75));

    // Optionally load session working directories when a `session` table exists.
    let mut session_cwds: HashMap<String, String> = HashMap::new();
    if let Ok(mut stmt) =
        db.prepare("SELECT id, directory FROM session WHERE directory IS NOT NULL")
        && let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
    {
        for row in rows.flatten() {
            if !row.1.trim().is_empty() {
                session_cwds.insert(row.0, row.1);
            }
        }
    }

    let Ok(mut stmt) = db.prepare(
        "SELECT session_id,
                time_created,
                coalesce(
                    json_extract(data, '$.modelID'),
                    json_extract(data, '$.model.modelID'),
                    json_extract(data, '$.model'),
                    'unknown'
                ),
                coalesce(json_extract(data, '$.tokens.input'), 0),
                coalesce(json_extract(data, '$.tokens.output'), 0),
                coalesce(json_extract(data, '$.tokens.cache.read'), 0),
                coalesce(json_extract(data, '$.tokens.cache.write'), 0),
                json_extract(data, '$.tokens.reasoning'),
                json_extract(data, '$.time.completed'),
                json_extract(data, '$.time.created')
         FROM message
         WHERE json_extract(data, '$.role') = 'assistant'
           AND json_extract(data, '$.time.completed') IS NOT NULL
           AND (
               json_type(data, '$.tokens.input') IN ('integer', 'real')
               OR json_type(data, '$.tokens.output') IN ('integer', 'real')
           )",
    ) else {
        return Vec::new();
    };

    let Ok(rows) = stmt.query_map([], |row| {
        let session_id: String = row.get(0)?;
        let time_created: i64 = row.get(1)?;
        let model: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
        let raw_input: i64 = row.get::<_, Option<i64>>(3)?.unwrap_or(0).max(0);
        let output: i64 = row.get::<_, Option<i64>>(4)?.unwrap_or(0).max(0);
        let cache_read: i64 = row.get::<_, Option<i64>>(5)?.unwrap_or(0).max(0);
        let cache_write: i64 = row.get::<_, Option<i64>>(6)?.unwrap_or(0).max(0);
        let reasoning: Option<i64> = row.get(7)?;
        let completed_at: Option<i64> = row.get(8)?;
        let data_created_at: Option<i64> = row.get(9)?;
        Ok((
            session_id,
            time_created,
            model,
            raw_input as u64,
            output as u64,
            cache_read as u64,
            cache_write as u64,
            reasoning.filter(|&v| v > 0).map(|v| v as u64),
            completed_at,
            data_created_at,
        ))
    }) else {
        return Vec::new();
    };

    let mut records = Vec::new();
    for row in rows.flatten() {
        let (
            session_id,
            time_created,
            model,
            raw_input,
            output,
            cache_read,
            cache_write,
            reasoning,
            completed_at,
            data_created_at,
        ) = row;
        let total_input = raw_input
            .saturating_add(cache_read)
            .saturating_add(cache_write);
        if total_input == 0 && output == 0 && cache_read == 0 && reasoning.unwrap_or(0) == 0 {
            continue;
        }
        let created_ms = normalize_epoch_ms(data_created_at.unwrap_or(time_created));
        let completed_ms = completed_at.map(normalize_epoch_ms);
        let timestamp_ms = completed_ms.unwrap_or(created_ms);
        let duration_ms = completed_ms
            .map(|end| end.saturating_sub(created_ms).max(0) as u64)
            .unwrap_or(0);
        let normalized_model = if model.trim().is_empty() {
            "unknown".into()
        } else {
            model.trim().to_owned()
        };
        let cwd = session_cwds.get(&session_id).cloned();

        records.push(ExternalOpenCodeRecord {
            session_id,
            timestamp_ms,
            model: normalized_model,
            usage: TokenUsage {
                input: total_input,
                output,
                cached: (cache_read > 0).then_some(cache_read),
                reasoning,
            },
            duration_ms,
            cwd,
        });
    }

    records
}

fn normalize_epoch_ms(raw: i64) -> i64 {
    if raw > 0 && raw < 10_000_000_000 {
        raw.saturating_mul(1_000)
    } else {
        raw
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

    #[tokio::test]
    async fn analytics_collects_turns_and_attributes_models_across_model_changes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;

        let mut ws1 = workspace("ws-alpha");
        ws1.name = "Alpha Repo".into();
        let mut ws2 = workspace("ws-beta");
        ws2.name = "Beta Repo".into();
        ws2.path = "/tmp/ws-beta".into();
        store.workspaces().insert(&ws1).await?;
        store.workspaces().insert(&ws2).await?;

        let mut t1 = task("task-1", "ws-alpha");
        t1.provider = "agy".into();
        t1.model = Some("claude-sonnet-4-6".into());
        t1.provider_session_id = Some("desktop:sess-agy-1".into());
        store.tasks().insert(&t1).await?;

        let mut t2 = task("task-2", "ws-beta");
        t2.provider = "codex".into();
        t2.model = Some("gpt-5.3-codex".into());
        t2.provider_session_id = Some("codex-thread-2".into());
        store.tasks().insert(&t2).await?;

        // Task 1: starts on gemini-3-pro, completes turn 1, switches model to claude-sonnet-4-6,
        // completes turn 2 where turns.usage_json is None and falls back to turnCompleted.usage.
        store.turns().insert("task-1", "turn-1", 1_000).await?;
        store
            .turns()
            .finish(
                "turn-1",
                2_500,
                StopReason::EndTurn,
                Some(TokenUsage {
                    input: 10_000,
                    output: 800,
                    cached: Some(6_000),
                    reasoning: Some(150),
                }),
            )
            .await?;
        store.turns().insert("task-1", "turn-2", 5_000).await?;
        store
            .turns()
            .finish("turn-2", 7_200, StopReason::EndTurn, None)
            .await?;

        store
            .events()
            .append(
                "task-1",
                vec![
                    (
                        None,
                        TaskEvent::SessionStarted {
                            provider_session_id: "desktop:sess-agy-1".into(),
                            models: vec![],
                            modes: vec![],
                            current_model: Some("gemini-3-pro".into()),
                            current_mode: None,
                        },
                        900,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "turn-1".into(),
                            content: vec![ContentBlock::Text {
                                text: "First prompt".into(),
                            }],
                        },
                        1_000,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::TurnCompleted {
                            turn_id: "turn-1".into(),
                            stop_reason: StopReason::EndTurn,
                            usage: Some(TokenUsage {
                                input: 10_000,
                                output: 800,
                                cached: Some(6_000),
                                reasoning: Some(150),
                            }),
                            duration_ms: 1_500,
                        },
                        2_500,
                    ),
                    (
                        None,
                        TaskEvent::ModelChanged {
                            model: "claude-sonnet-4-6".into(),
                        },
                        4_000,
                    ),
                    (
                        Some("turn-2".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "turn-2".into(),
                            content: vec![ContentBlock::Text {
                                text: "Second prompt".into(),
                            }],
                        },
                        5_000,
                    ),
                    (
                        Some("turn-2".into()),
                        TaskEvent::TurnCompleted {
                            turn_id: "turn-2".into(),
                            stop_reason: StopReason::EndTurn,
                            usage: Some(TokenUsage {
                                input: 20_000,
                                output: 1_200,
                                cached: Some(14_000),
                                reasoning: None,
                            }),
                            duration_ms: 2_200,
                        },
                        7_200,
                    ),
                ],
            )
            .await?;

        // Task 2: legacy event-only turn (no `turns` row) should still be collected via fallback.
        store
            .events()
            .append(
                "task-2",
                vec![
                    (
                        Some("legacy-turn".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "legacy-turn".into(),
                            content: vec![ContentBlock::Text {
                                text: "Legacy".into(),
                            }],
                        },
                        10_000,
                    ),
                    (
                        Some("legacy-turn".into()),
                        TaskEvent::TurnCompleted {
                            turn_id: "legacy-turn".into(),
                            stop_reason: StopReason::EndTurn,
                            usage: Some(TokenUsage {
                                input: 5_000,
                                output: 500,
                                cached: Some(2_000),
                                reasoning: Some(100),
                            }),
                            duration_ms: 900,
                        },
                        10_900,
                    ),
                ],
            )
            .await?;

        let snapshot = store.analytics().collect_usage().await?;
        assert_eq!(snapshot.turns.len(), 3);

        let first = &snapshot.turns[0];
        assert_eq!(first.turn_id, "turn-1");
        assert_eq!(first.model, "gemini-3-pro");
        assert_eq!(first.workspace_name, "Alpha Repo");
        assert_eq!(first.duration_ms, 1_500);
        assert_eq!(first.usage.as_ref().unwrap().input, 10_000);

        let second = &snapshot.turns[1];
        assert_eq!(second.turn_id, "turn-2");
        assert_eq!(second.model, "claude-sonnet-4-6");
        assert_eq!(second.duration_ms, 2_200);
        assert_eq!(second.usage.as_ref().unwrap().input, 20_000);
        assert_eq!(second.usage.as_ref().unwrap().cached, Some(14_000));

        let third = &snapshot.turns[2];
        assert_eq!(third.turn_id, "legacy-turn");
        assert_eq!(third.model, "gpt-5.3-codex");
        assert_eq!(third.workspace_name, "Beta Repo");
        assert_eq!(third.duration_ms, 900);
        assert_eq!(third.usage.as_ref().unwrap().output, 500);

        assert!(
            snapshot
                .known_sessions
                .contains(&("agy".into(), "desktop:sess-agy-1".into()))
        );
        assert!(
            snapshot
                .known_sessions
                .contains(&("codex".into(), "codex-thread-2".into()))
        );
        Ok(())
    }

    #[test]
    fn opencode_readonly_reader_parses_completed_messages_and_degrades_gracefully() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.db");
        assert!(read_opencode_db_readonly(&missing).is_empty());
        assert!(!missing.exists());

        let db_path = dir.path().join("opencode.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);",
        )
        .unwrap();
        conn.execute("INSERT INTO session VALUES ('oc-1', '/repo/demo')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('m1', 'oc-1', 1730000000000, ?1)",
            [r#"{"role":"assistant","modelID":"claude-sonnet-4-5","time":{"created":1730000000000,"completed":1730000004500},"tokens":{"input":400,"output":120,"reasoning":30,"cache":{"read":300,"write":100}}}"#],
        )
        .unwrap();
        // Unfinished message must be ignored.
        conn.execute(
            "INSERT INTO message VALUES ('m2', 'oc-1', 1730000010000, ?1)",
            [r#"{"role":"assistant","modelID":"claude-sonnet-4-5","tokens":{"input":999,"output":10}}"#],
        )
        .unwrap();
        drop(conn);

        let records = read_opencode_db_readonly(&db_path);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].session_id, "oc-1");
        assert_eq!(records[0].model, "claude-sonnet-4-5");
        assert_eq!(records[0].usage.input, 800);
        assert_eq!(records[0].usage.cached, Some(300));
        assert_eq!(records[0].usage.output, 120);
        assert_eq!(records[0].usage.reasoning, Some(30));
        assert_eq!(records[0].duration_ms, 4_500);
        assert_eq!(records[0].cwd.as_deref(), Some("/repo/demo"));
    }
}
