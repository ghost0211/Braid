//! Parsing for `opencode models` output, `configOptions` enrichment, and effort mapping.
//!
//! `opencode models` prints one `provider/model` identifier per line (for example
//! `opencode/deepseek-v4.1-flash-free`) without creating any ACP session.
//! When a live `opencode acp` session starts, `session/new` returns richer
//! `configOptions` entries (`id = "model"`, `id = "effort"`, `id = "mode"`) which
//! can be merged into the cached model catalog to supply vendor display names,
//! the active default model, and exact supported effort levels.

use std::collections::{HashMap, HashSet};

use braid_acp::types::SessionConfigOption;
use braid_protocol::{Effort, ModeInfo, ModelInfo, NoticeLevel, TaskEvent};
use serde_json::Value;

/// Default reasoning effort tiers advertised by OpenCode `session/new` (`low`, `high`, `max`).
pub const DEFAULT_OPENCODE_EFFORTS: &[Effort] = &[Effort::Low, Effort::High, Effort::Max];

/// Maps a Braid [`Effort`] (or `None` for default) into the `effort` config option value
/// accepted by `opencode acp`.
///
/// OpenCode v2.4.5 advertises `[low, high, max, default]` under `configId = "effort"`.
/// When `available_values` is supplied from live `configOptions`, exact matches are preferred
/// and unsupported tiers degrade cleanly to the closest supported value (or `"default"`).
pub fn effort_to_opencode_value(
    effort: Option<&Effort>,
    available_values: Option<&[String]>,
) -> &'static str {
    let vals = available_values.filter(|v| !v.is_empty());
    let pick_first = |candidates: &[&'static str], fallback: &'static str| -> &'static str {
        match vals {
            Some(available) => candidates
                .iter()
                .copied()
                .find(|cand| available.iter().any(|v| v.eq_ignore_ascii_case(cand)))
                .unwrap_or(fallback),
            None => fallback,
        }
    };

    match effort {
        None => "default",
        Some(Effort::Low) => {
            pick_first(&["low", "medium", "high", "xhigh", "max", "default"], "low")
        }
        Some(Effort::Medium) => pick_first(
            &["medium", "high", "low", "xhigh", "max", "default"],
            "high",
        ),
        Some(Effort::High) => pick_first(
            &["high", "medium", "xhigh", "max", "low", "default"],
            "high",
        ),
        Some(Effort::XHigh) => {
            pick_first(&["xhigh", "max", "high", "medium", "low", "default"], "max")
        }
        Some(Effort::Max) => {
            pick_first(&["max", "xhigh", "high", "medium", "low", "default"], "max")
        }
    }
}

/// Finds the mode / custom-agent option in ACP `configOptions`.
///
/// Matches `category == "mode"` or `id == "mode"` first, falling back to
/// `id == "agent"` or `category == "agent"`.
pub fn find_mode_config_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options
        .iter()
        .find(|opt| {
            opt.effective_category().eq_ignore_ascii_case("mode")
                || opt.id.eq_ignore_ascii_case("mode")
        })
        .or_else(|| {
            options.iter().find(|opt| {
                opt.id.eq_ignore_ascii_case("agent")
                    || opt.effective_category().eq_ignore_ascii_case("agent")
            })
        })
}

/// Finds the reasoning effort / variant option in ACP `configOptions`.
///
/// Matches `category == "thought_level"` first, falling back to `id` / `category`
/// matching `"effort"`, `"variant"`, or `"reasoning_effort"`.
pub fn find_effort_config_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options
        .iter()
        .find(|opt| {
            opt.effective_category()
                .eq_ignore_ascii_case("thought_level")
        })
        .or_else(|| {
            options.iter().find(|opt| {
                opt.id.eq_ignore_ascii_case("effort")
                    || opt.id.eq_ignore_ascii_case("variant")
                    || opt.id.eq_ignore_ascii_case("reasoning_effort")
                    || opt.category.as_deref().is_some_and(|c| {
                        c.eq_ignore_ascii_case("variant") || c.eq_ignore_ascii_case("effort")
                    })
            })
        })
}

/// Extracts Braid [`Effort`] values from a single `thought_level` / `variant` config option.
pub fn efforts_from_config_option(opt: &SessionConfigOption) -> Vec<Effort> {
    let mut parsed: Vec<Effort> = Vec::new();
    for choice in opt.flat_options() {
        if let Some(effort) = parse_opencode_effort(&choice.value)
            && !parsed.contains(&effort)
        {
            parsed.push(effort);
        }
    }
    parsed
}

/// Extracts all [`ModeInfo`] entries (including project-custom agents) from ACP `configOptions`
/// without pruning or restricting mode identifiers.
pub fn modes_from_config_options(config_options: &[SessionConfigOption]) -> Option<Vec<ModeInfo>> {
    let mode_opt = find_mode_config_option(config_options)?;
    let choices = mode_opt.flat_options();
    if choices.is_empty() {
        return None;
    }

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(choices.len());
    for choice in choices {
        let id = choice.value.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        let display_name = if choice.name.trim().is_empty() {
            id.to_string()
        } else {
            choice.name.trim().to_string()
        };
        let description = choice
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        out.push(ModeInfo {
            id: id.to_string(),
            display_name,
            description,
        });
    }

    (!out.is_empty()).then_some(out)
}

