use braid_core::error::Result;
use braid_protocol::{
    ContentBlock, CreateTaskInput, Task, TaskEventEnvelope, TaskFilter, TaskId, TaskPatch, TurnId,
};

use super::not_implemented;

#[tauri::command]
pub(super) fn task_list(filter: Option<TaskFilter>) -> Result<Vec<Task>> {
    not_implemented("task_list")
}

#[tauri::command]
pub(super) fn task_get(task_id: TaskId) -> Result<Task> {
    not_implemented("task_get")
}

#[tauri::command]
pub(super) fn task_create(input: CreateTaskInput) -> Result<Task> {
    not_implemented("task_create")
}

#[tauri::command]
pub(super) fn task_events(
    task_id: TaskId,
    after_seq: u64,
    limit: u32,
) -> Result<Vec<TaskEventEnvelope>> {
    not_implemented("task_events")
}

#[tauri::command]
pub(super) fn task_prompt(task_id: TaskId, content: Vec<ContentBlock>) -> Result<TurnId> {
    not_implemented("task_prompt")
}

#[tauri::command]
pub(super) fn task_cancel(task_id: TaskId) -> Result<()> {
    not_implemented("task_cancel")
}

#[tauri::command]
pub(super) fn task_set_model(task_id: TaskId, value: String) -> Result<()> {
    not_implemented("task_set_model")
}

#[tauri::command]
pub(super) fn task_set_mode(task_id: TaskId, value: String) -> Result<()> {
    not_implemented("task_set_mode")
}

#[tauri::command]
pub(super) fn task_update(task_id: TaskId, patch: TaskPatch) -> Result<Task> {
    not_implemented("task_update")
}

#[tauri::command]
pub(super) fn task_delete(task_id: TaskId) -> Result<()> {
    not_implemented("task_delete")
}

#[tauri::command]
pub(super) fn task_retry(task_id: TaskId) -> Result<()> {
    not_implemented("task_retry")
}
