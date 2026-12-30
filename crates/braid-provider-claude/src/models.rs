//! Model catalog merging, effort mapping, permission mode definitions, context window
//! heuristics, and slash-command normalization for Claude Code.

use std::collections::HashSet;

use braid_protocol::{ApprovalPolicy, Effort, ModeInfo, ModelInfo, SlashCommand};

use crate::types::{ClaudeCommandInfo, ClaudeModelEntry};

/// Default interactive coding mode in Braid for Claude Code.
pub const MODE_DEFAULT: &str = "default";

/// Read-only planning mode (`--permission-mode plan`).
pub const MODE_PLAN: &str = "plan";

/// Standard Claude Code model aliases guaranteed to be available even when handshake
/// metadata omits them (e.g. older CLI versions).
const STANDARD_MODEL_ALIASES: &[(&str, &str)] = &[
    ("default", "Default (推荐)"),
    ("sonnet", "Claude Sonnet"),
    ("opus", "Claude Opus"),
    ("haiku", "Claude Haiku"),
];

/// Converts a Braid [`Effort`] into Claude Code's `--effort` CLI value.
pub fn effort_to_claude_flag(effort: &Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::XHigh => "xhigh",
        Effort::Max => "max",
    }
}

/// Parses a Claude Code effort string into a Braid [`Effort`].
pub fn parse_claude_effort(level: &str) -> Option<Effort> {
    match level.trim().to_ascii_lowercase().as_str() {
        "low" => Some(Effort::Low),
        "medium" => Some(Effort::Medium),
        "high" => Some(Effort::High),
        "xhigh" => Some(Effort::XHigh),
        "max" => Some(Effort::Max),
        _ => None,
    }
}

/// Maps a Braid [`Effort`] into a `max_thinking_tokens` budget for live mid-session
/// `set_max_thinking_tokens` control requests (verified on `claude 2.1.341`, where
/// `set_effort` is unsupported mid-session while `set_max_thinking_tokens` succeeds).
pub fn effort_to_max_thinking_tokens(effort: &Effort) -> u64 {
    match effort {
        Effort::Low => 4_000,
        Effort::Medium => 10_000,
        Effort::High => 20_000,
        Effort::XHigh => 32_000,
        Effort::Max => 64_000,
    }
}

/// Default thinking effort levels supported by Claude Code models.
pub fn default_claude_efforts() -> Vec<Effort> {
    vec![Effort::Low, Effort::Medium, Effort::High, Effort::Max]
}

/// Returns the modes advertised by Claude Code in `SessionStarted`.
pub fn default_claude_modes() -> Vec<ModeInfo> {
    vec![
        ModeInfo {
            id: MODE_DEFAULT.to_string(),
            display_name: "Default".to_string(),
            description: Some("标准开发模式（遵循当前任务审批策略）".to_string()),
        },
        ModeInfo {
            id: MODE_PLAN.to_string(),
            display_name: "Plan".to_string(),
            description: Some("规划模式（仅分析与制定计划，不直接修改文件）".to_string()),
        },
    ]
}

/// Normalizes an optional Braid mode string to `"default"` or `"plan"`.
pub fn normalize_mode(mode: Option<&str>) -> &'static str {
    match mode.map(str::trim) {
        Some(m) if m.eq_ignore_ascii_case(MODE_PLAN) => MODE_PLAN,
        _ => MODE_DEFAULT,
    }
}

/// Maps Braid `(mode, approval_policy)` into Claude Code's `--permission-mode` /
/// `set_permission_mode` wire string.
pub fn claude_permission_mode(mode: Option<&str>, policy: &ApprovalPolicy) -> &'static str {
    if normalize_mode(mode) == MODE_PLAN {
        return "plan";
    }
    match policy {
        ApprovalPolicy::FullAuto => "bypassPermissions",
        ApprovalPolicy::AutoEdit => "acceptEdits",
        ApprovalPolicy::Ask => "default",
    }
}

/// Returns `true` if `model_id` is a standard Anthropic/Claude alias or Claude family ID.
pub fn is_standard_claude_model(model_id: &str) -> bool {
    let lower = model_id.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "default" | "sonnet" | "opus" | "haiku" | "fable"
    ) || lower.starts_with("claude-")
        || lower.starts_with("anthropic.claude-")
        || lower.contains(".anthropic.claude-")
}

