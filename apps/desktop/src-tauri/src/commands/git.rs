use braid_core::error::Result;
use braid_protocol::{GitStatus, TaskId};

use super::not_implemented;

#[tauri::command]
pub(super) fn git_status(task_id: TaskId) -> Result<GitStatus> {
    not_implemented("git_status")
}
