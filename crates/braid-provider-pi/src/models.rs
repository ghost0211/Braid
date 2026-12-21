//! Model ID encoding/decoding, `thinkingLevelMap` effort mapping, mode definitions,
//! and slash-command normalization for Pi.

use std::collections::HashSet;

use braid_protocol::{Effort, ModeInfo, ModelInfo, SlashCommand};

use crate::types::{PiCommandInfo, PiModel};

/// Default Pi tool mode (full default toolset).
pub const MODE_DEFAULT: &str = "default";

/// Read-only Pi tool mode (`--tools read,grep,find,ls`).
pub const MODE_READ_ONLY: &str = "read-only";

/// Tool allowlist passed to `pi --tools` when running in [`MODE_READ_ONLY`].
pub const READ_ONLY_TOOLS: &str = "read,grep,find,ls";

/// Encodes a Pi `(provider, model_id)` pair into a single Braid `ModelInfo.id`.
///
/// Preserves any `/` embedded inside `model_id` (for example,
/// `provider = "agy-router"`, `model_id = "codex/gpt-6-luna"` becomes
/// `"agy-router/codex/gpt-6-luna"`).
pub fn encode_model_id(provider: &str, model_id: &str) -> String {
    let provider = provider.trim();
    let model_id = model_id.trim();
    if provider.is_empty() {
        model_id.to_string()
    } else {
        format!("{provider}/{model_id}")
    }
}

/// Decodes a Braid `ModelInfo.id` back into `(provider, model_id)` using `split_once('/')`.
///
/// Splitting on the *first* `/` is critical because Pi model IDs themselves may contain `/`
/// (e.g. `"agy-router/codex/gpt-6-luna"` -> `("agy-router", "codex/gpt-6-luna")`).
pub fn decode_model_id(encoded: &str) -> Option<(&str, &str)> {
    let trimmed = encoded.trim();
    let (provider, model_id) = trimmed.split_once('/')?;
    if provider.is_empty() || model_id.is_empty() {
        return None;
    }
    Some((provider, model_id))
}

/// Converts a Braid [`Effort`] into the Pi `set_thinking_level` string.
pub fn effort_to_pi_level(effort: &Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::XHigh => "xhigh",
        Effort::Max => "max",
    }
}

/// Parses a Pi `thinkingLevel` string into a Braid [`Effort`].
///
/// Pi-only levels (`"off"`, `"minimal"`) return `None`.
pub fn parse_pi_effort(level: &str) -> Option<Effort> {
    match level.trim().to_ascii_lowercase().as_str() {
        "low" => Some(Effort::Low),
        "medium" => Some(Effort::Medium),
        "high" => Some(Effort::High),
        "xhigh" => Some(Effort::XHigh),
        "max" => Some(Effort::Max),
        _ => None,
    }
}

/// Maps a [`PiModel`]'s `reasoning` flag and `thinkingLevelMap` into supported Braid [`Effort`]s.
///
/// Follows Pi's documented `thinkingLevelMap` rules:
/// - When `reasoning == false`, returns an empty list.
/// - For reasoning models, `low`, `medium`, and `high` are available by default unless
///   explicitly hidden (`null`) in `thinkingLevelMap`.
/// - `xhigh` and `max` are opt-in and only exposed when `thinkingLevelMap` maps them to
///   a non-empty provider string.
pub fn map_model_efforts(model: &PiModel) -> Vec<Effort> {
    if !model.reasoning {
        return Vec::new();
    }

    let map = model.thinking_level_map.as_ref();
    let mut efforts = Vec::with_capacity(5);

    for (key, effort) in [
        ("low", Effort::Low),
        ("medium", Effort::Medium),
        ("high", Effort::High),
    ] {
        let hidden = map
            .and_then(|m| m.get(key))
            .is_some_and(|val| val.as_deref().map(str::trim).unwrap_or("").is_empty());
        if !hidden {
            efforts.push(effort);
        }
    }

    for (key, effort) in [("xhigh", Effort::XHigh), ("max", Effort::Max)] {
        let enabled = map
            .and_then(|m| m.get(key))
            .and_then(|val| val.as_deref())
            .is_some_and(|s| !s.trim().is_empty());
        if enabled {
            efforts.push(effort);
        }
    }

    efforts
}

