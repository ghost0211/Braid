//! Read-only local Claude Code history scanner & transcript replayer
//! (`~/.claude/projects/*/*.jsonl`).
//!
//! Security & safety guarantees:
//! - Strictly read-only: NEVER writes to or mutates `~/.claude/`.
//! - Strictly credential-free: ONLY reads regular, non-hidden, non-symlink `.jsonl`
//!   session transcripts under `<projects_dir>/<project_slug>/*.jsonl`. NEVER opens
//!   `.credentials*`, `~/.claude.json`, `settings.json`, or any token/key file.
//! - Skips subagent sidechain files (`agent-*.jsonl` and sidechain-only transcripts).
//! - Tolerates corrupted/truncated JSONL lines gracefully without failing the scan.
//! - Replays deterministic turns & events fully compatible with `braid-core`'s
//!   incremental `sync_external` alignment and seamless `claude --resume <session_id>`.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use braid_core::error::{BraidError, Result};
use braid_core::provider::{ExternalHistory, external_cwd_matches};
use braid_protocol::{
    ContentBlock, ExternalSessionInfo, PlanEntry, StopReason, TaskEvent, TokenUsage, ToolKind,
    ToolStatus, TurnId,
};
use serde_json::Value;
use tracing::debug;

use crate::mapper::{
    build_tool_output, classify_claude_tool_kind, extract_plan_entries_from_tool,
    extract_tool_locations, extract_tool_result_text, format_tool_title, normalize_epoch_ms,
};
use crate::types::ClaudeUsage;

/// Optional environment variable pointing directly at Claude Code's `projects/` directory
/// (primarily for deterministic offline tests and custom installations).
pub const ENV_PROJECTS_DIR: &str = "BRAID_CLAUDE_PROJECTS_DIR";

/// Official Claude Code configuration directory override (`<CLAUDE_CONFIG_DIR>/projects`).
pub const ENV_CLAUDE_CONFIG_DIR: &str = "CLAUDE_CONFIG_DIR";

const DEFAULT_FALLBACK_TITLE: &str = "Claude Code 历史会话";
const MAX_TITLE_CHARS: usize = 120;

/// Resolves the local `~/.claude/projects` directory, honoring per-provider config `env`
/// overrides first, then process environment variables, then the user's home directory.
pub fn resolve_projects_dir(config_env: &[(String, String)]) -> Option<PathBuf> {
    if let Some(val) = lookup_env(config_env, ENV_PROJECTS_DIR) {
        return Some(PathBuf::from(val));
    }
    if let Some(val) = lookup_env(config_env, ENV_CLAUDE_CONFIG_DIR) {
        return Some(PathBuf::from(val).join("projects"));
    }
    if let Some(val) = std::env::var_os(ENV_PROJECTS_DIR).filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(val));
    }
    if let Some(val) = std::env::var_os(ENV_CLAUDE_CONFIG_DIR).filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(val).join("projects"));
    }
    directories::BaseDirs::new().map(|base| base.home_dir().join(".claude").join("projects"))
}

fn lookup_env<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter()
        .rev()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case(key)
            } else {
                k == key
            }
        })
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
}

/// Scans local Claude Code sessions using the configured/default projects directory.
pub fn list_source_sessions_for_env(
    provider_id: &str,
    config_env: &[(String, String)],
    cwd_filter: Option<&Path>,
) -> Result<Vec<ExternalSessionInfo>> {
    let Some(projects_dir) = resolve_projects_dir(config_env) else {
        return Ok(Vec::new());
    };
    list_source_sessions_in(provider_id, &projects_dir, cwd_filter)
}

/// Loads full external transcript events for `session_id` using the configured/default
/// projects directory.
pub fn load_external_history_for_env(
    config_env: &[(String, String)],
    session_id: &str,
) -> Result<ExternalHistory> {
    let Some(projects_dir) = resolve_projects_dir(config_env) else {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            "未找到本机 Claude Code 历史会话目录。",
        ));
    };
    load_external_history_in(&projects_dir, session_id)
}

/// Scans `<projects_dir>/*/*.jsonl` read-only and returns discovered Claude Code sessions,
/// filtered by `cwd_filter` via [`external_cwd_matches`] and sorted newest-first.
pub fn list_source_sessions_in(
    provider_id: &str,
    projects_dir: &Path,
    cwd_filter: Option<&Path>,
) -> Result<Vec<ExternalSessionInfo>> {
    if !projects_dir.is_dir() {
        return Ok(Vec::new());
    }

    let filter_str = cwd_filter.map(|p| p.to_string_lossy().into_owned());
    let mut by_session_id: HashMap<String, ExternalSessionInfo> = HashMap::new();

    for path in collect_candidate_jsonl_files(projects_dir) {
        let Some(meta) = scan_session_metadata(&path) else {
            continue;
        };

        if let Some(filter) = filter_str.as_deref() {
            let Some(session_cwd) = meta.cwd.as_deref() else {
                continue;
            };
            if !external_cwd_matches(session_cwd, filter) {
                continue;
            }
        }

        let info = ExternalSessionInfo {
            provider: provider_id.to_string(),
            provider_session_id: meta.session_id.clone(),
            title: meta.title,
            cwd: meta.cwd,
            updated_at: meta.updated_at,
            model: meta.model,
            already_imported_task_id: None,
            matched_workspace_id: None,
            source: Some("claude".into()),
        };

        let replace = by_session_id
            .get(&meta.session_id)
            .is_none_or(|prev| info.updated_at.unwrap_or(0) > prev.updated_at.unwrap_or(0));
        if replace {
            by_session_id.insert(meta.session_id, info);
        }
    }

    let mut sessions: Vec<ExternalSessionInfo> = by_session_id.into_values().collect();
    sessions.sort_by(|a, b| {
        b.updated_at
            .unwrap_or(0)
            .cmp(&a.updated_at.unwrap_or(0))
            .then_with(|| a.provider_session_id.cmp(&b.provider_session_id))
    });
    Ok(sessions)
}

