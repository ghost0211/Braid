use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{StartIndependentReviewInput, TaskSnapshot};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_start_independent_review(
    state: State<'_, Arc<AppState>>,
    input: StartIndependentReviewInput,
) -> Result<TaskSnapshot> {
    let _route = state.lock_ssh_routing().await;
    let task = state.core().task_start_independent_review(input).await?;
    Ok(state
        .core()
        .store()
        .tasks()
        .with_activity(task.clone())
        .await
        .unwrap_or(TaskSnapshot {
            task,
            last_activity: None,
        }))
}
