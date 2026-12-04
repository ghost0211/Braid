use braid_core::error::Result;
use braid_protocol::{FileReadResult, TaskId};

use super::not_implemented;

#[tauri::command]
pub(super) fn file_read(task_id: TaskId, path: String) -> Result<FileReadResult> {
    not_implemented("file_read")
}

#[tauri::command]
pub(super) fn file_revert(task_id: TaskId, path: String) -> Result<()> {
    not_implemented("file_revert")
}
