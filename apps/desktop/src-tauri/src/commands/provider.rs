use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    ExternalSessionInfo, ModelInfo, ProviderAuthInfo, ProviderAuthLoginEvent,
    ProviderAuthLoginMethod, ProviderAuthLoginStartResult, ProviderAuthLogoutResult,
    ProviderConfig, ProviderEndpointSecretStatus, ProviderEndpointTestRequest,
    ProviderEndpointTestResult, ProviderId, ProviderInfo, ProviderUpdateInfo, ProviderUpdateResult,
    ProviderUsage, SlashCommand, WorkspaceId,
};
use tauri::State;
use tauri::ipc::Channel;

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
pub(super) async fn provider_auth_info(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
) -> Result<ProviderAuthInfo> {
    state.provider_auth_info(&provider_id).await
}

#[tauri::command]
pub(super) async fn provider_auth_login_start(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    method: Option<ProviderAuthLoginMethod>,
    target: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    on_event: Channel<ProviderAuthLoginEvent>,
) -> Result<ProviderAuthLoginStartResult> {
    let channel = on_event.clone();
    let emit: Arc<dyn Fn(ProviderAuthLoginEvent) + Send + Sync> = Arc::new(move |event| {
        let _ = channel.send(event);
    });
    state
        .provider_auth_login_start(
            &provider_id,
            method.unwrap_or_default(),
            target,
            cols.unwrap_or(96),
            rows.unwrap_or(24),
            emit,
        )
        .await
}

#[tauri::command]
pub(super) async fn provider_auth_login_cancel(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<()> {
    state.provider_auth_login_cancel(&session_id).await
}

#[tauri::command]
pub(super) async fn provider_auth_logout(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    target: Option<String>,
) -> Result<ProviderAuthLogoutResult> {
    state.provider_auth_logout(&provider_id, target).await
}

#[tauri::command]
pub(super) async fn provider_auth_open_external_terminal(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    target: Option<String>,
) -> Result<()> {
    state
        .provider_auth_open_external_terminal(&provider_id, target)
        .await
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
pub(super) async fn provider_endpoint_secret_set(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    endpoint_id: String,
    secret: String,
) -> Result<ProviderEndpointSecretStatus> {
    state
        .provider_endpoint_secret_set(&provider_id, &endpoint_id, secret)
        .await
}

#[tauri::command]
pub(super) async fn provider_endpoint_secret_delete(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    endpoint_id: String,
) -> Result<ProviderEndpointSecretStatus> {
    state
        .provider_endpoint_secret_delete(&provider_id, &endpoint_id)
        .await
}

#[tauri::command]
pub(super) async fn provider_endpoint_secret_status(
    state: State<'_, Arc<AppState>>,
    provider_id: ProviderId,
    endpoint_ids: Option<Vec<String>>,
) -> Result<Vec<ProviderEndpointSecretStatus>> {
    state
        .provider_endpoint_secret_status(&provider_id, endpoint_ids)
        .await
}

#[tauri::command]
pub(super) async fn provider_endpoint_test(
    state: State<'_, Arc<AppState>>,
    request: ProviderEndpointTestRequest,
) -> Result<ProviderEndpointTestResult> {
    state.provider_endpoint_test(request).await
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
