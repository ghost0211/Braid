use std::sync::Arc;

use braid_core::error::{BraidError, Result};
use braid_protocol::{DiagnosticsDirTarget, DiagnosticsPaths, TaskId};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_opener::OpenerExt;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn diagnostics_raw_log(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<String> {
    state.core().diagnostics_raw_log(&task_id).await
}

#[tauri::command]
pub(super) fn diagnostics_paths(state: State<'_, Arc<AppState>>) -> Result<DiagnosticsPaths> {
    Ok(state.diagnostics_paths())
}

#[tauri::command]
pub(super) async fn diagnostics_open_dir<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    target: DiagnosticsDirTarget,
) -> Result<()> {
    let dir = state.diagnostics_dir_path(target);
    tokio::fs::create_dir_all(&dir).await.map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!("Failed to prepare directory '{}': {err}", dir.display()),
        )
    })?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to open directory '{}': {err}", dir.display()),
            )
        })
}

#[tauri::command]
pub(super) async fn diagnostics_export(state: State<'_, Arc<AppState>>) -> Result<String> {
    state.diagnostics_export().await
}
