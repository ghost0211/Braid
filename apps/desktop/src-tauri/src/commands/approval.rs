use braid_core::error::Result;
use braid_protocol::{PendingApproval, TaskId};

use super::not_implemented;

#[tauri::command]
pub(super) fn approval_respond(
    task_id: TaskId,
    request_id: String,
    option_id: String,
) -> Result<()> {
    not_implemented("approval_respond")
}

#[tauri::command]
pub(super) fn approval_list_pending() -> Result<Vec<PendingApproval>> {
    not_implemented("approval_list_pending")
}