/// Locates the `.jsonl` file for `session_id` under `projects_dir` and replays its turns
/// into Braid [`TaskEvent`]s.
pub fn load_external_history_in(projects_dir: &Path, session_id: &str) -> Result<ExternalHistory> {
    let target_id = session_id.trim();
    if target_id.is_empty() || target_id.chars().any(char::is_control) {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            "无效的 Claude Code 会话 ID。",
        ));
    }
    if !projects_dir.is_dir() {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("未找到 Claude Code 会话 `{target_id}`。"),
        ));
    }

    let candidates = collect_candidate_jsonl_files(projects_dir);

    // Fast path: check files whose filename stem matches `target_id` first.
    let mut fallback_candidates = Vec::new();
    for path in candidates {
        let stem_matches = path
            .file_stem()
            .and_then(|s| s.to_str())
            .is_some_and(|stem| stem == target_id);
        if stem_matches {
            if let Some(history) = replay_session_file(&path, target_id) {
                return Ok(history);
            }
        } else {
            fallback_candidates.push(path);
        }
    }

    // Fallback scan for files whose internal `sessionId` differs from the filename stem.
    for path in fallback_candidates {
        if let Some(meta) = scan_session_metadata(&path)
            && meta.session_id == target_id
            && let Some(history) = replay_session_file(&path, target_id)
        {
            return Ok(history);
        }
    }

    Err(BraidError::new(
        BraidError::NOT_FOUND,
        format!("未找到 Claude Code 历史会话 `{target_id}`。"),
    ))
}

/// Enumerates regular, non-hidden, non-symlink `.jsonl` files directly inside each
/// project subdirectory of `projects_dir` (`<projects_dir>/<project>/*.jsonl`),
/// strictly skipping `agent-*.jsonl` subagent files and any non-`.jsonl` files.
fn collect_candidate_jsonl_files(projects_dir: &Path) -> Vec<PathBuf> {
    let Ok(project_entries) = fs::read_dir(projects_dir) else {
        return Vec::new();
    };

    let mut files = Vec::new();
    for project_entry in project_entries.flatten() {
        let project_path = project_entry.path();
        let Ok(project_meta) = fs::symlink_metadata(&project_path) else {
            continue;
        };
        if !project_meta.file_type().is_dir() {
            continue;
        }
        if is_hidden_name(project_entry.file_name().to_str()) {
            continue;
        }

        let Ok(session_entries) = fs::read_dir(&project_path) else {
            continue;
        };
        for session_entry in session_entries.flatten() {
            let path = session_entry.path();
            let Some(name) = session_entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if is_hidden_name(Some(&name)) {
                continue;
            }
            if name.to_ascii_lowercase().starts_with("agent-") {
                continue;
            }
            if !name.to_ascii_lowercase().ends_with(".jsonl") {
                continue;
            }
            // Use `symlink_metadata` so symlinks are never followed (prevents reading
            // any symlinked credential file even if renamed to `.jsonl`).
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.file_type().is_file() {
                continue;
            }
            files.push(path);
        }
    }
    files
}

fn is_hidden_name(name: Option<&str>) -> bool {
    name.is_none_or(|n| n.is_empty() || n.starts_with('.'))
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let modified = fs::symlink_metadata(path).ok()?.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

struct ScannedSessionMeta {
    session_id: String,
    title: String,
    cwd: Option<String>,
    updated_at: Option<i64>,
    model: Option<String>,
}

fn scan_session_metadata(path: &Path) -> Option<ScannedSessionMeta> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();

    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut custom_title: Option<String> = None;
    let mut first_user_title: Option<String> = None;
    let mut summary_title: Option<String> = None;
    let mut model: Option<String> = None;
    let mut latest_ts_ms: Option<i64> = None;
    let mut has_main_conversation = false;

    loop {
        buf.clear();
        let bytes_read = match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) => {
                debug!(path = %path.display(), error = %err, "Stopped reading Claude JSONL on I/O error");
                break;
            }
        };
        if bytes_read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            // Skip malformed or half-written lines cleanly.
            continue;
        };

        if session_id.is_none() {
            session_id = extract_str(&record, &["sessionId", "session_id"]);
        }
        if cwd.is_none() {
            cwd = extract_str(&record, &["cwd"]);
        }
        if let Some(ts) = record.get("timestamp").and_then(normalize_epoch_ms) {
            latest_ts_ms = Some(latest_ts_ms.map_or(ts, |prev| prev.max(ts)));
        }

        let rec_type = record.get("type").and_then(Value::as_str).unwrap_or("");
        match rec_type {
            "custom-title" | "custom_title" => {
                if let Some(t) = extract_str(&record, &["customTitle", "custom_title", "title"]) {
                    custom_title = Some(t);
                }
            }
            "summary" => {
                if let Some(s) = extract_str(&record, &["summary", "title"]) {
                    summary_title = Some(s);
                }
            }
            "user" => {
                if is_sidechain(&record) || is_meta_or_compact(&record) {
                    continue;
                }
                let blocks = extract_user_prompt_blocks(&record);
                if !blocks.is_empty() {
                    has_main_conversation = true;
                    if first_user_title.is_none() {
                        first_user_title = title_from_content_blocks(&blocks);
                    }
                }
            }
            "assistant" => {
                if is_sidechain(&record) {
                    continue;
                }
                if let Some(m) = record
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|m| !m.is_empty() && !is_synthetic_model(m))
                {
                    model = Some(m.to_string());
                }
                if record
                    .pointer("/message/content")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| !arr.is_empty())
                {
                    has_main_conversation = true;
                }
            }
            _ => {}
        }
    }

    if !has_main_conversation {
        return None;
    }

    let resolved_id = session_id.or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    })?;

    let title = custom_title
        .or(first_user_title)
        .or(summary_title)
        .map(|s| normalize_title(&s))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_FALLBACK_TITLE.to_string());

    let updated_at = latest_ts_ms.or_else(|| file_mtime_ms(path));

    Some(ScannedSessionMeta {
        session_id: resolved_id,
        title,
        cwd,
        updated_at,
        model,
    })
}

