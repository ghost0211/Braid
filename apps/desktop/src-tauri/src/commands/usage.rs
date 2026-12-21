use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    UsageAnalyticsQuery, UsageAnalyticsReport, UsageCycleObservedQuota, UsageCycleRecord,
    UsageCycleTokenEstimateQuery, UsageSubscription, UsageTotals,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn usage_analytics(
    state: State<'_, Arc<AppState>>,
    query: UsageAnalyticsQuery,
) -> Result<UsageAnalyticsReport> {
    state.core().usage_analytics(query).await
}

#[tauri::command]
pub(super) async fn usage_subscription_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<UsageSubscription>> {
    state.core().usage_subscription_list().await
}

#[tauri::command]
pub(super) async fn usage_subscription_save(
    state: State<'_, Arc<AppState>>,
    subscription: UsageSubscription,
) -> Result<UsageSubscription> {
    state.core().usage_subscription_save(subscription).await
}

#[tauri::command]
pub(super) async fn usage_subscription_delete(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<()> {
    state.core().usage_subscription_delete(&id).await
}

#[tauri::command]
pub(super) async fn usage_cycle_list(
    state: State<'_, Arc<AppState>>,
    subscription_id: Option<String>,
) -> Result<Vec<UsageCycleRecord>> {
    state.core().usage_cycle_list(subscription_id).await
}

#[tauri::command]
pub(super) async fn usage_cycle_save(
    state: State<'_, Arc<AppState>>,
    record: UsageCycleRecord,
) -> Result<UsageCycleRecord> {
    state.core().usage_cycle_save(record).await
}

#[tauri::command]
pub(super) async fn usage_cycle_delete(state: State<'_, Arc<AppState>>, id: String) -> Result<()> {
    state.core().usage_cycle_delete(&id).await
}

#[tauri::command]
pub(super) async fn usage_cycle_estimate_tokens(
    state: State<'_, Arc<AppState>>,
    query: UsageCycleTokenEstimateQuery,
) -> Result<UsageTotals> {
    state.core().usage_cycle_estimate_tokens(query).await
}

#[tauri::command]
pub(super) async fn usage_cycle_observed_quota(
    state: State<'_, Arc<AppState>>,
    query: UsageCycleTokenEstimateQuery,
) -> Result<Option<UsageCycleObservedQuota>> {
    state.core().usage_cycle_observed_quota(query).await
}
