//! Read-only usage analytics queries over Braid's SQLite database and external SQLite stores.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_protocol::{
    ComparisonStatus, ContentBlock, StopReason, TaskEvent, TaskId, TaskStatus, TokenUsage,
    ToolKind, ToolOutput, ToolStatus, WorkspaceId,
};
use rusqlite::{Connection, OpenFlags};

use crate::{
    Database, Result, enum_column, json_column, optional_enum_column, optional_json_column,
};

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

/// Per-turn timing and outcome summary collected read-only for Agent quality telemetry.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredQualityTurn {
    pub turn_id: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub first_response_ms: Option<u64>,
    pub duration_ms: Option<u64>,
    pub stop_reason: Option<StopReason>,
}

/// One test or lint/check tool call observed in a task's event stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredQualityCheckCall {
    pub item_id: String,
    pub title: String,
    pub command_hint: String,
    pub passed: Option<bool>,
}

/// Read-only task-level telemetry extracted from `tasks`, `turns`, and `events`.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredQualityTask {
    pub task_id: TaskId,
    pub workspace_id: WorkspaceId,
    pub title: String,
    pub provider: String,
    pub status: TaskStatus,
    pub created_at: i64,
    pub updated_at: i64,
    pub turns: Vec<StoredQualityTurn>,
    pub steering_count: u32,
    pub has_error_event: bool,
    pub has_compaction: bool,
    pub touched_paths: Vec<String>,
    pub first_prompt_text: Option<String>,
    pub check_calls: Vec<StoredQualityCheckCall>,
}

/// Read-only comparison record joined with candidate task IDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredQualityComparison {
    pub comparison_id: String,
    pub status: ComparisonStatus,
    pub winner_task_id: Option<TaskId>,
    pub task_ids: Vec<TaskId>,
}

/// Full single-pass read-only telemetry snapshot over `tasks`, `turns`, `events`, and comparisons.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredQualitySnapshot {
    pub tasks: Vec<StoredQualityTask>,
    pub comparisons: Vec<StoredQualityComparison>,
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

    /// Scans existing `tasks`, `turns`, `events`, `comparisons`, and `comparison_tasks` tables
    /// strictly read-only to gather raw inputs for local Agent quality metrics.
    pub async fn collect_quality_telemetry(&self) -> Result<StoredQualitySnapshot> {
        self.0.run(|db| collect_quality_telemetry_sync(db)).await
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

#[derive(Debug)]
struct QualityTaskBuilder {
    task_id: TaskId,
    workspace_id: WorkspaceId,
    title: String,
    provider: String,
    status: TaskStatus,
    created_at: i64,
    updated_at: i64,
    steering_count: u32,
    has_error_event: bool,
    has_compaction: bool,
    touched_paths: Vec<String>,
    seen_paths: HashSet<String>,
    first_prompt_text: Option<String>,
    check_calls: Vec<StoredQualityCheckCall>,
    check_call_index: HashMap<String, usize>,
}

impl QualityTaskBuilder {
    fn push_path(&mut self, raw: &str) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let key = trimmed.to_ascii_lowercase();
        if self.seen_paths.insert(key) {
            self.touched_paths.push(trimmed.to_owned());
        }
    }

    fn record_check_start(&mut self, item_id: &str, title: &str, command_hint: String) {
        if let Some(&idx) = self.check_call_index.get(item_id) {
            if self.check_calls[idx].command_hint.is_empty() && !command_hint.is_empty() {
                self.check_calls[idx].command_hint = command_hint;
            }
            return;
        }
        let idx = self.check_calls.len();
        self.check_call_index.insert(item_id.to_owned(), idx);
        self.check_calls.push(StoredQualityCheckCall {
            item_id: item_id.to_owned(),
            title: title.to_owned(),
            command_hint,
            passed: None,
        });
    }

    fn record_check_outcome(&mut self, item_id: &str, passed: bool) {
        if let Some(&idx) = self.check_call_index.get(item_id) {
            self.check_calls[idx].passed = Some(passed);
        }
    }
}

#[derive(Debug, Clone)]
struct TurnRowInfo {
    turn_id: String,
    started_at: i64,
    ended_at: Option<i64>,
    stop_reason: Option<StopReason>,
}

