//! Read-only provider capability inventory aggregation and default fallback classification
//! (contract v1.40).
//!
//! Aggregates skills, MCP server connection statuses, and slash commands without ever
//! reading external credential files, tokens, or secret environment variables.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use braid_protocol::{CommandCategory, ProviderId, ProviderInventory, SkillItem, SlashCommand};
use braid_store::Store;

use crate::error::Result;
use crate::registry::ProviderRegistry;
use crate::support::{map_store_error, now_ms};
use crate::workspace::is_scratch_workspace_id;

const TAG_RULES: &[(&str, CommandCategory)] = &[
    ("[技能]", CommandCategory::Skill),
    ("[skill]", CommandCategory::Skill),
    ("[扩展]", CommandCategory::Extension),
    ("[插件]", CommandCategory::Extension),
    ("[extension]", CommandCategory::Extension),
    ("[ext]", CommandCategory::Extension),
    ("[plugin]", CommandCategory::Extension),
    ("[模板]", CommandCategory::Template),
    ("[template]", CommandCategory::Template),
    ("[项目]", CommandCategory::Project),
    ("[project]", CommandCategory::Project),
    ("[repo]", CommandCategory::Project),
    ("[内置]", CommandCategory::Builtin),
    ("[builtin]", CommandCategory::Builtin),
    ("[built-in]", CommandCategory::Builtin),
];

/// Strips a recognized leading category tag (e.g. `[技能]`, `[扩展]`, `[模板]`, `[内置]`)
/// from a slash command description and returns the remaining description with its tag category.
pub fn strip_category_prefix(description: &str) -> (&str, Option<CommandCategory>) {
    let trimmed = description.trim();
    for &(prefix, category) in TAG_RULES {
        if let Some(rest) = strip_prefix_case_insensitive(trimmed, prefix) {
            return (rest.trim_start(), Some(category));
        }
    }
    (trimmed, None)
}

fn strip_prefix_case_insensitive<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    if prefix.is_ascii() {
        let bytes = prefix.len();
        if input.len() >= bytes
            && input.is_char_boundary(bytes)
            && input[..bytes].eq_ignore_ascii_case(prefix)
        {
            return Some(&input[bytes..]);
        }
        None
    } else {
        input.strip_prefix(prefix)
    }
}

/// Classifies a [`SlashCommand`] into a [`CommandCategory`] using explicit description tags
/// first and command-name namespace conventions second.
pub fn classify_command(command: &SlashCommand) -> CommandCategory {
    if let (_, Some(category)) = strip_category_prefix(&command.description) {
        return category;
    }

    let bare = command.name.trim().trim_start_matches('/');
    if bare.contains("::") {
        return CommandCategory::Skill;
    }

    let lower = bare.to_ascii_lowercase();
    if lower.starts_with("project:") || lower.starts_with("repo:") {
        return CommandCategory::Project;
    }
    if lower.starts_with("ext:") || lower.starts_with("plugin:") || lower.starts_with("mcp:") {
        return CommandCategory::Extension;
    }

    CommandCategory::Builtin
}

/// Builds an honest fallback [`ProviderInventory`] purely from `list_commands` output.
///
/// Extracts commands classified as [`CommandCategory::Skill`] into `skills`, preserves
/// all commands in `commands`, and always sets `supports_mcp_inspection = false` with an
/// empty `mcp_servers` list so unsupported agents never fabricate MCP connection data.
pub fn build_fallback_inventory(
    provider_id: ProviderId,
    commands: Vec<SlashCommand>,
    fetched_at: i64,
) -> ProviderInventory {
    let mut skills = Vec::new();
    let mut seen_skills = HashSet::new();

    for command in &commands {
        let category = classify_command(command);
        if category != CommandCategory::Skill {
            continue;
        }
        let bare = command.name.trim().trim_start_matches('/');
        if bare.is_empty() || !seen_skills.insert(bare.to_ascii_lowercase()) {
            continue;
        }
        let (clean_desc, _) = strip_category_prefix(&command.description);
        let source = bare
            .split_once("::")
            .map(|(ns, _)| ns.trim())
            .filter(|ns| !ns.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| Some("skill".to_owned()));
        skills.push(SkillItem {
            name: bare.to_owned(),
            description: (!clean_desc.is_empty()).then(|| clean_desc.to_owned()),
            source,
            enabled: true,
            input_hint: command
                .input_hint
                .as_deref()
                .map(str::trim)
                .filter(|hint| !hint.is_empty())
                .map(ToOwned::to_owned),
        });
    }

    ProviderInventory {
        provider_id,
        skills,
        mcp_servers: Vec::new(),
        commands,
        supports_mcp_inspection: false,
        fetched_at,
    }
}