/// Parses an OpenCode `effort` (`thought_level`) option value into a Braid [`Effort`].
///
/// `"default"` intentionally maps to `None` because Braid represents the provider default
/// as `effort = None`.
pub fn parse_opencode_effort(value: &str) -> Option<Effort> {
    match value.trim().to_ascii_lowercase().as_str() {
        "low" => Some(Effort::Low),
        "medium" => Some(Effort::Medium),
        "high" => Some(Effort::High),
        "xhigh" => Some(Effort::XHigh),
        "max" => Some(Effort::Max),
        _ => None,
    }
}

/// Strips ANSI CSI escape sequences (such as `\x1b[32m`) from CLI stdout/stderr lines.
pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// Generates a clean human-readable display name from a `provider/model` identifier.
///
/// Examples:
/// - `opencode/deepseek-v4.1-flash-free` -> `OpenCode / DeepSeek V4.1 Flash Free`
/// - `openai/gpt-5.3-codex` -> `OpenAI / GPT 5.3 Codex`
/// - `anthropic/claude-sonnet-4-5` -> `Anthropic / Claude Sonnet 4.5`
pub fn format_model_display_name(model_id: &str) -> String {
    let trimmed = model_id.trim();
    let Some((provider, model)) = trimmed.split_once('/') else {
        return trimmed.to_string();
    };
    let provider_label = format_provider_segment(provider);
    let model_label = format_model_segment(model);
    format!("{provider_label} / {model_label}")
}

fn format_provider_segment(segment: &str) -> String {
    match segment.to_ascii_lowercase().as_str() {
        "opencode" => "OpenCode".to_string(),
        "openai" => "OpenAI".to_string(),
        "anthropic" => "Anthropic".to_string(),
        "google" => "Google".to_string(),
        "deepseek" => "DeepSeek".to_string(),
        "xai" => "xAI".to_string(),
        "openrouter" => "OpenRouter".to_string(),
        "github-copilot" => "GitHub Copilot".to_string(),
        "amazon-bedrock" => "Amazon Bedrock".to_string(),
        "vertex" | "google-vertex" => "Google Vertex".to_string(),
        "azure" => "Azure".to_string(),
        "groq" => "Groq".to_string(),
        "mistral" => "Mistral".to_string(),
        "ollama" => "Ollama".to_string(),
        "lmstudio" => "LM Studio".to_string(),
        "minimax" => "MiniMax".to_string(),
        "moonshot" => "Moonshot".to_string(),
        "qwen" => "Qwen".to_string(),
        "zai" => "ZAI".to_string(),
        _ => segment
            .split(['-', '_'])
            .filter(|part| !part.is_empty())
            .map(title_case_token)
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn format_model_segment(segment: &str) -> String {
    let parts: Vec<&str> = segment
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        return segment.to_string();
    }

    let mut tokens: Vec<String> = Vec::with_capacity(parts.len());
    let mut i = 0;
    while i < parts.len() {
        let cur = parts[i];
        // Combine adjacent numeric minor version pairs like `claude-sonnet-4-5` -> `4.5`
        // when both tokens are short pure digits (1-2 chars) and preceded by a non-numeric word.
        if i + 1 < parts.len()
            && !tokens.is_empty()
            && is_short_digits(cur)
            && is_short_digits(parts[i + 1])
            && (i + 2 == parts.len() || !is_short_digits(parts[i + 2]))
        {
            tokens.push(format!("{cur}.{}", parts[i + 1]));
            i += 2;
            continue;
        }
        tokens.push(format_model_token(cur));
        i += 1;
    }
    tokens.join(" ")
}

fn is_short_digits(s: &str) -> bool {
    !s.is_empty() && s.len() <= 2 && s.bytes().all(|b| b.is_ascii_digit())
}

fn format_model_token(token: &str) -> String {
    let lower = token.to_ascii_lowercase();
    match lower.as_str() {
        "gpt" => return "GPT".to_string(),
        "deepseek" => return "DeepSeek".to_string(),
        "opencode" => return "OpenCode".to_string(),
        "vl" => return "VL".to_string(),
        "llm" => return "LLM".to_string(),
        "ai" => return "AI".to_string(),
        "r1" => return "R1".to_string(),
        "o1" => return "O1".to_string(),
        "o3" => return "O3".to_string(),
        "o4" => return "O4".to_string(),
        "subq" => return "SubQ".to_string(),
        "mimo" => return "MiMo".to_string(),
        _ => {}
    }

    // Version tokens like `v4.1` or `v2` -> `V4.1` / `V2`.
    if let Some(rest) = lower.strip_prefix('v')
        && rest.chars().next().is_some_and(|c| c.is_ascii_digit())
    {
        return format!("V{rest}");
    }

    // Parameter size tokens like `40b` or `70b` -> `40B` / `70B`.
    if let Some(num) = lower.strip_suffix('b')
        && !num.is_empty()
        && num.chars().all(|c| c.is_ascii_digit() || c == '.')
    {
        return format!("{num}B");
    }

    title_case_token(token)
}

fn title_case_token(token: &str) -> String {
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(token.len());
    out.extend(first.to_uppercase());
    out.push_str(chars.as_str());
    out
}

fn is_valid_model_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'@' | b'+')
        })
        && segment.bytes().any(|b| b.is_ascii_alphanumeric())
}