/// Converts Pi `get_available_models` entries into Braid [`ModelInfo`] items.
///
/// Marks the model matching `current_model` (from `get_state`) as `is_default = true`;
/// if none match, marks the first model as default.
pub fn convert_pi_models(raw: &[PiModel], current_model: Option<&PiModel>) -> Vec<ModelInfo> {
    let default_encoded = current_model
        .filter(|m| !m.id.trim().is_empty())
        .map(|m| encode_model_id(&m.provider, &m.id));

    let mut out = Vec::with_capacity(raw.len());
    let mut seen = HashSet::new();

    for entry in raw {
        let model_id = entry.id.trim();
        if model_id.is_empty() {
            continue;
        }
        let provider = entry.provider.trim();
        let encoded_id = encode_model_id(provider, model_id);
        if !seen.insert(encoded_id.clone()) {
            continue;
        }

        let base_name = if !entry.name.trim().is_empty() {
            entry.name.trim()
        } else {
            model_id
        };
        let display_name = if provider.is_empty()
            || base_name
                .to_ascii_lowercase()
                .contains(&provider.to_ascii_lowercase())
        {
            base_name.to_string()
        } else {
            format!("{base_name} · {provider}")
        };

        let is_default = default_encoded
            .as_deref()
            .is_some_and(|def| def == encoded_id);

        out.push(ModelInfo {
            id: encoded_id,
            display_name,
            efforts: map_model_efforts(entry),
            is_default,
        });
    }

    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    }

    out
}

/// Returns Pi's built-in slash commands omitted by `get_commands` in RPC mode.
pub fn builtin_pi_commands() -> Vec<SlashCommand> {
    vec![
        SlashCommand {
            name: "reload".to_string(),
            description: "[内置] 重新加载 Pi 扩展、技能、提示词模板与模型（保留当前会话）"
                .to_string(),
            input_hint: None,
        },
        SlashCommand {
            name: "compact".to_string(),
            description: "[内置] 压缩当前会话上下文".to_string(),
            input_hint: Some("[可选压缩指令]".to_string()),
        },
    ]
}

fn format_command_source_tag(source: Option<&str>) -> Option<String> {
    let raw = source.map(str::trim).filter(|s| !s.is_empty())?;
    let label = match raw.to_ascii_lowercase().as_str() {
        "extension" | "ext" => "扩展",
        "prompt" | "template" | "prompt_template" | "prompt-template" => "模板",
        "skill" => "技能",
        "builtin" | "built-in" | "built_in" => "内置",
        _ => raw,
    };
    Some(label.to_string())
}

fn format_command_description(entry: &PiCommandInfo) -> String {
    let source_tag = format_command_source_tag(entry.source.as_deref());
    let desc = entry
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match (source_tag, desc) {
        (Some(tag), Some(text)) => {
            let prefix = format!("[{tag}]");
            if text.starts_with(&prefix) {
                text.to_string()
            } else {
                format!("{prefix} {text}")
            }
        }
        (None, Some(text)) => text.to_string(),
        (Some(tag), None) => match tag.as_str() {
            "扩展" => "[扩展] Pi 扩展命令".to_string(),
            "模板" => "[模板] Pi 提示词模板".to_string(),
            "技能" => "[技能] Pi 技能命令".to_string(),
            "内置" => "[内置] Pi 内置命令".to_string(),
            other => format!("[{other}] Pi 命令"),
        },
        (None, None) => "Pi 命令".to_string(),
    }
}