#[derive(Debug, Clone)]
struct TurnCompletedMeta {
    ts: i64,
    duration_ms: u64,
    stop_reason: StopReason,
}

fn collect_quality_telemetry_sync(db: &Connection) -> Result<StoredQualitySnapshot> {
    let mut task_order: Vec<String> = Vec::new();
    let mut builders: HashMap<String, QualityTaskBuilder> = HashMap::new();

    {
        let mut stmt = db.prepare(
            "SELECT id, workspace_id, title, provider, status, created_at, updated_at
             FROM tasks
             ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(QualityTaskBuilder {
                task_id: row.get("id")?,
                workspace_id: row.get("workspace_id")?,
                title: row.get("title")?,
                provider: row.get("provider")?,
                status: enum_column::<TaskStatus>(row, "status")?,
                created_at: row.get("created_at")?,
                updated_at: row.get("updated_at")?,
                steering_count: 0,
                has_error_event: false,
                has_compaction: false,
                touched_paths: Vec::new(),
                seen_paths: HashSet::new(),
                first_prompt_text: None,
                check_calls: Vec::new(),
                check_call_index: HashMap::new(),
            })
        })?;
        for row in rows {
            let builder = row?;
            task_order.push(builder.task_id.clone());
            builders.insert(builder.task_id.clone(), builder);
        }
    }

    let mut turn_rows_by_task: HashMap<String, Vec<TurnRowInfo>> = HashMap::new();
    let mut turn_started_ts: HashMap<(String, String), i64> = HashMap::new();
    {
        let mut stmt = db.prepare(
            "SELECT id, task_id, started_at, ended_at, stop_reason
             FROM turns
             ORDER BY task_id ASC, idx ASC, started_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>("task_id")?,
                TurnRowInfo {
                    turn_id: row.get("id")?,
                    started_at: row.get("started_at")?,
                    ended_at: row.get("ended_at")?,
                    stop_reason: optional_enum_column::<StopReason>(row, "stop_reason")?,
                },
            ))
        })?;
        for row in rows {
            let (task_id, info) = row?;
            turn_started_ts.insert((task_id.clone(), info.turn_id.clone()), info.started_at);
            turn_rows_by_task.entry(task_id).or_default().push(info);
        }
    }

    let mut event_turn_order_by_task: HashMap<String, Vec<String>> = HashMap::new();
    let mut event_turn_seen: HashSet<(String, String)> = HashSet::new();
    let mut active_turn_by_task: HashMap<String, (String, i64)> = HashMap::new();
    let mut first_response_ms_by_turn: HashMap<(String, String), u64> = HashMap::new();
    let mut turn_completed_by_key: HashMap<(String, String), TurnCompletedMeta> = HashMap::new();

    {
        // Skip JSON deserialization for high-volume delta/error/steered rows where only metadata is needed.
        let mut stmt = db.prepare(
            "SELECT task_id, ts, turn_id, type,
                    CASE WHEN type IN ('reasoningDelta', 'messageDelta', 'turnSteered', 'error')
                         THEN NULL ELSE payload END AS payload
             FROM events
             WHERE type IN (
                 'turnStarted',
                 'turnCompleted',
                 'turnSteered',
                 'reasoningDelta',
                 'messageDelta',
                 'toolCallStarted',
                 'toolCallUpdated',
                 'fileChanged',
                 'error',
                 'notice'
             )
             ORDER BY task_id ASC, seq ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?;

        for row in rows {
            let (task_id, ts, envelope_turn_id, event_type, raw_payload) = row?;
            if !builders.contains_key(&task_id) {
                continue;
            }

            match event_type.as_str() {
                "turnSteered" => {
                    if let Some(builder) = builders.get_mut(&task_id) {
                        builder.steering_count = builder.steering_count.saturating_add(1);
                    }
                    continue;
                }
                "error" => {
                    if let Some(builder) = builders.get_mut(&task_id) {
                        builder.has_error_event = true;
                    }
                    continue;
                }
                "reasoningDelta" | "messageDelta" => {
                    record_first_response(
                        &task_id,
                        ts,
                        envelope_turn_id.as_deref(),
                        &active_turn_by_task,
                        &turn_started_ts,
                        &mut first_response_ms_by_turn,
                    );
                    continue;
                }
                _ => {}
            }

            let Some(payload_text) = raw_payload else {
                continue;
            };
            let Ok(event) = serde_json::from_str::<TaskEvent>(&payload_text) else {
                continue;
            };

            match event {
                TaskEvent::TurnStarted { turn_id, content } => {
                    let tid = if turn_id.trim().is_empty() {
                        envelope_turn_id.unwrap_or_default()
                    } else {
                        turn_id
                    };
                    if !tid.is_empty() {
                        let key = (task_id.clone(), tid.clone());
                        turn_started_ts.entry(key.clone()).or_insert(ts);
                        active_turn_by_task.insert(task_id.clone(), (tid.clone(), ts));
                        if event_turn_seen.insert(key) {
                            event_turn_order_by_task
                                .entry(task_id.clone())
                                .or_default()
                                .push(tid);
                        }
                    }
                    if let Some(builder) = builders.get_mut(&task_id) {
                        for block in &content {
                            match block {
                                ContentBlock::Text { text } => {
                                    let trimmed = text.trim();
                                    if is_compact_command(trimmed) {
                                        builder.has_compaction = true;
                                    }
                                    if builder.first_prompt_text.is_none() && !trimmed.is_empty() {
                                        builder.first_prompt_text =
                                            Some(truncate_chars(trimmed, 512));
                                    }
                                }
                                ContentBlock::FileRef { path, .. } => {
                                    builder.push_path(path);
                                }
                                ContentBlock::Image { .. } => {}
                            }
                        }
                    }
                }
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason,
                    duration_ms,
                    ..
                } => {
                    let tid = if turn_id.trim().is_empty() {
                        envelope_turn_id.unwrap_or_default()
                    } else {
                        turn_id
                    };
                    if !tid.is_empty() {
                        let key = (task_id.clone(), tid.clone());
                        if event_turn_seen.insert(key.clone()) {
                            event_turn_order_by_task
                                .entry(task_id.clone())
                                .or_default()
                                .push(tid.clone());
                        }
                        turn_completed_by_key.insert(
                            key,
                            TurnCompletedMeta {
                                ts,
                                duration_ms,
                                stop_reason,
                            },
                        );
                        if active_turn_by_task
                            .get(&task_id)
                            .is_some_and(|(active_tid, _)| active_tid == &tid)
                        {
                            active_turn_by_task.remove(&task_id);
                        }
                    }
                }
                TaskEvent::ToolCallStarted {
                    item_id,
                    kind,
                    title,
                    input,
                    locations,
                    ..
                } => {
                    record_first_response(
                        &task_id,
                        ts,
                        envelope_turn_id.as_deref(),
                        &active_turn_by_task,
                        &turn_started_ts,
                        &mut first_response_ms_by_turn,
                    );
                    if let Some(builder) = builders.get_mut(&task_id) {
                        for loc in &locations {
                            builder.push_path(&loc.path);
                        }
                        if let Some(val) = input.as_ref() {
                            collect_paths_from_tool_input(val, builder);
                        }
                        if matches!(kind, ToolKind::Execute | ToolKind::Other) {
                            let cmd_hint = build_command_hint(&title, input.as_ref());
                            if is_check_command_text(&cmd_hint) {
                                builder.record_check_start(&item_id, &title, cmd_hint);
                            }
                        }
                    }
                }
                TaskEvent::ToolCallUpdated {
                    item_id,
                    status,
                    title,
                    output,
                    locations,
                } => {
                    if let Some(builder) = builders.get_mut(&task_id) {
                        if let Some(locs) = locations {
                            for loc in &locs {
                                builder.push_path(&loc.path);
                            }
                        }
                        if !builder.check_call_index.contains_key(&item_id)
                            && let Some(updated_title) = title.as_deref()
                            && is_check_command_text(updated_title)
                        {
                            builder.record_check_start(
                                &item_id,
                                updated_title,
                                updated_title.to_owned(),
                            );
                        }
                        if builder.check_call_index.contains_key(&item_id) {
                            let passed = match status {
                                ToolStatus::Failed => Some(false),
                                ToolStatus::Completed => match output {
                                    Some(ToolOutput::Terminal {
                                        exit_code: Some(code),
                                        ..
                                    }) => Some(code == 0),
                                    _ => Some(true),
                                },
                                ToolStatus::Pending | ToolStatus::InProgress => None,
                            };
                            if let Some(passed) = passed {
                                builder.record_check_outcome(&item_id, passed);
                            }
                        }
                    }
                }
                TaskEvent::FileChanged { path, .. } => {
                    if let Some(builder) = builders.get_mut(&task_id) {
                        builder.push_path(&path);
                    }
                }
                TaskEvent::Notice { message, .. } => {
                    if is_compaction_notice(&message)
                        && let Some(builder) = builders.get_mut(&task_id)
                    {
                        builder.has_compaction = true;
                    }
                }
                _ => {}
            }
        }
    }

    let mut tasks = Vec::with_capacity(task_order.len());
    for task_id in task_order {
        let Some(builder) = builders.remove(&task_id) else {
            continue;
        };
        let mut turns = Vec::new();
        let mut seen_turns: HashSet<String> = HashSet::new();

        if let Some(rows) = turn_rows_by_task.remove(&task_id) {
            for row in rows {
                let key = (task_id.clone(), row.turn_id.clone());
                seen_turns.insert(row.turn_id.clone());
                let completed = turn_completed_by_key.get(&key);
                let resolved_ended = row.ended_at.or_else(|| completed.map(|c| c.ts));
                let resolved_stop = row
                    .stop_reason
                    .or_else(|| completed.map(|c| c.stop_reason.clone()));
                let duration_ms =
                    completed
                        .map(|c| c.duration_ms)
                        .filter(|&d| d > 0)
                        .or_else(|| {
                            resolved_ended
                                .filter(|&end| end >= row.started_at)
                                .map(|end| (end - row.started_at) as u64)
                        });
                turns.push(StoredQualityTurn {
                    turn_id: row.turn_id,
                    started_at: row.started_at,
                    ended_at: resolved_ended,
                    first_response_ms: first_response_ms_by_turn.get(&key).copied(),
                    duration_ms,
                    stop_reason: resolved_stop,
                });
            }
        }

        if let Some(event_turns) = event_turn_order_by_task.remove(&task_id) {
            for turn_id in event_turns {
                if !seen_turns.insert(turn_id.clone()) {
                    continue;
                }
                let key = (task_id.clone(), turn_id.clone());
                let completed = turn_completed_by_key.get(&key);
                let started_at = turn_started_ts
                    .get(&key)
                    .copied()
                    .or_else(|| completed.map(|c| c.ts))
                    .unwrap_or(builder.created_at);
                let resolved_ended = completed.map(|c| c.ts);
                let duration_ms =
                    completed
                        .map(|c| c.duration_ms)
                        .filter(|&d| d > 0)
                        .or_else(|| {
                            resolved_ended
                                .filter(|&end| end >= started_at)
                                .map(|end| (end - started_at) as u64)
                        });
                turns.push(StoredQualityTurn {
                    turn_id,
                    started_at,
                    ended_at: resolved_ended,
                    first_response_ms: first_response_ms_by_turn.get(&key).copied(),
                    duration_ms,
                    stop_reason: completed.map(|c| c.stop_reason.clone()),
                });
            }
        }

        tasks.push(StoredQualityTask {
            task_id: builder.task_id,
            workspace_id: builder.workspace_id,
            title: builder.title,
            provider: builder.provider,
            status: builder.status,
            created_at: builder.created_at,
            updated_at: builder.updated_at,
            turns,
            steering_count: builder.steering_count,
            has_error_event: builder.has_error_event,
            has_compaction: builder.has_compaction,
            touched_paths: builder.touched_paths,
            first_prompt_text: builder.first_prompt_text,
            check_calls: builder.check_calls,
        });
    }

    let mut comparison_order: Vec<String> = Vec::new();
    let mut comparison_map: HashMap<String, StoredQualityComparison> = HashMap::new();
    {
        let mut stmt = db.prepare(
            "SELECT c.id, c.status, c.winner_task_id, ct.task_id
             FROM comparisons c
             JOIN comparison_tasks ct ON ct.comparison_id = c.id
             ORDER BY c.created_at ASC, c.id ASC, ct.position ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                enum_column::<ComparisonStatus>(row, "status")?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (comparison_id, status, winner_task_id, task_id) = row?;
            let entry = comparison_map
                .entry(comparison_id.clone())
                .or_insert_with(|| {
                    comparison_order.push(comparison_id.clone());
                    StoredQualityComparison {
                        comparison_id,
                        status,
                        winner_task_id,
                        task_ids: Vec::new(),
                    }
                });
            entry.task_ids.push(task_id);
        }
    }

    let comparisons = comparison_order
        .into_iter()
        .filter_map(|id| comparison_map.remove(&id))
        .collect();

    Ok(StoredQualitySnapshot { tasks, comparisons })
}

