use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{FileReadResult, TaskId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn file_read(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    path: String,
) -> Result<FileReadResult> {
    state.core().file_read(&task_id, &path).await
}

#[tauri::command]
pub(super) async fn file_read_external(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    path: String,
) -> Result<FileReadResult> {
    state.core().file_read_external(&task_id, &path).await
}

#[tauri::command]
pub(super) async fn file_revert(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    path: String,
) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state.core().file_revert(&task_id, &path).await
}
