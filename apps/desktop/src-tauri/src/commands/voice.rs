use std::sync::Arc;

use braid_core::error::{BraidError, Result};
use braid_protocol::{VoiceConfig, VoiceProbeResult, VoiceTranscribeInput, VoiceTranscribeResult};
use braid_store::StoreError;
use tauri::State;

use crate::state::AppState;

fn map_store_error(err: StoreError) -> BraidError {
    match err {
        StoreError::InvalidInput(msg) => {
            BraidError::new(braid_core::voice::CODE_VOICE_INVALID_CONFIG, msg)
        }
        other => BraidError::new(
            BraidError::INTERNAL,
            format!("Failed to access voice settings: {other}"),
        ),
    }
}

#[tauri::command]
pub(super) async fn voice_config_get(state: State<'_, Arc<AppState>>) -> Result<VoiceConfig> {
    state
        .core()
        .store()
        .voice_config()
        .get()
        .await
        .map_err(map_store_error)
}

#[tauri::command]
pub(super) async fn voice_config_set(
    state: State<'_, Arc<AppState>>,
    config: VoiceConfig,
) -> Result<VoiceConfig> {
    let validated = braid_core::voice::normalize_and_validate_config(config)?;
    state
        .core()
        .store()
        .voice_config()
        .set(&validated)
        .await
        .map_err(map_store_error)
}

#[tauri::command]
pub(super) async fn voice_probe(
    state: State<'_, Arc<AppState>>,
    config: Option<VoiceConfig>,
) -> Result<VoiceProbeResult> {
    let effective = match config {
        Some(cfg) => cfg,
        None => state
            .core()
            .store()
            .voice_config()
            .get()
            .await
            .map_err(map_store_error)?,
    };
    Ok(braid_core::voice::probe_voice(&effective))
}

#[tauri::command]
pub(super) async fn voice_transcribe(
    state: State<'_, Arc<AppState>>,
    input: VoiceTranscribeInput,
) -> Result<VoiceTranscribeResult> {
    let config = state
        .core()
        .store()
        .voice_config()
        .get()
        .await
        .map_err(map_store_error)?;
    braid_core::voice::transcribe(&config, input).await
}