fn record_first_response(
    task_id: &str,
    ts: i64,
    envelope_turn_id: Option<&str>,
    active_turn_by_task: &HashMap<String, (String, i64)>,
    turn_started_ts: &HashMap<(String, String), i64>,
    first_response_ms_by_turn: &mut HashMap<(String, String), u64>,
) {
    let resolved = envelope_turn_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|tid| {
            let key = (task_id.to_owned(), tid.to_owned());
            let start = turn_started_ts.get(&key).copied();
            (key, start)
        })
        .or_else(|| {
            active_turn_by_task
                .get(task_id)
                .map(|(tid, start)| ((task_id.to_owned(), tid.clone()), Some(*start)))
        });

    let Some((key, Some(start_ts))) = resolved else {
        return;
    };
    if ts < start_ts || first_response_ms_by_turn.contains_key(&key) {
        return;
    }
    first_response_ms_by_turn.insert(key, (ts - start_ts) as u64);
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn is_compact_command(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    lower == "/compact"
        || lower.starts_with("/compact ")
        || lower.starts_with("/compact\t")
        || lower.starts_with("/compact\n")
}

fn is_compaction_notice(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if lower.contains("compacting")
        || lower.contains("compacted")
        || lower.contains("compaction")
        || lower.contains("/compact")
    {
        return true;
    }
    message.contains("压缩")
        && (message.contains("上下文") || message.contains("会话") || message.contains("自动压缩"))
}

