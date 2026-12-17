use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    LocalMcpStatus, RemoteGatewayConfig, RemoteGatewayDevice, RemoteGatewayPairingTicket,
    RemoteGatewayStatus,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn gateway_local_mcp_status(
    state: State<'_, Arc<AppState>>,
) -> Result<LocalMcpStatus> {
    state.local_mcp_status()
}

#[tauri::command]
pub(super) async fn gateway_local_mcp_set_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<LocalMcpStatus> {
    state.local_mcp_set_enabled(enabled).await
}

#[tauri::command]
pub(super) async fn gateway_local_mcp_rotate_token(
    state: State<'_, Arc<AppState>>,
) -> Result<LocalMcpStatus> {
    state.local_mcp_rotate_token().await
}

#[tauri::command]
pub(super) async fn gateway_status(state: State<'_, Arc<AppState>>) -> Result<RemoteGatewayStatus> {
    Ok(state.gateway_status())
}

#[tauri::command]
pub(super) async fn gateway_config_get(
    state: State<'_, Arc<AppState>>,
) -> Result<RemoteGatewayConfig> {
    state.gateway_config_get()
}

#[tauri::command]
pub(super) async fn gateway_config_set(
    state: State<'_, Arc<AppState>>,
    config: RemoteGatewayConfig,
) -> Result<RemoteGatewayStatus> {
    state.gateway_config_set(config).await
}

#[tauri::command]
pub(super) async fn gateway_create_pairing(
    state: State<'_, Arc<AppState>>,
    ttl_secs: Option<u64>,
    public_url_override: Option<String>,
) -> Result<RemoteGatewayPairingTicket> {
    state
        .gateway_create_pairing(ttl_secs, public_url_override)
        .await
}

#[tauri::command]
pub(super) async fn gateway_device_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<RemoteGatewayDevice>> {
    state.gateway_device_list()
}

#[tauri::command]
pub(super) async fn gateway_device_revoke(
    state: State<'_, Arc<AppState>>,
    device_id: Option<String>,
) -> Result<u32> {
    state.gateway_device_revoke(device_id)
}

#[tauri::command]
pub(super) async fn gateway_device_delete(
    state: State<'_, Arc<AppState>>,
    device_id: Option<String>,
) -> Result<u32> {
    state.gateway_device_delete(device_id)
}
