use braid_core::error::Result;
use tauri::{AppHandle, Manager, Runtime};

use crate::tray::TraySettings;

/// Requests application exit through the existing graceful shutdown handler.
pub(crate) fn request_exit<R: Runtime>(app: &AppHandle<R>) {
    app.state::<TraySettings>().begin_explicit_exit();
    app.exit(0);
}

#[tauri::command]
pub(super) fn app_exit<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    request_exit(&app);
    Ok(())
}