fn is_valid_provider_model_id(line: &str) -> bool {
    if line.is_empty()
        || line.chars().any(char::is_whitespace)
        || line.starts_with("http://")
        || line.starts_with("https://")
        || line.starts_with('/')
        || line.starts_with('.')
    {
        return false;
    }
    let Some((provider, model)) = line.split_once('/') else {
        return false;
    };
    if provider.is_empty() || model.is_empty() || !is_valid_model_segment(provider) {
        return false;
    }
    // Model part may occasionally contain sub-slashes (e.g. OpenRouter `openrouter/meta-llama/llama-3`).
    model.split('/').all(is_valid_model_segment)
}

/// Parses `opencode models` stdout (one `provider/model` per line) into [`ModelInfo`] entries.
///
/// - Strips ANSI escape sequences, ignores blank lines and non-model log noise.
/// - Deduplicates model IDs while preserving original order.
/// - Attaches OpenCode's default effort tiers (`[Low, High, Max]`).
/// - Marks the first parsed model as `is_default: true` until live ACP `configOptions`
///   supplies the exact active default model.
pub fn parse_models_output(stdout: &str) -> Vec<ModelInfo> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();

    for raw_line in stdout.lines() {
        let cleaned = strip_ansi_codes(raw_line);
        let line = cleaned.trim();
        if !is_valid_provider_model_id(line) {
            continue;
        }
        if !seen.insert(line.to_string()) {
            continue;
        }
        let is_default = models.is_empty();
        models.push(ModelInfo {
            id: line.to_string(),
            display_name: format_model_display_name(line),
            efforts: DEFAULT_OPENCODE_EFFORTS.to_vec(),
            is_default,
        });
    }

    models
}

/// Extracts [`ModelInfo`] entries from live `opencode acp` `configOptions`.
pub fn models_from_config_options(
    config_options: &[SessionConfigOption],
) -> Option<Vec<ModelInfo>> {
    let model_opt = config_options
        .iter()
        .find(|opt| opt.effective_category() == "model")?;
    let choices = model_opt.flat_options();
    if choices.is_empty() {
        return None;
    }

    let current = model_opt.current_value_str();
    let efforts = find_effort_config_option(config_options)
        .map(efforts_from_config_option)
        .unwrap_or_else(|| DEFAULT_OPENCODE_EFFORTS.to_vec());

    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(choices.len());
    for choice in choices {
        let id = choice.value.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        let display_name = if choice.name.trim().is_empty() {
            format_model_display_name(id)
        } else {
            choice.name.trim().to_string()
        };
        out.push(ModelInfo {
            id: id.to_string(),
            display_name,
            efforts: efforts.clone(),
            is_default: current == Some(id),
        });
    }

    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    }

    (!out.is_empty()).then_some(out)
}

/// Synchronizes cached [`ModelInfo`] entries with live ACP `configOptions`, preserving
/// previously observed per-model effort lists for untouched models while updating the
/// active model's exact supported `efforts` (including `[]` when a model drops effort support).
pub fn sync_models_with_config_options(
    existing: Option<&[ModelInfo]>,
    config_options: &[SessionConfigOption],
    active_model_hint: Option<&str>,
) -> Option<Vec<ModelInfo>> {
    let effort_opt = find_effort_config_option(config_options);
    let observed_efforts = effort_opt.map(efforts_from_config_option);

    if let Some(mut acp_models) = models_from_config_options(config_options) {
        let active_id = active_model_hint
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                config_options
                    .iter()
                    .find(|opt| opt.effective_category() == "model")
                    .and_then(|opt| opt.current_value_str().map(ToString::to_string))
            });

        // When `set_model` returned a `configOptions` snapshot with no effort option at all,
        // treat the newly selected model as having no reasoning effort tiers.
        let active_efforts = match (&observed_efforts, active_model_hint) {
            (Some(effs), _) => Some(effs.clone()),
            (None, Some(_)) => Some(Vec::new()),
            (None, None) => None,
        };

        let Some(existing) = existing else {
            if let (Some(target), Some(effs)) = (active_id.as_deref(), active_efforts.as_ref()) {
                for model in &mut acp_models {
                    if model.id == target {
                        model.efforts = effs.clone();
                        model.is_default = true;
                    } else {
                        model.is_default = false;
                    }
                }
            }
            return Some(acp_models);
        };

        let existing_by_id: HashMap<&str, &ModelInfo> =
            existing.iter().map(|m| (m.id.as_str(), m)).collect();
        let mut merged = Vec::with_capacity(acp_models.len().max(existing.len()));
        let mut seen = HashSet::new();

        for mut model in acp_models {
            if !seen.insert(model.id.clone()) {
                continue;
            }
            let is_active = active_id.as_deref() == Some(model.id.as_str());
            if is_active {
                if let Some(effs) = active_efforts.as_ref() {
                    model.efforts = effs.clone();
                }
                model.is_default = true;
            } else {
                if let Some(prev) = existing_by_id.get(model.id.as_str()) {
                    model.efforts = prev.efforts.clone();
                }
                if active_id.is_some() {
                    model.is_default = false;
                }
            }
            merged.push(model);
        }
        for old in existing {
            if seen.insert(old.id.clone()) {
                let mut copy = old.clone();
                let is_active = active_id.as_deref() == Some(copy.id.as_str());
                if is_active && let Some(effs) = active_efforts.as_ref() {
                    copy.efforts = effs.clone();
                }
                copy.is_default = is_active;
                merged.push(copy);
            }
        }
        if !merged.is_empty() && !merged.iter().any(|m| m.is_default) {
            merged[0].is_default = true;
        }
        return Some(merged);
    }

    // `configOptions` omitted the `model` option (e.g., partial update after `set_model`),
    // so update the active model's efforts in-place on the existing catalog.
    let target = active_model_hint.map(str::trim).filter(|s| !s.is_empty())?;
    let existing = existing?;
    let next_efforts = observed_efforts.unwrap_or_default();
    let mut updated = existing.to_vec();
    let mut matched = false;
    for model in &mut updated {
        if model.id == target {
            model.efforts = next_efforts.clone();
            model.is_default = true;
            matched = true;
        } else {
            model.is_default = false;
        }
    }
    matched.then_some(updated)
}

