//! Parsing and aggregation for `agy models` TSV output and model/effort IDs.
//!
//! `agy models` prints progress lines to stderr and clean tab-separated
//! `<model_id>\t<display_name>` rows to stdout. Rows include both effort-suffixed
//! variants (such as `gemini-4-neon-low`, `gemini-4-neon-xhigh`) and suffix-less
//! models (such as `gemini-pro-orchestrator-neon` and `gemini-pro-orchestrator`).
//!
//! This module aggregates rows sharing a base family ID into a single
//! [`ModelInfo`] whose `id` matches `agy`'s `configOptions[category="model"]`
//! values, while also supporting flat `<family>-<effort>` IDs used by
//! `session/set_model`.

use std::collections::HashMap;

use braid_protocol::{Effort, ModelInfo};

/// Known effort suffixes appended to flat `agy` model IDs.
const EFFORT_SUFFIXES: &[(&str, Effort)] = &[
    ("-low", Effort::Low),
    ("-medium", Effort::Medium),
    ("-high", Effort::High),
    ("-xhigh", Effort::XHigh),
    ("-max", Effort::Max),
];

/// Parenthetical effort labels appended to `agy models` display names.
const DISPLAY_EFFORT_SUFFIXES: &[&str] = &[
    " (Low)",
    " (Medium)",
    " (High)",
    " (XHigh)",
    " (Extra)",
    " (Max)",
];

/// Converts a Braid [`Effort`] into the `thought_level` value expected by `agy`.
pub fn effort_to_agy_value(effort: &Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::XHigh => "xhigh",
        Effort::Max => "max",
    }
}

/// Parses an `agy` `thought_level` string into a Braid [`Effort`].
pub fn parse_agy_effort(value: &str) -> Option<Effort> {
    match value.trim().to_ascii_lowercase().as_str() {
        "low" => Some(Effort::Low),
        "medium" => Some(Effort::Medium),
        "high" => Some(Effort::High),
        "xhigh" | "extra" => Some(Effort::XHigh),
        "max" => Some(Effort::Max),
        _ => None,
    }
}

/// Splits a flat `agy` model ID (e.g. `gemini-4-hydrogen-low`) into its base
/// family ID (`gemini-4-hydrogen`) and optional [`Effort`].
///
/// Models without a known effort suffix (e.g. `gemini-pro-orchestrator-neon` or
/// `gemini-4-hydrogen`) are returned unchanged with `None`.
pub fn split_model_and_effort(model_id: &str) -> (&str, Option<Effort>) {
    let trimmed = model_id.trim();
    for (suffix, effort) in EFFORT_SUFFIXES {
        if let Some(base) = trimmed.strip_suffix(suffix)
            && !base.is_empty()
        {
            return (base, Some(effort.clone()));
        }
    }
    (trimmed, None)
}

/// Joins a family ID and optional [`Effort`] into a flat `agy` model ID.
///
/// If `family_id` already ends with a known effort suffix, that suffix is
/// replaced when `effort` is `Some(...)`.
pub fn format_model_with_effort(family_id: &str, effort: Option<&Effort>) -> String {
    let (base, existing_effort) = split_model_and_effort(family_id);
    match effort.or(existing_effort.as_ref()) {
        Some(eff) => format!("{base}-{}", effort_to_agy_value(eff)),
        None => base.to_string(),
    }
}

/// Strips a trailing parenthetical effort label (e.g. `" (High)"`) from a
/// model display name when that row carried an effort suffix.
fn strip_display_effort_suffix(display_name: &str) -> String {
    let trimmed = display_name.trim();
    for suffix in DISPLAY_EFFORT_SUFFIXES {
        if let Some(stripped) = trimmed.strip_suffix(suffix)
            && !stripped.is_empty()
        {
            return stripped.trim_end().to_string();
        }
    }
    trimmed.to_string()
}

fn effort_rank(effort: &Effort) -> u8 {
    match effort {
        Effort::Low => 0,
        Effort::Medium => 1,
        Effort::High => 2,
        Effort::XHigh => 3,
        Effort::Max => 4,
    }
}

