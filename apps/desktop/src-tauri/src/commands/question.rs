use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{PendingQuestion, QuestionAnswer, TaskId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn question_list_pending(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<PendingQuestion>> {
    state.core().question_list_pending().await
}

#[tauri::command]
pub(super) async fn question_respond(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    request_id: String,
    answers: Vec<QuestionAnswer>,
    dismissed: Option<bool>,
) -> Result<()> {
    state
        .core()
        .question_respond(&task_id, &request_id, answers, dismissed.unwrap_or(false))
        .await
}
