use std::collections::BTreeMap;

use braid_protocol::{
    ApprovalPolicy, BoardViewMode, ConversationDensity, Density, DiffViewMode, MergeStrategy,
    Settings, Theme,
};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;

use crate::{Database, Result, StoreError, json_column};

fn defaults() -> Settings {
    Settings {
        theme: Theme::System,
        density: Density::Compact,
        font_size: 13,
        enter_to_send: true,
        default_provider: None,
        default_approval_policy: ApprovalPolicy::Ask,
        max_concurrent_tasks: 0,
        idle_reclaim_minutes: 30,
        external_editor: None,
        raw_log_retention_days: 14,
        locale: "zh-CN".into(),
        onboarded: false,
        close_to_tray: true,
        conversation_density: ConversationDensity::Compact,
        default_board_view: BoardViewMode::Columns,
        default_diff_mode: DiffViewMode::Unified,
        default_use_worktree: false,
        default_merge_strategy: MergeStrategy::NoFf,
        auto_check_updates: true,
        default_model: None,
        default_effort: None,
        worktree_root: None,
        custom_shortcuts: BTreeMap::new(),
    }
}

/// Application-wide preferences stored as one JSON value per setting key.
pub struct SettingsRepository<'a>(pub(crate) &'a Database);

impl SettingsRepository<'_> {
    /// Loads the saved preferences, filling any missing keys from the application defaults.
    pub async fn get(&self) -> Result<Settings> {
        self.0
            .run(|db| {
                let mut merged = serde_json::to_value(defaults())?;
                let mut statement = db.prepare("SELECT key, value FROM settings")?;
                let mut rows = statement.query([])?;
                while let Some(row) = rows.next()? {
                    let key: String = row.get("key")?;
                    if let Some(value) = merged.get_mut(&key) {
                        *value = json_column(row, "value")?;
                    }
                }
                Ok(serde_json::from_value(merged)?)
            })
            .await
    }

    /// Saves all known preference keys atomically.
    pub async fn set(&self, settings: &Settings) -> Result<()> {
        let settings = settings.clone();
        self.0
            .run(move |db| {
                let Value::Object(fields) = serde_json::to_value(settings)? else {
                    return Err(StoreError::JsonShape("a settings object"));
                };
                let transaction = db.transaction()?;
                {
                    let mut statement = transaction.prepare(
                        "INSERT INTO settings (key, value) VALUES (?1, ?2)
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                    )?;
                    for (key, value) in fields {
                        statement.execute(params![key, serde_json::to_string(&value)?])?;
                    }
                }
                transaction.commit()?;
                Ok(())
            })
            .await
    }
}

/// Arbitrary per-provider JSON, keyed by provider ID.
pub struct ProviderConfigs<'a>(pub(crate) &'a Database);

