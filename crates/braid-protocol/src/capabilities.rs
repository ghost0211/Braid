//! Domain types and IPC DTOs for read-only agent capability inventory (contract v1.40).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ProviderId, SlashCommand};

fn default_skill_enabled() -> bool {
    true
}

/// A single skill exposed by an agent adapter (e.g., Codex `skills/list` or fallback skill tags).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillItem {
    /// Stable skill name (without leading `/`).
    pub name: String,
    /// Short human-readable description of what the skill does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    /// Origin scope or plugin source (e.g., `"user"`, `"repo"`, `"project"`, `"skill"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub source: Option<String>,
    /// Whether the skill is currently enabled by the agent.
    #[serde(default = "default_skill_enabled")]
    pub enabled: bool,
    /// Optional argument or prompt hint displayed in completion and inventory views.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub input_hint: Option<String>,
}

/// Connection health state of an MCP server reported by an agent.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum McpServerStatus {
    Connected,
    Failed,
    Disconnected,
    #[default]
    Unknown,
}

/// Read-only status summary of one configured MCP server (never includes credentials or tokens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpServerItem {
    /// Configured MCP server name.
    pub name: String,
    /// Observed connection health state.
    #[serde(default)]
    pub status: McpServerStatus,
    /// Number of tools advertised by the server when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tool_count: Option<u32>,
    /// Optional non-secret connection or discovery failure message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
}

/// Logical category of a slash command for grouping and badge display.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CommandCategory {
    #[default]
    Builtin,
    Project,
    Skill,
    Extension,
    Template,
}

/// Aggregated read-only capability snapshot returned by `provider_inventory`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInventory {
    /// Provider identifier that produced this inventory.
    pub provider_id: ProviderId,
    /// Discovered skills (including disabled skills when reported by the agent).
    #[serde(default)]
    pub skills: Vec<SkillItem>,
    /// Observed MCP server connection statuses (empty when unsupported or none configured).
    #[serde(default)]
    pub mcp_servers: Vec<McpServerItem>,
    /// Available slash commands.
    #[serde(default)]
    pub commands: Vec<SlashCommand>,
    /// Whether the provider exposes MCP server inspection (`false` means unsupported, never fabricated).
    #[serde(default)]
    pub supports_mcp_inspection: bool,
    /// Epoch timestamp in milliseconds when this snapshot was collected.
    #[serde(default)]
    pub fetched_at: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_inventory_defaults_and_camel_case_roundtrip() {
        let minimal: ProviderInventory =
            serde_json::from_str(r#"{"providerId":"agy"}"#).expect("minimal inventory parses");
        assert_eq!(minimal.provider_id, "agy");
        assert!(minimal.skills.is_empty());
        assert!(minimal.mcp_servers.is_empty());
        assert!(minimal.commands.is_empty());
        assert!(!minimal.supports_mcp_inspection);
        assert_eq!(minimal.fetched_at, 0);

        let minimal_skill: SkillItem =
            serde_json::from_str(r#"{"name":"review-pr"}"#).expect("minimal skill parses");
        assert_eq!(minimal_skill.name, "review-pr");
        assert!(minimal_skill.enabled);
        assert_eq!(minimal_skill.description, None);
        assert_eq!(minimal_skill.source, None);
        assert_eq!(minimal_skill.input_hint, None);

        let full = ProviderInventory {
            provider_id: "codex".into(),
            skills: vec![SkillItem {
                name: "review-pr".into(),
                description: Some("Review pull requests".into()),
                source: Some("user".into()),
                enabled: true,
                input_hint: Some("[pr-number]".into()),
            }],
            mcp_servers: vec![
                McpServerItem {
                    name: "context7".into(),
                    status: McpServerStatus::Connected,
                    tool_count: Some(4),
                    error: None,
                },
                McpServerItem {
                    name: "broken-db".into(),
                    status: McpServerStatus::Failed,
                    tool_count: None,
                    error: Some("connection refused".into()),
                },
            ],
            commands: vec![SlashCommand {
                name: "compact".into(),
                description: "Compress context".into(),
                input_hint: None,
            }],
            supports_mcp_inspection: true,
            fetched_at: 1_766_000_000_000,
        };

        let value = serde_json::to_value(&full).expect("serialize full inventory");
        assert_eq!(value["providerId"], "codex");
        assert_eq!(value["supportsMcpInspection"], true);
        assert_eq!(value["fetchedAt"], 1_766_000_000_000_i64);
        assert_eq!(value["skills"][0]["inputHint"], "[pr-number]");
        assert_eq!(value["mcpServers"][0]["status"], "connected");
        assert_eq!(value["mcpServers"][0]["toolCount"], 4);
        assert!(value["mcpServers"][0].get("error").is_none());
        assert_eq!(value["mcpServers"][1]["status"], "failed");
        assert_eq!(value["mcpServers"][1]["error"], "connection refused");

        let back: ProviderInventory =
            serde_json::from_value(value).expect("deserialize full inventory");
        assert_eq!(back, full);
    }

    #[test]
    fn command_category_and_mcp_status_camel_case() {
        assert_eq!(
            serde_json::to_value(CommandCategory::Builtin).unwrap(),
            "builtin"
        );
        assert_eq!(
            serde_json::to_value(CommandCategory::Project).unwrap(),
            "project"
        );
        assert_eq!(
            serde_json::to_value(CommandCategory::Skill).unwrap(),
            "skill"
        );
        assert_eq!(
            serde_json::to_value(CommandCategory::Extension).unwrap(),
            "extension"
        );
        assert_eq!(
            serde_json::to_value(CommandCategory::Template).unwrap(),
            "template"
        );

        assert_eq!(
            serde_json::to_value(McpServerStatus::Disconnected).unwrap(),
            "disconnected"
        );
        assert_eq!(
            serde_json::to_value(McpServerStatus::Unknown).unwrap(),
            "unknown"
        );
    }
}
