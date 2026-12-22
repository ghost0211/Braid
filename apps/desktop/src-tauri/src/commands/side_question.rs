use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{SideQuestionInput, SideQuestionResult};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_side_question_v2(
    state: State<'_, Arc<AppState>>,
    input: SideQuestionInput,
) -> Result<SideQuestionResult> {
    state.core().task_side_question_v2(input).await
}
