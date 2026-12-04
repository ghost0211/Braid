use braid_core::error::Result;
use braid_protocol::{FileDiff, FileDiffSummary, TaskId, TurnId};

use super::not_implemented;

#[tauri::command]
pub(super) fn diff_task(task_id: TaskId) -> Result<Vec<FileDiffSummary>> {
    not_implemented("diff_task")
}

#[tauri::command]
pub(super) fn diff_turn(task_id: TaskId, turn_id: TurnId) -> Result<Vec<FileDiffSummary>> {
    not_implemented("diff_turn")
}

#[tauri::command]
pub(super) fn diff_file(task_id: TaskId, path: String, scope: String) -> Result<FileDiff> {
    not_implemented("diff_file")
}
