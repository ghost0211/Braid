use std::sync::Arc;

use braid_core::error::{BraidError, Result};
use braid_protocol::{
    ContentBlock, CreateTaskInput, EditAndResendInput, Effort, FileOpenTarget, HandoffPreview,
    HandoffTaskInput, ImportExternalSessionInput, Task, TaskEventEnvelope, TaskEventsTailPage,
    TaskFilter, TaskId, TaskPatch, TaskSnapshot, TurnId,
};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_opener::OpenerExt;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_list(
    state: State<'_, Arc<AppState>>,
    filter: Option<TaskFilter>,
) -> Result<Vec<TaskSnapshot>> {
    state
        .core()
        .store()
        .tasks()
        .list_with_activity(filter)
        .await
        .map_err(store_error)
}

#[tauri::command]
pub(super) async fn task_get(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<TaskSnapshot> {
    state
        .core()
        .store()
        .tasks()
        .get_with_activity(&task_id)
        .await
        .map_err(store_error)?
        .ok_or_else(|| {
            BraidError::new(BraidError::NOT_FOUND, format!("Task '{task_id}' not found"))
        })
}

#[tauri::command]
pub(super) async fn task_create(
    state: State<'_, Arc<AppState>>,
    input: CreateTaskInput,
) -> Result<TaskSnapshot> {
    let _route = state.lock_ssh_routing().await;
    let task = state.core().task_create(input).await?;
    Ok(snapshot(&state, task).await)
}

#[tauri::command]
pub(super) async fn task_import_external_session(
    state: State<'_, Arc<AppState>>,
    input: ImportExternalSessionInput,
) -> Result<Task> {
    state.core().task_import_external_session(input).await
}

#[tauri::command]
pub(super) async fn task_sync_external(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<Task> {
    state.core().task_sync_external(&task_id).await
}

#[tauri::command]
pub(super) async fn task_open_file<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    path: Option<String>,
    target: FileOpenTarget,
    allow_external: Option<bool>,
) -> Result<()> {
    if let Some(path) = state
        .core()
        .task_open_file_with_external(
            &task_id,
            path.as_deref(),
            target,
            allow_external.unwrap_or(false),
        )
        .await?
    {
        app.opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("无法用系统默认应用打开文件：{err}"),
                )
            })?;
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn task_fork(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    up_to_seq: Option<u64>,
) -> Result<TaskSnapshot> {
    let _route = state.lock_ssh_routing().await;
    let task = state.core().task_fork(&task_id, up_to_seq).await?;
    Ok(snapshot(&state, task).await)
}

#[tauri::command]
pub(super) async fn task_side_question(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    question: String,
) -> Result<String> {
    state.core().task_side_question(&task_id, &question).await
}

#[tauri::command]
pub(super) async fn task_handoff_preview(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<HandoffPreview> {
    state.core().task_handoff_preview(&task_id).await
}

#[tauri::command]
pub(super) async fn task_handoff(
    state: State<'_, Arc<AppState>>,
    input: HandoffTaskInput,
) -> Result<TaskSnapshot> {
    let _route = state.lock_ssh_routing().await;
    let task = state.core().task_handoff(input).await?;
    Ok(snapshot(&state, task).await)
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
pub(super) async fn task_events_tail(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    before_seq: Option<u64>,
    limit: Option<u32>,
) -> Result<TaskEventsTailPage> {
    state
        .core()
        .task_events_tail(&task_id, before_seq, limit)
        .await
}

#[tauri::command]
pub(super) async fn task_edit_and_resend(
    state: State<'_, Arc<AppState>>,
    input: EditAndResendInput,
) -> Result<Task> {
    let _route = state.lock_ssh_routing().await;
    state.core().task_edit_and_resend(input).await
}

#[tauri::command]
pub(super) async fn task_prompt(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    content: Vec<ContentBlock>,
) -> Result<TurnId> {
    let _route = state.lock_ssh_routing().await;
    state.core().task_prompt(&task_id, content).await
}

#[tauri::command]
pub(super) async fn task_steering_turn(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
) -> Result<Option<TurnId>> {
    state.core().task_steering_turn(&task_id).await
}

#[tauri::command]
pub(super) async fn task_steer(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    turn_id: TurnId,
    text: String,
) -> Result<()> {
    state.core().task_steer(&task_id, &turn_id, &text).await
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
pub(super) async fn task_set_effort(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    effort: Option<Effort>,
) -> Result<()> {
    state.core().task_set_effort(&task_id, effort).await
}

#[tauri::command]
pub(super) async fn task_update(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    patch: TaskPatch,
) -> Result<TaskSnapshot> {
    let task = state.core().task_update(&task_id, patch).await?;
    Ok(snapshot(&state, task).await)
}

#[tauri::command]
pub(super) async fn task_delete(state: State<'_, Arc<AppState>>, task_id: TaskId) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    let result = state.core().task_delete(&task_id).await;
    if result.is_ok() {
        let pty = state.pty().clone();
        let id = task_id.clone();
        let _ = tokio::task::spawn_blocking(move || pty.close_for_task(&id)).await;
    }
    result
}

#[tauri::command]
pub(super) async fn task_retry(state: State<'_, Arc<AppState>>, task_id: TaskId) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state.core().task_retry(&task_id).await
}

async fn snapshot(state: &AppState, task: Task) -> TaskSnapshot {
    state
        .core()
        .store()
        .tasks()
        .with_activity(task.clone())
        .await
        .unwrap_or(TaskSnapshot {
            task,
            last_activity: None,
        })
}

fn store_error(err: braid_store::StoreError) -> BraidError {
    BraidError::new(BraidError::INTERNAL, err.to_string())
}
