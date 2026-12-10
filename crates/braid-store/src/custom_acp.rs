use braid_protocol::CustomAcpProviderConfig;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use crate::{Database, Result, json_column};

const KEY: &str = "custom_acp_providers";

fn provider_id_for(config: &CustomAcpProviderConfig) -> String {
    match config
        .ssh_host_id
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
    {
        Some(host_id) => format!("ssh:{host_id}:acp:{}", config.id),
        None => format!("acp:{}", config.id),
    }
}

/// User-defined ACP agents stored independently of application preferences.
pub struct CustomAcpProviders<'a>(pub(crate) &'a Database);

impl CustomAcpProviders<'_> {
    /// Lists saved agents in insertion order.
    pub async fn list(&self) -> Result<Vec<CustomAcpProviderConfig>> {
        self.0.run(|db| read_configs(db)).await
    }

    /// Loads a saved agent by its unprefixed ID.
    pub async fn get(&self, id: &str) -> Result<Option<CustomAcpProviderConfig>> {
        Ok(self
            .list()
            .await?
            .into_iter()
            .find(|config| config.id == id))
    }

    /// Inserts a definition or updates it in place.
    pub async fn upsert(&self, config: &CustomAcpProviderConfig) -> Result<()> {
        self.write(config, None).await
    }

    /// Saves a definition and its provider settings in the same transaction.
    pub async fn upsert_with_provider_settings(
        &self,
        config: &CustomAcpProviderConfig,
        provider_settings: &Value,
    ) -> Result<()> {
        self.write(config, Some(provider_settings)).await
    }

    async fn write(
        &self,
        config: &CustomAcpProviderConfig,
        provider_settings: Option<&Value>,
    ) -> Result<()> {
        let config = config.clone();
        let provider_settings = provider_settings.cloned();
        self.0
            .run(move |db| {
                let tx = db.transaction()?;
                let mut configs = read_configs(&tx)?;
                let new_provider_id = provider_id_for(&config);
                let old_provider_id = configs
                    .iter()
                    .find(|item| item.id == config.id)
                    .map(provider_id_for);
                if let Some(old_id) = old_provider_id
                    && old_id != new_provider_id
                {
                    tx.execute(
                        "DELETE FROM provider_configs WHERE provider_id = ?1",
                        [old_id],
                    )?;
                }
                if let Some(settings) = provider_settings {
                    tx.execute(
                        "INSERT INTO provider_configs (provider_id, config_json) VALUES (?1, ?2)
                     ON CONFLICT (provider_id) DO UPDATE SET config_json = excluded.config_json",
                        params![new_provider_id, serde_json::to_string(&settings)?],
                    )?;
                }
                if let Some(existing) = configs.iter_mut().find(|item| item.id == config.id) {
                    *existing = config;
                } else {
                    configs.push(config);
                }
                write_configs(&tx, &configs)?;
                tx.commit()?;
                Ok(())
            })
            .await
    }

    /// Removes the definition and its provider settings while preserving task history.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                let tx = db.transaction()?;
                let mut configs = read_configs(&tx)?;
                let removed_provider_id = configs
                    .iter()
                    .find(|config| config.id == id)
                    .map(provider_id_for);
                let len = configs.len();
                configs.retain(|config| config.id != id);
                if configs.len() == len {
                    return Ok(false);
                }
                write_configs(&tx, &configs)?;
                if let Some(provider_id) = removed_provider_id {
                    tx.execute(
                        "DELETE FROM provider_configs WHERE provider_id = ?1",
                        [provider_id],
                    )?;
                }
                tx.execute(
                    "DELETE FROM provider_configs WHERE provider_id = ?1",
                    [format!("acp:{id}")],
                )?;
                tx.commit()?;
                Ok(true)
            })
            .await
    }
}

fn read_configs(db: &Connection) -> Result<Vec<CustomAcpProviderConfig>> {
    Ok(db
        .query_row("SELECT value FROM settings WHERE key = ?1", [KEY], |row| {
            json_column(row, "value")
        })
        .optional()?
        .unwrap_or_default())
}

fn write_configs(db: &Connection, configs: &[CustomAcpProviderConfig]) -> Result<()> {
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![KEY, serde_json::to_string(configs)?],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    fn config(id: &str) -> CustomAcpProviderConfig {
        CustomAcpProviderConfig {
            id: id.into(),
            display_name: format!("Agent {id}"),
            command: "agent".into(),
            args: vec!["acp".into()],
            env: vec![],
            process_mode: Default::default(),
            enabled: true,
            ssh_host_id: None,
        }
    }

    #[tokio::test]
    async fn custom_acp_without_setting_is_empty() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.custom_acp_providers();
        let settings = store.settings().get().await?;
        store.settings().set(&settings).await?;
        assert!(repo.list().await?.is_empty());
        assert!(repo.get("missing").await?.is_none());
        assert!(!repo.delete("missing").await?);
        Ok(())
    }

    #[tokio::test]
    async fn custom_acp_crud_preserves_order_and_preferences() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let mut preferences = store.settings().get().await?;
        preferences.default_model = Some("example".into());
        let repo = store.custom_acp_providers();
        let mut first = config("first");
        let second = config("second");
        repo.upsert(&first).await?;
        repo.upsert(&second).await?;
        first.enabled = false;
        let overrides = serde_json::json!({"enabled": false, "disabledModels": ["example"]});
        repo.upsert_with_provider_settings(&first, &overrides)
            .await?;
        store.settings().set(&preferences).await?;
        drop(store);

        let store = Store::open_in(dir.path()).await?;
        let repo = store.custom_acp_providers();
        assert_eq!(repo.get("first").await?, Some(first.clone()));
        assert_eq!(repo.list().await?, [first, second.clone()]);
        assert_eq!(store.settings().get().await?, preferences);
        assert_eq!(
            store.provider_configs().get("acp:first").await?,
            Some(overrides)
        );
        assert!(repo.delete("first").await?);
        assert!(store.provider_configs().get("acp:first").await?.is_none());
        assert_eq!(repo.list().await?, [second]);
        Ok(())
    }

    #[tokio::test]
    async fn remote_custom_acp_stores_and_migrates_provider_settings_by_registered_id() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.custom_acp_providers();
        let mut hermes = config("hermes");
        hermes.ssh_host_id = Some("ubuntu-dev".into());
        let overrides = serde_json::json!({"enabled": true, "disabledModels": ["slow"]});
        repo.upsert_with_provider_settings(&hermes, &overrides)
            .await?;
        assert_eq!(
            store
                .provider_configs()
                .get("ssh:ubuntu-dev:acp:hermes")
                .await?,
            Some(overrides.clone())
        );
        assert!(store.provider_configs().get("acp:hermes").await?.is_none());

        // Switching target host cleans up the old provider_configs row.
        hermes.ssh_host_id = Some("gpu-box".into());
        repo.upsert_with_provider_settings(&hermes, &overrides)
            .await?;
        assert!(
            store
                .provider_configs()
                .get("ssh:ubuntu-dev:acp:hermes")
                .await?
                .is_none()
        );
        assert_eq!(
            store
                .provider_configs()
                .get("ssh:gpu-box:acp:hermes")
                .await?,
            Some(overrides)
        );

        assert!(repo.delete("hermes").await?);
        assert!(
            store
                .provider_configs()
                .get("ssh:gpu-box:acp:hermes")
                .await?
                .is_none()
        );
        Ok(())
    }
}
