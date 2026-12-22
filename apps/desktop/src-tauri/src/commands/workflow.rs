use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    AdvanceWorkflowStageInput, CreateWorkflowRunInput, CustomWorkflowTemplate,
    SaveCustomWorkflowTemplateInput, WorkflowRun,
};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn workflow_list(state: State<'_, Arc<AppState>>) -> Result<Vec<WorkflowRun>> {
    state.core().workflow_list().await
}

#[tauri::command]
pub(super) async fn workflow_create(
    state: State<'_, Arc<AppState>>,
    input: CreateWorkflowRunInput,
) -> Result<WorkflowRun> {
    let _route = state.lock_ssh_routing().await;
    state.core().workflow_create(input).await
}

#[tauri::command]
pub(super) async fn workflow_advance(
    state: State<'_, Arc<AppState>>,
    input: AdvanceWorkflowStageInput,
) -> Result<WorkflowRun> {
    let _route = state.lock_ssh_routing().await;
    state.core().workflow_advance(input).await
}

#[tauri::command]
pub(super) async fn workflow_delete(
    state: State<'_, Arc<AppState>>,
    workflow_id: String,
) -> Result<()> {
    state.core().workflow_delete(&workflow_id).await
}

#[tauri::command]
pub(super) async fn workflow_template_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<CustomWorkflowTemplate>> {
    state.core().workflow_template_list().await
}

#[tauri::command]
pub(super) async fn workflow_template_save(
    state: State<'_, Arc<AppState>>,
    input: SaveCustomWorkflowTemplateInput,
) -> Result<CustomWorkflowTemplate> {
    state.core().workflow_template_save(input).await
}

#[tauri::command]
pub(super) async fn workflow_template_delete(
    state: State<'_, Arc<AppState>>,
    template_id: String,
) -> Result<()> {
    state.core().workflow_template_delete(&template_id).await
}

#[tauri::command]
pub(super) async fn workflow_template_export(
    state: State<'_, Arc<AppState>>,
    template_id: String,
) -> Result<String> {
    state.core().workflow_template_export(&template_id).await
}

#[tauri::command]
pub(super) async fn workflow_template_import(
    state: State<'_, Arc<AppState>>,
    json: String,
) -> Result<CustomWorkflowTemplate> {
    state.core().workflow_template_import(&json).await
}

#[tauri::command]
pub(super) async fn workflow_run_stage_check(
    state: State<'_, Arc<AppState>>,
    workflow_id: String,
    stage_id: String,
) -> Result<WorkflowRun> {
    state
        .core()
        .workflow_run_stage_check(&workflow_id, &stage_id)
        .await
}
