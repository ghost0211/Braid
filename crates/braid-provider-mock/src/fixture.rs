//! Shared JSONL session fixture and JSON diff fixture definitions and parser.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use braid_core::error::{BraidError, Result};
use braid_protocol::{
    ContentBlock, FileDiff, FileDiffSummary, PermissionKind, PermissionOption, TaskEvent,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Default scenario rotation order when a prompt does not begin with `/mock <scenario>`.
pub const ROTATION_SCENARIOS: &[&str] = &[
    "basic-chat",
    "tool-heavy",
    "permission",
    "markdown-showcase",
    "cjk-paths",
];

/// Guard that restricts a fixture step to a specific permission outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepCondition {
    pub request_id: String,
    pub option_id: String,
}

/// One executable instruction parsed from a line in `fixtures/sessions/*.jsonl`.
#[derive(Debug, Clone, PartialEq)]
pub enum FixtureStep {
    /// Sleep `delay_ms / speed`, then emit a normalized [`TaskEvent`].
    Event {
        delay_ms: u64,
        when: Option<StepCondition>,
        event: TaskEvent,
    },
    /// Pause playback until `respond_permission(request_id, option_id)` is received.
    AwaitPermission {
        request_id: String,
        when: Option<StepCondition>,
    },
    /// Check cancellation and stop with `StopReason::Cancelled` when cancelled.
    AwaitCancelPoint { when: Option<StepCondition> },
    /// Simulate unexpected provider process termination with an exit code.
    Exit {
        delay_ms: u64,
        when: Option<StepCondition>,
        exit_code: i32,
    },
}

impl FixtureStep {
    /// Returns the optional permission branch condition for this step.
    pub fn condition(&self) -> Option<&StepCondition> {
        match self {
            Self::Event { when, .. }
            | Self::AwaitPermission { when, .. }
            | Self::AwaitCancelPoint { when }
            | Self::Exit { when, .. } => when.as_ref(),
        }
    }
}

/// Diff fixture stored in `fixtures/diffs/*.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiffFixture {
    pub scenario: String,
    pub summaries: Vec<FileDiffSummary>,
    pub files: BTreeMap<String, FileDiff>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawEventStep {
    #[serde(default)]
    delay_ms: u64,
    #[serde(default)]
    when: Option<StepCondition>,
    event: TaskEvent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawAwaitPermissionStep {
    #[serde(rename = "await")]
    _await_kind: String,
    request_id: String,
    #[serde(default)]
    when: Option<StepCondition>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawAwaitCancelPointStep {
    #[serde(rename = "await")]
    _await_kind: String,
    #[serde(default)]
    when: Option<StepCondition>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawExitStep {
    #[serde(default)]
    delay_ms: u64,
    #[serde(default)]
    when: Option<StepCondition>,
    exit: i32,
}

/// Parses one non-empty JSONL line into a [`FixtureStep`].
pub fn parse_fixture_line(line: &str) -> std::result::Result<FixtureStep, String> {
    let value: Value = serde_json::from_str(line).map_err(|err| format!("invalid JSON: {err}"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| "fixture line must be a JSON object".to_string())?;

    if obj.contains_key("event") {
        let raw: RawEventStep =
            serde_json::from_value(value).map_err(|err| format!("invalid event step: {err}"))?;
        return Ok(FixtureStep::Event {
            delay_ms: raw.delay_ms,
            when: raw.when,
            event: raw.event,
        });
    }

    if let Some(await_kind) = obj.get("await").and_then(Value::as_str) {
        return match await_kind {
            "permission" => {
                let raw: RawAwaitPermissionStep = serde_json::from_value(value)
                    .map_err(|err| format!("invalid await permission step: {err}"))?;
                Ok(FixtureStep::AwaitPermission {
                    request_id: raw.request_id,
                    when: raw.when,
                })
            }
            "cancel-point" => {
                let raw: RawAwaitCancelPointStep = serde_json::from_value(value)
                    .map_err(|err| format!("invalid await cancel-point step: {err}"))?;
                Ok(FixtureStep::AwaitCancelPoint { when: raw.when })
            }
            other => Err(format!("unsupported await directive '{other}'")),
        };
    }

    if obj.contains_key("exit") {
        let raw: RawExitStep =
            serde_json::from_value(value).map_err(|err| format!("invalid exit step: {err}"))?;
        return Ok(FixtureStep::Exit {
            delay_ms: raw.delay_ms,
            when: raw.when,
            exit_code: raw.exit,
        });
    }

    Err("fixture line must specify 'event', 'await', or 'exit'".to_string())
}

/// Parses a full JSONL fixture document, ignoring blank lines.
pub fn parse_fixture_jsonl(content: &str) -> Result<Vec<FixtureStep>> {
    let mut steps = Vec::new();
    for (idx, raw_line) in content.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let step = parse_fixture_line(line).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to parse fixture line {}: {err}", idx + 1),
            )
        })?;
        steps.push(step);
    }
    Ok(steps)
}

