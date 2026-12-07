use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{GitBranchList, GitStatus, TaskId, WorkspaceId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn git_status(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<GitStatus> {
    state.core().git_status(&task_id).await
}

#[tauri::command]
pub(super) async fn workspace_git_branches(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
) -> Result<GitBranchList> {
    state.core().workspace_git_branches(&workspace_id).await
}

#[tauri::command]
pub(super) async fn workspace_git_checkout(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
    branch: String,
    create: bool,
) -> Result<GitBranchList> {
    let _route = state.lock_ssh_routing().await;
    state
        .core()
        .workspace_git_checkout(&workspace_id, &branch, create)
        .await
}
