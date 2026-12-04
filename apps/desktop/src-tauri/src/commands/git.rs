use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{GitStatus, TaskId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn git_status(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<GitStatus> {
    state.core().git_status(&task_id).await
}
