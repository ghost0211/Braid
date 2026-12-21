use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{SkinRegistryCatalog, SkinRegistrySource, SkinSummary};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn skin_registry_list_sources(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<SkinRegistrySource>> {
    state.core().skin_registry_list_sources().await
}

#[tauri::command]
pub(super) async fn skin_registry_save_sources(
    state: State<'_, Arc<AppState>>,
    sources: Vec<SkinRegistrySource>,
) -> Result<Vec<SkinRegistrySource>> {
    state.core().skin_registry_save_sources(sources).await
}

#[tauri::command]
pub(super) async fn skin_registry_fetch(
    state: State<'_, Arc<AppState>>,
    source_id: Option<String>,
) -> Result<SkinRegistryCatalog> {
    state.core().skin_registry_fetch(source_id.as_deref()).await
}

#[tauri::command]
pub(super) async fn skin_registry_install(
    state: State<'_, Arc<AppState>>,
    registry_id: String,
    skin_id: String,
) -> Result<SkinSummary> {
    state
        .core()
        .skin_registry_install(&registry_id, &skin_id)
        .await
}
