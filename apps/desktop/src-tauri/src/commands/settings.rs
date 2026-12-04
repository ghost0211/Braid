use braid_core::error::Result;
use braid_protocol::Settings;

use super::not_implemented;

#[tauri::command]
pub(super) fn settings_get() -> Result<Settings> {
    not_implemented("settings_get")
}

#[tauri::command]
pub(super) fn settings_set(settings: Settings) -> Result<Settings> {
    not_implemented("settings_set")
}
