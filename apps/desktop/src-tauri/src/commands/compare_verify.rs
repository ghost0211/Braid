use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{CompareVerificationReport, ComparisonId, TaskId};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn compare_verification_summary(
    state: State<'_, Arc<AppState>>,
    comparison_id: ComparisonId,
) -> Result<CompareVerificationReport> {
    state
        .core()
        .compare_verification_summary(&comparison_id)
        .await
}

#[tauri::command]
pub(super) async fn compare_run_verification(
    state: State<'_, Arc<AppState>>,
    comparison_id: ComparisonId,
    candidate_task_ids: Option<Vec<TaskId>>,
) -> Result<CompareVerificationReport> {
    state
        .core()
        .compare_run_verification(&comparison_id, candidate_task_ids)
        .await
}
