use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    AttachmentImageData, Workspace, WorkspaceId, WorkspaceOpenTarget, WorkspacePatch,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn attachment_read_image(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<AttachmentImageData> {
    state.core().attachment_read_image(&path).await
}

#[tauri::command]
pub(super) async fn workspace_list(state: State<'_, Arc<AppState>>) -> Result<Vec<Workspace>> {
    state.core().workspace_list().await
}

#[tauri::command]
pub(super) async fn workspace_add(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<Workspace> {
    state.core().workspace_add(&path).await
}

#[tauri::command]
pub(super) async fn workspace_update(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
    patch: WorkspacePatch,
) -> Result<Workspace> {
    let _route = state.lock_ssh_routing().await;
    state.core().workspace_update(&workspace_id, patch).await
}

#[tauri::command]
pub(super) async fn workspace_remove(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state.core().workspace_remove(&workspace_id).await
}

#[tauri::command]
pub(super) async fn workspace_open_external(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
    target: WorkspaceOpenTarget,
) -> Result<()> {
    state
        .core()
        .workspace_open_external(&workspace_id, target)
        .await
}

#[tauri::command]
pub(super) async fn workspace_search_files(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
    query: String,
    limit: u32,
) -> Result<Vec<String>> {
    state
        .core()
        .workspace_search_files(&workspace_id, &query, limit)
        .await
}

#[tauri::command]
pub(super) async fn workspace_refresh_git(
    state: State<'_, Arc<AppState>>,
    workspace_id: WorkspaceId,
) -> Result<Workspace> {
    let _route = state.lock_ssh_routing().await;
    state.core().workspace_refresh_git(&workspace_id).await
}
