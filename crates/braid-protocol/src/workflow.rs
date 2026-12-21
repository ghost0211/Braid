//! Domain types and IPC DTOs for cross-agent collaboration workflow templates (contract v1.42).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ApprovalPolicy, Effort, ProviderId, TaskId, WorkspaceId};

/// Built-in structured cross-agent collaboration templates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowTemplateKind {
    /// Implement -> Independent Read-Only Review -> Fix by original developer.
    ImplementReviewFix,
    /// Architecture/Plan -> Implement -> Independent Test & Verify.
    PlanImplementTest,
    /// Dual Agents Parallel Independent Analysis -> Third Agent Synthesize.
    DualAnalyzeSynthesize,
    /// Main Development -> Repeatable Continuous Code Review (with feedback loop back to dev).
    DevContinuousReview,
}

/// Overall lifecycle status of a persisted workflow run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowRunStatus {
    /// One or more stages are pending or running.
    #[default]
    Active,
    /// All stages have completed at least once without active failures.
    Completed,
    /// At least one stage failed or was cancelled while no stages are currently running.
    Failed,
}

/// Execution status of a single stage inside a workflow run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowStageStatus {
    /// Waiting for upstream stages and explicit user advancement.
    #[default]
    Pending,
    /// Associated Braid task is starting, running, or awaiting approval.
    Running,
    /// Associated Braid task completed its turn and is idle/disconnected.
    Completed,
    /// Associated Braid task failed or was cancelled.
    Failed,
}

/// Static specification of one stage inside a workflow run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStageSpec {
    /// Unique stage identifier within the workflow run (e.g. `"implement"`, `"review"`, `"fix"`).
    pub id: String,
    /// Semantic role key (e.g. `"implementer"`, `"reviewer"`, `"analyst_a"`).
    pub role: String,
    /// Human-readable stage title.
    pub title: String,
    /// Assigned Braid provider ID for this stage.
    pub provider: ProviderId,
    /// Optional model override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    /// Optional reasoning effort override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
    /// Upstream stage IDs that must finish before advancing into this stage.
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// Optional parallel group name shared by stages that execute concurrently.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub parallel_group: Option<String>,
    /// Stage instruction template blended with workflow goal and upstream context.
    #[serde(default)]
    pub prompt_template: String,
}

/// Runtime state of a workflow stage synchronized with its underlying Braid task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStageState {
    pub spec: WorkflowStageSpec,
    #[serde(default)]
    pub status: WorkflowStageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub task_id: Option<TaskId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub summary_excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error: Option<String>,
    #[serde(default)]
    pub run_count: u32,
}

/// Persisted cross-agent collaboration workflow run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub template: WorkflowTemplateKind,
    pub title: String,
    pub workspace_id: WorkspaceId,
    pub goal: String,
    #[serde(default)]
    pub status: WorkflowRunStatus,
    pub stages: Vec<WorkflowStageState>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Input payload for creating and launching a new workflow run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkflowRunInput {
    pub template: WorkflowTemplateKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub workspace_id: WorkspaceId,
    pub goal: String,
    pub stages: Vec<WorkflowStageSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub approval_policy: Option<ApprovalPolicy>,
}

/// Input payload for explicitly advancing (or re-triggering) a workflow stage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AdvanceWorkflowStageInput {
    pub workflow_id: String,
    pub stage_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_prompt: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_dtos_serialize_camel_case_and_roundtrip() {
        let create = CreateWorkflowRunInput {
            template: WorkflowTemplateKind::DualAnalyzeSynthesize,
            title: Some("认证方案对比".into()),
            workspace_id: "__scratch__".into(),
            goal: "评估 JWT 与 Session Cookie 优劣".into(),
            stages: vec![
                WorkflowStageSpec {
                    id: "analyze_a".into(),
                    role: "analyst_a".into(),
                    title: "独立分析 A".into(),
                    provider: "claude".into(),
                    model: Some("claude-sonnet".into()),
                    effort: Some(Effort::High),
                    depends_on: vec![],
                    parallel_group: Some("analyze".into()),
                    prompt_template: "从安全性与扩展性独立分析目标。".into(),
                },
                WorkflowStageSpec {
                    id: "synthesize".into(),
                    role: "synthesizer".into(),
                    title: "综合汇总".into(),
                    provider: "codex".into(),
                    model: None,
                    effort: None,
                    depends_on: vec!["analyze_a".into()],
                    parallel_group: None,
                    prompt_template: "对比并给出最终落地建议。".into(),
                },
            ],
            approval_policy: Some(ApprovalPolicy::Ask),
        };
        let value = serde_json::to_value(&create).expect("serialize create input");
        assert_eq!(value["template"], "dualAnalyzeSynthesize");
        assert_eq!(value["workspaceId"], "__scratch__");
        assert_eq!(value["stages"][0]["parallelGroup"], "analyze");
        assert_eq!(value["stages"][1]["dependsOn"][0], "analyze_a");
        assert_eq!(value["approvalPolicy"], "ask");
        let parsed: CreateWorkflowRunInput =
            serde_json::from_value(value).expect("deserialize create input");
        assert_eq!(parsed, create);

        let minimal_advance: AdvanceWorkflowStageInput =
            serde_json::from_str(r#"{"workflowId":"wf-1","stageId":"review"}"#)
                .expect("minimal advance parses");
        assert_eq!(minimal_advance.workflow_id, "wf-1");
        assert_eq!(minimal_advance.stage_id, "review");
        assert_eq!(minimal_advance.custom_prompt, None);

        let run = WorkflowRun {
            id: "wf-1".into(),
            template: WorkflowTemplateKind::ImplementReviewFix,
            title: "登录改造".into(),
            workspace_id: "ws-1".into(),
            goal: "实现 OTP 登录".into(),
            status: WorkflowRunStatus::Active,
            stages: vec![WorkflowStageState {
                spec: create.stages[0].clone(),
                status: WorkflowStageStatus::Running,
                task_id: Some("task-1".into()),
                started_at: Some(1_700_000_000_000),
                completed_at: None,
                summary_excerpt: Some("已完成初步分析".into()),
                error: None,
                run_count: 1,
            }],
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_500,
        };
        let run_json = serde_json::to_value(&run).expect("serialize workflow run");
        assert_eq!(run_json["template"], "implementReviewFix");
        assert_eq!(run_json["status"], "active");
        assert_eq!(run_json["stages"][0]["status"], "running");
        assert_eq!(run_json["stages"][0]["runCount"], 1);
        assert_eq!(run_json["stages"][0]["taskId"], "task-1");
        let run_back: WorkflowRun =
            serde_json::from_value(run_json).expect("deserialize workflow run");
        assert_eq!(run_back, run);
    }
}