fn collect_paths_from_tool_input(value: &serde_json::Value, builder: &mut QualityTaskBuilder) {
    let Some(obj) = value.as_object() else {
        return;
    };
    for key in [
        "path",
        "Path",
        "file",
        "filePath",
        "file_path",
        "targetFile",
        "target_file",
        "TargetFile",
        "AbsolutePath",
    ] {
        if let Some(path) = obj.get(key).and_then(serde_json::Value::as_str) {
            builder.push_path(path);
        }
    }
    for key in ["paths", "files"] {
        if let Some(items) = obj.get(key).and_then(serde_json::Value::as_array) {
            for item in items {
                if let Some(path) = item.as_str() {
                    builder.push_path(path);
                }
            }
        }
    }
}

fn build_command_hint(title: &str, input: Option<&serde_json::Value>) -> String {
    let mut parts = Vec::new();
    let trimmed_title = title.trim();
    if !trimmed_title.is_empty() {
        parts.push(trimmed_title.to_owned());
    }
    if let Some(val) = input {
        match val {
            serde_json::Value::String(s) if !s.trim().is_empty() => parts.push(s.trim().to_owned()),
            serde_json::Value::Object(map) => {
                for key in ["command", "cmd", "CommandLine", "script"] {
                    if let Some(s) = map.get(key).and_then(serde_json::Value::as_str)
                        && !s.trim().is_empty()
                    {
                        parts.push(s.trim().to_owned());
                    }
                }
                if let Some(args) = map.get("args").and_then(serde_json::Value::as_array) {
                    let joined: Vec<&str> =
                        args.iter().filter_map(serde_json::Value::as_str).collect();
                    if !joined.is_empty() {
                        parts.push(joined.join(" "));
                    }
                }
            }
            _ => {}
        }
    }
    parts.join(" ")
}

