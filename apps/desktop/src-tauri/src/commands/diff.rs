use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{FileDiff, FileDiffSummary, TaskId, TurnId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn diff_task(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<Vec<FileDiffSummary>> {
    state.core().diff_task(&task_id).await
}

#[tauri::command]
pub(super) async fn diff_turn(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    turn_id: TurnId,
) -> Result<Vec<FileDiffSummary>> {
    state.core().diff_turn(&task_id, &turn_id).await
}

#[tauri::command]
pub(super) async fn diff_file(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    path: String,
    scope: String,
) -> Result<FileDiff> {
    state.core().diff_file(&task_id, &path, &scope).await
}
