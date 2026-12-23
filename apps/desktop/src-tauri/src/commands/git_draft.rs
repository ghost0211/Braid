use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{GitDraftInput, GitDraftResult};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn git_draft_generate(
    state: State<'_, Arc<AppState>>,
    input: GitDraftInput,
) -> Result<GitDraftResult> {
    state.core().git_draft_generate(input).await
}