/// Resolves the scenario name from prompt content (`/mock <name>`) or advances the rotation.
pub fn resolve_scenario_name(
    content: &[ContentBlock],
    rotation_index: &mut usize,
) -> Result<String> {
    let first_text = content.iter().find_map(|block| match block {
        ContentBlock::Text { text } => Some(text.trim()),
        _ => None,
    });

    if let Some(text) = first_text
        && let Some(rest) = strip_mock_prefix(text)
    {
        let token = rest
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_end_matches(".jsonl");
        if token.is_empty()
            || token.contains('/')
            || token.contains('\\')
            || token.contains("..")
            || token.contains('\0')
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Invalid mock scenario name: '{token}'"),
            ));
        }
        return Ok(token.to_string());
    }

    let scenario = ROTATION_SCENARIOS[*rotation_index % ROTATION_SCENARIOS.len()];
    *rotation_index = rotation_index.wrapping_add(1);
    Ok(scenario.to_string())
}

fn strip_mock_prefix(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("/mock")?;
    if rest.is_empty() {
        return Some(rest);
    }
    if rest.starts_with(char::is_whitespace) {
        Some(rest.trim_start())
    } else {
        None
    }
}

/// Checks whether a step's optional `when` condition matches recorded permission decisions.
pub fn condition_matches(
    condition: Option<&StepCondition>,
    decisions: &HashMap<String, String>,
    request_options: &HashMap<String, Vec<PermissionOption>>,
) -> bool {
    let Some(cond) = condition else {
        return true;
    };
    let Some(chosen_id) = decisions.get(&cond.request_id) else {
        return false;
    };
    if chosen_id == &cond.option_id {
        return true;
    }

    // Semantic fallback when callers choose an option whose PermissionKind matches allow/deny.
    if let Some(options) = request_options.get(&cond.request_id)
        && let Some(chosen_opt) = options.iter().find(|opt| &opt.id == chosen_id)
    {
        return match cond.option_id.as_str() {
            "allow" => matches!(
                chosen_opt.kind,
                PermissionKind::AllowOnce | PermissionKind::AllowAlways
            ),
            "deny" => matches!(
                chosen_opt.kind,
                PermissionKind::RejectOnce | PermissionKind::RejectAlways
            ),
            _ => false,
        };
    }

    false
}

/// Loads and parses `<dir>/<scenario>.jsonl`.
pub fn load_scenario(dir: &Path, scenario: &str) -> Result<Vec<FixtureStep>> {
    let path = dir.join(format!("{scenario}.jsonl"));
    let content = fs::read_to_string(&path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Mock scenario '{scenario}' not found at {}", path.display()),
            )
        } else {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to read mock scenario '{}': {err}", path.display()),
            )
        }
    })?;
    parse_fixture_jsonl(&content)
}

/// Resolves the default directory containing `fixtures/sessions/*.jsonl`.
pub fn default_fixtures_dir() -> PathBuf {
    if let Some(env_dir) = std::env::var_os("BRAID_FIXTURES_DIR")
        && !env_dir.is_empty()
    {
        return PathBuf::from(env_dir);
    }

    let workspace_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/sessions");
    if workspace_dir.is_dir() {
        return workspace_dir;
    }

    PathBuf::from("fixtures/sessions")
}