/// Resolves workspace scoping, checks provider enablement and activity locks, and queries
/// [`crate::provider::Provider::inventory`] for `provider_id`.
pub(crate) async fn provider_inventory(
    store: &Store,
    registry: &Arc<ProviderRegistry>,
    provider_id: &str,
    workspace_id: Option<&str>,
) -> Result<ProviderInventory> {
    let cwd = match workspace_id {
        Some(ws_id) if !is_scratch_workspace_id(ws_id) => match store
            .workspaces()
            .get(ws_id)
            .await
            .map_err(map_store_error)?
        {
            Some(ws) => {
                crate::ssh::ensure_provider_target(provider_id, ws.ssh_host_id.as_deref())?;
                Some(PathBuf::from(ws.path))
            }
            None => None,
        },
        _ => None,
    };

    let _activity = registry.try_activity(provider_id)?;
    if !registry.is_enabled(provider_id) {
        return Ok(ProviderInventory {
            provider_id: provider_id.to_owned(),
            skills: Vec::new(),
            mcp_servers: Vec::new(),
            commands: Vec::new(),
            supports_mcp_inspection: false,
            fetched_at: now_ms(),
        });
    }

    let provider = registry.get(provider_id)?;
    let inventory = provider.inventory(cwd.as_deref()).await?;
    if !registry.is_enabled(provider_id) {
        return Ok(ProviderInventory {
            provider_id: provider_id.to_owned(),
            skills: Vec::new(),
            mcp_servers: Vec::new(),
            commands: Vec::new(),
            supports_mcp_inspection: false,
            fetched_at: now_ms(),
        });
    }

    if !inventory.commands.is_empty() {
        registry.update_commands_cache(provider_id, cwd.as_deref(), inventory.commands.clone());
    }

    Ok(inventory)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use async_trait::async_trait;
    use braid_protocol::{
        McpServerItem, McpServerStatus, ModelInfo, ProviderCapabilities, ProviderInfo,
        ProviderStatus, ProviderUsage,
    };
    use braid_store::Store;

    use super::*;
    use crate::BraidCore;
    use crate::error::BraidError;
    use crate::provider::{EventSink, Provider, ProviderSession, SessionSpec};

    struct FallbackOnlyProvider {
        id: &'static str,
        commands: Vec<SlashCommand>,
    }

    #[async_trait]
    impl Provider for FallbackOnlyProvider {
        fn id(&self) -> ProviderId {
            self.id.into()
        }

        fn display_name(&self) -> &str {
            self.id
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id(),
                display_name: self.id.into(),
                status: ProviderStatus::Ready,
                version: Some("1.0.0".into()),
                executable: None,
                capabilities: ProviderCapabilities {
                    load_session: false,
                    set_model: false,
                    set_mode: false,
                    images: false,
                    slash_commands: true,
                    plan: false,
                    usage: false,
                },
                status_detail: None,
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }

        async fn list_commands(&self, _cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
            Ok(self.commands.clone())
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            _spec: SessionSpec,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Err(BraidError::not_implemented("start"))
        }

        async fn resume(
            &self,
            _spec: SessionSpec,
            _provider_session_id: &str,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Err(BraidError::not_implemented("resume"))
        }
    }

    struct CustomInventoryProvider {
        id: &'static str,
    }

    #[async_trait]
    impl Provider for CustomInventoryProvider {
        fn id(&self) -> ProviderId {
            self.id.into()
        }

        fn display_name(&self) -> &str {
            self.id
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id(),
                display_name: self.id.into(),
                status: ProviderStatus::Ready,
                version: Some("2.0.0".into()),
                executable: None,
                capabilities: ProviderCapabilities {
                    load_session: false,
                    set_model: false,
                    set_mode: false,
                    images: false,
                    slash_commands: true,
                    plan: false,
                    usage: false,
                },
                status_detail: None,
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn inventory(&self, cwd: Option<&Path>) -> Result<ProviderInventory> {
            Ok(ProviderInventory {
                provider_id: self.id(),
                skills: vec![SkillItem {
                    name: "deploy-check".into(),
                    description: Some(format!(
                        "Check workspace {:?}",
                        cwd.map(|p| p.to_string_lossy().into_owned())
                    )),
                    source: Some("repo".into()),
                    enabled: true,
                    input_hint: Some("[env]".into()),
                }],
                mcp_servers: vec![McpServerItem {
                    name: "context7".into(),
                    status: McpServerStatus::Connected,
                    tool_count: Some(3),
                    error: None,
                }],
                commands: vec![SlashCommand {
                    name: "compact".into(),
                    description: "Compact session".into(),
                    input_hint: None,
                }],
                supports_mcp_inspection: true,
                fetched_at: 42,
            })
        }

        async fn start(
            &self,
            _spec: SessionSpec,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Err(BraidError::not_implemented("start"))
        }

        async fn resume(
            &self,
            _spec: SessionSpec,
            _provider_session_id: &str,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Err(BraidError::not_implemented("resume"))
        }
    }

    #[test]
    fn classify_command_recognizes_prefixes_and_namespaces() {
        let cases = [
            ("deploy", "[技能] 部署检查", CommandCategory::Skill),
            ("lint", "[Skill] Lint workspace", CommandCategory::Skill),
            ("review", "[扩展] Pi 扩展命令", CommandCategory::Extension),
            ("fix", "[模板] 修复模板", CommandCategory::Template),
            ("bench", "[项目] 运行基准测试", CommandCategory::Project),
            ("compact", "[内置] 压缩上下文", CommandCategory::Builtin),
            (
                "stitch::generate-design",
                "生成界面方案",
                CommandCategory::Skill,
            ),
            ("project:check", "Run checks", CommandCategory::Project),
            ("plugin:lint", "Plugin lint", CommandCategory::Extension),
            ("plan", "规划步骤", CommandCategory::Builtin),
        ];

        for (name, desc, expected) in cases {
            let cmd = SlashCommand {
                name: name.into(),
                description: desc.into(),
                input_hint: None,
            };
            assert_eq!(
                classify_command(&cmd),
                expected,
                "command `{name}` (`{desc}`)"
            );
        }
    }

    #[test]
    fn fallback_inventory_extracts_skills_and_honestly_marks_mcp_unsupported() {
        let commands = vec![
            SlashCommand {
                name: "reload".into(),
                description: "[内置] 重新加载配置".into(),
                input_hint: None,
            },
            SlashCommand {
                name: "pi-review".into(),
                description: "[扩展] 审查当前改动".into(),
                input_hint: Some("[path]".into()),
            },
            SlashCommand {
                name: "bugfix".into(),
                description: "[模板] 生成修复计划".into(),
                input_hint: None,
            },
            SlashCommand {
                name: "release-notes".into(),
                description: "[技能] 生成发版说明".into(),
                input_hint: Some("<tag>".into()),
            },
            SlashCommand {
                name: "stitch::generate-design".into(),
                description: "生成界面方案".into(),
                input_hint: None,
            },
        ];

        let inv = build_fallback_inventory("pi".into(), commands.clone(), 123_456);
        assert_eq!(inv.provider_id, "pi");
        assert!(!inv.supports_mcp_inspection);
        assert!(inv.mcp_servers.is_empty());
        assert_eq!(inv.commands, commands);
        assert_eq!(inv.fetched_at, 123_456);
        assert_eq!(inv.skills.len(), 2);

        assert_eq!(inv.skills[0].name, "release-notes");
        assert_eq!(inv.skills[0].description.as_deref(), Some("生成发版说明"));
        assert_eq!(inv.skills[0].source.as_deref(), Some("skill"));
        assert!(inv.skills[0].enabled);
        assert_eq!(inv.skills[0].input_hint.as_deref(), Some("<tag>"));

        assert_eq!(inv.skills[1].name, "stitch::generate-design");
        assert_eq!(inv.skills[1].source.as_deref(), Some("stitch"));
    }

    #[tokio::test]
    async fn core_provider_inventory_uses_fallback_custom_override_and_disabled_guard() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store, None);

        core.register_provider(Arc::new(FallbackOnlyProvider {
            id: "pi",
            commands: vec![
                SlashCommand {
                    name: "compact".into(),
                    description: "[内置] 压缩上下文".into(),
                    input_hint: None,
                },
                SlashCommand {
                    name: "audit".into(),
                    description: "[技能] 执行安全巡检".into(),
                    input_hint: Some("[scope]".into()),
                },
            ],
        }));
        core.register_provider(Arc::new(CustomInventoryProvider { id: "codex" }));

        let ws_dir = dir.path().join("demo-ws");
        std::fs::create_dir_all(&ws_dir).unwrap();
        let ws = core.workspace_add(ws_dir.to_str().unwrap()).await.unwrap();

        // 1. Default fallback provider classifies skills and honestly marks MCP unsupported.
        let pi_inv = core
            .provider_inventory("pi", Some(&ws.id))
            .await
            .expect("pi inventory succeeds");
        assert_eq!(pi_inv.provider_id, "pi");
        assert!(!pi_inv.supports_mcp_inspection);
        assert!(pi_inv.mcp_servers.is_empty());
        assert_eq!(pi_inv.skills.len(), 1);
        assert_eq!(pi_inv.skills[0].name, "audit");
        assert_eq!(pi_inv.commands.len(), 2);

        // 2. Custom override provider returns MCP inspection + workspace-scoped skills.
        let codex_inv = core
            .provider_inventory("codex", Some(&ws.id))
            .await
            .expect("codex inventory succeeds");
        assert!(codex_inv.supports_mcp_inspection);
        assert_eq!(codex_inv.mcp_servers.len(), 1);
        assert_eq!(codex_inv.mcp_servers[0].name, "context7");
        assert_eq!(codex_inv.mcp_servers[0].status, McpServerStatus::Connected);
        assert!(
            codex_inv.skills[0]
                .description
                .as_deref()
                .unwrap_or_default()
                .contains("demo-ws")
        );

        // 3. Disabled provider returns empty inventory without probing.
        core.set_provider_enabled("codex", false);
        let disabled_inv = core
            .provider_inventory("codex", None)
            .await
            .expect("disabled provider returns empty inventory");
        assert!(!disabled_inv.supports_mcp_inspection);
        assert!(disabled_inv.skills.is_empty());
        assert!(disabled_inv.mcp_servers.is_empty());
        assert!(disabled_inv.commands.is_empty());

        // 4. Unknown provider returns NOT_FOUND.
        let err = core
            .provider_inventory("nonexistent", None)
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::NOT_FOUND);

        core.shutdown().await;
    }
}