/// Infers a reasonable fallback context window size when `modelUsage` or
/// `get_context_usage` has not yet reported an authoritative window.
pub fn infer_context_window(model_id: &str) -> u64 {
    let lower = model_id.trim().to_ascii_lowercase();
    if lower.contains("[1m]") {
        return 1_000_000;
    }
    if lower.contains("deepseek") {
        return 128_000;
    }
    200_000
}

/// Extracts custom model IDs declared via environment variables (`config.env` first,
/// optionally followed by process environment when `check_process_env` is true).
///
/// Never inspects or returns any credential/token variable.
pub fn discover_env_models(env: &[(String, String)], check_process_env: bool) -> Vec<String> {
    const MODEL_ENV_KEYS: &[&str] = &[
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
    ];

    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for key in MODEL_ENV_KEYS {
        let from_config = env
            .iter()
            .rev()
            .find(|(k, _)| {
                if cfg!(windows) {
                    k.eq_ignore_ascii_case(key)
                } else {
                    k == key
                }
            })
            .map(|(_, v)| v.trim().to_string())
            .filter(|v| !v.is_empty());

        let value = from_config.or_else(|| {
            if !check_process_env {
                return None;
            }
            std::env::var(key)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        });

        if let Some(model) = value
            && seen.insert(model.to_ascii_lowercase())
        {
            out.push(model);
        }
    }

    out
}

/// Builds Braid's deduplicated [`ModelInfo`] list by merging:
/// 1. Active / custom gateway models (e.g. `deepseek-chat`, `deepseek-reasoner`,
///    `deepseek-v4-pro[1m]` from `system/init`, `initialize.models`, or `ANTHROPIC_MODEL`),
///    promoted to the **top** when a third-party/custom model is active;
/// 2. Models returned by Claude Code's `initialize` control response (preserving
///    `supportedEffortLevels` and `resolvedModel` context);
/// 3. Standard fallback aliases (`default`, `sonnet`, `opus`, `haiku`) so official
///    Claude subscriptions and older CLIs always have a complete selector.
pub fn build_claude_models(
    init_models: &[ClaudeModelEntry],
    active_model: Option<&str>,
    env: &[(String, String)],
    check_process_env: bool,
) -> Vec<ModelInfo> {
    build_claude_models_with_endpoint(
        init_models,
        active_model,
        env,
        &[],
        false,
        check_process_env,
    )
}

