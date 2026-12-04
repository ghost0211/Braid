use braid_core::error::Result;
use braid_protocol::{Workspace, WorkspaceId, WorkspaceOpenTarget};

use super::not_implemented;

#[tauri::command]
pub(super) fn workspace_list() -> Result<Vec<Workspace>> {
    not_implemented("workspace_list")
}

#[tauri::command]
pub(super) fn workspace_add(path: String) -> Result<Workspace> {
    not_implemented("workspace_add")
}

#[tauri::command]
pub(super) fn workspace_remove(workspace_id: WorkspaceId) -> Result<()> {
    not_implemented("workspace_remove")
}

#[tauri::command]
pub(super) fn workspace_open_external(
    workspace_id: WorkspaceId,
    target: WorkspaceOpenTarget,
) -> Result<()> {
    not_implemented("workspace_open_external")
}

#[tauri::command]
pub(super) fn workspace_search_files(
    workspace_id: WorkspaceId,
    query: String,
    limit: u32,
) -> Result<Vec<String>> {
    not_implemented("workspace_search_files")
}