struct ReplayTurn {
    turn_id: TurnId,
    started_at_ms: Option<i64>,
    last_ts_ms: Option<i64>,
    has_assistant_activity: bool,
    has_assistant_text: bool,
    has_error: bool,
    last_stop_reason: Option<String>,
    pending_tools: HashSet<String>,
    msg_seq: usize,
    usage_by_msg: HashMap<String, ClaudeUsage>,
    seen_thinking_by_msg: HashMap<String, HashSet<String>>,
    seen_text_by_msg: HashMap<String, HashSet<String>>,
    started_tools: HashSet<String>,
    tool_kinds: HashMap<String, ToolKind>,
    tool_names: HashMap<String, String>,
    tool_inputs: HashMap<String, Value>,
    last_plan: Option<Vec<PlanEntry>>,
}

impl ReplayTurn {
    fn new(turn_id: TurnId, started_at_ms: Option<i64>) -> Self {
        Self {
            turn_id,
            started_at_ms,
            last_ts_ms: started_at_ms,
            has_assistant_activity: false,
            has_assistant_text: false,
            has_error: false,
            last_stop_reason: None,
            pending_tools: HashSet::new(),
            msg_seq: 0,
            usage_by_msg: HashMap::new(),
            seen_thinking_by_msg: HashMap::new(),
            seen_text_by_msg: HashMap::new(),
            started_tools: HashSet::new(),
            tool_kinds: HashMap::new(),
            tool_names: HashMap::new(),
            tool_inputs: HashMap::new(),
            last_plan: None,
        }
    }

    fn record_ts(&mut self, ts: Option<i64>) {
        if let Some(t) = ts {
            self.last_ts_ms = Some(self.last_ts_ms.map_or(t, |prev| prev.max(t)));
        }
    }

    fn next_item_id(&mut self, kind: &str) -> String {
        self.msg_seq += 1;
        format!("{}-{kind}-{}", self.turn_id, self.msg_seq)
    }

    fn is_likely_complete(&self) -> bool {
        if matches!(
            self.last_stop_reason.as_deref(),
            Some("end_turn" | "max_tokens" | "refusal" | "stop_sequence")
        ) {
            return true;
        }
        if self.has_error {
            return true;
        }
        self.has_assistant_text && self.pending_tools.is_empty()
    }

    fn finalize_event(self) -> (Option<TurnId>, TaskEvent) {
        let usage = self.total_usage();
        let duration_ms = match (self.started_at_ms, self.last_ts_ms) {
            (Some(start), Some(end)) if end >= start => (end - start) as u64,
            _ => 0,
        };
        let stop_reason = match self.last_stop_reason.as_deref() {
            Some("max_tokens") => StopReason::MaxTokens,
            Some("refusal") => StopReason::Refusal,
            Some("cancelled" | "aborted" | "interrupted") => StopReason::Cancelled,
            _ if self.has_error => StopReason::Error,
            _ => StopReason::EndTurn,
        };
        let turn_id = self.turn_id;
        (
            Some(turn_id.clone()),
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason,
                usage,
                duration_ms,
            },
        )
    }

    fn total_usage(&self) -> Option<TokenUsage> {
        let mut input = 0u64;
        let mut output = 0u64;
        let mut cache_read = 0u64;
        let mut cache_creation = 0u64;
        for u in self.usage_by_msg.values() {
            input = input.saturating_add(u.input_tokens);
            output = output.saturating_add(u.output_tokens);
            cache_read = cache_read.saturating_add(u.cache_read_input_tokens);
            cache_creation = cache_creation.saturating_add(u.cache_creation_input_tokens);
        }
        let combined = ClaudeUsage {
            input_tokens: input,
            output_tokens: output,
            cache_read_input_tokens: cache_read,
            cache_creation_input_tokens: cache_creation,
            output_tokens_details: None,
        };
        combined.to_braid_token_usage()
    }
}

