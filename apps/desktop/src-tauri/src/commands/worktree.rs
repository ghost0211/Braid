use braid_core::error::Result;
use braid_protocol::{MergeStrategy, TaskId};

use super::not_implemented;

#[tauri::command]
pub(super) fn worktree_merge(task_id: TaskId, strategy: Option<MergeStrategy>) -> Result<()> {
    not_implemented("worktree_merge")
}

#[tauri::command]
pub(super) fn worktree_discard(task_id: TaskId, delete_branch: Option<bool>) -> Result<()> {
    not_implemented("worktree_discard")
}

#[tauri::command]
pub(super) fn worktree_commit(task_id: TaskId, message: String) -> Result<()> {
    not_implemented("worktree_commit")
}