/// Extended version of [`build_claude_models`] that merges curated/fetched custom models from an
/// active Braid third-party endpoint profile (`custom_models`).
///
/// When `exclusive_endpoint` is `true` and `custom_models` is non-empty, the endpoint's custom
/// models are promoted as the selectable catalog without appending inapplicable official Anthropic
/// aliases (`sonnet` / `opus` / `haiku`).
pub fn build_claude_models_with_endpoint(
    init_models: &[ClaudeModelEntry],
    active_model: Option<&str>,
    env: &[(String, String)],
    custom_models: &[String],
    exclusive_endpoint: bool,
    check_process_env: bool,
) -> Vec<ModelInfo> {
    let env_models = discover_env_models(env, check_process_env);
    let init_default_resolved = init_models
        .iter()
        .find(|m| m.value.eq_ignore_ascii_case("default"))
        .and_then(|m| m.resolved_model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut out: Vec<ModelInfo> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // 0. Curated / fetched models declared on the active Braid third-party endpoint come first.
    let mut has_endpoint_custom = false;
    for raw in custom_models {
        let id = raw.trim();
        if id.is_empty() || !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let is_default = !has_endpoint_custom;
        has_endpoint_custom = true;
        out.push(ModelInfo {
            id: id.to_string(),
            display_name: format_custom_model_name(id),
            efforts: default_claude_efforts(),
            is_default,
        });
    }

    if exclusive_endpoint && has_endpoint_custom {
        for env_model in &env_models {
            if !is_standard_claude_model(env_model) && seen.insert(env_model.to_ascii_lowercase()) {
                out.push(ModelInfo {
                    id: env_model.clone(),
                    display_name: format_custom_model_name(env_model),
                    efforts: default_claude_efforts(),
                    is_default: false,
                });
            }
        }
        return out;
    }

    // Effective active model: explicit `active_model` (e.g. from system/init) >
    // `ANTHROPIC_MODEL` env > `default`'s resolvedModel.
    let primary_active = active_model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| env_models.first().map(String::as_str))
        .or(init_default_resolved);

    // 1. If the effective active model is a custom / third-party gateway model
    //    (e.g. `deepseek-chat`, `deepseek-reasoner`, `deepseek-v4-pro[1m]`), promote it to top!
    let promoted_custom = primary_active.filter(|m| !is_standard_claude_model(m));
    if let Some(custom_id) = promoted_custom {
        let key = custom_id.to_ascii_lowercase();
        if seen.insert(key) {
            let matching_entry = init_models.iter().find(|m| {
                m.value.eq_ignore_ascii_case(custom_id)
                    || m.resolved_model
                        .as_deref()
                        .is_some_and(|r| r.eq_ignore_ascii_case(custom_id))
            });
            let efforts = matching_entry
                .map(map_entry_efforts)
                .unwrap_or_else(default_claude_efforts);
            out.push(ModelInfo {
                id: custom_id.to_string(),
                display_name: format_custom_model_name(custom_id),
                efforts,
                is_default: !has_endpoint_custom,
            });
        }
    }

    // 2. Include any additional custom models declared in env (e.g. ANTHROPIC_DEFAULT_*_MODEL).
    for env_model in &env_models {
        if !is_standard_claude_model(env_model) && seen.insert(env_model.to_ascii_lowercase()) {
            out.push(ModelInfo {
                id: env_model.clone(),
                display_name: format_custom_model_name(env_model),
                efforts: default_claude_efforts(),
                is_default: false,
            });
        }
    }

    // 3. Merge models reported by Claude Code's `initialize` control response.
    for entry in init_models {
        let id = entry.value.trim();
        if id.is_empty() {
            continue;
        }
        let key = id.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }

        let display_name = format_init_model_display_name(entry);
        let efforts = map_entry_efforts(entry);
        let is_default = promoted_custom.is_none()
            && (active_model.is_some_and(|a| a.eq_ignore_ascii_case(id))
                || id.eq_ignore_ascii_case("default"));

        out.push(ModelInfo {
            id: id.to_string(),
            display_name,
            efforts,
            is_default,
        });
    }

    // 4. Ensure standard official Claude aliases (`default`, `sonnet`, `opus`, `haiku`) exist.
    for &(alias, label) in STANDARD_MODEL_ALIASES {
        if seen.insert(alias.to_string()) {
            let is_default = promoted_custom.is_none()
                && !out.iter().any(|m| m.is_default)
                && (active_model.is_some_and(|a| a.eq_ignore_ascii_case(alias))
                    || alias == "default");
            out.push(ModelInfo {
                id: alias.to_string(),
                display_name: label.to_string(),
                efforts: default_claude_efforts(),
                is_default,
            });
        }
    }

    // 5. If `active_model` is a specific full Claude model ID (e.g. `claude-sonnet-4-5-20250929`)
    //    not yet in the list, add it too.
    if let Some(active) = active_model.map(str::trim).filter(|s| !s.is_empty())
        && seen.insert(active.to_ascii_lowercase())
    {
        out.push(ModelInfo {
            id: active.to_string(),
            display_name: active.to_string(),
            efforts: default_claude_efforts(),
            is_default: !out.iter().any(|m| m.is_default),
        });
    }

    // Guarantee exactly one default model.
    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    } else if out.iter().filter(|m| m.is_default).count() > 1 {
        let mut kept_first = false;
        for model in &mut out {
            if model.is_default {
                if kept_first {
                    model.is_default = false;
                } else {
                    kept_first = true;
                }
            }
        }
    }

    out
}

