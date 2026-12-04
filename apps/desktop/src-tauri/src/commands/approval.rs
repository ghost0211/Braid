use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{PendingApproval, TaskId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn approval_respond(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    request_id: String,
    option_id: String,
) -> Result<()> {
    state
        .core()
        .approval_respond(&task_id, &request_id, &option_id)
        .await
}

#[tauri::command]
pub(super) async fn approval_list_pending(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<PendingApproval>> {
    state.core().approval_list_pending().await
}
