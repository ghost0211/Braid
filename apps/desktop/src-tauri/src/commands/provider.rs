use braid_core::error::Result;
use braid_protocol::{ModelInfo, ProviderId, ProviderInfo, ProviderUsage};

use super::not_implemented;

#[tauri::command]
pub(super) fn provider_list() -> Result<Vec<ProviderInfo>> {
    not_implemented("provider_list")
}

#[tauri::command]
pub(super) fn provider_probe(provider_id: ProviderId) -> Result<ProviderInfo> {
    not_implemented("provider_probe")
}

#[tauri::command]
pub(super) fn provider_models(
    provider_id: ProviderId,
    refresh: Option<bool>,
) -> Result<Vec<ModelInfo>> {
    not_implemented("provider_models")
}

#[tauri::command]
pub(super) fn provider_usage(provider_id: ProviderId) -> Result<Option<ProviderUsage>> {
    not_implemented("provider_usage")
}
