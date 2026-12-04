use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    ContentBlock, CreateTaskInput, Task, TaskEventEnvelope, TaskFilter, TaskId, TaskPatch, TurnId,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_list(
    state: State<'_, Arc<AppState>>,
    filter: Option<TaskFilter>,
) -> Result<Vec<Task>> {
    state.core().task_list(filter).await
}

#[tauri::command]
pub(super) async fn task_get(state: State<'_, Arc<AppState>>, task_id: TaskId) -> Result<Task> {
    state.core().task_get(&task_id).await
}

#[tauri::command]
pub(super) async fn task_create(
    state: State<'_, Arc<AppState>>,
    input: CreateTaskInput,
) -> Result<Task> {
    state.core().task_create(input).await
}

#[tauri::command]
pub(super) async fn task_events(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    after_seq: u64,
    limit: u32,
) -> Result<Vec<TaskEventEnvelope>> {
    state.core().task_events(&task_id, after_seq, limit).await
}

#[tauri::command]
pub(super) async fn task_prompt(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    content: Vec<ContentBlock>,
) -> Result<TurnId> {
    state.core().task_prompt(&task_id, content).await
}

#[tauri::command]
pub(super) async fn task_cancel(state: State<'_, Arc<AppState>>, task_id: TaskId) -> Result<()> {
    state.core().task_cancel(&task_id).await
}

#[tauri::command]
pub(super) async fn task_set_model(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    value: String,
) -> Result<()> {
    state.core().task_set_model(&task_id, &value).await
}

#[tauri::command]
pub(super) async fn task_set_mode(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    value: String,
) -> Result<()> {
    state.core().task_set_mode(&task_id, &value).await
}

#[tauri::command]
pub(super) async fn task_update(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    patch: TaskPatch,
) -> Result<Task> {
    state.core().task_update(&task_id, patch).await
}

#[tauri::command]
pub(super) async fn task_delete(state: State<'_, Arc<AppState>>, task_id: TaskId) -> Result<()> {
    state.core().task_delete(&task_id).await
}

#[tauri::command]
pub(super) async fn task_retry(state: State<'_, Arc<AppState>>, task_id: TaskId) -> Result<()> {
    state.core().task_retry(&task_id).await
}