/// Merges richer live ACP `configOptions` metadata into an existing cached model list.
///
/// Preserves full vendor display names, active `is_default`, and live `efforts` from
/// `configOptions`, while retaining any extra CLI-discovered models not present in the
/// snapshot.
pub fn merge_models_with_config_options(
    existing: Option<&[ModelInfo]>,
    config_options: &[SessionConfigOption],
) -> Option<Vec<ModelInfo>> {
    sync_models_with_config_options(existing, config_options, None)
}

/// Maps OpenCode ACP context compaction updates in `session/update` payloads into
/// user-facing [`TaskEvent::Notice`] events.
pub fn map_compaction_update(update: &Value) -> Vec<TaskEvent> {
    let kind = update
        .get("sessionUpdate")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let meta_compaction = update.pointer("/_meta/compaction");
    let phase = resolve_compaction_phase(&kind, update, meta_compaction);
    let Some(phase) = phase else {
        return Vec::new();
    };

    let payload = meta_compaction.filter(|v| v.is_object()).unwrap_or(update);
    match phase {
        CompactionPhase::Start => {
            let reason_raw = first_str(payload, &["reason", "trigger", "cause"])
                .or_else(|| first_str(update, &["reason", "trigger", "cause"]));
            let base = match reason_raw.map(str::to_ascii_lowercase).as_deref() {
                Some("overflow") => "上下文超限，正在自动压缩…".to_string(),
                Some("threshold") => "上下文达到阈值，正在自动压缩…".to_string(),
                Some("manual") => "正在手动压缩会话上下文…".to_string(),
                Some("auto") => "正在自动压缩会话上下文…".to_string(),
                Some(_) => format!(
                    "正在压缩会话上下文（原因：{}）…",
                    reason_raw.unwrap_or_default()
                ),
                None => "正在压缩会话上下文…".to_string(),
            };
            let tokens_hint = first_u64(payload, &["tokensBefore", "tokens_before", "tokens"])
                .or_else(|| first_u64(update, &["tokensBefore", "tokens_before", "tokens"]))
                .filter(|&n| n > 0)
                .map(|n| format!("（当前约 {n} tokens）"))
                .unwrap_or_default();
            vec![TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: format!("OpenCode {base}{tokens_hint}"),
            }]
        }
        CompactionPhase::Aborted => vec![TaskEvent::Notice {
            level: NoticeLevel::Info,
            message: "OpenCode 上下文压缩已取消。".to_string(),
        }],
        CompactionPhase::Failed => {
            let err = first_str(
                payload,
                &["errorMessage", "error_message", "error", "message"],
            )
            .or_else(|| {
                first_str(
                    update,
                    &["errorMessage", "error_message", "error", "message"],
                )
            })
            .unwrap_or("未知错误");
            vec![TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message: format!("OpenCode 上下文压缩失败：{err}"),
            }]
        }
        CompactionPhase::Completed => {
            let result_obj = payload.get("result").or_else(|| update.get("result"));
            let tokens_before = result_obj
                .and_then(|r| first_u64(r, &["tokensBefore", "tokens_before", "beforeTokens"]))
                .or_else(|| first_u64(payload, &["tokensBefore", "tokens_before", "beforeTokens"]))
                .or_else(|| first_u64(update, &["tokensBefore", "tokens_before", "beforeTokens"]));
            let tokens_after = result_obj
                .and_then(|r| first_u64(r, &["tokensAfter", "tokens_after", "afterTokens"]))
                .or_else(|| first_u64(payload, &["tokensAfter", "tokens_after", "afterTokens"]))
                .or_else(|| first_u64(update, &["tokensAfter", "tokens_after", "afterTokens"]));
            let summary = result_obj
                .and_then(|r| first_str(r, &["summary", "message"]))
                .or_else(|| first_str(payload, &["summary", "message"]))
                .or_else(|| first_str(update, &["summary", "message"]))
                .map(|s| truncate_chars(s, 120));

            let token_detail = match (tokens_before, tokens_after) {
                (Some(before), Some(after)) => {
                    format!("（压缩前 {before} → 压缩后 {after} tokens）")
                }
                (Some(before), None) => format!("（压缩前 {before} tokens）"),
                (None, Some(after)) => format!("（压缩后 {after} tokens）"),
                (None, None) => String::new(),
            };
            let message = match summary {
                Some(excerpt) => format!("OpenCode 上下文压缩完成{token_detail}：{excerpt}"),
                None => format!("OpenCode 上下文压缩完成{token_detail}。"),
            };
            vec![TaskEvent::Notice {
                level: NoticeLevel::Info,
                message,
            }]
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompactionPhase {
    Start,
    Completed,
    Aborted,
    Failed,
}

fn resolve_compaction_phase(
    kind: &str,
    update: &Value,
    meta_compaction: Option<&Value>,
) -> Option<CompactionPhase> {
    match kind {
        "compaction_start"
        | "auto_compaction_start"
        | "context_compaction_start"
        | "session_compaction_start"
        | "compacting" => Some(CompactionPhase::Start),
        "compaction_end"
        | "auto_compaction_end"
        | "context_compaction_end"
        | "session_compaction_end"
        | "compacted"
        | "session_compacted" => Some(classify_compaction_terminal(update)),
        "compaction" | "compaction_update" | "context_compaction" | "session_compaction" => {
            classify_compaction_status(update).or_else(|| {
                if update.get("aborted").and_then(Value::as_bool) == Some(true)
                    || update.get("cancelled").and_then(Value::as_bool) == Some(true)
                {
                    Some(CompactionPhase::Aborted)
                } else if first_str(update, &["errorMessage", "error_message", "error"]).is_some() {
                    Some(CompactionPhase::Failed)
                } else {
                    Some(CompactionPhase::Start)
                }
            })
        }
        "session_status" | "status_update" | "session_info_update" => {
            if let Some(meta_obj) = meta_compaction.filter(|v| v.is_object()) {
                return classify_compaction_status(meta_obj);
            }
            if update.get("compacting").and_then(Value::as_bool) == Some(true)
                || update.pointer("/_meta/compacting").and_then(Value::as_bool) == Some(true)
            {
                return Some(CompactionPhase::Start);
            }
            if update.get("compacted").and_then(Value::as_bool) == Some(true)
                || update.pointer("/_meta/compacted").and_then(Value::as_bool) == Some(true)
            {
                return Some(classify_compaction_terminal(update));
            }
            let status_text = update
                .get("status")
                .and_then(|v| v.as_str().or_else(|| v.get("type").and_then(Value::as_str)))
                .or_else(|| update.get("state").and_then(Value::as_str))
                .map(|s| s.trim().to_ascii_lowercase());
            match status_text.as_deref() {
                Some("compacting") => Some(CompactionPhase::Start),
                Some("compacted") => Some(classify_compaction_terminal(update)),
                _ => None,
            }
        }
        _ => None,
    }
}

fn classify_compaction_terminal(val: &Value) -> CompactionPhase {
    if val.get("aborted").and_then(Value::as_bool) == Some(true)
        || val.get("cancelled").and_then(Value::as_bool) == Some(true)
    {
        return CompactionPhase::Aborted;
    }
    if first_str(val, &["errorMessage", "error_message", "error"]).is_some() {
        return CompactionPhase::Failed;
    }
    CompactionPhase::Completed
}

fn classify_compaction_status(val: &Value) -> Option<CompactionPhase> {
    let raw = val
        .get("status")
        .and_then(|v| v.as_str().or_else(|| v.get("type").and_then(Value::as_str)))
        .or_else(|| val.get("phase").and_then(Value::as_str))
        .or_else(|| val.get("state").and_then(Value::as_str))
        .or_else(|| val.get("event").and_then(Value::as_str))
        .map(|s| s.trim().to_ascii_lowercase())?;
    match raw.as_str() {
        "start" | "started" | "running" | "in_progress" | "in-progress" | "compacting" => {
            Some(CompactionPhase::Start)
        }
        "end" | "ended" | "done" | "complete" | "completed" | "finished" | "compacted" => {
            Some(classify_compaction_terminal(val))
        }
        "aborted" | "cancelled" | "canceled" => Some(CompactionPhase::Aborted),
        "failed" | "error" => Some(CompactionPhase::Failed),
        _ => None,
    }
}

fn first_str<'a>(val: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| val.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn first_u64(val: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|k| val.get(*k).and_then(Value::as_u64))
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let single_line = s.replace(['\r', '\n'], " ");
    let mut out = String::new();
    for (idx, ch) in single_line.chars().enumerate() {
        if idx >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SAMPLE_OPENCODE_2_4_5_MODELS: &str = "\
opencode/big-pickle
opencode/deepseek-v4.1-flash-free
opencode/flint-40b-free
opencode/hy4-flash-free
opencode/iceman-free
opencode/mimo-v2.6-flash-free
opencode/nemotron-3.5-lightning-free
opencode/nemotron-3.5-super-vl-free
opencode/seaglass-alpha-free
opencode/subq-savant-1.4-free
opencode/tidepool-alpha-free
opencode/tinsel-alpha-free
";

    #[test]
    fn parses_real_opencode_models_output_and_generates_clean_display_names() {
        let models = parse_models_output(SAMPLE_OPENCODE_2_4_5_MODELS);
        assert_eq!(models.len(), 12);
        assert!(models[0].is_default);
        assert!(models.iter().skip(1).all(|m| !m.is_default));

        assert_eq!(models[0].id, "opencode/big-pickle");
        assert_eq!(models[0].display_name, "OpenCode / Big Pickle");
        assert_eq!(
            models[0].efforts,
            vec![Effort::Low, Effort::High, Effort::Max]
        );

        assert_eq!(models[1].id, "opencode/deepseek-v4.1-flash-free");
        assert_eq!(
            models[1].display_name,
            "OpenCode / DeepSeek V4.1 Flash Free"
        );
        assert_eq!(models[2].display_name, "OpenCode / Flint 40B Free");
        assert_eq!(
            models[7].display_name,
            "OpenCode / Nemotron 3.5 Super VL Free"
        );
        assert_eq!(
            format_model_display_name("anthropic/claude-sonnet-4-5"),
            "Anthropic / Claude Sonnet 4.5"
        );
        assert_eq!(
            format_model_display_name("openai/gpt-5.3-codex"),
            "OpenAI / GPT 5.3 Codex"
        );
    }

    #[test]
    fn filters_blank_lines_ansi_codes_duplicates_and_log_noise() {
        let noisy = "\
\x1b[90mINFO loading providers...\x1b[0m

Fetching models from https://opencode.ai/api
  \x1b[32mopencode/deepseek-v4.1-flash-free\x1b[0m
opencode/deepseek-v4.1-flash-free
/not/a/model/path
./relative/path
openrouter/meta-llama/llama-3.3-70b
warning: deprecated flag
";
        let models = parse_models_output(noisy);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "opencode/deepseek-v4.1-flash-free");
        assert_eq!(models[1].id, "openrouter/meta-llama/llama-3.3-70b");
    }

    #[test]
    fn maps_efforts_to_opencode_values_with_fallbacks() {
        assert_eq!(effort_to_opencode_value(None, None), "default");
        assert_eq!(effort_to_opencode_value(Some(&Effort::Low), None), "low");
        assert_eq!(
            effort_to_opencode_value(Some(&Effort::Medium), None),
            "high"
        );
        assert_eq!(effort_to_opencode_value(Some(&Effort::High), None), "high");
        assert_eq!(effort_to_opencode_value(Some(&Effort::XHigh), None), "max");
        assert_eq!(effort_to_opencode_value(Some(&Effort::Max), None), "max");

        let extended = vec![
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
            "max".to_string(),
        ];
        assert_eq!(
            effort_to_opencode_value(Some(&Effort::Medium), Some(&extended)),
            "medium"
        );
        assert_eq!(
            effort_to_opencode_value(Some(&Effort::XHigh), Some(&extended)),
            "xhigh"
        );
    }

    #[test]
    fn merges_live_config_options_into_model_cache() {
        let cli_models = parse_models_output(
            "opencode/big-pickle\nopencode/deepseek-v4.1-flash-free\nopencode/extra-cli-only\n",
        );
        let config_options: Vec<SessionConfigOption> = serde_json::from_value(json!([
            {
                "id": "model",
                "category": "model",
                "currentValue": "opencode/deepseek-v4.1-flash-free",
                "options": [
                    { "value": "opencode/big-pickle", "name": "OpenCode API / Big Pickle" },
                    { "value": "opencode/deepseek-v4.1-flash-free", "name": "OpenCode API / DeepSeek V4.1 Flash Free" }
                ]
            },
            {
                "id": "effort",
                "category": "thought_level",
                "currentValue": "default",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "high", "name": "High" },
                    { "value": "max", "name": "Max" },
                    { "value": "default", "name": "Default" }
                ]
            }
        ]))
        .unwrap();

        let merged = merge_models_with_config_options(Some(&cli_models), &config_options).unwrap();
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].display_name, "OpenCode API / Big Pickle");
        assert!(!merged[0].is_default);
        assert_eq!(merged[1].id, "opencode/deepseek-v4.1-flash-free");
        assert_eq!(
            merged[1].display_name,
            "OpenCode API / DeepSeek V4.1 Flash Free"
        );
        assert!(merged[1].is_default);
        assert_eq!(
            merged[1].efforts,
            vec![Effort::Low, Effort::High, Effort::Max]
        );
        assert_eq!(merged[2].id, "opencode/extra-cli-only");
        assert!(!merged[2].is_default);
    }

    #[test]
    fn replays_sanitized_opencode_raw_fixture() {
        let raw = include_str!("../../../fixtures/raw/opencode-sample.jsonl");
        let mut mapper = braid_acp::AcpMapper::new(".");
        let mut saw_models = Vec::new();
        let mut saw_commands = false;
        let mut saw_thought = false;
        let mut saw_message = false;

        for line in raw.lines().filter(|l| !l.trim().is_empty()) {
            let val: serde_json::Value = serde_json::from_str(line).unwrap();
            if val.get("id") == Some(&json!(2)) {
                let setup: braid_acp::types::SessionSetupResult =
                    serde_json::from_value(val["result"].clone()).unwrap();
                saw_models = models_from_config_options(&setup.config_options).unwrap();
                mapper.seed_from_session_setup(&setup);
            } else if val.get("method").and_then(|v| v.as_str()) == Some("session/update") {
                let events = mapper.map_update_value(&val["params"]["update"]).unwrap();
                for ev in events {
                    match ev {
                        braid_protocol::TaskEvent::CommandsAvailable { commands }
                            if !commands.is_empty() =>
                        {
                            saw_commands = true;
                        }
                        braid_protocol::TaskEvent::ReasoningDelta { text, .. }
                            if text.contains("Analyzing") =>
                        {
                            saw_thought = true;
                        }
                        braid_protocol::TaskEvent::MessageDelta { text, .. } if text == "OK" => {
                            saw_message = true;
                        }
                        _ => {}
                    }
                }
            }
        }

        assert_eq!(saw_models.len(), 2);
        assert!(
            saw_models
                .iter()
                .any(|m| m.id == "opencode/deepseek-v4.1-flash-free" && m.is_default)
        );
        assert!(saw_commands && saw_thought && saw_message);
    }

    #[test]
    fn extracts_custom_agent_modes_from_mode_and_agent_config_options() {
        let mode_opts: Vec<SessionConfigOption> = serde_json::from_value(json!([
            {
                "id": "mode",
                "category": "mode",
                "currentValue": "security-reviewer",
                "options": [
                    { "value": "build", "name": "Build", "description": "Default build agent" },
                    { "value": "plan", "name": "Plan", "description": "Read-only planner" },
                    { "value": "security-reviewer", "name": "Security Reviewer", "description": "Audits auth & crypto" },
                    { "value": "docs-writer", "name": "" }
                ]
            }
        ]))
        .unwrap();

        let modes = modes_from_config_options(&mode_opts).unwrap();
        assert_eq!(modes.len(), 4);
        assert_eq!(modes[2].id, "security-reviewer");
        assert_eq!(modes[2].display_name, "Security Reviewer");
        assert_eq!(
            modes[2].description.as_deref(),
            Some("Audits auth & crypto")
        );
        assert_eq!(modes[3].id, "docs-writer");
        assert_eq!(modes[3].display_name, "docs-writer");

        let agent_opts: Vec<SessionConfigOption> = serde_json::from_value(json!([
            {
                "id": "agent",
                "currentValue": "custom-architect",
                "options": [
                    {
                        "group": "project",
                        "name": "Project Agents",
                        "options": [
                            { "value": "custom-architect", "name": "Architect" },
                            { "value": "qa-runner", "name": "QA Runner" }
                        ]
                    }
                ]
            }
        ]))
        .unwrap();

        let agent_modes = modes_from_config_options(&agent_opts).unwrap();
        assert_eq!(agent_modes.len(), 2);
        assert_eq!(agent_modes[0].id, "custom-architect");
        assert_eq!(agent_modes[0].display_name, "Architect");
        assert_eq!(agent_modes[1].id, "qa-runner");
    }

    #[test]
    fn syncs_per_model_efforts_on_switch_without_clobbering_other_models() {
        let initial = vec![
            ModelInfo {
                id: "opencode/big-pickle".into(),
                display_name: "OpenCode / Big Pickle".into(),
                efforts: vec![Effort::Low, Effort::High, Effort::Max],
                is_default: true,
            },
            ModelInfo {
                id: "openai/gpt-5.3-codex".into(),
                display_name: "OpenAI / GPT 5.3 Codex".into(),
                efforts: vec![Effort::Low, Effort::High, Effort::Max],
                is_default: false,
            },
            ModelInfo {
                id: "local/fast-chat".into(),
                display_name: "Local / Fast Chat".into(),
                efforts: vec![Effort::Low, Effort::High, Effort::Max],
                is_default: false,
            },
        ];

        // 1. Switch to `openai/gpt-5.3-codex` advertising `id = "variant"` with [low, medium, high, xhigh].
        let variant_opts: Vec<SessionConfigOption> = serde_json::from_value(json!([
            {
                "id": "model",
                "category": "model",
                "currentValue": "openai/gpt-5.3-codex",
                "options": [
                    { "value": "opencode/big-pickle", "name": "OpenCode / Big Pickle" },
                    { "value": "openai/gpt-5.3-codex", "name": "OpenAI / GPT 5.3 Codex" },
                    { "value": "local/fast-chat", "name": "Local / Fast Chat" }
                ]
            },
            {
                "id": "variant",
                "currentValue": "high",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "medium", "name": "Medium" },
                    { "value": "high", "name": "High" },
                    { "value": "xhigh", "name": "XHigh" },
                    { "value": "default", "name": "Default" }
                ]
            }
        ]))
        .unwrap();

        let after_codex = sync_models_with_config_options(
            Some(&initial),
            &variant_opts,
            Some("openai/gpt-5.3-codex"),
        )
        .unwrap();
        assert_eq!(
            after_codex
                .iter()
                .find(|m| m.id == "opencode/big-pickle")
                .unwrap()
                .efforts,
            vec![Effort::Low, Effort::High, Effort::Max]
        );
        let codex = after_codex
            .iter()
            .find(|m| m.id == "openai/gpt-5.3-codex")
            .unwrap();
        assert!(codex.is_default);
        assert_eq!(
            codex.efforts,
            vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh]
        );

        // 2. Switch to non-reasoning `local/fast-chat` whose configOptions omits effort/variant.
        let no_effort_opts: Vec<SessionConfigOption> = serde_json::from_value(json!([
            {
                "id": "model",
                "category": "model",
                "currentValue": "local/fast-chat",
                "options": [
                    { "value": "opencode/big-pickle", "name": "OpenCode / Big Pickle" },
                    { "value": "openai/gpt-5.3-codex", "name": "OpenAI / GPT 5.3 Codex" },
                    { "value": "local/fast-chat", "name": "Local / Fast Chat" }
                ]
            }
        ]))
        .unwrap();

        let after_fast = sync_models_with_config_options(
            Some(&after_codex),
            &no_effort_opts,
            Some("local/fast-chat"),
        )
        .unwrap();
        assert!(
            after_fast
                .iter()
                .find(|m| m.id == "local/fast-chat")
                .unwrap()
                .efforts
                .is_empty()
        );
        // Previously observed efforts for `openai/gpt-5.3-codex` remain intact.
        assert_eq!(
            after_fast
                .iter()
                .find(|m| m.id == "openai/gpt-5.3-codex")
                .unwrap()
                .efforts,
            vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh]
        );

        // 3. Effort degradation clamps unsupported `Max` to closest supported tier `"high"`.
        let narrow = vec!["low".to_string(), "high".to_string(), "default".to_string()];
        assert_eq!(
            effort_to_opencode_value(Some(&Effort::Max), Some(&narrow)),
            "high"
        );
        assert_eq!(
            effort_to_opencode_value(Some(&Effort::XHigh), Some(&narrow)),
            "high"
        );
        let default_only = vec!["default".to_string()];
        assert_eq!(
            effort_to_opencode_value(Some(&Effort::High), Some(&default_only)),
            "default"
        );
    }

    #[test]
    fn maps_opencode_compaction_updates_and_ignores_regular_updates() {
        let start = map_compaction_update(&json!({
            "sessionUpdate": "compaction_start",
            "reason": "overflow",
            "tokensBefore": 160000
        }));
        assert!(matches!(
            &start[..],
            [TaskEvent::Notice { level: NoticeLevel::Info, message }]
                if message.contains("OpenCode") && message.contains("上下文超限") && message.contains("160000")
        ));

        let done = map_compaction_update(&json!({
            "sessionUpdate": "compaction_end",
            "result": {
                "tokensBefore": 160000,
                "tokensAfter": 32000,
                "summary": "Preserved pending migration checklist"
            }
        }));
        assert!(matches!(
            &done[..],
            [TaskEvent::Notice { level: NoticeLevel::Info, message }]
                if message.contains("160000")
                    && message.contains("32000")
                    && message.contains("Preserved pending migration checklist")
        ));

        let status_compacting = map_compaction_update(&json!({
            "sessionUpdate": "session_status",
            "status": { "type": "compacting" }
        }));
        assert!(matches!(
            &status_compacting[..],
            [TaskEvent::Notice { level: NoticeLevel::Info, message }]
                if message.contains("OpenCode 正在压缩会话上下文")
        ));

        let failed = map_compaction_update(&json!({
            "sessionUpdate": "compaction_update",
            "status": "failed",
            "error": "rate limited"
        }));
        assert!(matches!(
            &failed[..],
            [TaskEvent::Notice { level: NoticeLevel::Warning, message }]
                if message.contains("压缩失败") && message.contains("rate limited")
        ));

        // Regular non-compaction updates must emit nothing.
        assert!(
            map_compaction_update(&json!({
                "sessionUpdate": "session_info_update",
                "title": "Normal title update"
            }))
            .is_empty()
        );
        assert!(
            map_compaction_update(&json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "hello" }
            }))
            .is_empty()
        );
    }
}