/// Converts Pi `get_commands` entries into Braid [`SlashCommand`] items,
/// preserving command source tags (`[扩展]`/`[模板]`/`[技能]`/`[内置]`) and argument
/// hints while automatically appending missing built-in commands (`/reload`, `/compact`)
/// without creating duplicates.
pub fn convert_pi_commands(raw: &[PiCommandInfo]) -> Vec<SlashCommand> {
    let mut out = Vec::with_capacity(raw.len() + 2);
    let mut seen = HashSet::new();

    for entry in raw {
        let name = entry.name.trim().trim_start_matches('/');
        if name.is_empty() {
            continue;
        }
        let key = name.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }

        out.push(SlashCommand {
            name: name.to_string(),
            description: format_command_description(entry),
            input_hint: entry.effective_input_hint(),
        });
    }

    for builtin in builtin_pi_commands() {
        if seen.insert(builtin.name.to_ascii_lowercase()) {
            out.push(builtin);
        }
    }

    out
}

/// Returns the modes advertised by Pi in `SessionStarted`.
pub fn default_pi_modes() -> Vec<ModeInfo> {
    vec![
        ModeInfo {
            id: MODE_DEFAULT.to_string(),
            display_name: "Default".to_string(),
            description: Some("标准工具模式（read / bash / edit / write）".to_string()),
        },
        ModeInfo {
            id: MODE_READ_ONLY.to_string(),
            display_name: "Read-only".to_string(),
            description: Some("只读工具模式（仅允许 read / grep / find / ls）".to_string()),
        },
    ]
}

