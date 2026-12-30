//! Model, effort, approval policy, and mode conversion helpers for Codex.

use braid_protocol::{ApprovalPolicy, Effort, ModeInfo, ModelInfo};
use serde_json::{Value, json};

use crate::types::CodexModel;

/// Default Codex collaboration mode.
pub const MODE_DEFAULT: &str = "default";

/// Codex planning collaboration mode (`collaborationMode.mode = "plan"`).
pub const MODE_PLAN: &str = "plan";

/// Compatibility alias switching the thread to `on-request` + `workspaceWrite`.
pub const MODE_ACCEPT_EDITS: &str = "accept-edits";

/// Compatibility alias switching the thread sandbox to `readOnly`.
pub const MODE_READ_ONLY: &str = "read-only";

/// Converts a Braid [`Effort`] into the reasoning effort string expected by Codex.
pub fn effort_to_codex_value(effort: &Effort) -> &'static str {
    match effort {
        Effort::Low => "low",
        Effort::Medium => "medium",
        Effort::High => "high",
        Effort::XHigh => "xhigh",
        Effort::Max => "max",
    }
}

/// Parses a Codex reasoning effort string into a Braid [`Effort`].
///
/// Codex-only levels not present in Braid's enum (`"none"`, `"minimal"`, `"ultra"`,
/// `"persistent"`) return `None`.
pub fn parse_codex_effort(value: &str) -> Option<Effort> {
    match value.trim().to_ascii_lowercase().as_str() {
        "low" => Some(Effort::Low),
        "medium" => Some(Effort::Medium),
        "high" => Some(Effort::High),
        "xhigh" | "extra" => Some(Effort::XHigh),
        "max" => Some(Effort::Max),
        _ => None,
    }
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

/// Converts raw `model/list` entries from Codex into Braid [`ModelInfo`] items.
///
/// Hidden models are omitted, reasoning efforts are filtered to Braid's supported
/// [`Effort`] set and sorted ascending, and if no model is flagged `isDefault` the
/// first visible model is marked default.
pub fn convert_codex_models(raw: &[CodexModel]) -> Vec<ModelInfo> {
    let mut out = Vec::new();
    for entry in raw {
        if entry.hidden {
            continue;
        }
        let id = if !entry.id.trim().is_empty() {
            entry.id.trim().to_string()
        } else if !entry.model.trim().is_empty() {
            entry.model.trim().to_string()
        } else {
            continue;
        };
        let display_name = if !entry.display_name.trim().is_empty() {
            entry.display_name.trim().to_string()
        } else {
            id.clone()
        };

        let mut efforts = Vec::new();
        for opt in &entry.supported_reasoning_efforts {
            if let Some(eff) = parse_codex_effort(&opt.reasoning_effort)
                && !efforts.contains(&eff)
            {
                efforts.push(eff);
            }
        }
        efforts.sort_by_key(effort_rank);

        out.push(ModelInfo {
            id,
            display_name,
            efforts,
            is_default: entry.is_default,
        });
    }

    if !out.is_empty() && !out.iter().any(|m| m.is_default) {
        out[0].is_default = true;
    }
    out
}

/// Builds a deduplicated [`ModelInfo`] list from custom model IDs configured on an active
/// third-party Codex gateway profile (preserving declared order and marking the first default).
pub fn build_custom_codex_models(custom_models: &[String]) -> Vec<ModelInfo> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in custom_models {
        let id = raw.trim();
        if id.is_empty() || !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        out.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            efforts: vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh],
            is_default: out.is_empty(),
        });
    }
    out
}

/// Returns the user-selectable Codex collaboration modes advertised in `SessionStarted`.
pub fn default_codex_modes() -> Vec<ModeInfo> {
    vec![
        ModeInfo {
            id: MODE_DEFAULT.to_string(),
            display_name: "Default".to_string(),
            description: Some("按任务审批策略执行".to_string()),
        },
        ModeInfo {
            id: MODE_PLAN.to_string(),
            display_name: "Plan".to_string(),
            description: Some("规划模式：先输出结构化计划再实施".to_string()),
        },
    ]
}

/// Codex approval policy and sandbox pair corresponding to a Braid [`ApprovalPolicy`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodexPolicyMapping {
    /// `AskForApproval` wire value (`"untrusted"` | `"on-request"` | `"never"`).
    pub approval_policy: &'static str,
    /// `SandboxMode` wire value for `thread/start` and `thread/resume`
    /// (`"read-only"` | `"workspace-write"` | `"danger-full-access"`).
    pub sandbox_mode: &'static str,
}

impl CodexPolicyMapping {
    /// Maps a Braid [`ApprovalPolicy`] to Codex `approvalPolicy` and `sandbox` settings.
    pub fn from_braid(policy: &ApprovalPolicy) -> Self {
        match policy {
            ApprovalPolicy::Ask => Self {
                approval_policy: "untrusted",
                sandbox_mode: "workspace-write",
            },
            ApprovalPolicy::AutoEdit => Self {
                approval_policy: "on-request",
                sandbox_mode: "workspace-write",
            },
            ApprovalPolicy::FullAuto => Self {
                approval_policy: "never",
                sandbox_mode: "danger-full-access",
            },
        }
    }

