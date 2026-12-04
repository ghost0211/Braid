use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::Settings;
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn settings_get(state: State<'_, Arc<AppState>>) -> Result<Settings> {
    state.core().settings_get().await
}

#[tauri::command]
pub(super) async fn settings_set(
    state: State<'_, Arc<AppState>>,
    settings: Settings,
) -> Result<Settings> {
    state.core().settings_set(settings).await
}
