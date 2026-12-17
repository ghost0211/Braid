//! Persistence repository for voice input settings (`settings` KV key `"voice_config"`).

use braid_protocol::VoiceConfig;
use rusqlite::{Connection, OptionalExtension, params};

use crate::{Database, Result, json_column};

const KEY: &str = "voice_config";

/// Persisted voice input preferences stored independently of application `Settings`.
pub struct VoiceConfigRepo<'a>(pub(crate) &'a Database);

impl VoiceConfigRepo<'_> {
    /// Returns the persisted voice configuration, or [`VoiceConfig::default`] when unset.
    pub async fn get(&self) -> Result<VoiceConfig> {
        self.0.run(|db| read_voice_config(db)).await
    }

    /// Normalizes whitespace and persists the voice configuration under `"voice_config"`.
    pub async fn set(&self, config: &VoiceConfig) -> Result<VoiceConfig> {
        let normalized = normalize_config(config);
        let to_store = normalized.clone();
        self.0
            .run(move |db| write_voice_config(db, &to_store))
            .await?;
        Ok(normalized)
    }
}

fn trim_optional(value: &Option<String>) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn normalize_config(config: &VoiceConfig) -> VoiceConfig {
    VoiceConfig {
        enabled: config.enabled,
        engine: config.engine,
        api_base_url: config.api_base_url.trim().to_owned(),
        api_model: config.api_model.trim().to_owned(),
        api_key_env: config.api_key_env.trim().to_owned(),
        language: trim_optional(&config.language),
        whisper_cli_path: trim_optional(&config.whisper_cli_path),
        whisper_model_path: trim_optional(&config.whisper_model_path),
    }
}

fn read_voice_config(db: &Connection) -> Result<VoiceConfig> {
    Ok(db
        .query_row("SELECT value FROM settings WHERE key = ?1", [KEY], |row| {
            json_column(row, "value")
        })
        .optional()?
        .unwrap_or_default())
}

fn write_voice_config(db: &Connection, config: &VoiceConfig) -> Result<()> {
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![KEY, serde_json::to_string(config)?],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use braid_protocol::{
        DEFAULT_VOICE_API_BASE_URL, DEFAULT_VOICE_API_KEY_ENV, DEFAULT_VOICE_API_MODEL, VoiceEngine,
    };

    #[tokio::test]
    async fn voice_config_returns_defaults_and_does_not_clobber_settings() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;

        let settings = store.settings().get().await?;
        store.settings().set(&settings).await?;

        let loaded = store.voice_config().get().await?;
        assert_eq!(loaded, VoiceConfig::default());
        assert!(loaded.enabled);
        assert_eq!(loaded.engine, VoiceEngine::OpenaiApi);
        assert_eq!(loaded.api_base_url, DEFAULT_VOICE_API_BASE_URL);
        assert_eq!(loaded.api_model, DEFAULT_VOICE_API_MODEL);
        assert_eq!(loaded.api_key_env, DEFAULT_VOICE_API_KEY_ENV);
        assert_eq!(store.settings().get().await?, settings);
        Ok(())
    }

    #[tokio::test]
    async fn voice_config_persists_across_reopen_and_normalizes_whitespace() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let mut prefs = store.settings().get().await?;
        prefs.font_size = 15;
        store.settings().set(&prefs).await?;

        let saved = store
            .voice_config()
            .set(&VoiceConfig {
                enabled: false,
                engine: VoiceEngine::WhisperCli,
                api_base_url: "  http://127.0.0.1:8000/v1  ".into(),
                api_model: "  whisper-large-v3  ".into(),
                api_key_env: "  GROQ_API_KEY ".into(),
                language: Some("  zh  ".into()),
                whisper_cli_path: Some("   ".into()),
                whisper_model_path: Some(r"  D:\模型 目录\ggml-base.bin  ".into()),
            })
            .await?;
        assert_eq!(saved.api_base_url, "http://127.0.0.1:8000/v1");
        assert_eq!(saved.api_model, "whisper-large-v3");
        assert_eq!(saved.api_key_env, "GROQ_API_KEY");
        assert_eq!(saved.language.as_deref(), Some("zh"));
        assert_eq!(saved.whisper_cli_path, None);
        assert_eq!(
            saved.whisper_model_path.as_deref(),
            Some(r"D:\模型 目录\ggml-base.bin")
        );
        drop(store);

        let reopened = Store::open_in(dir.path()).await?;
        assert_eq!(reopened.voice_config().get().await?, saved);
        assert_eq!(reopened.settings().get().await?, prefs);
        Ok(())
    }

    #[tokio::test]
    async fn voice_config_handles_partial_legacy_json_in_settings_kv() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        store
            .db
            .run(|db| {
                db.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                    params![KEY, r#"{"enabled":false}"#],
                )?;
                Ok(())
            })
            .await?;

        let loaded = store.voice_config().get().await?;
        assert!(!loaded.enabled);
        assert_eq!(loaded.engine, VoiceEngine::OpenaiApi);
        assert_eq!(loaded.api_base_url, DEFAULT_VOICE_API_BASE_URL);
        assert_eq!(loaded.api_model, DEFAULT_VOICE_API_MODEL);
        assert_eq!(loaded.api_key_env, DEFAULT_VOICE_API_KEY_ENV);
        Ok(())
    }
}