/// Normalizes an optional mode string to `"default"` or `"read-only"`.
pub fn normalize_mode(mode: Option<&str>) -> &'static str {
    match mode.map(str::trim) {
        Some(m) if m.eq_ignore_ascii_case(MODE_READ_ONLY) => MODE_READ_ONLY,
        _ => MODE_DEFAULT,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn encodes_and_decodes_model_ids_containing_slashes() {
        let encoded = encode_model_id("agy-router", "codex/gpt-6-luna");
        assert_eq!(encoded, "agy-router/codex/gpt-6-luna");
        assert_eq!(
            decode_model_id(&encoded),
            Some(("agy-router", "codex/gpt-6-luna"))
        );

        let nested = encode_model_id("openrouter", "anthropic/claude/sonnet-4");
        assert_eq!(
            decode_model_id(&nested),
            Some(("openrouter", "anthropic/claude/sonnet-4"))
        );

        assert_eq!(decode_model_id("no-slash"), None);
        assert_eq!(decode_model_id("/missing-provider"), None);
        assert_eq!(decode_model_id("missing-model/"), None);
    }

    #[test]
    fn maps_reasoning_and_thinking_level_map_to_braid_efforts() {
        let non_reasoning = PiModel {
            id: "fast-model".into(),
            provider: "local".into(),
            reasoning: false,
            ..Default::default()
        };
        assert!(map_model_efforts(&non_reasoning).is_empty());

        let default_reasoning = PiModel {
            id: "claude-sonnet-4".into(),
            provider: "anthropic".into(),
            reasoning: true,
            thinking_level_map: None,
            ..Default::default()
        };
        assert_eq!(
            map_model_efforts(&default_reasoning),
            vec![Effort::Low, Effort::Medium, Effort::High]
        );

        let mut level_map = HashMap::new();
        level_map.insert("low".into(), None);
        level_map.insert("minimal".into(), None);
        level_map.insert("xhigh".into(), Some("xhigh".into()));
        level_map.insert("max".into(), Some("max".into()));
        let customized = PiModel {
            id: "codex/gpt-6-luna".into(),
            provider: "agy-router".into(),
            reasoning: true,
            thinking_level_map: Some(level_map),
            ..Default::default()
        };
        assert_eq!(
            map_model_efforts(&customized),
            vec![Effort::Medium, Effort::High, Effort::XHigh, Effort::Max]
        );
    }

    #[test]
    fn converts_models_with_provider_disambiguation_and_default_matching() {
        let m1 = PiModel {
            id: "claude-sonnet-4".into(),
            name: "Claude Sonnet 4".into(),
            provider: "anthropic".into(),
            reasoning: true,
            ..Default::default()
        };
        let m2 = PiModel {
            id: "codex/gpt-6-luna".into(),
            name: "GPT-6 Luna".into(),
            provider: "agy-router".into(),
            reasoning: true,
            ..Default::default()
        };

        let converted = convert_pi_models(&[m1, m2.clone()], Some(&m2));
        assert_eq!(converted.len(), 2);
        assert_eq!(converted[0].id, "anthropic/claude-sonnet-4");
        assert_eq!(converted[0].display_name, "Claude Sonnet 4 · anthropic");
        assert!(!converted[0].is_default);
        assert_eq!(converted[1].id, "agy-router/codex/gpt-6-luna");
        assert_eq!(converted[1].display_name, "GPT-6 Luna · agy-router");
        assert!(converted[1].is_default);
    }

    #[test]
    fn converts_commands_preserving_source_tags_input_hints_and_deduplicating() {
        use crate::types::PiCommandInput;

        let cmds = convert_pi_commands(&[
            PiCommandInfo {
                name: "/review".into(),
                description: Some("Review code".into()),
                source: Some("extension".into()),
                input_hint: Some("<path>".into()),
                ..Default::default()
            },
            PiCommandInfo {
                name: "review".into(),
                description: Some("Duplicate".into()),
                source: Some("prompt".into()),
                ..Default::default()
            },
            PiCommandInfo {
                name: "fix-tests".into(),
                description: Some("Fix failing tests".into()),
                source: Some("prompt".into()),
                hint: Some("[filter]".into()),
                ..Default::default()
            },
            PiCommandInfo {
                name: "skill:rust".into(),
                description: None,
                source: Some("skill".into()),
                input: Some(PiCommandInput {
                    hint: Some("<crate>".into()),
                }),
                ..Default::default()
            },
            PiCommandInfo {
                name: "prefixed".into(),
                description: Some("[扩展] Already tagged".into()),
                source: Some("extension".into()),
                argument_hint: Some("--dry-run".into()),
                ..Default::default()
            },
        ]);
        assert_eq!(cmds.len(), 6);
        assert_eq!(cmds[0].name, "review");
        assert_eq!(cmds[0].description, "[扩展] Review code");
        assert_eq!(cmds[0].input_hint.as_deref(), Some("<path>"));
        assert_eq!(cmds[1].name, "fix-tests");
        assert_eq!(cmds[1].description, "[模板] Fix failing tests");
        assert_eq!(cmds[1].input_hint.as_deref(), Some("[filter]"));
        assert_eq!(cmds[2].name, "skill:rust");
        assert_eq!(cmds[2].description, "[技能] Pi 技能命令");
        assert_eq!(cmds[2].input_hint.as_deref(), Some("<crate>"));
        assert_eq!(cmds[3].name, "prefixed");
        assert_eq!(cmds[3].description, "[扩展] Already tagged");
        assert_eq!(cmds[3].input_hint.as_deref(), Some("--dry-run"));
        assert_eq!(cmds[4].name, "reload");
        assert!(cmds[4].description.starts_with("[内置]"));
        assert!(cmds[4].description.contains("重新加载"));
        assert_eq!(cmds[5].name, "compact");
        assert!(cmds[5].description.starts_with("[内置]"));
        assert_eq!(cmds[5].input_hint.as_deref(), Some("[可选压缩指令]"));

        // Existing `reload` or `compact` from `get_commands` must not be duplicated.
        let with_existing = convert_pi_commands(&[
            PiCommandInfo {
                name: "/reload".into(),
                description: Some("Custom reload".into()),
                source: Some("extension".into()),
                ..Default::default()
            },
            PiCommandInfo {
                name: "COMPACT".into(),
                description: Some("Custom compact".into()),
                source: Some("builtin".into()),
                usage: Some("[focus]".into()),
                ..Default::default()
            },
        ]);
        assert_eq!(with_existing.len(), 2);
        assert_eq!(with_existing[0].name, "reload");
        assert_eq!(with_existing[0].description, "[扩展] Custom reload");
        assert_eq!(with_existing[1].name, "COMPACT");
        assert_eq!(with_existing[1].description, "[内置] Custom compact");
        assert_eq!(with_existing[1].input_hint.as_deref(), Some("[focus]"));
    }
}