fn replay_session_file(path: &Path, expected_session_id: &str) -> Option<ExternalHistory> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();

    let mut file_session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut model: Option<String> = None;
    let mut custom_title: Option<String> = None;
    let mut first_user_title: Option<String> = None;
    let mut summary_title: Option<String> = None;

    let mut events: Vec<(Option<TurnId>, TaskEvent)> = Vec::new();
    let mut current_turn: Option<ReplayTurn> = None;
    let mut turn_idx: usize = 0;

    loop {
        buf.clear();
        let bytes_read = match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        if bytes_read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        if file_session_id.is_none() {
            file_session_id = extract_str(&record, &["sessionId", "session_id"]);
        }
        if cwd.is_none() {
            cwd = extract_str(&record, &["cwd"]);
        }
        let ts_ms = record.get("timestamp").and_then(normalize_epoch_ms);
        let rec_type = record.get("type").and_then(Value::as_str).unwrap_or("");

        match rec_type {
            "custom-title" | "custom_title" => {
                if let Some(t) = extract_str(&record, &["customTitle", "custom_title", "title"]) {
                    custom_title = Some(t);
                }
            }
            "summary" => {
                if let Some(s) = extract_str(&record, &["summary", "title"]) {
                    summary_title = Some(s);
                }
            }
            "user" => {
                if is_sidechain(&record) || is_meta_or_compact(&record) {
                    continue;
                }

                // 1. Apply any `tool_result` blocks to the currently open turn first.
                if let Some(turn) = current_turn.as_mut() {
                    let tool_events = apply_user_tool_results(&record, turn);
                    if !tool_events.is_empty() {
                        turn.record_ts(ts_ms);
                        for ev in tool_events {
                            events.push((Some(turn.turn_id.clone()), ev));
                        }
                    }
                }

                // 2. If this user record carries human prompt blocks, close the previous
                //    turn (if any) and open a new deterministic Braid turn.
                let prompt_blocks = extract_user_prompt_blocks(&record);
                if !prompt_blocks.is_empty() {
                    if first_user_title.is_none() {
                        first_user_title = title_from_content_blocks(&prompt_blocks);
                    }
                    if let Some(prev) = current_turn.take() {
                        events.push(prev.finalize_event());
                    }
                    turn_idx += 1;
                    let sid_key = file_session_id.as_deref().unwrap_or(expected_session_id);
                    let turn_id = format!("claude-ext-{sid_key}-t{turn_idx}");
                    events.push((
                        Some(turn_id.clone()),
                        TaskEvent::TurnStarted {
                            turn_id: turn_id.clone(),
                            content: prompt_blocks,
                        },
                    ));
                    current_turn = Some(ReplayTurn::new(turn_id, ts_ms));
                }
            }
            "assistant" => {
                if is_sidechain(&record) {
                    continue;
                }
                if let Some(m) = record
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|m| !m.is_empty() && !is_synthetic_model(m))
                {
                    model = Some(m.to_string());
                }
                let Some(turn) = current_turn.as_mut() else {
                    continue;
                };
                turn.record_ts(ts_ms);
                let assistant_events = apply_assistant_record(&record, turn);
                for ev in assistant_events {
                    events.push((Some(turn.turn_id.clone()), ev));
                }
            }
            _ => {}
        }
    }

    if let Some(last_turn) = current_turn.take()
        && (last_turn.is_likely_complete() || !last_turn.has_assistant_activity)
    {
        // Only emit `TurnCompleted` when the final turn has finished; leave an actively
        // streaming/tool-calling tail uncompleted so `sync_external` can refresh it cleanly.
        if last_turn.is_likely_complete() {
            events.push(last_turn.finalize_event());
        }
    }

    let resolved_id = file_session_id.or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    });
    if resolved_id.as_deref() != Some(expected_session_id)
        && path.file_stem().and_then(|s| s.to_str()) != Some(expected_session_id)
    {
        return None;
    }

    let title = custom_title
        .or(first_user_title)
        .or(summary_title)
        .map(|s| normalize_title(&s))
        .filter(|s| !s.is_empty());

    Some(ExternalHistory {
        model,
        cwd,
        title,
        events,
    })
}

fn apply_user_tool_results(record: &Value, turn: &mut ReplayTurn) -> Vec<TaskEvent> {
    let Some(blocks) = record.pointer("/message/content").and_then(Value::as_array) else {
        return Vec::new();
    };
    let top_tool_use_result = record
        .get("tool_use_result")
        .or_else(|| record.get("toolUseResult"));
    let is_child_frame = extract_parent_tool_use_id(record).is_some();

    let mut out = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_result") {
            continue;
        }
        let Some(tool_id) = block
            .get("tool_use_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        turn.pending_tools.remove(tool_id);
        let is_error = block
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tool_name = turn
            .tool_names
            .get(tool_id)
            .cloned()
            .unwrap_or_else(|| "tool".to_string());
        let kind = turn
            .tool_kinds
            .get(tool_id)
            .cloned()
            .unwrap_or_else(|| classify_claude_tool_kind(&tool_name));
        let cached_input = turn.tool_inputs.remove(tool_id);

        let output_text = extract_tool_result_text(block.get("content"))
            .or_else(|| extract_tool_result_text(top_tool_use_result));
        let exit_code = top_tool_use_result
            .and_then(|v| {
                v.get("exitCode")
                    .or_else(|| v.get("exit_code"))
                    .and_then(Value::as_i64)
            })
            .and_then(|c| i32::try_from(c).ok());
        let output = output_text.map(|text| build_tool_output(&kind, text, exit_code));

        out.push(TaskEvent::ToolCallUpdated {
            item_id: tool_id.to_string(),
            status: if is_error {
                ToolStatus::Failed
            } else {
                ToolStatus::Completed
            },
            title: None,
            output,
            locations: None,
        });

        if !is_error
            && !is_child_frame
            && let Some(entries) = extract_plan_entries_from_tool(
                &tool_name,
                top_tool_use_result,
                cached_input.as_ref(),
            )
            && turn.last_plan.as_deref() != Some(entries.as_slice())
        {
            turn.last_plan = Some(entries.clone());
            out.push(TaskEvent::PlanUpdated { entries });
        }
    }
    out
}