impl ProviderConfigs<'_> {
    /// Returns the stored JSON for a provider if a row exists.
    pub async fn get(&self, provider_id: &str) -> Result<Option<Value>> {
        let provider_id = provider_id.to_owned();
        self.0
            .run(move |db| {
                Ok(db
                    .query_row(
                        "SELECT config_json FROM provider_configs WHERE provider_id = ?1",
                        [provider_id],
                        |row| json_column(row, "config_json"),
                    )
                    .optional()?)
            })
            .await
    }

    /// Replaces the provider's JSON configuration.
    pub async fn set(&self, provider_id: &str, config: &Value) -> Result<()> {
        let provider_id = provider_id.to_owned();
        let config = config.clone();
        self.0
            .run(move |db| {
                db.execute(
                    "INSERT INTO provider_configs (provider_id, config_json) VALUES (?1, ?2)
                 ON CONFLICT (provider_id) DO UPDATE SET config_json = excluded.config_json",
                    params![provider_id, serde_json::to_string(&config)?],
                )?;
                Ok(())
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use braid_protocol::Effort;

    #[tokio::test]
    async fn session_defaults_are_compatible_and_round_trip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store
            .db
            .run(|db| {
                db.execute(
                    "INSERT INTO settings VALUES ('defaultProvider', '\"codex\"')",
                    [],
                )?;
                Ok(())
            })
            .await?;

        let mut settings = store.settings().get().await?;
        assert_eq!(settings.default_provider.as_deref(), Some("codex"));
        assert_eq!(settings.default_model, None);
        assert_eq!(settings.default_effort, None);

        let mut legacy_json = serde_json::to_value(&settings)?;
        let fields = legacy_json.as_object_mut().expect("settings object");
        fields.remove("defaultModel");
        fields.remove("defaultEffort");
        assert_eq!(serde_json::from_value::<Settings>(legacy_json)?, settings);

        settings.default_model = Some("gpt-5.5".into());
        settings.default_effort = Some(Effort::XHigh);
        store.settings().set(&settings).await?;
        drop(store);
        let reopened = Store::open_in(dir.path()).await?;
        assert_eq!(reopened.settings().get().await?, settings);

        settings.default_model = None;
        settings.default_effort = None;
        reopened.settings().set(&settings).await?;
        assert_eq!(reopened.settings().get().await?, settings);
        Ok(())
    }

    #[tokio::test]
    async fn close_to_tray_defaults_to_true_in_legacy_settings() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open_in(directory.path()).await?;
        assert!(store.settings().get().await?.close_to_tray);

        store
            .db
            .run(|db| {
                db.execute("INSERT INTO settings VALUES ('fontSize', '16')", [])?;
                Ok(())
            })
            .await?;
        let mut settings = store.settings().get().await?;
        assert_eq!(settings.font_size, 16);
        assert!(settings.close_to_tray);

        let mut legacy_json = serde_json::to_value(&settings)?;
        legacy_json.as_object_mut().unwrap().remove("closeToTray");
        assert!(serde_json::from_value::<Settings>(legacy_json)?.close_to_tray);

        settings.close_to_tray = false;
        store.settings().set(&settings).await?;
        let reopened = Store::open_in(directory.path()).await?;
        assert!(!reopened.settings().get().await?.close_to_tray);
        Ok(())
    }

    #[tokio::test]
    async fn legacy_settings_without_conversation_density_default_to_compact() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Database::open(crate::DataPaths::from_dir(dir.path())).await?;
        let repo = SettingsRepository(&db);

        // Fresh database defaults to Compact.
        let initial = repo.get().await?;
        assert_eq!(initial.conversation_density, ConversationDensity::Compact);

        // Legacy database rows written before WP-58 have no conversationDensity key.
        db.run(|conn| {
            conn.execute_batch(
                r#"INSERT INTO settings (key, value) VALUES
                    ('theme', '"light"'),
                    ('density', '"comfortable"'),
                    ('fontSize', '14'),
                    ('onboarded', 'true');"#,
            )?;
            Ok(())
        })
        .await?;

        let legacy = repo.get().await?;
        assert_eq!(legacy.conversation_density, ConversationDensity::Compact);
        assert_eq!(legacy.theme, Theme::Light);
        assert_eq!(legacy.font_size, 14);
        assert!(legacy.onboarded);

        // Saving Balanced / Detailed round-trips cleanly.
        let updated = Settings {
            conversation_density: ConversationDensity::Detailed,
            ..legacy
        };
        repo.set(&updated).await?;
        assert_eq!(
            repo.get().await?.conversation_density,
            ConversationDensity::Detailed
        );

        let balanced = Settings {
            conversation_density: ConversationDensity::Balanced,
            ..updated
        };
        repo.set(&balanced).await?;
        assert_eq!(
            repo.get().await?.conversation_density,
            ConversationDensity::Balanced
        );
        Ok(())
    }

    #[test]
    fn settings_json_missing_conversation_density_deserializes_as_compact() {
        let legacy_json = serde_json::json!({
            "theme": "dark",
            "density": "compact",
            "fontSize": 13,
            "enterToSend": true,
            "defaultProvider": null,
            "defaultApprovalPolicy": "ask",
            "maxConcurrentTasks": 0,
            "idleReclaimMinutes": 30,
            "externalEditor": null,
            "rawLogRetentionDays": 0,
            "locale": "zh-CN",
            "onboarded": true
        });
        let parsed: Settings = serde_json::from_value(legacy_json).expect("deserialize legacy");
        assert_eq!(parsed.conversation_density, ConversationDensity::Compact);
    }

    #[tokio::test]
    async fn wp60_settings_default_in_legacy_db_and_json_and_round_trip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;

        // Fresh database returns WP-60 defaults.
        let initial = store.settings().get().await?;
        assert_eq!(initial.default_board_view, BoardViewMode::Columns);
        assert_eq!(initial.default_diff_mode, DiffViewMode::Unified);
        assert!(!initial.default_use_worktree);
        assert_eq!(initial.default_merge_strategy, MergeStrategy::NoFf);
        assert!(initial.auto_check_updates);

        // Legacy database rows written before WP-60 have none of the 5 new keys.
        store
            .db
            .run(|conn| {
                conn.execute_batch(
                    r#"INSERT INTO settings (key, value) VALUES
                        ('theme', '"light"'),
                        ('fontSize', '15'),
                        ('conversationDensity', '"balanced"');"#,
                )?;
                Ok(())
            })
            .await?;

        let legacy_db = store.settings().get().await?;
        assert_eq!(legacy_db.theme, Theme::Light);
        assert_eq!(legacy_db.font_size, 15);
        assert_eq!(
            legacy_db.conversation_density,
            ConversationDensity::Balanced
        );
        assert_eq!(legacy_db.default_board_view, BoardViewMode::Columns);
        assert_eq!(legacy_db.default_diff_mode, DiffViewMode::Unified);
        assert!(!legacy_db.default_use_worktree);
        assert_eq!(legacy_db.default_merge_strategy, MergeStrategy::NoFf);
        assert!(legacy_db.auto_check_updates);

        // Legacy JSON missing all 5 new fields deserializes with exact defaults.
        let mut legacy_json = serde_json::to_value(&legacy_db)?;
        let obj = legacy_json.as_object_mut().expect("settings object");
        for key in [
            "defaultBoardView",
            "defaultDiffMode",
            "defaultUseWorktree",
            "defaultMergeStrategy",
            "autoCheckUpdates",
        ] {
            obj.remove(key);
        }
        let parsed: Settings = serde_json::from_value(legacy_json)?;
        assert_eq!(parsed.default_board_view, BoardViewMode::Columns);
        assert_eq!(parsed.default_diff_mode, DiffViewMode::Unified);
        assert!(!parsed.default_use_worktree);
        assert_eq!(parsed.default_merge_strategy, MergeStrategy::NoFf);
        assert!(parsed.auto_check_updates);

        // Round-trip non-default values across store reopen.
        let updated = Settings {
            default_board_view: BoardViewMode::Table,
            default_diff_mode: DiffViewMode::Split,
            default_use_worktree: true,
            default_merge_strategy: MergeStrategy::Squash,
            auto_check_updates: false,
            ..legacy_db
        };
        store.settings().set(&updated).await?;
        drop(store);

        let reopened = Store::open_in(dir.path()).await?;
        let reloaded = reopened.settings().get().await?;
        assert_eq!(reloaded.default_board_view, BoardViewMode::Table);
        assert_eq!(reloaded.default_diff_mode, DiffViewMode::Split);
        assert!(reloaded.default_use_worktree);
        assert_eq!(reloaded.default_merge_strategy, MergeStrategy::Squash);
        assert!(!reloaded.auto_check_updates);
        Ok(())
    }

    #[tokio::test]
    async fn new_defaults_preserve_explicit_theme_and_unlimited_retention() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let mut settings = store.settings().get().await?;
        assert_eq!(settings.theme, Theme::System);
        assert_eq!(settings.raw_log_retention_days, 14);
        settings.theme = Theme::Dark;
        settings.raw_log_retention_days = 0;
        store.settings().set(&settings).await?;
        drop(store);
        let reopened = Store::open_in(dir.path()).await?;
        assert_eq!(reopened.settings().get().await?, settings);
        Ok(())
    }

    #[tokio::test]
    async fn wp76_worktree_root_and_custom_shortcuts_backfill_and_round_trip() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;

        // Fresh store returns default None & empty map.
        let initial = store.settings().get().await?;
        assert_eq!(initial.worktree_root, None);
        assert!(initial.custom_shortcuts.is_empty());

        // Legacy database missing worktreeRoot and customShortcuts keys backfills defaults.
        store
            .db
            .run(|conn| {
                conn.execute_batch(
                    r#"INSERT INTO settings (key, value) VALUES
                        ('theme', '"light"'),
                        ('fontSize', '14');"#,
                )?;
                Ok(())
            })
            .await?;

        let legacy_db = store.settings().get().await?;
        assert_eq!(legacy_db.theme, Theme::Light);
        assert_eq!(legacy_db.worktree_root, None);
        assert!(legacy_db.custom_shortcuts.is_empty());

        // Legacy JSON missing both keys deserializes cleanly.
        let mut legacy_json = serde_json::to_value(&legacy_db)?;
        let obj = legacy_json.as_object_mut().expect("settings object");
        obj.remove("worktreeRoot");
        obj.remove("customShortcuts");
        let parsed: Settings = serde_json::from_value(legacy_json)?;
        assert_eq!(parsed.worktree_root, None);
        assert!(parsed.custom_shortcuts.is_empty());

        // Non-default values round-trip across store reopen.
        let mut custom_shortcuts = BTreeMap::new();
        custom_shortcuts.insert("shell.palette".into(), "Ctrl+Shift+P".into());
        custom_shortcuts.insert("shell.sidebar".into(), "Alt+B".into());
        let updated = Settings {
            worktree_root: Some("D:\\我的工作树\\braid".into()),
            custom_shortcuts,
            ..legacy_db
        };
        store.settings().set(&updated).await?;
        drop(store);

        let reopened = Store::open_in(dir.path()).await?;
        let reloaded = reopened.settings().get().await?;
        assert_eq!(
            reloaded.worktree_root.as_deref(),
            Some("D:\\我的工作树\\braid")
        );
        assert_eq!(
            reloaded
                .custom_shortcuts
                .get("shell.palette")
                .map(String::as_str),
            Some("Ctrl+Shift+P")
        );
        assert_eq!(
            reloaded
                .custom_shortcuts
                .get("shell.sidebar")
                .map(String::as_str),
            Some("Alt+B")
        );

        // Clearing back to defaults persists cleanly.
        let cleared = Settings {
            worktree_root: None,
            custom_shortcuts: BTreeMap::new(),
            ..reloaded
        };
        reopened.settings().set(&cleared).await?;
        let final_state = reopened.settings().get().await?;
        assert_eq!(final_state.worktree_root, None);
        assert!(final_state.custom_shortcuts.is_empty());
        Ok(())
    }
}
