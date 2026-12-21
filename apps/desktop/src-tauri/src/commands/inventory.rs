use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{ProviderId, ProviderInventory, WorkspaceId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn provider_inventory(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    workspace_id: Option<WorkspaceId>,
) -> Result<ProviderInventory> {
    state
        .core()
        .provider_inventory(&provider_id, workspace_id.as_deref())
        .await
}