fn apply_assistant_record(record: &Value, turn: &mut ReplayTurn) -> Vec<TaskEvent> {
    let parent_item_id = extract_parent_tool_use_id(record);
    let is_child = parent_item_id.is_some();

    let Some(message) = record.get("message") else {
        return Vec::new();
    };

    if !is_child {
        turn.has_assistant_activity = true;
        if let Some(stop) = message
            .get("stop_reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            turn.last_stop_reason = Some(stop.to_string());
        }
        if record
            .get("isApiErrorMessage")
            .or_else(|| record.get("is_api_error_message"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            turn.has_error = true;
        }
    }

    let msg_key = message
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| extract_str(record, &["uuid"]))
        .unwrap_or_else(|| format!("anon-{}", turn.msg_seq));

    if !is_child
        && let Some(usage_val) = message.get("usage")
        && let Ok(usage) = serde_json::from_value::<ClaudeUsage>(usage_val.clone())
    {
        turn.usage_by_msg.insert(msg_key.clone(), usage);
    }

    let Some(blocks) = message.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("thinking") if !is_child => {
                if let Some(text) = block
                    .get("thinking")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    let inserted = turn
                        .seen_thinking_by_msg
                        .entry(msg_key.clone())
                        .or_default()
                        .insert(text.to_string());
                    if inserted {
                        let item_id = turn.next_item_id("think");
                        out.push(TaskEvent::ReasoningDelta {
                            item_id: item_id.clone(),
                            text: text.to_string(),
                        });
                        out.push(TaskEvent::ReasoningDone {
                            item_id,
                            duration_ms: None,
                        });
                    }
                }
            }
            Some("text") if !is_child => {
                if let Some(text) = block
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    let inserted = turn
                        .seen_text_by_msg
                        .entry(msg_key.clone())
                        .or_default()
                        .insert(text.to_string());
                    if inserted {
                        let item_id = turn.next_item_id("msg");
                        turn.has_assistant_text = true;
                        out.push(TaskEvent::MessageDelta {
                            item_id: item_id.clone(),
                            text: text.to_string(),
                        });
                        out.push(TaskEvent::MessageDone { item_id });
                    }
                }
            }
            Some("tool_use") => {
                let Some(tool_id) = block
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                if !turn.started_tools.insert(tool_id.to_string()) {
                    continue;
                }
                let tool_name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                let input = block.get("input").cloned();
                let kind = classify_claude_tool_kind(tool_name);
                let title = format_tool_title(tool_name, input.as_ref());
                let locations = extract_tool_locations(input.as_ref());

                turn.pending_tools.insert(tool_id.to_string());
                turn.tool_kinds.insert(tool_id.to_string(), kind.clone());
                turn.tool_names
                    .insert(tool_id.to_string(), tool_name.to_string());
                if let Some(val) = input.as_ref() {
                    turn.tool_inputs.insert(tool_id.to_string(), val.clone());
                }

                out.push(TaskEvent::ToolCallStarted {
                    item_id: tool_id.to_string(),
                    kind,
                    title,
                    input: input.clone(),
                    locations,
                    parent_item_id: parent_item_id.clone(),
                });

                if !is_child
                    && let Some(entries) =
                        extract_plan_entries_from_tool(tool_name, None, input.as_ref())
                    && turn.last_plan.as_deref() != Some(entries.as_slice())
                {
                    turn.last_plan = Some(entries.clone());
                    out.push(TaskEvent::PlanUpdated { entries });
                }
            }
            _ => {}
        }
    }

    out
}