fn map_entry_efforts(entry: &ClaudeModelEntry) -> Vec<Effort> {
    if !entry.supported_effort_levels.is_empty() {
        let parsed: Vec<Effort> = entry
            .supported_effort_levels
            .iter()
            .filter_map(|s| parse_claude_effort(s))
            .collect();
        if !parsed.is_empty() {
            return parsed;
        }
    }
    if entry.supports_effort == Some(false) {
        return Vec::new();
    }
    default_claude_efforts()
}

fn format_custom_model_name(model_id: &str) -> String {
    model_id.trim().to_string()
}

fn format_init_model_display_name(entry: &ClaudeModelEntry) -> String {
    let value = entry.value.trim();
    let display = entry
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let resolved = entry
        .resolved_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if value.eq_ignore_ascii_case("default") {
        return match resolved {
            Some(r) => format!("Default ({r})"),
            None => display.unwrap_or("Default (推荐)").to_string(),
        };
    }

    // For standard aliases (`opus`, `sonnet`, `haiku`, `fable`) mapped to third-party models,
    // keep the alias visible so distinct slots never collapse to identical labels.
    if let Some(alias_label) = match value.to_ascii_lowercase().as_str() {
        "opus" => Some("Opus"),
        "sonnet" => Some("Sonnet"),
        "haiku" => Some("Haiku"),
        "fable" => Some("Fable"),
        _ => None,
    } {
        let target = resolved.or(display);
        return match target {
            Some(t) if !t.eq_ignore_ascii_case(alias_label) => format!("{alias_label} ({t})"),
            _ => alias_label.to_string(),
        };
    }

    match (display, resolved) {
        (Some(d), Some(r))
            if !d.eq_ignore_ascii_case(r)
                && !d.to_ascii_lowercase().contains(&r.to_ascii_lowercase())
                && !d.eq_ignore_ascii_case(value) =>
        {
            format!("{d} ({r})")
        }
        (Some(d), _) => d.to_string(),
        (None, Some(r)) if !r.eq_ignore_ascii_case(value) => format!("{value} ({r})"),
        (None, _) => value.to_string(),
    }
}

/// Converts Claude Code `initialize.commands` into Braid [`SlashCommand`] entries.
///
/// Prefers concise `menuDescription` over multi-paragraph skill instructions and
/// omits private internal `__*` commands.
pub fn convert_claude_commands(raw: &[ClaudeCommandInfo]) -> Vec<SlashCommand> {
    let mut out = Vec::with_capacity(raw.len());
    let mut seen = HashSet::new();

    for entry in raw {
        let name = entry.name.trim().trim_start_matches('/');
        if name.is_empty() || name.starts_with("__") {
            continue;
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }

        let description = entry
            .menu_description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                entry
                    .description
                    .as_deref()
                    .and_then(|d| d.lines().next())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(|s| truncate_description(s, 140))
            .unwrap_or_else(|| "Claude Code 命令".to_string());

        let input_hint = entry
            .argument_hint
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        out.push(SlashCommand {
            name: name.to_string(),
            description,
            input_hint,
        });
    }

    out
}

/// Converts plain command names from `system/init.slash_commands` into [`SlashCommand`] items.
pub fn convert_slash_command_names(names: &[String]) -> Vec<SlashCommand> {
    let mut out = Vec::with_capacity(names.len());
    let mut seen = HashSet::new();

    for raw_name in names {
        let name = raw_name.trim().trim_start_matches('/');
        if name.is_empty() || name.starts_with("__") {
            continue;
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            continue;
        }
        out.push(SlashCommand {
            name: name.to_string(),
            description: "Claude Code 命令".to_string(),
            input_hint: None,
        });
    }

    out
}

