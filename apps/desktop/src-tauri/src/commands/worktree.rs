use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{MergeStrategy, TaskId, WorktreePruneResult};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn worktree_merge(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    strategy: Option<MergeStrategy>,
) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state.core().worktree_merge(&task_id, strategy).await
}

#[tauri::command]
pub(super) async fn worktree_discard(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    delete_branch: Option<bool>,
) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state.core().worktree_discard(&task_id, delete_branch).await
}

#[tauri::command]
pub(super) async fn worktree_commit(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    message: String,
) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state.core().worktree_commit(&task_id, &message).await
}

#[tauri::command]
pub(super) async fn worktree_prune(state: State<'_, Arc<AppState>>) -> Result<WorktreePruneResult> {
    state.core().worktree_prune().await
}

#[tauri::command]
pub(super) async fn workspace_project_config(
    state: State<'_, Arc<AppState>>,
    task_id: braid_protocol::TaskId,
) -> Result<Option<braid_protocol::ProjectConfigInfo>> {
    state.core().workspace_project_config(&task_id).await
}

#[tauri::command]
pub(super) async fn workspace_run_script(
    state: State<'_, Arc<AppState>>,
    task_id: braid_protocol::TaskId,
    kind: braid_protocol::ProjectScriptKind,
    sha256: String,
) -> Result<braid_protocol::ProjectScriptRunResult> {
    state
        .core()
        .workspace_run_script(&task_id, kind, &sha256)
        .await
}