    /// Converts `sandbox_mode` into the tagged `SandboxPolicy` JSON object expected by
    /// `turn/start` and `thread/settings/update`.
    pub fn sandbox_policy_json(&self) -> Value {
        self.sandbox_policy_json_with_roots(&[])
    }

    /// Converts `sandbox_mode` into a tagged `SandboxPolicy` JSON object, forwarding
    /// workspace `additional_dirs` as `writableRoots` under `workspaceWrite`.
    pub fn sandbox_policy_json_with_roots(&self, additional_dirs: &[String]) -> Value {
        match self.sandbox_mode {
            "danger-full-access" => json!({ "type": "dangerFullAccess" }),
            "read-only" => json!({ "type": "readOnly" }),
            _ if additional_dirs.is_empty() => json!({ "type": "workspaceWrite" }),
            _ => json!({
                "type": "workspaceWrite",
                "writableRoots": additional_dirs,
            }),
        }
    }
}

/// Normalizes an optional initial mode string from [`braid_core::provider::SessionSpec`].
pub fn normalize_initial_mode(mode: Option<&str>) -> String {
    match mode.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) if m.eq_ignore_ascii_case(MODE_PLAN) => MODE_PLAN.to_string(),
        Some(m) if m.eq_ignore_ascii_case(MODE_READ_ONLY) => MODE_READ_ONLY.to_string(),
        Some(m) if m.eq_ignore_ascii_case(MODE_ACCEPT_EDITS) => MODE_ACCEPT_EDITS.to_string(),
        _ => MODE_DEFAULT.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ReasoningEffortOption;

    #[test]
    fn converts_models_filtering_hidden_and_unsupported_efforts() {
        let raw = vec![
            CodexModel {
                id: "hidden/model".into(),
                model: "hidden/model".into(),
                display_name: "Hidden".into(),
                description: String::new(),
                hidden: true,
                supported_reasoning_efforts: vec![],
                default_reasoning_effort: None,
                is_default: true,
            },
            CodexModel {
                id: "codex/gpt-6.2-sol".into(),
                model: "codex/gpt-6.2-sol".into(),
                display_name: "GPT-6.2-Sol".into(),
                description: String::new(),
                hidden: false,
                supported_reasoning_efforts: vec![
                    ReasoningEffortOption {
                        reasoning_effort: "none".into(),
                        description: String::new(),
                    },
                    ReasoningEffortOption {
                        reasoning_effort: "xhigh".into(),
                        description: String::new(),
                    },
                    ReasoningEffortOption {
                        reasoning_effort: "low".into(),
                        description: String::new(),
                    },
                    ReasoningEffortOption {
                        reasoning_effort: "ultra".into(),
                        description: String::new(),
                    },
                    ReasoningEffortOption {
                        reasoning_effort: "max".into(),
                        description: String::new(),
                    },
                ],
                default_reasoning_effort: Some("low".into()),
                is_default: false,
            },
        ];

        let converted = convert_codex_models(&raw);
        assert_eq!(converted.len(), 1);
        assert_eq!(converted[0].id, "codex/gpt-6.2-sol");
        assert_eq!(converted[0].display_name, "GPT-6.2-Sol");
        assert_eq!(
            converted[0].efforts,
            vec![Effort::Low, Effort::XHigh, Effort::Max]
        );
        assert!(converted[0].is_default);
    }

    #[test]
    fn maps_approval_policies_to_codex_settings() {
        let ask = CodexPolicyMapping::from_braid(&ApprovalPolicy::Ask);
        assert_eq!(ask.approval_policy, "untrusted");
        assert_eq!(ask.sandbox_mode, "workspace-write");
        assert_eq!(ask.sandbox_policy_json(), json!({"type": "workspaceWrite"}));

        let auto_edit = CodexPolicyMapping::from_braid(&ApprovalPolicy::AutoEdit);
        assert_eq!(auto_edit.approval_policy, "on-request");
        assert_eq!(auto_edit.sandbox_mode, "workspace-write");

        let full_auto = CodexPolicyMapping::from_braid(&ApprovalPolicy::FullAuto);
        assert_eq!(full_auto.approval_policy, "never");
        assert_eq!(full_auto.sandbox_mode, "danger-full-access");
        assert_eq!(
            full_auto.sandbox_policy_json(),
            json!({"type": "dangerFullAccess"})
        );

        let extras = vec!["/work/shared".to_string(), "/work/文档 目录".to_string()];
        assert_eq!(
            ask.sandbox_policy_json_with_roots(&extras),
            json!({
                "type": "workspaceWrite",
                "writableRoots": ["/work/shared", "/work/文档 目录"]
            })
        );
        assert_eq!(
            full_auto.sandbox_policy_json_with_roots(&extras),
            json!({"type": "dangerFullAccess"})
        );
    }
}
