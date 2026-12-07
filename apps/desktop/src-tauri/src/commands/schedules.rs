use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{CreateScheduleInput, ScheduledTask, ScheduledTaskRun, UpdateSchedulePatch};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn schedule_list(state: State<'_, Arc<AppState>>) -> Result<Vec<ScheduledTask>> {
    state.core().schedule_list().await
}

#[tauri::command]
pub(super) async fn schedule_create(
    state: State<'_, Arc<AppState>>,
    input: CreateScheduleInput,
) -> Result<ScheduledTask> {
    state.core().schedule_create(input).await
}

#[tauri::command]
pub(super) async fn schedule_update(
    state: State<'_, Arc<AppState>>,
    schedule_id: String,
    patch: UpdateSchedulePatch,
) -> Result<ScheduledTask> {
    state.core().schedule_update(&schedule_id, patch).await
}

#[tauri::command]
pub(super) async fn schedule_delete(
    state: State<'_, Arc<AppState>>,
    schedule_id: String,
) -> Result<()> {
    state.core().schedule_delete(&schedule_id).await
}

#[tauri::command]
pub(super) async fn schedule_run_now(
    state: State<'_, Arc<AppState>>,
    schedule_id: String,
) -> Result<ScheduledTaskRun> {
    state.core().schedule_run_now(&schedule_id).await
}

#[tauri::command]
pub(super) async fn schedule_runs(
    state: State<'_, Arc<AppState>>,
    schedule_id: String,
    limit: Option<u32>,
) -> Result<Vec<ScheduledTaskRun>> {
    state.core().schedule_runs(&schedule_id, limit).await
}
