use braid_core::error::Result;
use braid_protocol::TaskId;

use super::not_implemented;

#[tauri::command]
pub(super) fn diagnostics_raw_log(task_id: TaskId) -> Result<String> {
    not_implemented("diagnostics_raw_log")
}
