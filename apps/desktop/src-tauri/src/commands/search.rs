use std::sync::Arc;

use braid_core::error::{BraidError, Result};
use braid_protocol::{SearchHit, WorkspaceId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn task_search(
    state: State<'_, Arc<AppState>>,
    query: String,
    workspace_id: Option<WorkspaceId>,
    limit: Option<u32>,
) -> Result<Vec<SearchHit>> {
    state
        .core()
        .store()
        .search(&query, workspace_id.as_deref(), limit)
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))
}