fn extract_user_prompt_blocks(record: &Value) -> Vec<ContentBlock> {
    let Some(content) = record.pointer("/message/content") else {
        return Vec::new();
    };

    if let Some(raw_text) = content.as_str() {
        let cleaned = strip_claude_internal_tags(raw_text);
        if cleaned.is_empty() {
            return Vec::new();
        }
        return vec![ContentBlock::Text { text: cleaned }];
    }

    let Some(arr) = content.as_array() else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for block in arr {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(raw_text) = block.get("text").and_then(Value::as_str) {
                    let cleaned = strip_claude_internal_tags(raw_text);
                    if !cleaned.is_empty() {
                        out.push(ContentBlock::Text { text: cleaned });
                    }
                }
            }
            Some("image") => {
                let source = block.get("source");
                let data_base64 = source
                    .and_then(|s| s.get("data"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(data) = data_base64 {
                    let mime_type = source
                        .and_then(|s| s.get("media_type").or_else(|| s.get("mediaType")))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("image/png")
                        .to_string();
                    out.push(ContentBlock::Image {
                        mime_type,
                        data_base64: data.to_string(),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

/// Strips Claude Code internal system-injected XML wrapper tags (such as
/// `<local-command-caveat>`, `<local-command-stdout>`, `<system-reminder>`) while
/// preserving real human prompt text and slash-command invocations.
fn strip_claude_internal_tags(raw: &str) -> String {
    let mut text = raw.to_string();
    for tag in [
        "local-command-caveat",
        "local-command-stdout",
        "local-command-stderr",
        "system-reminder",
    ] {
        text = remove_xml_tag_blocks(&text, tag);
    }

    // If a slash-command wrapper `<command-name>/review</command-name><command-args>...</command-args>`
    // is the entire payload, turn it into readable command text (ignoring `/clear` or empty commands).
    if text.contains("<command-name>") {
        let cmd_name = extract_xml_tag_inner(&text, "command-name");
        let cmd_args = extract_xml_tag_inner(&text, "command-args");
        let stripped = remove_xml_tag_blocks(
            &remove_xml_tag_blocks(
                &remove_xml_tag_blocks(&text, "command-message"),
                "command-name",
            ),
            "command-args",
        );
        let stripped_trimmed = stripped.trim();
        if !stripped_trimmed.is_empty() {
            return stripped_trimmed.to_string();
        }
        if let Some(name) = cmd_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if matches!(name, "/clear" | "/exit" | "/quit" | "/help" | "/status") {
                return String::new();
            }
            return match cmd_args.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(args) => format!("{name} {args}"),
                None => name.to_string(),
            };
        }
    }

    text.trim().to_string()
}

fn remove_xml_tag_blocks(input: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut current = input.to_string();
    while let Some(start) = current.find(&open) {
        if let Some(rel_end) = current[start + open.len()..].find(&close) {
            let end = start + open.len() + rel_end + close.len();
            current.replace_range(start..end, "");
        } else {
            break;
        }
    }
    current
}

fn extract_xml_tag_inner(input: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = input.find(&open)? + open.len();
    let rel_end = input[start..].find(&close)?;
    Some(input[start..start + rel_end].to_string())
}

fn title_from_content_blocks(blocks: &[ContentBlock]) -> Option<String> {
    for block in blocks {
        if let ContentBlock::Text { text } = block {
            let normalized = normalize_title(text);
            if !normalized.is_empty() {
                return Some(normalized);
            }
        }
    }
    None
}

fn normalize_title(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if first_line.chars().count() <= MAX_TITLE_CHARS {
        return first_line;
    }
    let mut out: String = first_line
        .chars()
        .take(MAX_TITLE_CHARS.saturating_sub(1))
        .collect();
    out.push('…');
    out
}

fn extract_str(record: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        record
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    })
}

fn extract_parent_tool_use_id(record: &Value) -> Option<String> {
    extract_str(record, &["parent_tool_use_id", "parentToolUseId"])
}

fn is_sidechain(record: &Value) -> bool {
    record
        .get("isSidechain")
        .or_else(|| record.get("is_sidechain"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn is_meta_or_compact(record: &Value) -> bool {
    record
        .get("isMeta")
        .or_else(|| record.get("is_meta"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || record
            .get("isCompactSummary")
            .or_else(|| record.get("is_compact_summary"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

fn is_synthetic_model(model: &str) -> bool {
    model.eq_ignore_ascii_case("<synthetic>") || model.eq_ignore_ascii_case("synthetic")
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::{PlanStatus, ToolOutput};
    use serde_json::json;

    fn write_jsonl(path: &Path, lines: &[String]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, format!("{}\n", lines.join("\n"))).unwrap();
    }

    #[test]
    fn scans_multi_project_jsonl_filters_cjk_space_paths_skips_agents_and_never_reads_credentials()
    {
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().join("projects");

        // Project 1: Chinese + space Windows-style path, two-turn session + malformed line
        let proj1_dir = projects.join("D--工作空间-erow-api-服务端");
        let sess1_id = "11111111-2222-4333-8444-555555555551";
        write_jsonl(
            &proj1_dir.join(format!("{sess1_id}.jsonl")),
            &[
                json!({
                    "type": "file-history-snapshot",
                    "sessionId": sess1_id,
                    "timestamp": "2026-12-20T09:00:00Z"
                })
                .to_string(),
                "{this is a broken json line".to_string(),
                json!({
                    "type": "user",
                    "isMeta": true,
                    "sessionId": sess1_id,
                    "cwd": r"D:\工作空间\erow-api 服务端",
                    "timestamp": "2026-12-20T09:00:05Z",
                    "message": { "role": "user", "content": "<local-command-caveat>ignored</local-command-caveat>" }
                })
                .to_string(),
                json!({
                    "type": "user",
                    "sessionId": sess1_id,
                    "cwd": r"D:\工作空间\erow-api 服务端",
                    "timestamp": "2026-12-20T09:01:00Z",
                    "message": { "role": "user", "content": "修复中文路径下的订单导出问题\n补充单测" }
                })
                .to_string(),
                json!({
                    "type": "assistant",
                    "sessionId": sess1_id,
                    "cwd": r"D:\工作空间\erow-api 服务端",
                    "timestamp": "2026-12-20T09:01:12.500Z",
                    "message": {
                        "id": "msg_1",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [
                            { "type": "thinking", "thinking": "先定位路径编码逻辑" },
                            { "type": "text", "text": "我已修复路径处理。" }
                        ],
                        "stop_reason": "end_turn"
                    }
                })
                .to_string(),
            ],
        );

        // Subagent file in same project dir MUST be skipped.
        write_jsonl(
            &proj1_dir.join("agent-deadbeef.jsonl"),
            &[json!({
                "type": "user",
                "sessionId": "agent-deadbeef",
                "cwd": r"D:\工作空间\erow-api 服务端",
                "timestamp": "2026-12-20T09:02:00Z",
                "message": { "role": "user", "content": "subagent internal prompt" }
            })
            .to_string()],
        );

        // Hidden file and credential-like JSON file MUST be skipped.
        fs::write(
            proj1_dir.join(".credentials.jsonl"),
            r#"{"type":"user","sessionId":"secret","cwd":"D:/工作空间/erow-api 服务端","message":{"role":"user","content":"secret token"}}"#,
        )
        .unwrap();
        fs::write(
            root.path().join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"MUST_NEVER_BE_READ"}}"#,
        )
        .unwrap();

        // Project 2: POSIX Chinese + space path with custom-title and newer timestamp
        let proj2_dir = projects.join("-home-dev-项目-braid");
        let sess2_id = "22222222-2222-4333-8444-555555555552";
        write_jsonl(
            &proj2_dir.join(format!("{sess2_id}.jsonl")),
            &[
                json!({
                    "type": "user",
                    "sessionId": sess2_id,
                    "cwd": "/home/dev/项目 空间/Braid",
                    "timestamp": "2026-12-21T10:00:00Z",
                    "message": { "role": "user", "content": "原始提示词" }
                })
                .to_string(),
                json!({
                    "type": "assistant",
                    "sessionId": sess2_id,
                    "cwd": "/home/dev/项目 空间/Braid",
                    "timestamp": "2026-12-21T10:00:30Z",
                    "message": {
                        "id": "msg_2",
                        "role": "assistant",
                        "model": "claude-opus-4-5",
                        "content": [{ "type": "text", "text": "完成。" }],
                        "stop_reason": "end_turn"
                    }
                })
                .to_string(),
                json!({
                    "type": "custom-title",
                    "sessionId": sess2_id,
                    "customTitle": "重构 SSH 远程 Claude 链路"
                })
                .to_string(),
            ],
        );

        // Sidechain-only file MUST be skipped.
        write_jsonl(
            &proj2_dir.join("sidechain-only.jsonl"),
            &[json!({
                "type": "user",
                "isSidechain": true,
                "sessionId": "sidechain-only",
                "cwd": "/home/dev/项目 空间/Braid",
                "timestamp": "2026-12-21T11:00:00Z",
                "message": { "role": "user", "content": "internal sidechain" }
            })
            .to_string()],
        );

        // 1. Unfiltered scan returns both valid sessions sorted newest-first.
        let all = list_source_sessions_in("claude", &projects, None).unwrap();
        assert_eq!(all.len(), 2, "{all:?}");
        assert_eq!(all[0].provider, "claude");
        assert_eq!(all[0].source.as_deref(), Some("claude"));
        assert_eq!(all[0].provider_session_id, sess2_id);
        assert_eq!(all[0].title, "重构 SSH 远程 Claude 链路");
        assert_eq!(all[0].model.as_deref(), Some("claude-opus-4-5"));

        assert_eq!(all[1].provider_session_id, sess1_id);
        assert_eq!(all[1].title, "修复中文路径下的订单导出问题");
        assert_eq!(all[1].cwd.as_deref(), Some(r"D:\工作空间\erow-api 服务端"));
        assert_eq!(all[1].model.as_deref(), Some("claude-sonnet-4-5"));

        // 2. Cross-platform CWD filter matches slash/casing variants on Windows paths.
        let filtered_win = list_source_sessions_in(
            "claude",
            &projects,
            Some(Path::new("d:/工作空间/erow-api 服务端/")),
        )
        .unwrap();
        assert_eq!(filtered_win.len(), 1);
        assert_eq!(filtered_win[0].provider_session_id, sess1_id);

        // 3. POSIX Chinese + space path filter matches Project 2 cleanly.
        let filtered_posix = list_source_sessions_in(
            "claude",
            &projects,
            Some(Path::new("/home/dev/项目 空间/Braid")),
        )
        .unwrap();
        assert_eq!(filtered_posix.len(), 1);
        assert_eq!(filtered_posix[0].provider_session_id, sess2_id);
    }

    #[test]
    fn replays_user_thinking_text_tools_plan_dedupes_chunked_assistant_and_skips_corrupt_lines() {
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().join("projects");
        let sess_id = "33333333-2222-4333-8444-555555555553";
        let file_path = projects.join("proj-a").join(format!("{sess_id}.jsonl"));

        write_jsonl(
            &file_path,
            &[
                json!({
                    "type": "user",
                    "sessionId": sess_id,
                    "cwd": "/workspace/测试 项目",
                    "timestamp": "2026-12-22T08:00:00Z",
                    "message": { "role": "user", "content": "读取配置并更新计划" }
                })
                .to_string(),
                "<<<corrupted line>>>".to_string(),
                // Split assistant chunks sharing `msg_a1`: thinking first, then text + tool_use
                json!({
                    "type": "assistant",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:00:02Z",
                    "message": {
                        "id": "msg_a1",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [{ "type": "thinking", "thinking": "检查文件并规划步骤" }],
                        "usage": { "input_tokens": 100, "cache_read_input_tokens": 200, "output_tokens": 10 }
                    }
                })
                .to_string(),
                json!({
                    "type": "assistant",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:00:04Z",
                    "message": {
                        "id": "msg_a1",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [
                            { "type": "thinking", "thinking": "检查文件并规划步骤" },
                            { "type": "tool_use", "id": "toolu_read_1", "name": "Read", "input": { "file_path": "src/lib.rs" } },
                            { "type": "tool_use", "id": "toolu_todo_1", "name": "TodoWrite", "input": {
                                "todos": [
                                    { "content": "读取源码", "status": "completed" },
                                    { "content": "补充测试", "status": "in_progress" }
                                ]
                            } }
                        ],
                        "stop_reason": "tool_use",
                        "usage": { "input_tokens": 100, "cache_read_input_tokens": 200, "output_tokens": 35 }
                    }
                })
                .to_string(),
                // User tool_result carrier (must stay inside Turn 1, NOT start a new turn!)
                json!({
                    "type": "user",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:00:05Z",
                    "message": {
                        "role": "user",
                        "content": [
                            { "type": "tool_result", "tool_use_id": "toolu_read_1", "content": "pub fn ok() {}", "is_error": false },
                            { "type": "tool_result", "tool_use_id": "toolu_todo_1", "content": "ok", "is_error": false }
                        ]
                    }
                })
                .to_string(),
                json!({
                    "type": "assistant",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:00:08Z",
                    "message": {
                        "id": "msg_a2",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [{ "type": "text", "text": "已完成读取与计划更新。" }],
                        "stop_reason": "end_turn",
                        "usage": { "input_tokens": 150, "cache_read_input_tokens": 400, "output_tokens": 20 }
                    }
                })
                .to_string(),
                // Turn 2
                json!({
                    "type": "user",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:01:00Z",
                    "message": { "role": "user", "content": "再跑一下测试" }
                })
                .to_string(),
                json!({
                    "type": "assistant",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:01:05Z",
                    "message": {
                        "id": "msg_b1",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [
                            { "type": "tool_use", "id": "toolu_bash_2", "name": "Bash", "input": { "command": "cargo test" } }
                        ],
                        "stop_reason": "tool_use"
                    }
                })
                .to_string(),
                json!({
                    "type": "user",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:01:07Z",
                    "toolUseResult": { "exitCode": 0 },
                    "message": {
                        "role": "user",
                        "content": [{ "type": "tool_result", "tool_use_id": "toolu_bash_2", "content": "test result: ok.", "is_error": false }]
                    }
                })
                .to_string(),
                json!({
                    "type": "assistant",
                    "sessionId": sess_id,
                    "timestamp": "2026-12-22T08:01:10Z",
                    "message": {
                        "id": "msg_b2",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [{ "type": "text", "text": "全部测试已通过。" }],
                        "stop_reason": "end_turn"
                    }
                })
                .to_string(),
            ],
        );

        let history = load_external_history_in(&projects, sess_id).unwrap();
        assert_eq!(history.cwd.as_deref(), Some("/workspace/测试 项目"));
        assert_eq!(history.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(history.title.as_deref(), Some("读取配置并更新计划"));

        // Exactly 2 TurnStarted and 2 TurnCompleted events.
        let turn_starts: Vec<_> = history
            .events
            .iter()
            .filter(|(_, e)| matches!(e, TaskEvent::TurnStarted { .. }))
            .collect();
        let turn_dones: Vec<_> = history
            .events
            .iter()
            .filter(|(_, e)| matches!(e, TaskEvent::TurnCompleted { .. }))
            .collect();
        assert_eq!(turn_starts.len(), 2);
        assert_eq!(turn_dones.len(), 2);

        // Deduplicated thinking emitted exactly once for `msg_a1`.
        let thinking_count = history
            .events
            .iter()
            .filter(|(_, e)| matches!(e, TaskEvent::ReasoningDelta { .. }))
            .count();
        assert_eq!(thinking_count, 1);

        // Read tool + TodoWrite plan + Bash terminal output all replayed accurately.
        assert!(history.events.iter().any(|(_, e)| matches!(
            e,
            TaskEvent::ToolCallStarted {
                item_id,
                kind: ToolKind::Read,
                ..
            } if item_id == "toolu_read_1"
        )));
        assert!(history.events.iter().any(|(_, e)| matches!(
            e,
            TaskEvent::PlanUpdated { entries }
            if entries.len() == 2 && entries[0].status == PlanStatus::Completed
        )));
        assert!(history.events.iter().any(|(_, e)| matches!(
            e,
            TaskEvent::ToolCallUpdated {
                item_id,
                status: ToolStatus::Completed,
                output: Some(ToolOutput::Terminal { output, exit_code: Some(0) }),
                ..
            } if item_id == "toolu_bash_2" && output == "test result: ok."
        )));

        // Turn 1 usage sums `msg_a1` (latest chunk) + `msg_a2` without double-counting `msg_a1`.
        assert!(history.events.iter().any(|(_, e)| matches!(
            e,
            TaskEvent::TurnCompleted {
                duration_ms: 8000,
                usage: Some(TokenUsage {
                    input: 850,
                    output: 55,
                    cached: Some(600),
                    reasoning: None,
                }),
                ..
            }
        )));
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_jsonl_files_to_prevent_credential_reads() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let secret = root.path().join(".credentials.json");
        fs::write(
            &secret,
            r#"{"type":"user","sessionId":"leak","cwd":"/tmp","message":{"role":"user","content":"secret"}}"#,
        )
        .unwrap();

        let proj_dir = root.path().join("projects").join("proj-sym");
        fs::create_dir_all(&proj_dir).unwrap();
        symlink(&secret, proj_dir.join("leak.jsonl")).unwrap();

        let sessions =
            list_source_sessions_in("claude", &root.path().join("projects"), None).unwrap();
        assert!(sessions.is_empty(), "symlinked files must never be read");
    }
}