fn truncate_description(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_subscription_models_preserve_standard_order_and_efforts() {
        let init_models = vec![
            ClaudeModelEntry {
                value: "default".into(),
                resolved_model: Some("claude-opus-5-5".into()),
                display_name: Some("Default (recommended)".into()),
                supports_effort: Some(true),
                supported_effort_levels: vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                    "max".into(),
                ],
                ..Default::default()
            },
            ClaudeModelEntry {
                value: "sonnet".into(),
                resolved_model: Some("claude-sonnet-5-5".into()),
                display_name: Some("Sonnet".into()),
                supports_effort: Some(true),
                supported_effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                ..Default::default()
            },
        ];

        let models = build_claude_models(&init_models, None, &[], false);
        assert_eq!(models[0].id, "default");
        assert_eq!(models[0].display_name, "Default (claude-opus-5-5)");
        assert!(models[0].is_default);
        assert_eq!(
            models[0].efforts,
            vec![
                Effort::Low,
                Effort::Medium,
                Effort::High,
                Effort::XHigh,
                Effort::Max
            ]
        );
        assert!(models.iter().any(|m| m.id == "sonnet"));
        assert!(models.iter().any(|m| m.id == "opus"));
        assert!(models.iter().any(|m| m.id == "haiku"));
        assert_eq!(models.iter().filter(|m| m.is_default).count(), 1);
    }

    #[test]
    fn third_party_gateway_model_is_promoted_to_top_and_deduplicated() {
        let init_models = vec![
            ClaudeModelEntry {
                value: "default".into(),
                resolved_model: Some("deepseek-chat".into()),
                display_name: Some("Default (recommended)".into()),
                supports_effort: Some(true),
                supported_effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                ..Default::default()
            },
            ClaudeModelEntry {
                value: "deepseek-chat".into(),
                resolved_model: Some("deepseek-chat".into()),
                display_name: Some("deepseek-chat".into()),
                supports_effort: Some(true),
                supported_effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                ..Default::default()
            },
        ];
        let env = vec![
            ("ANTHROPIC_MODEL".into(), "deepseek-chat".into()),
            (
                "ANTHROPIC_DEFAULT_OPUS_MODEL".into(),
                "deepseek-reasoner".into(),
            ),
        ];

        let models = build_claude_models(&init_models, Some("deepseek-chat"), &env, false);
        assert_eq!(models[0].id, "deepseek-chat");
        assert!(models[0].is_default);
        assert_eq!(models[1].id, "deepseek-reasoner");
        assert!(!models[1].is_default);
        // No duplicate deepseek-chat entry.
        assert_eq!(models.iter().filter(|m| m.id == "deepseek-chat").count(), 1);
        // Standard aliases remain available below custom gateway models.
        assert!(models.iter().any(|m| m.id == "default"));
        assert!(models.iter().any(|m| m.id == "sonnet"));
        assert!(models.iter().any(|m| m.id == "opus"));
        assert!(models.iter().any(|m| m.id == "haiku"));
    }

    #[test]
    fn converts_commands_preferring_menu_description_and_skipping_internal() {
        let cmds = convert_claude_commands(&[
            ClaudeCommandInfo {
                name: "/code-review".into(),
                description: Some("Very long prompt text\nsecond line".into()),
                menu_description: Some("Review current diff".into()),
                argument_hint: Some("[--fix]".into()),
                builtin: true,
            },
            ClaudeCommandInfo {
                name: "__remote-workflow".into(),
                description: Some("Internal".into()),
                ..Default::default()
            },
            ClaudeCommandInfo {
                name: "code-review".into(),
                description: Some("Duplicate".into()),
                ..Default::default()
            },
        ]);
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0].name, "code-review");
        assert_eq!(cmds[0].description, "Review current diff");
        assert_eq!(cmds[0].input_hint.as_deref(), Some("[--fix]"));
    }

    #[test]
    fn maps_permission_modes_and_context_windows() {
        assert_eq!(
            claude_permission_mode(Some("plan"), &ApprovalPolicy::FullAuto),
            "plan"
        );
        assert_eq!(
            claude_permission_mode(Some("default"), &ApprovalPolicy::FullAuto),
            "bypassPermissions"
        );
        assert_eq!(
            claude_permission_mode(None, &ApprovalPolicy::AutoEdit),
            "acceptEdits"
        );
        assert_eq!(
            claude_permission_mode(None, &ApprovalPolicy::Ask),
            "default"
        );
        assert_eq!(infer_context_window("deepseek-v4-pro[1m]"), 1_000_000);
        assert_eq!(infer_context_window("deepseek-chat"), 128_000);
        assert_eq!(infer_context_window("claude-sonnet-4-5"), 200_000);
    }
}
