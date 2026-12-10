use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    ExternalSessionInfo, ModelInfo, ProviderConfig, ProviderId, ProviderInfo, ProviderUpdateInfo,
    ProviderUpdateResult, ProviderUsage, SlashCommand, WorkspaceId,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn provider_list(state: State<'_, Arc<AppState>>) -> Result<Vec<ProviderInfo>> {
    state.core().provider_list().await
}

#[tauri::command]
pub(super) async fn provider_probe(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
) -> Result<ProviderInfo> {
    state.core().provider_probe(&provider_id).await
}

#[tauri::command]
pub(super) async fn provider_check_update(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
) -> Result<ProviderUpdateInfo> {
    state.core().provider_check_update(&provider_id).await
}

#[tauri::command]
pub(super) async fn provider_update(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
) -> Result<ProviderUpdateResult> {
    state.provider_update(&provider_id).await
}

#[tauri::command]
pub(super) async fn provider_models(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    refresh: Option<bool>,
) -> Result<Vec<ModelInfo>> {
    state.core().provider_models(&provider_id, refresh).await
}

#[tauri::command]
pub(super) async fn provider_usage(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
) -> Result<Option<ProviderUsage>> {
    state.core().provider_usage(&provider_id).await
}

#[tauri::command]
pub(super) async fn provider_list_external_sessions(
    state: State<'_, Arc<AppState>>,
    provider_id: Option<ProviderId>,
    workspace_id: Option<WorkspaceId>,
) -> Result<Vec<ExternalSessionInfo>> {
    state
        .core()
        .provider_list_external_sessions(provider_id.as_deref(), workspace_id.as_deref())
        .await
}

#[tauri::command]
pub(super) async fn provider_commands(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    workspace_id: Option<WorkspaceId>,
) -> Result<Vec<SlashCommand>> {
    state
        .core()
        .provider_commands(&provider_id, workspace_id.as_deref())
        .await
}

#[tauri::command]
pub(super) async fn provider_config_get(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
) -> Result<ProviderConfig> {
    state.provider_config_get(&provider_id).await
}

#[tauri::command]
pub(super) async fn provider_config_set(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    config: ProviderConfig,
) -> Result<ProviderConfig> {
    state.provider_config_set(&provider_id, config).await
}

#[tauri::command]
pub(super) async fn custom_acp_provider_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<braid_protocol::CustomAcpProviderConfig>> {
    state.custom_acp_provider_list().await
}

#[tauri::command]
pub(super) async fn custom_acp_provider_save(
    state: State<'_, Arc<AppState>>,
    config: braid_protocol::CustomAcpProviderConfig,
) -> Result<braid_protocol::CustomAcpProviderConfig> {
    state.custom_acp_provider_save(config).await
}

#[tauri::command]
pub(super) async fn custom_acp_provider_delete(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<()> {
    state.custom_acp_provider_delete(&id).await
}
