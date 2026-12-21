use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{AgentQualityQuery, AgentQualityReport};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn agent_quality_report(
    state: State<'_, Arc<AppState>>,
    query: AgentQualityQuery,
) -> Result<AgentQualityReport> {
    state.core().agent_quality_report(query).await
}