/// Detects whether an Execute tool invocation represents a test, lint, or typecheck command.
pub(crate) fn is_check_command_text(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    for segment in split_shell_segments(&lower) {
        let tokens: Vec<&str> = segment
            .split_whitespace()
            .map(|tok| tok.trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '(' | ')')))
            .filter(|tok| !tok.is_empty())
            .collect();
        if tokens.is_empty() {
            continue;
        }
        if segment_is_check_command(&tokens) {
            return true;
        }
    }
    false
}

fn split_shell_segments(input: &str) -> Vec<String> {
    let normalized = input
        .replace("&&", "\n")
        .replace("||", "\n")
        .replace([';', '|'], "\n");
    normalized
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn segment_is_check_command(tokens: &[&str]) -> bool {
    for (idx, &tok) in tokens.iter().enumerate() {
        let bin = tok.rsplit(['/', '\\']).next().unwrap_or(tok);
        let bin = bin.strip_suffix(".exe").unwrap_or(bin);
        let rest = &tokens[idx + 1..];

        let matched = match bin {
            "vitest" | "jest" | "pytest" | "mypy" | "eslint" | "pyright" | "flake8" | "pylint"
            | "rspec" | "phpunit" | "ctest" | "golangci-lint" | "mocha" => true,
            "tsc" => {
                rest.is_empty()
                    || rest
                        .iter()
                        .any(|t| matches!(*t, "--noemit" | "-b" | "--build" | "-p" | "--project"))
            }
            "cargo" => {
                rest.iter()
                    .any(|t| matches!(*t, "test" | "nextest" | "clippy" | "check"))
                    || (rest.contains(&"fmt") && rest.contains(&"--check"))
            }
            "pnpm" | "npm" | "yarn" | "bun" => rest.iter().any(|t| {
                matches!(
                    *t,
                    "test" | "check" | "lint" | "typecheck" | "vitest" | "jest" | "playwright"
                ) || t.starts_with("test:")
                    || t.starts_with("check:")
                    || t.starts_with("lint:")
            }),
            "go" => matches!(rest.first().copied(), Some("test" | "vet")),
            "biome" => matches!(rest.first().copied(), Some("check" | "ci" | "lint")),
            "ruff" => matches!(rest.first().copied(), Some("check")),
            "playwright" => matches!(rest.first().copied(), Some("test")),
            "python" | "python3" | "py" => rest
                .windows(2)
                .any(|w| w[0] == "-m" && matches!(w[1], "pytest" | "unittest" | "mypy" | "flake8")),
            "make" | "mvn" | "gradle" | "gradlew" | "dotnet" => rest
                .iter()
                .any(|t| matches!(*t, "test" | "check" | "verify")),
            _ => false,
        };
        if matched {
            return true;
        }
    }
    false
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

    #[tokio::test]
    async fn quality_telemetry_collects_ttft_duration_steering_checks_compaction_and_comparisons()
    -> Result<()> {
        use braid_protocol::{
            Comparison, ComparisonEntry, FileChangeKind, FileLocation, NoticeLevel,
        };

        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;

        let ws = workspace("ws-rust");
        store.workspaces().insert(&ws).await?;

        // Task A (Codex): 2 turns, 1 TurnSteered, first check fails then second passes, compaction notice, wins comparison.
        let mut t_codex = task("task-codex", "ws-rust");
        t_codex.title = "修复 Rust 解析器".into();
        t_codex.provider = "codex".into();
        t_codex.status = TaskStatus::Idle;
        t_codex.created_at = 1_000;
        t_codex.updated_at = 9_500;
        store.tasks().insert(&t_codex).await?;

        store.turns().insert("task-codex", "turn-1", 1_000).await?;
        store
            .turns()
            .finish("turn-1", 5_000, StopReason::EndTurn, None)
            .await?;
        store.turns().insert("task-codex", "turn-2", 6_000).await?;
        store
            .turns()
            .finish("turn-2", 9_000, StopReason::EndTurn, None)
            .await?;

        store
            .events()
            .append(
                "task-codex",
                vec![
                    (
                        Some("turn-1".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "turn-1".into(),
                            content: vec![ContentBlock::Text {
                                text: "修复 parser 错误".into(),
                            }],
                        },
                        1_000,
                    ),
                    // First response at +800ms via ReasoningDelta
                    (
                        Some("turn-1".into()),
                        TaskEvent::ReasoningDelta {
                            item_id: "r1".into(),
                            text: "analyzing".into(),
                        },
                        1_800,
                    ),
                    // Later MessageDelta must not overwrite first_response_ms
                    (
                        Some("turn-1".into()),
                        TaskEvent::MessageDelta {
                            item_id: "m1".into(),
                            text: "done".into(),
                        },
                        2_500,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::FileChanged {
                            item_id: "f1".into(),
                            path: "crates/braid-core/src/parser.rs".into(),
                            change: FileChangeKind::Modified,
                            unified_diff: None,
                        },
                        2_600,
                    ),
                    // First check fails (exit_code = 1)
                    (
                        Some("turn-1".into()),
                        TaskEvent::ToolCallStarted {
                            item_id: "chk-1".into(),
                            kind: ToolKind::Execute,
                            title: "Run cargo test -p braid-core".into(),
                            input: Some(serde_json::json!({"command": "cargo test -p braid-core"})),
                            locations: vec![],
                            parent_item_id: None,
                        },
                        3_000,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::ToolCallUpdated {
                            item_id: "chk-1".into(),
                            status: ToolStatus::Completed,
                            title: None,
                            output: Some(ToolOutput::Terminal {
                                output: "test failed".into(),
                                exit_code: Some(1),
                            }),
                            locations: None,
                        },
                        3_800,
                    ),
                    // Non-check command must be ignored
                    (
                        Some("turn-1".into()),
                        TaskEvent::ToolCallStarted {
                            item_id: "cmd-git".into(),
                            kind: ToolKind::Execute,
                            title: "git status".into(),
                            input: Some(serde_json::json!({"command": "git status"})),
                            locations: vec![],
                            parent_item_id: None,
                        },
                        3_900,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::TurnSteered {
                            text: "同时补一个边界测试".into(),
                        },
                        4_100,
                    ),
                    // Second check passes
                    (
                        Some("turn-1".into()),
                        TaskEvent::ToolCallStarted {
                            item_id: "chk-2".into(),
                            kind: ToolKind::Execute,
                            title: "cargo test -p braid-core".into(),
                            input: None,
                            locations: vec![FileLocation {
                                path: "crates/braid-core/Cargo.toml".into(),
                                line: None,
                            }],
                            parent_item_id: None,
                        },
                        4_300,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::ToolCallUpdated {
                            item_id: "chk-2".into(),
                            status: ToolStatus::Completed,
                            title: None,
                            output: Some(ToolOutput::Terminal {
                                output: "ok".into(),
                                exit_code: Some(0),
                            }),
                            locations: None,
                        },
                        4_800,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::TurnCompleted {
                            turn_id: "turn-1".into(),
                            stop_reason: StopReason::EndTurn,
                            usage: None,
                            duration_ms: 4_000,
                        },
                        5_000,
                    ),
                    // Turn 2 with compaction notice and ToolCallStarted as first response (+1_200ms)
                    (
                        Some("turn-2".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "turn-2".into(),
                            content: vec![ContentBlock::Text {
                                text: "再检查一下".into(),
                            }],
                        },
                        6_000,
                    ),
                    (
                        Some("turn-2".into()),
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: "会话上下文已自动压缩。".into(),
                        },
                        6_200,
                    ),
                    (
                        None, // missing envelope turn_id falls back to active turn-2
                        TaskEvent::ToolCallStarted {
                            item_id: "read-1".into(),
                            kind: ToolKind::Read,
                            title: "Read file".into(),
                            input: Some(
                                serde_json::json!({"path": "crates/braid-core/src/lib.rs"}),
                            ),
                            locations: vec![],
                            parent_item_id: None,
                        },
                        7_200,
                    ),
                    (
                        Some("turn-2".into()),
                        TaskEvent::TurnCompleted {
                            turn_id: "turn-2".into(),
                            stop_reason: StopReason::EndTurn,
                            usage: None,
                            duration_ms: 3_000,
                        },
                        9_000,
                    ),
                ],
            )
            .await?;

        // Task B (agy): failed with Error event, loses comparison.
        let mut t_agy = task("task-agy", "ws-rust");
        t_agy.title = "Rust 任务 B".into();
        t_agy.provider = "agy".into();
        t_agy.status = TaskStatus::Failed;
        t_agy.created_at = 2_000;
        t_agy.updated_at = 4_000;
        store.tasks().insert(&t_agy).await?;
        store
            .events()
            .append(
                "task-agy",
                vec![
                    (
                        Some("agy-t1".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "agy-t1".into(),
                            content: vec![ContentBlock::Text {
                                text: "hello".into(),
                            }],
                        },
                        2_000,
                    ),
                    (
                        Some("agy-t1".into()),
                        TaskEvent::Error {
                            message: "process crashed".into(),
                            recoverable: false,
                            raw: None,
                        },
                        3_000,
                    ),
                ],
            )
            .await?;

        // Adopted comparison pitting task-codex vs task-agy with task-codex winning.
        store
            .comparisons()
            .insert(&Comparison {
                id: "cmp-1".into(),
                workspace_id: "ws-rust".into(),
                title: "Parser compare".into(),
                prompt_preview: "fix parser".into(),
                base_branch: Some("main".into()),
                use_worktree: true,
                status: ComparisonStatus::Adopted,
                winner_task_id: Some("task-codex".into()),
                entries: vec![
                    ComparisonEntry {
                        task_id: "task-codex".into(),
                        position: 0,
                        label: "Codex".into(),
                    },
                    ComparisonEntry {
                        task_id: "task-agy".into(),
                        position: 1,
                        label: "Antigravity".into(),
                    },
                ],
                created_at: 1_000,
                updated_at: 9_500,
            })
            .await?;

        let snap = store.analytics().collect_quality_telemetry().await?;
        assert_eq!(snap.tasks.len(), 2);

        let codex = snap
            .tasks
            .iter()
            .find(|t| t.task_id == "task-codex")
            .unwrap();
        assert_eq!(codex.turns.len(), 2);
        assert_eq!(codex.turns[0].first_response_ms, Some(800));
        assert_eq!(codex.turns[0].duration_ms, Some(4_000));
        assert_eq!(codex.turns[1].first_response_ms, Some(1_200));
        assert_eq!(codex.turns[1].duration_ms, Some(3_000));
        assert_eq!(codex.steering_count, 1);
        assert!(!codex.has_error_event);
        assert!(codex.has_compaction);
        assert_eq!(codex.check_calls.len(), 2);
        assert_eq!(codex.check_calls[0].passed, Some(false));
        assert_eq!(codex.check_calls[1].passed, Some(true));
        assert!(
            codex
                .touched_paths
                .contains(&"crates/braid-core/src/parser.rs".to_string())
        );
        assert!(
            codex
                .touched_paths
                .contains(&"crates/braid-core/Cargo.toml".to_string())
        );
        assert!(
            codex
                .touched_paths
                .contains(&"crates/braid-core/src/lib.rs".to_string())
        );

        let agy = snap.tasks.iter().find(|t| t.task_id == "task-agy").unwrap();
        assert!(agy.has_error_event);
        assert_eq!(agy.status, TaskStatus::Failed);
        assert_eq!(agy.turns.len(), 1); // reconstructed from TurnStarted fallback

        assert_eq!(snap.comparisons.len(), 1);
        assert_eq!(snap.comparisons[0].status, ComparisonStatus::Adopted);
        assert_eq!(
            snap.comparisons[0].winner_task_id.as_deref(),
            Some("task-codex")
        );
        assert_eq!(
            snap.comparisons[0].task_ids,
            vec!["task-codex".to_string(), "task-agy".to_string()]
        );

        assert!(is_check_command_text("pnpm --filter @braid/desktop test"));
        assert!(is_check_command_text(
            "bash -lc \"cargo clippy --workspace\""
        ));
        assert!(is_check_command_text("pytest tests/test_api.py"));
        assert!(!is_check_command_text("git status"));
        assert!(!is_check_command_text("cargo build --release"));
        Ok(())
    }
}
