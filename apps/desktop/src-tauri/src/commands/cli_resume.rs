//! Tauri IPC commands for resuming Braid tasks in native agent CLIs (contract v1.39).

use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{TaskCliResumeInfo, TaskId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_cli_resume_info(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<TaskCliResumeInfo> {
    state.core().task_cli_resume_info(&task_id).await
}

#[tauri::command]
pub(super) async fn task_detach_for_cli(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<TaskCliResumeInfo> {
    state.core().task_detach_for_cli(&task_id).await
}

#[tauri::command]
pub(super) async fn task_open_in_external_terminal(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<()> {
    state.core().task_open_in_external_terminal(&task_id).await
}
