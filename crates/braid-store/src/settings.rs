use braid_protocol::{ApprovalPolicy, Density, Settings, Theme};
use rusqlite::{OptionalExtension, params};
use serde_json::Value;

use crate::{Database, Result, StoreError, json_column};

fn defaults() -> Settings {
    Settings {
        theme: Theme::Dark,
        density: Density::Compact,
        font_size: 13,
        enter_to_send: true,
        default_provider: None,
        default_approval_policy: ApprovalPolicy::Ask,
        max_concurrent_tasks: 0,
        idle_reclaim_minutes: 30,
        external_editor: None,
        raw_log_retention_days: 0,
        locale: "zh-CN".into(),
        onboarded: false,
        close_to_tray: true,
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
}
