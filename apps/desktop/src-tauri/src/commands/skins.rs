use std::sync::Arc;

use braid_core::error::{BraidError, Result};
use braid_protocol::{SaveCustomSkinInput, SkinAssetData, SkinDetail, SkinSettings, SkinSummary};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_opener::OpenerExt;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn skin_list(state: State<'_, Arc<AppState>>) -> Result<Vec<SkinSummary>> {
    state.core().skin_list().await
}

#[tauri::command]
pub(super) async fn skin_get(
    state: State<'_, Arc<AppState>>,
    skin_id: String,
) -> Result<SkinDetail> {
    state.core().skin_get(&skin_id).await
}

#[tauri::command]
pub(super) async fn skin_settings_get(state: State<'_, Arc<AppState>>) -> Result<SkinSettings> {
    let _safe = state.is_safe_skin_mode();
    state.core().skin_settings_get().await
}

#[tauri::command]
pub(super) async fn skin_settings_set(
    state: State<'_, Arc<AppState>>,
    settings: SkinSettings,
) -> Result<SkinSettings> {
    state.core().skin_settings_set(settings).await
}

#[tauri::command]
pub(super) async fn skin_install_from_path(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<SkinSummary> {
    state.core().skin_install_from_path(&path).await
}

#[tauri::command]
pub(super) async fn skin_install_from_json(
    state: State<'_, Arc<AppState>>,
    json: String,
) -> Result<SkinSummary> {
    state.core().skin_install_from_json(&json).await
}

#[tauri::command]
pub(super) async fn skin_save_custom(
    state: State<'_, Arc<AppState>>,
    input: SaveCustomSkinInput,
) -> Result<SkinSummary> {
    state.core().skin_save_custom(input).await
}

#[tauri::command]
pub(super) async fn skin_export(
    state: State<'_, Arc<AppState>>,
    skin_id: String,
    dest_path: String,
) -> Result<String> {
    state.core().skin_export(&skin_id, &dest_path).await
}

#[tauri::command]
pub(super) async fn skin_delete(state: State<'_, Arc<AppState>>, skin_id: String) -> Result<()> {
    state.core().skin_delete(&skin_id).await
}

#[tauri::command]
pub(super) async fn skin_read_asset(
    state: State<'_, Arc<AppState>>,
    skin_id: String,
    relative_path: String,
) -> Result<SkinAssetData> {
    state.core().skin_read_asset(&skin_id, &relative_path).await
}

#[tauri::command]
pub(super) async fn skin_open_dir<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
) -> Result<()> {
    let dir = state.themes_dir();
    tokio::fs::create_dir_all(&dir).await.map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!(
                "Failed to prepare themes directory '{}': {err}",
                dir.display()
            ),
        )
    })?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to open themes directory '{}': {err}", dir.display()),
            )
        })
}
