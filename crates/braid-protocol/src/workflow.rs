//! Domain types and IPC DTOs for cross-agent collaboration workflow templates (contract v1.42 / v1.47 / v1.50).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ApprovalPolicy, Effort, ProviderId, TaskId, WorkspaceId};

/// Current portable JSON schema version for exported/imported workflow templates (v1.50).
pub const PORTABLE_WORKFLOW_TEMPLATE_SCHEMA_VERSION: u32 = 1;

/// Discriminator kind tag for portable workflow template JSON documents (v1.50).
pub const PORTABLE_WORKFLOW_TEMPLATE_KIND: &str = "braid-workflow-template";

/// Collaboration workflow template kind (4 built-in presets plus user-defined custom templates).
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
    /// User-defined reusable multi-stage collaboration template (contract v1.47).
    Custom,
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
    /// Optional explicit read-only guard enforcing `ApprovalPolicy::Ask` on this stage (v1.47).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub read_only: Option<bool>,
    /// Optional flag to run this write-capable stage inside an isolated Git worktree (v1.50).
    /// Read-only stages always resolve to `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub use_worktree: Option<bool>,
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
    /// Pass/fail status of the last explicit `braid.json` `scripts.check` run on this stage (v1.50).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_passed: Option<bool>,
    /// Truncated redacted summary/output of the last explicit stage verification run (v1.50).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_summary: Option<String>,
}

/// Persisted cross-agent collaboration workflow run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub template: WorkflowTemplateKind,
    /// Optional custom template ID used to launch this run (v1.47).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub template_id: Option<String>,
    /// Optional human-readable template display name snapshotted at launch (v1.47).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub template_name: Option<String>,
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
    /// Optional custom template ID when launching from a user-defined template (v1.47).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub template_id: Option<String>,
    /// Optional custom template display name snapshotted on the workflow run (v1.47).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub template_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub title: Option<String>,
    pub workspace_id: WorkspaceId,
    pub goal: String,
    pub stages: Vec<WorkflowStageSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub approval_policy: Option<ApprovalPolicy>,
    /// Optional existing idle task ID bound directly as the completed first entry stage (v1.50).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub source_task_id: Option<TaskId>,
}

/// Reusable stage definition stored inside a user-defined [`CustomWorkflowTemplate`] (v1.47).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CustomWorkflowStageTemplate {
    pub id: String,
    pub role: String,
    pub title: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_provider: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub default_effort: Option<Effort>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub parallel_group: Option<String>,
    #[serde(default)]
    pub prompt_template: String,
    /// Optional default isolated Git worktree flag for this stage (v1.50).
    /// Automatically disabled when `read_only` is `true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub use_worktree: Option<bool>,
}

/// Portable JSON representation for exporting and importing a custom workflow template (v1.50).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PortableWorkflowTemplate {
    pub schema_version: u32,
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub badge: Option<String>,
    pub stages: Vec<CustomWorkflowStageTemplate>,
}

/// Persisted user-defined reusable cross-agent collaboration template (v1.47).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CustomWorkflowTemplate {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub badge: Option<String>,
    pub stages: Vec<CustomWorkflowStageTemplate>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Input payload for creating or updating a user-defined collaboration template (v1.47).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SaveCustomWorkflowTemplateInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub badge: Option<String>,
    pub stages: Vec<CustomWorkflowStageTemplate>,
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
            template_id: None,
            template_name: None,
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
                    read_only: Some(true),
                    use_worktree: Some(false),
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
                    read_only: None,
                    use_worktree: None,
                },
            ],
            approval_policy: Some(ApprovalPolicy::Ask),
            source_task_id: Some("task-source-1".into()),
        };
        let value = serde_json::to_value(&create).expect("serialize create input");
        assert_eq!(value["template"], "dualAnalyzeSynthesize");
        assert_eq!(value["workspaceId"], "__scratch__");
        assert_eq!(value["stages"][0]["parallelGroup"], "analyze");
        assert_eq!(value["stages"][0]["useWorktree"], false);
        assert_eq!(value["stages"][1]["dependsOn"][0], "analyze_a");
        assert_eq!(value["approvalPolicy"], "ask");
        assert_eq!(value["sourceTaskId"], "task-source-1");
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
            template_id: None,
            template_name: None,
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
                check_passed: Some(true),
                check_summary: Some("通过（exit 0，120ms）".into()),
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
        assert_eq!(run_json["stages"][0]["checkPassed"], true);
        assert_eq!(
            run_json["stages"][0]["checkSummary"],
            "通过（exit 0，120ms）"
        );
        let run_back: WorkflowRun =
            serde_json::from_value(run_json).expect("deserialize workflow run");
        assert_eq!(run_back, run);

        let custom_save = SaveCustomWorkflowTemplateInput {
            id: None,
            name: "安全审计 → 修复 → 回归".into(),
            description: "自定义三段安全修复流水线".into(),
            badge: Some("3 阶段".into()),
            stages: vec![CustomWorkflowStageTemplate {
                id: "audit".into(),
                role: "reviewer".into(),
                title: "安全审计".into(),
                read_only: true,
                default_provider: Some("codex".into()),
                default_model: None,
                default_effort: Some(Effort::High),
                depends_on: vec![],
                parallel_group: None,
                prompt_template: "排查鉴权与注入漏洞。".into(),
                use_worktree: Some(false),
            }],
        };
        let custom_val = serde_json::to_value(&custom_save).expect("serialize custom template");
        assert_eq!(custom_val["stages"][0]["readOnly"], true);
        assert_eq!(custom_val["stages"][0]["defaultProvider"], "codex");
        assert_eq!(custom_val["stages"][0]["useWorktree"], false);
        let custom_back: SaveCustomWorkflowTemplateInput =
            serde_json::from_value(custom_val).expect("deserialize custom template");
        assert_eq!(custom_back, custom_save);

        let portable = PortableWorkflowTemplate {
            schema_version: PORTABLE_WORKFLOW_TEMPLATE_SCHEMA_VERSION,
            kind: PORTABLE_WORKFLOW_TEMPLATE_KIND.into(),
            name: custom_save.name.clone(),
            description: custom_save.description.clone(),
            badge: custom_save.badge.clone(),
            stages: custom_save.stages.clone(),
        };
        let portable_val = serde_json::to_value(&portable).expect("serialize portable template");
        assert_eq!(portable_val["schemaVersion"], 1);
        assert_eq!(portable_val["kind"], "braid-workflow-template");
        assert!(portable_val.get("id").is_none());
        let portable_back: PortableWorkflowTemplate =
            serde_json::from_value(portable_val).expect("deserialize portable template");
        assert_eq!(portable_back, portable);
    }
}