/// Parses `agy models` stdout TSV (`<id>\t<display_name>`) and aggregates rows
/// into model families.
///
/// Rules:
/// - Blank lines and non-TSV progress lines (without `\t`) are ignored.
/// - Rows sharing a base ID after stripping `-low`/`-medium`/`-high`/`-xhigh`/`-max`
///   are merged into one [`ModelInfo`], preserving first-seen family order and
///   sorting `efforts` ascending (`Low` -> `Medium` -> `High` -> `XHigh` -> `Max`).
/// - Rows without a known effort suffix (such as `gemini-pro-orchestrator*`)
///   remain standalone entries with an empty `efforts` list and untouched display name.
/// - The first aggregated model family is marked `is_default: true` (matching
///   `agy models` and `session/new` default selection).
pub fn parse_models_tsv(stdout: &str) -> Vec<ModelInfo> {
    let mut order: Vec<ModelInfo> = Vec::new();
    let mut index_by_id: HashMap<String, usize> = HashMap::new();

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((raw_id, raw_name)) = line.split_once('\t') else {
            continue;
        };
        let raw_id = raw_id.trim();
        if raw_id.is_empty() {
            continue;
        }
        let raw_name = raw_name.trim();
        let (family_id, effort) = split_model_and_effort(raw_id);
        let display_name = if raw_name.is_empty() {
            family_id.to_string()
        } else if effort.is_some() {
            strip_display_effort_suffix(raw_name)
        } else {
            raw_name.to_string()
        };

        if let Some(&idx) = index_by_id.get(family_id) {
            if let Some(eff) = effort {
                let entry = &mut order[idx];
                if !entry.efforts.contains(&eff) {
                    entry.efforts.push(eff);
                }
            }
        } else {
            let idx = order.len();
            index_by_id.insert(family_id.to_string(), idx);
            let mut efforts = Vec::new();
            if let Some(eff) = effort {
                efforts.push(eff);
            }
            order.push(ModelInfo {
                id: family_id.to_string(),
                display_name,
                efforts,
                is_default: idx == 0,
            });
        }
    }

    for model in &mut order {
        model.efforts.sort_by_key(effort_rank);
    }

    order
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_AGY_1_5_24_TSV: &str = "\
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
gemini-pro-orchestrator-argon\tOrchestrator (Argon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)
";

    #[test]
    fn parses_and_aggregates_real_agy_1_5_24_models_tsv() {
        let models = parse_models_tsv(SAMPLE_AGY_1_5_24_TSV);
        assert_eq!(models.len(), 8);

        assert_eq!(
            models[0],
            ModelInfo {
                id: "gemini-4-neon".into(),
                display_name: "Gemini 4 Neon".into(),
                efforts: vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh],
                is_default: true,
            }
        );
        assert_eq!(
            models[1],
            ModelInfo {
                id: "gemini-4-carbon".into(),
                display_name: "Gemini 4 Carbon".into(),
                efforts: vec![Effort::Low, Effort::Medium, Effort::High],
                is_default: false,
            }
        );
        assert_eq!(
            models[2],
            ModelInfo {
                id: "gemini-4-hydrogen".into(),
                display_name: "Gemini 4 Hydrogen".into(),
                efforts: vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh],
                is_default: false,
            }
        );
        // Suffix-less orchestrator models retain empty efforts and exact display names.
        assert_eq!(
            models[3],
            ModelInfo {
                id: "gemini-pro-orchestrator-neon".into(),
                display_name: "Orchestrator (Neon)".into(),
                efforts: vec![],
                is_default: false,
            }
        );
        assert_eq!(
            models[4],
            ModelInfo {
                id: "gemini-pro-orchestrator".into(),
                display_name: "Orchestrator (Carbon)".into(),
                efforts: vec![],
                is_default: false,
            }
        );
        assert_eq!(
            models[5],
            ModelInfo {
                id: "gemini-pro-orchestrator-argon".into(),
                display_name: "Orchestrator (Argon)".into(),
                efforts: vec![],
                is_default: false,
            }
        );
        assert_eq!(
            models[6],
            ModelInfo {
                id: "claude-opus-5-5".into(),
                display_name: "Claude Opus 5.5".into(),
                efforts: vec![Effort::Low, Effort::Medium, Effort::High],
                is_default: false,
            }
        );
        assert_eq!(
            models[7],
            ModelInfo {
                id: "claude-sonnet-5-5".into(),
                display_name: "Claude Sonnet 5.5".into(),
                efforts: vec![Effort::Low, Effort::Medium, Effort::High],
                is_default: false,
            }
        );
    }

    #[test]
    fn ignores_blank_and_non_tsv_lines_and_deduplicates_efforts() {
        let noisy = "\
Fetching available models...

gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-4-hydrogen-max\tGemini 4 Hydrogen (Max)
\tMissingId
";
        let models = parse_models_tsv(noisy);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gemini-4-hydrogen");
        assert_eq!(models[0].efforts, vec![Effort::Low, Effort::Max]);
    }

    #[test]
    fn splits_and_formats_model_and_effort_ids() {
        assert_eq!(
            split_model_and_effort("gemini-4-hydrogen-low"),
            ("gemini-4-hydrogen", Some(Effort::Low))
        );
        assert_eq!(
            split_model_and_effort("gemini-4-neon-xhigh"),
            ("gemini-4-neon", Some(Effort::XHigh))
        );
        assert_eq!(
            split_model_and_effort("gemini-pro-orchestrator-neon"),
            ("gemini-pro-orchestrator-neon", None)
        );
        assert_eq!(
            split_model_and_effort("gemini-4-carbon"),
            ("gemini-4-carbon", None)
        );

        assert_eq!(
            format_model_with_effort("gemini-4-hydrogen", Some(&Effort::Low)),
            "gemini-4-hydrogen-low"
        );
        assert_eq!(
            format_model_with_effort("gemini-4-hydrogen-high", Some(&Effort::Low)),
            "gemini-4-hydrogen-low"
        );
        assert_eq!(
            format_model_with_effort("gemini-pro-orchestrator", None),
            "gemini-pro-orchestrator"
        );
    }
}
