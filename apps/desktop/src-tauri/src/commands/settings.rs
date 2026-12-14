use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::Settings;
use tauri::State;

use crate::{state::AppState, tray::TraySettings};

#[tauri::command]
pub(super) async fn settings_get(state: State<'_, Arc<AppState>>) -> Result<Settings> {
    state.core().settings_get().await
}

#[tauri::command]
pub(super) async fn settings_set(
    state: State<'_, Arc<AppState>>,
    tray: State<'_, TraySettings>,
    settings: Settings,
) -> Result<Settings> {
    let _save = tray.settings_write.lock().await;
    let previous = state.core().settings_get().await?.raw_log_retention_days;
    let settings = state.core().settings_set(settings).await?;
    let days = settings.raw_log_retention_days;
    if days != 0 && (previous == 0 || days < previous) {
        let store = state.core().store().clone();
        tokio::spawn(async move { crate::state::cleanup_expired_raw_logs(&store).await });
    }
    tray.set_close_to_tray(settings.close_to_tray);
    Ok(settings)
}

#[tauri::command]
pub(super) fn settings_env_overrides() -> braid_protocol::SettingsEnvOverrides {
    braid_protocol::SettingsEnvOverrides {
        worktree_root_override: std::env::var_os("BRAID_WORKTREE_DIR")
            .filter(|value| !value.is_empty())
            .map(|value| value.to_string_lossy().into_owned()),
    }
}
