use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    AdoptComparisonInput, AdoptComparisonResult, Comparison, ComparisonId, CreateComparisonInput,
    DiscardComparisonInput,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn compare_list(state: State<'_, Arc<AppState>>) -> Result<Vec<Comparison>> {
    state.core().compare_list().await
}

#[tauri::command]
pub(super) async fn compare_get(
    state: State<'_, Arc<AppState>>,
    comparison_id: ComparisonId,
) -> Result<Comparison> {
    state.core().compare_get(&comparison_id).await
}

#[tauri::command]
pub(super) async fn compare_create(
    state: State<'_, Arc<AppState>>,
    input: CreateComparisonInput,
) -> Result<Comparison> {
    let _route = state.lock_ssh_routing().await;
    state.core().compare_create(input).await
}

#[tauri::command]
pub(super) async fn compare_adopt(
    state: State<'_, Arc<AppState>>,
    input: AdoptComparisonInput,
) -> Result<AdoptComparisonResult> {
    let _route = state.lock_ssh_routing().await;
    state.core().compare_adopt(input).await
}

#[tauri::command]
pub(super) async fn compare_discard(
    state: State<'_, Arc<AppState>>,
    input: DiscardComparisonInput,
) -> Result<AdoptComparisonResult> {
    let _route = state.lock_ssh_routing().await;
    state.core().compare_discard(input).await
}

#[tauri::command]
pub(super) async fn compare_delete(
    state: State<'_, Arc<AppState>>,
    comparison_id: ComparisonId,
    delete_tasks: Option<bool>,
) -> Result<()> {
    let _route = state.lock_ssh_routing().await;
    state
        .core()
        .compare_delete(&comparison_id, delete_tasks)
        .await
}
