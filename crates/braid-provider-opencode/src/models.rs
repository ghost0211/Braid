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
use braid_protocol::{Effort, ModelInfo};

/// Default reasoning effort tiers advertised by OpenCode `session/new` (`low`, `high`, `max`).
pub const DEFAULT_OPENCODE_EFFORTS: &[Effort] = &[Effort::Low, Effort::High, Effort::Max];

/// Maps a Braid [`Effort`] (or `None` for default) into the `effort` config option value
/// accepted by `opencode acp`.
///
/// OpenCode v2.4.5 advertises `[low, high, max, default]` under `configId = "effort"`.
/// When `available_values` is supplied from live `configOptions`, `Medium` and `XHigh`
/// use exact matches if the model advertises them, otherwise degrading cleanly to
/// `"high"` and `"max"` respectively.
pub fn effort_to_opencode_value(
    effort: Option<&Effort>,
    available_values: Option<&[String]>,
) -> &'static str {
    let has = |candidate: &str| {
        available_values.is_some_and(|vals| vals.iter().any(|v| v.eq_ignore_ascii_case(candidate)))
    };

    match effort {
        None => "default",
        Some(Effort::Low) => "low",
        Some(Effort::Medium) => {
            if has("medium") {
                "medium"
            } else {
                "high"
            }
        }
        Some(Effort::High) => "high",
        Some(Effort::XHigh) => {
            if has("xhigh") {
                "xhigh"
            } else {
                "max"
            }
        }
        Some(Effort::Max) => "max",
    }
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
    let efforts = config_options
        .iter()
        .find(|opt| opt.effective_category() == "thought_level")
        .map(|opt| {
            let mut parsed: Vec<Effort> = Vec::new();
            for choice in opt.flat_options() {
                if let Some(effort) = parse_opencode_effort(&choice.value)
                    && !parsed.contains(&effort)
                {
                    parsed.push(effort);
                }
            }
            parsed
        })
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

/// Merges richer live ACP `configOptions` metadata into an existing cached model list.
///
/// Preserves full vendor display names, active `is_default`, and live `efforts` from
/// `configOptions`, while retaining any extra CLI-discovered models not present in the
/// snapshot.
pub fn merge_models_with_config_options(
    existing: Option<&[ModelInfo]>,
    config_options: &[SessionConfigOption],
) -> Option<Vec<ModelInfo>> {
    let acp_models = models_from_config_options(config_options)?;
    let Some(existing) = existing else {
        return Some(acp_models);
    };

    let by_id: HashMap<&str, &ModelInfo> = acp_models.iter().map(|m| (m.id.as_str(), m)).collect();
    let mut merged = Vec::with_capacity(acp_models.len().max(existing.len()));
    let mut seen = HashSet::new();

    for model in &acp_models {
        if seen.insert(model.id.clone()) {
            merged.push(model.clone());
        }
    }
    for old in existing {
        if !by_id.contains_key(old.id.as_str()) && seen.insert(old.id.clone()) {
            let mut copy = old.clone();
            copy.is_default = false;
            merged.push(copy);
        }
    }

    Some(merged)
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
}
