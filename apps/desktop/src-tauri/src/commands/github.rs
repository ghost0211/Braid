use braid_core::error::Result;
use std::sync::Arc;
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_github_status(
    state: State<'_, Arc<AppState>>,
    task_id: braid_protocol::TaskId,
) -> Result<braid_protocol::GitHubPrStatus> {
    state.core().task_github_status(&task_id).await
}

#[tauri::command]
pub(super) async fn task_github_check_log(
    state: State<'_, Arc<AppState>>,
    task_id: braid_protocol::TaskId,
    target: braid_protocol::GitBranchTarget,
    run_id: String,
) -> Result<braid_protocol::GitHubCheckLogResult> {
    state
        .core()
        .task_github_check_log(&task_id, target, run_id)
        .await
}

#[tauri::command]
pub(super) async fn task_git_push(
    state: State<'_, Arc<AppState>>,
    task_id: braid_protocol::TaskId,
    target: braid_protocol::GitBranchTarget,
) -> Result<braid_protocol::GitPushResult> {
    state.core().task_git_push(&task_id, target).await
}

#[tauri::command]
pub(super) async fn task_github_create_pr(
    state: State<'_, Arc<AppState>>,
    task_id: braid_protocol::TaskId,
    input: braid_protocol::CreatePrInput,
) -> Result<braid_protocol::CreatePrResult> {
    state.core().task_github_create_pr(&task_id, input).await
}
