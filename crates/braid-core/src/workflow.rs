//! Cross-agent collaboration workflow orchestration (contract v1.42 / v1.47 / v1.50).
//!
//! Supports four built-in human-in-the-loop collaboration templates plus user-defined
//! reusable custom templates:
//! - [`WorkflowTemplateKind::ImplementReviewFix`]
//! - [`WorkflowTemplateKind::PlanImplementTest`]
//! - [`WorkflowTemplateKind::DualAnalyzeSynthesize`]
//! - [`WorkflowTemplateKind::DevContinuousReview`]
//! - [`WorkflowTemplateKind::Custom`]
//!
//! Safety invariants:
//! - Entry stages (those with empty `depends_on`) launch on `workflow_create`; all
//!   subsequent stage transitions and continuous re-reviews MUST be explicitly triggered
//!   by the user via `workflow_advance` (no unattended background loops).
//! - Optional `source_task_id` binds an existing idle, non-archived, same-workspace task
//!   directly as the completed first entry stage and NEVER sends a duplicate prompt to it.
//! - Stage-level `braid.json` `scripts.check` verification runs ONLY on explicit user
//!   invocation (`workflow_run_stage_check`) via [`crate::project_config::run`].
//! - Advancing while any required upstream stage or the target stage is still running
//!   returns [`BraidError::CONFLICT`].
//! - Deleting a workflow record or custom template removes only the orchestration metadata
//!   and NEVER deletes linked Braid tasks or historical workflow runs.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use braid_git::Git;
use braid_protocol::{
    AdvanceWorkflowStageInput, ApprovalPolicy, ContentBlock, CreateTaskInput,
    CreateWorkflowRunInput, CustomWorkflowStageTemplate, CustomWorkflowTemplate, FileDiffSummary,
    PORTABLE_WORKFLOW_TEMPLATE_KIND, PORTABLE_WORKFLOW_TEMPLATE_SCHEMA_VERSION,
    PortableWorkflowTemplate, ProjectScriptKind, ProviderStatus, SaveCustomWorkflowTemplateInput,
    Task, TaskEvent, TaskStatus, WorkflowRun, WorkflowRunStatus, WorkflowStageSpec,
    WorkflowStageState, WorkflowStageStatus, WorkflowTemplateKind, Workspace,
};
use braid_store::Store;
use parking_lot::Mutex as SyncMutex;
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;
use tracing::{debug, warn};
use ulid::Ulid;

use crate::diff::DiffService;
use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::project_config;
use crate::registry::ProviderRegistry;
use crate::session::SessionManager;
use crate::support::{map_store_error, now_ms};
use crate::workspace::is_scratch_workspace_id;

/// Storage key used to persist workflow runs as JSON without requiring SQLite migrations.
pub const COLLAB_WORKFLOWS_STORAGE_KEY: &str = "collab_workflows";
/// Storage key used to persist user-defined reusable workflow templates (v1.47).
pub const CUSTOM_WORKFLOW_TEMPLATES_STORAGE_KEY: &str = "custom_workflow_templates";

const MAX_WORKFLOW_RUNS: usize = 200;
const MAX_CUSTOM_WORKFLOW_TEMPLATES: usize = 50;
const MAX_WORKFLOW_STAGES: usize = 12;
const MAX_IMPORT_TEMPLATE_JSON_BYTES: usize = 256 * 1024;
const MAX_TEMPLATE_NAME_CHARS: usize = 80;
const MAX_TEMPLATE_DESC_CHARS: usize = 400;
const MAX_TEMPLATE_BADGE_CHARS: usize = 24;
const MAX_STAGE_TITLE_CHARS: usize = 64;
const MAX_SUMMARY_EXCERPT_CHARS: usize = 600;
const MAX_CHECK_SUMMARY_CHARS: usize = 2_400;
const MAX_ERROR_CHARS: usize = 320;
const MAX_UPSTREAM_REPLY_CHARS: usize = 3_000;
const MAX_DIFF_SECTION_CHARS: usize = 4_000;
const MAX_DIFF_FILES_LISTED: usize = 40;
const MAX_DERIVED_TITLE_CHARS: usize = 48;

static WORKFLOW_LOCKS: LazyLock<SyncMutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>> =
    LazyLock::new(|| SyncMutex::new(HashMap::new()));

fn workflow_lock_for(store: &Store) -> Arc<AsyncMutex<()>> {
    let key = store.paths().database();
    let mut map = WORKFLOW_LOCKS.lock();
    Arc::clone(
        map.entry(key)
            .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
    )
}

/// Dependencies required to orchestrate cross-agent collaboration workflows.
pub(crate) struct WorkflowContext<'a> {
    pub store: &'a Store,
    pub git: Option<&'a Git>,
    pub registry: &'a Arc<ProviderRegistry>,
    pub event_bus: &'a Arc<EventBus>,
    pub sessions: &'a Arc<SessionManager>,
    pub diffs: &'a Arc<DiffService>,
}

/// Returns canonical default stage specifications (with blank `provider`) for a built-in template.
pub fn default_stage_specs(template: WorkflowTemplateKind) -> Vec<WorkflowStageSpec> {
    match template {
        WorkflowTemplateKind::ImplementReviewFix => vec![
            WorkflowStageSpec {
                id: "implement".into(),
                role: "implementer".into(),
                title: "功能实现".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: Vec::new(),
                parallel_group: None,
                prompt_template:
                    "请针对协作目标完成设计与代码实现，完成后简明总结关键修改与验证结果。".into(),
                read_only: Some(false),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "review".into(),
                role: "reviewer".into(),
                title: "独立审阅".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: vec!["implement".into()],
                parallel_group: None,
                prompt_template: "请作为独立代码审阅者执行只读代码审阅（严禁修改、格式化或提交任何文件），结合上游实现结论与代码改动逐条列出缺陷、风险与具体修复建议。".into(),
                read_only: Some(true),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "fix".into(),
                role: "fixer".into(),
                title: "按意见修复".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: vec!["review".into()],
                parallel_group: None,
                prompt_template:
                    "请结合上游审阅意见逐条修复问题并补充必要测试，完成后总结修复明细与验证结果。"
                        .into(),
                read_only: Some(false),
                use_worktree: None,
            },
        ],
        WorkflowTemplateKind::PlanImplementTest => vec![
            WorkflowStageSpec {
                id: "plan".into(),
                role: "planner".into(),
                title: "方案规划".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: Vec::new(),
                parallel_group: None,
                prompt_template: "请分析协作目标与现有代码结构，输出清晰可执行的实施方案、模块划分与验收检查清单（此阶段仅做只读调研与规划，不要修改文件）。".into(),
                read_only: Some(true),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "implement".into(),
                role: "implementer".into(),
                title: "按方案实现".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: vec!["plan".into()],
                parallel_group: None,
                prompt_template:
                    "请严格依据上游规划方案实施代码修改，完成后汇报已落地变更与待测试点。".into(),
                read_only: Some(false),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "test".into(),
                role: "tester".into(),
                title: "独立测试与验证".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: vec!["implement".into()],
                parallel_group: None,
                prompt_template:
                    "请针对上游实现编写并运行测试与回归检查，核验边界条件并汇报测试结果与遗留风险。"
                        .into(),
                read_only: Some(false),
                use_worktree: None,
            },
        ],
        WorkflowTemplateKind::DualAnalyzeSynthesize => vec![
            WorkflowStageSpec {
                id: "analyze_a".into(),
                role: "analyst_a".into(),
                title: "独立分析 A".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: Vec::new(),
                parallel_group: Some("analyze".into()),
                prompt_template:
                    "请独立分析协作目标，给出你的方案评估、关键权衡、潜在风险与推荐结论（只读分析，不要修改文件）。"
                        .into(),
                read_only: Some(true),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "analyze_b".into(),
                role: "analyst_b".into(),
                title: "独立分析 B".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: Vec::new(),
                parallel_group: Some("analyze".into()),
                prompt_template:
                    "请独立分析协作目标，给出你的方案评估、关键权衡、潜在风险与推荐结论（只读分析，不要修改文件）。"
                        .into(),
                read_only: Some(true),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "synthesize".into(),
                role: "synthesizer".into(),
                title: "综合汇总".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: vec!["analyze_a".into(), "analyze_b".into()],
                parallel_group: None,
                prompt_template:
                    "请对比综合上游两位 Agent 的独立分析结论，指出共识与分歧，给出最终推荐决策与行动路线图。"
                        .into(),
                read_only: Some(true),
                use_worktree: None,
            },
        ],
        WorkflowTemplateKind::DevContinuousReview => vec![
            WorkflowStageSpec {
                id: "dev".into(),
                role: "developer".into(),
                title: "主开发".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: Vec::new(),
                parallel_group: None,
                prompt_template:
                    "请持续推进协作目标的开发实现；若收到上游审阅意见，请逐条响应修复并汇报最新改动。"
                        .into(),
                read_only: Some(false),
                use_worktree: None,
            },
            WorkflowStageSpec {
                id: "review".into(),
                role: "continuous_reviewer".into(),
                title: "持续审阅".into(),
                provider: String::new(),
                model: None,
                effort: None,
                depends_on: vec!["dev".into()],
                parallel_group: None,
                prompt_template: "请针对主开发任务的最新代码改动执行只读复审（严禁修改文件），重点核对新增改动与上一轮意见的落实情况，列出仍需修复的问题。".into(),
                read_only: Some(true),
                use_worktree: None,
            },
        ],
        WorkflowTemplateKind::Custom => Vec::new(),
    }
}

/// Lists all persisted user-defined collaboration templates, sorted newest updated first.
pub(crate) async fn list_workflow_templates(store: &Store) -> Result<Vec<CustomWorkflowTemplate>> {
    let lock = workflow_lock_for(store);
    let _guard = lock.lock().await;

    let mut templates = load_templates(store).await?;
    sort_templates(&mut templates);
    Ok(templates)
}

/// Creates or updates a persisted user-defined reusable collaboration template.
pub(crate) async fn save_workflow_template(
    store: &Store,
    input: SaveCustomWorkflowTemplateInput,
) -> Result<CustomWorkflowTemplate> {
    let name = input.name.trim().to_owned();
    if name.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作模板名称不能为空。",
        ));
    }
    if name.chars().count() > MAX_TEMPLATE_NAME_CHARS {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("协作模板名称长度不能超过 {MAX_TEMPLATE_NAME_CHARS} 个字符。"),
        ));
    }

    let description = truncate_chars(input.description.trim(), MAX_TEMPLATE_DESC_CHARS);
    let badge = input
        .badge
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| truncate_chars(value, MAX_TEMPLATE_BADGE_CHARS));

    let stages = normalize_and_validate_custom_template_stages(input.stages)?;

    let requested_id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);

    let lock = workflow_lock_for(store);
    let _guard = lock.lock().await;

    let mut templates = load_templates(store).await?;
    let now = now_ms();

    let saved = if let Some(existing_id) = requested_id
        && let Some(existing) = templates.iter_mut().find(|item| item.id == existing_id)
    {
        existing.name = name;
        existing.description = description;
        existing.badge = badge;
        existing.stages = stages;
        existing.updated_at = now;
        existing.clone()
    } else {
        if templates.len() >= MAX_CUSTOM_WORKFLOW_TEMPLATES {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "最多支持保存 {MAX_CUSTOM_WORKFLOW_TEMPLATES} 个自定义协作模板，请先删除不再使用的模板。"
                ),
            ));
        }
        let template = CustomWorkflowTemplate {
            id: Ulid::generate().to_string(),
            name,
            description,
            badge,
            stages,
            created_at: now,
            updated_at: now,
        };
        templates.push(template.clone());
        template
    };

    sort_templates(&mut templates);
    save_templates(store, &templates).await?;
    Ok(saved)
}

/// Deletes a persisted user-defined collaboration template without touching existing workflow runs.
pub(crate) async fn delete_workflow_template(store: &Store, template_id: &str) -> Result<()> {
    let lock = workflow_lock_for(store);
    let _guard = lock.lock().await;

    let mut templates = load_templates(store).await?;
    let before = templates.len();
    templates.retain(|item| item.id != template_id);
    if templates.len() == before {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("自定义协作模板 '{template_id}' 不存在。"),
        ));
    }
    save_templates(store, &templates).await?;
    Ok(())
}

/// Exports a persisted custom collaboration template as portable formatted JSON (v1.50).
/// Local private IDs and timestamps are stripped for clean cross-machine/team sharing.
pub(crate) async fn export_workflow_template(store: &Store, template_id: &str) -> Result<String> {
    let lock = workflow_lock_for(store);
    let _guard = lock.lock().await;

    let templates = load_templates(store).await?;
    let template = templates
        .into_iter()
        .find(|item| item.id == template_id)
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("自定义协作模板 '{template_id}' 不存在。"),
            )
        })?;

    let portable = PortableWorkflowTemplate {
        schema_version: PORTABLE_WORKFLOW_TEMPLATE_SCHEMA_VERSION,
        kind: PORTABLE_WORKFLOW_TEMPLATE_KIND.to_owned(),
        name: template.name,
        description: template.description,
        badge: template.badge,
        stages: template.stages,
    };
    serde_json::to_string_pretty(&portable)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))
}

/// Validates and imports a portable workflow template JSON document (v1.50).
/// Reuses DAG acyclicity, stage count (`1..=12`), and template limit (`50`) guards,
/// always allocates a fresh ULID, and NEVER overwrites an existing template.
pub(crate) async fn import_workflow_template(
    store: &Store,
    raw_json: &str,
) -> Result<CustomWorkflowTemplate> {
    if raw_json.len() > MAX_IMPORT_TEMPLATE_JSON_BYTES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "导入的协作模板 JSON 体积超过 256 KiB 上限。",
        ));
    }
    let cleaned = raw_json.strip_prefix('\u{feff}').unwrap_or(raw_json).trim();
    if cleaned.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "请先粘贴或选择要导入的协作模板 JSON。",
        ));
    }

    let payload: PortableWorkflowTemplate = serde_json::from_str(cleaned).map_err(|err| {
        BraidError::new(
            BraidError::CONFLICT,
            format!("无法解析协作模板 JSON（请检查格式与必填字段）：{err}"),
        )
    })?;

    if payload.kind.trim() != PORTABLE_WORKFLOW_TEMPLATE_KIND {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "不支持的模板类型 '{}'（期望 \"{}\"）。",
                payload.kind.trim(),
                PORTABLE_WORKFLOW_TEMPLATE_KIND
            ),
        ));
    }
    if payload.schema_version != PORTABLE_WORKFLOW_TEMPLATE_SCHEMA_VERSION {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "不支持的协作模板版本 schemaVersion={}（仅支持 v{}）。",
                payload.schema_version, PORTABLE_WORKFLOW_TEMPLATE_SCHEMA_VERSION
            ),
        ));
    }

    // Passing `id: None` guarantees a fresh ULID and prevents overwriting any existing template.
    save_workflow_template(
        store,
        SaveCustomWorkflowTemplateInput {
            id: None,
            name: payload.name,
            description: payload.description,
            badge: payload.badge,
            stages: payload.stages,
        },
    )
    .await
}

/// Lists all persisted workflow runs after synchronizing every stage against live task state.
pub(crate) async fn list_workflows(ctx: WorkflowContext<'_>) -> Result<Vec<WorkflowRun>> {
    ctx.event_bus.flush().await;
    let lock = workflow_lock_for(ctx.store);
    let _guard = lock.lock().await;

    let mut runs = load_runs(ctx.store).await?;
    let mut dirty = false;
    for run in &mut runs {
        if sync_workflow_run(ctx.store, run).await? {
            dirty = true;
        }
    }
    sort_runs(&mut runs);
    if dirty {
        save_runs(ctx.store, &runs).await?;
    }
    Ok(runs)
}

/// Validates workspace, goal, optional `source_task_id`, and stage providers, persists
/// the workflow run, and launches all non-reused entry stages as real Braid tasks.
pub(crate) async fn create_workflow(
    ctx: WorkflowContext<'_>,
    input: CreateWorkflowRunInput,
) -> Result<WorkflowRun> {
    ctx.event_bus.flush().await;

    let goal = input.goal.trim().to_owned();
    if goal.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作目标不能为空，请先描述需要完成的任务。",
        ));
    }

    let workspace_id = normalize_workspace_id(&input.workspace_id);
    let workspace = resolve_workspace_opt(ctx.store, &workspace_id).await?;
    let host_id = workspace.as_ref().and_then(|ws| ws.ssh_host_id.as_deref());

    let source_task_id = input
        .source_task_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let source_task = match source_task_id.as_deref() {
        Some(task_id) => {
            let task = ctx
                .store
                .tasks()
                .get(task_id)
                .await
                .map_err(map_store_error)?
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("源会话任务 '{task_id}' 不存在。"),
                    )
                })?;
            if task.archived {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "已归档的会话不能直接转入跨 Agent 协作流，请先取消归档。",
                ));
            }
            if is_task_active(&task.status) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "源会话正在运行或等待审批，请等待本轮结束后再转入协作流。",
                ));
            }
            if matches!(task.status, TaskStatus::Failed | TaskStatus::Cancelled) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "源会话处于失败或已取消状态，请先完成有效轮次后再转入协作流。",
                ));
            }
            if normalize_workspace_id(&task.workspace_id) != workspace_id {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "源会话与目标协作工作区不一致，请选择源会话所属的工作区。",
                ));
            }
            Some(task)
        }
        None => None,
    };

    let specs = normalize_and_validate_stages(
        ctx.registry,
        input.template,
        input.stages,
        &workspace_id,
        host_id,
        source_task.as_ref(),
    )
    .await?;

    let template_id = input
        .template_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let template_name = input
        .template_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| truncate_chars(value, MAX_TEMPLATE_NAME_CHARS));

    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| derive_workflow_title(&goal, input.template, template_name.as_deref()));

    let base_policy = input.approval_policy.unwrap_or(ApprovalPolicy::Ask);
    let now = now_ms();
    let workflow_id = Ulid::generate().to_string();

    let mut stages: Vec<WorkflowStageState> = specs
        .into_iter()
        .map(|spec| WorkflowStageState {
            spec,
            status: WorkflowStageStatus::Pending,
            task_id: None,
            started_at: None,
            completed_at: None,
            summary_excerpt: None,
            error: None,
            run_count: 0,
            check_passed: None,
            check_summary: None,
        })
        .collect();

    let lock = workflow_lock_for(ctx.store);
    let _guard = lock.lock().await;

    let entry_indices: Vec<usize> = stages
        .iter()
        .enumerate()
        .filter_map(|(idx, stage)| stage.spec.depends_on.is_empty().then_some(idx))
        .collect();
    let reused_entry_idx = source_task
        .as_ref()
        .and_then(|_| entry_indices.first().copied());

    let mut created_task_ids: Vec<String> = Vec::with_capacity(entry_indices.len());
    for idx in entry_indices {
        if Some(idx) == reused_entry_idx
            && let Some(src) = source_task.as_ref()
        {
            let (summary_excerpt, _) =
                extract_task_latest_reply_and_error(ctx.store, src, MAX_SUMMARY_EXCERPT_CHARS)
                    .await?;
            stages[idx].task_id = Some(src.id.clone());
            stages[idx].status = WorkflowStageStatus::Completed;
            stages[idx].started_at = Some(src.created_at);
            stages[idx].completed_at = Some(src.updated_at);
            stages[idx].summary_excerpt = summary_excerpt;
            stages[idx].error = None;
            stages[idx].run_count = 1;
            continue;
        }

        let spec = stages[idx].spec.clone();
        let prompt = build_entry_stage_prompt(&title, &goal, &spec, workspace.as_ref());
        let policy = effective_stage_policy(&spec, &base_policy);
        let use_worktree = effective_stage_use_worktree(&spec, workspace.as_ref());
        let task_title = stage_task_title(&title, &spec.title);
        let created = ctx
            .sessions
            .create_task(CreateTaskInput {
                workspace_id: workspace_id.clone(),
                provider: spec.provider.clone(),
                model: spec.model.clone(),
                mode: None,
                effort: spec.effort.clone(),
                approval_policy: policy,
                use_worktree,
                base_branch: None,
                title: Some(task_title),
                initial_prompt: vec![ContentBlock::Text { text: prompt }],
            })
            .await;

        match created {
            Ok(task) => {
                created_task_ids.push(task.id.clone());
                stages[idx].task_id = Some(task.id);
                stages[idx].status = WorkflowStageStatus::Running;
                stages[idx].started_at = Some(now);
                stages[idx].run_count = 1;
            }
            Err(err) => {
                // Roll back ONLY newly created entry tasks; never delete a reused source task.
                for rollback_id in created_task_ids {
                    let _ = ctx.sessions.delete_task(&rollback_id).await;
                }
                return Err(err);
            }
        }
    }

    let initial_status = compute_run_status(&stages);
    let mut run = WorkflowRun {
        id: workflow_id,
        template: input.template,
        template_id,
        template_name,
        title,
        workspace_id,
        goal,
        status: initial_status,
        stages,
        created_at: now,
        updated_at: now,
    };

    let mut runs = load_runs(ctx.store).await?;
    runs.push(run.clone());
    sort_runs(&mut runs);
    if runs.len() > MAX_WORKFLOW_RUNS {
        runs.truncate(MAX_WORKFLOW_RUNS);
    }
    save_runs(ctx.store, &runs).await?;

    let _ = sync_workflow_run(ctx.store, &mut run).await?;
    Ok(run)
}

/// Explicitly advances a workflow into `input.stage_id` (or re-triggers continuous review /
/// feedback back to development) after verifying all upstream dependencies have finished.
pub(crate) async fn advance_workflow(
    ctx: WorkflowContext<'_>,
    input: AdvanceWorkflowStageInput,
) -> Result<WorkflowRun> {
    ctx.event_bus.flush().await;
    let lock = workflow_lock_for(ctx.store);
    let _guard = lock.lock().await;

    let mut runs = load_runs(ctx.store).await?;
    let Some(run_idx) = runs.iter().position(|item| item.id == input.workflow_id) else {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("协作流水线 '{}' 不存在。", input.workflow_id),
        ));
    };

    sync_workflow_run(ctx.store, &mut runs[run_idx]).await?;
    let run_snapshot = runs[run_idx].clone();

    let Some(target_idx) = run_snapshot
        .stages
        .iter()
        .position(|stage| stage.spec.id == input.stage_id)
    else {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("阶段 '{}' 不存在。", input.stage_id),
        ));
    };
    let target_stage = &run_snapshot.stages[target_idx];

    // Guard 1: Reject if the target stage itself is already running.
    if stage_is_running(ctx.store, target_stage).await? {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!(
                "阶段「{}」正在运行中，请等待本轮完成后再触发。",
                target_stage.spec.title
            ),
        ));
    }

    // Guard 2: Determine upstream stages and verify none are still running or incomplete.
    let upstream_indices = resolve_upstream_indices(&run_snapshot, target_idx);
    let mut upstream_tasks: Vec<(WorkflowStageState, Task)> =
        Vec::with_capacity(upstream_indices.len());
    for &up_idx in &upstream_indices {
        let up_stage = &run_snapshot.stages[up_idx];
        if up_stage.task_id.is_none() || up_stage.status == WorkflowStageStatus::Pending {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "前置阶段「{}」尚未执行，请先完成前置阶段。",
                    up_stage.spec.title
                ),
            ));
        }
        if stage_is_running(ctx.store, up_stage).await? {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "前置阶段「{}」仍在运行中，请等待其完成后再推进。",
                    up_stage.spec.title
                ),
            ));
        }
        if up_stage.status == WorkflowStageStatus::Failed {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "前置阶段「{}」执行失败或已取消，请先修复或重试该阶段后再推进。",
                    up_stage.spec.title
                ),
            ));
        }
        if let Some(task_id) = up_stage.task_id.as_deref()
            && let Some(task) = ctx
                .store
                .tasks()
                .get(task_id)
                .await
                .map_err(map_store_error)?
        {
            if is_task_active(&task.status) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!(
                        "前置阶段「{}」关联任务仍在运行中，请等待其完成后再推进。",
                        up_stage.spec.title
                    ),
                ));
            }
            upstream_tasks.push((up_stage.clone(), task));
        }
    }

    // Validate workspace & provider readiness for target stage before mutating state.
    let workspace = resolve_workspace_opt(ctx.store, &run_snapshot.workspace_id).await?;
    let host_id = workspace.as_ref().and_then(|ws| ws.ssh_host_id.as_deref());
    validate_stage_provider(
        ctx.registry,
        &target_stage.spec.provider,
        &run_snapshot.workspace_id,
        host_id,
    )
    .await?;

    // Collect upstream conclusions & latest diff context.
    let mut upstream_contexts = Vec::with_capacity(upstream_tasks.len());
    for (up_stage, up_task) in &upstream_tasks {
        let collected = collect_upstream_context(
            ctx.store,
            ctx.git,
            ctx.diffs,
            up_stage,
            up_task,
            workspace.as_ref(),
        )
        .await;
        upstream_contexts.push(collected);
    }

    let custom_prompt = input
        .custom_prompt
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());

    let next_run_number = target_stage.run_count.saturating_add(1);
    let prompt = build_downstream_stage_prompt(
        &run_snapshot,
        &target_stage.spec,
        next_run_number,
        &upstream_contexts,
        custom_prompt,
        workspace.as_ref(),
    );

    // If this stage already has an existing non-deleted task, drive it with `prompt`;
    // otherwise create a new Braid task for this stage.
    let existing_target_task = match target_stage.task_id.as_deref() {
        Some(task_id) => ctx
            .store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?,
        None => None,
    };

    let now = now_ms();
    let target_task_id = if let Some(existing) = existing_target_task {
        ctx.sessions
            .prompt(&existing.id, vec![ContentBlock::Text { text: prompt }])
            .await?;
        existing.id
    } else {
        let inherited_policy = upstream_tasks
            .first()
            .map(|(_, task)| task.approval_policy.clone())
            .unwrap_or(ApprovalPolicy::Ask);
        let policy = effective_stage_policy(&target_stage.spec, &inherited_policy);
        let use_worktree = effective_stage_use_worktree(&target_stage.spec, workspace.as_ref());
        let task_title = stage_task_title(&run_snapshot.title, &target_stage.spec.title);
        let created = ctx
            .sessions
            .create_task(CreateTaskInput {
                workspace_id: run_snapshot.workspace_id.clone(),
                provider: target_stage.spec.provider.clone(),
                model: target_stage.spec.model.clone(),
                mode: None,
                effort: target_stage.spec.effort.clone(),
                approval_policy: policy,
                use_worktree,
                base_branch: None,
                title: Some(task_title),
                initial_prompt: vec![ContentBlock::Text { text: prompt }],
            })
            .await?;
        created.id
    };

    let run = &mut runs[run_idx];
    let stage = &mut run.stages[target_idx];
    stage.task_id = Some(target_task_id);
    stage.status = WorkflowStageStatus::Running;
    stage.started_at = Some(now);
    stage.completed_at = None;
    stage.error = None;
    stage.check_passed = None;
    stage.check_summary = None;
    stage.run_count = next_run_number;
    run.status = WorkflowRunStatus::Active;
    run.updated_at = now;

    let mut updated_run = run.clone();
    sort_runs(&mut runs);
    save_runs(ctx.store, &runs).await?;

    let _ = sync_workflow_run(ctx.store, &mut updated_run).await?;
    Ok(updated_run)
}

/// Explicitly runs the project's validated `braid.json` `scripts.check` in a completed
/// stage task's directory and persists `check_passed` / `check_summary` (v1.50).
///
/// Safety:
/// - Never triggered automatically; called strictly on explicit user action.
/// - Reuses [`crate::project_config::info`] + [`crate::project_config::run`] (single-command
///   grammar, SHA-256 verification, managed process tree, timeout, secret redaction).
pub(crate) async fn run_stage_check(
    ctx: WorkflowContext<'_>,
    workflow_id: &str,
    stage_id: &str,
) -> Result<WorkflowRun> {
    ctx.event_bus.flush().await;

    // Phase 1: Validate workflow, stage, task, workspace, and braid.json under lock.
    let (root, cwd, sha256) = {
        let lock = workflow_lock_for(ctx.store);
        let _guard = lock.lock().await;

        let mut runs = load_runs(ctx.store).await?;
        let Some(run) = runs.iter_mut().find(|item| item.id == workflow_id) else {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("协作流水线 '{workflow_id}' 不存在。"),
            ));
        };
        sync_workflow_run(ctx.store, run).await?;

        let Some(stage) = run.stages.iter().find(|st| st.spec.id == stage_id) else {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("阶段 '{stage_id}' 不存在。"),
            ));
        };
        let Some(task_id) = stage.task_id.as_deref() else {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("阶段「{}」尚未启动，无法运行验收脚本。", stage.spec.title),
            ));
        };
        if stage_is_running(ctx.store, stage).await? || stage.status == WorkflowStageStatus::Pending
        {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "阶段「{}」仍在运行或尚未完成，请等待完成后再运行验收。",
                    stage.spec.title
                ),
            ));
        }

        let task = ctx
            .store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("阶段关联任务 '{task_id}' 不存在。"),
                )
            })?;
        if is_task_active(&task.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "阶段「{}」关联任务仍在运行中，请等待本轮完成后再运行验收。",
                    stage.spec.title
                ),
            ));
        }

        if is_scratch_workspace_id(&run.workspace_id) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "纯文本协作没有关联本地项目目录，无法运行 braid.json 验收脚本。",
            ));
        }
        let workspace = resolve_workspace_opt(ctx.store, &run.workspace_id)
            .await?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::CONFLICT,
                    "仅本地项目支持运行 braid.json 阶段验收脚本。",
                )
            })?;
        if workspace.ssh_host_id.is_some() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "SSH 远程项目暂不支持本地执行 braid.json 阶段验收脚本。",
            ));
        }

        let mut root = PathBuf::from(&workspace.path);
        if workspace.is_git
            && let Some(git) = ctx.git
            && let Ok(repo_root) = git.repo_root(&root).await
        {
            root = repo_root;
        }
        let cwd = validate_stage_task_cwd(&root, &task).await?;
        let config = project_config::info(&root).await?.ok_or_else(|| {
            BraidError::new(
                BraidError::CONFLICT,
                "项目根目录未配置 braid.json（请配置 scripts.check 后再运行阶段验收）。",
            )
        })?;
        if config.check_command.is_none() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "项目 braid.json 未配置 scripts.check 验收脚本。",
            ));
        }
        (root, cwd, config.sha256)
    };

    // Phase 2: Run the validated project check script outside the workflow storage lock.
    let result = project_config::run(&root, &cwd, ProjectScriptKind::Check, &sha256).await?;
    let passed = result.exit_code == 0;
    let summary = format_stage_check_summary(result.exit_code, result.duration_ms, &result.output);

    // Phase 3: Persist check result on the stage state.
    let lock = workflow_lock_for(ctx.store);
    let _guard = lock.lock().await;

    let mut runs = load_runs(ctx.store).await?;
    let Some(run_idx) = runs.iter().position(|item| item.id == workflow_id) else {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("协作流水线 '{workflow_id}' 不存在。"),
        ));
    };
    let now = now_ms();
    {
        let run = &mut runs[run_idx];
        let Some(stage) = run.stages.iter_mut().find(|st| st.spec.id == stage_id) else {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("阶段 '{stage_id}' 不存在。"),
            ));
        };
        stage.check_passed = Some(passed);
        stage.check_summary = Some(summary);
        run.updated_at = now;
    }

    let mut updated_run = runs[run_idx].clone();
    sort_runs(&mut runs);
    save_runs(ctx.store, &runs).await?;
    let _ = sync_workflow_run(ctx.store, &mut updated_run).await?;
    Ok(updated_run)
}

/// Deletes a workflow orchestration record without deleting any of its linked tasks.
pub(crate) async fn delete_workflow(store: &Store, workflow_id: &str) -> Result<()> {
    let lock = workflow_lock_for(store);
    let _guard = lock.lock().await;

    let mut runs = load_runs(store).await?;
    let before = runs.len();
    runs.retain(|item| item.id != workflow_id);
    if runs.len() == before {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("协作流水线 '{workflow_id}' 不存在。"),
        ));
    }
    save_runs(store, &runs).await?;
    Ok(())
}

// -----------------------------------------------------------------------------
// Validation & Template Helpers
// -----------------------------------------------------------------------------

fn normalize_workspace_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || is_scratch_workspace_id(trimmed) {
        "__scratch__".to_owned()
    } else {
        trimmed.to_owned()
    }
}

async fn resolve_workspace_opt(store: &Store, workspace_id: &str) -> Result<Option<Workspace>> {
    if is_scratch_workspace_id(workspace_id) {
        return Ok(None);
    }
    let workspace = store
        .workspaces()
        .get(workspace_id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("工作区 '{workspace_id}' 不存在。"),
            )
        })?;
    Ok(Some(workspace))
}

async fn validate_stage_provider(
    registry: &ProviderRegistry,
    provider_id: &str,
    workspace_id: &str,
    workspace_ssh_host: Option<&str>,
) -> Result<()> {
    let provider_id = provider_id.trim();
    if provider_id.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "每个阶段都必须指定一个可用的 Agent。",
        ));
    }
    if is_scratch_workspace_id(workspace_id) {
        if provider_id.starts_with("ssh:") && crate::ssh::provider_host(provider_id).is_none() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "请选择有效的本地或 SSH 远程 Agent。",
            ));
        }
    } else {
        crate::ssh::ensure_provider_target(provider_id, workspace_ssh_host)?;
    }

    registry.ensure_enabled(provider_id)?;
    registry.get(provider_id)?;
    let info = registry.cached_or_probe(provider_id).await?;
    if info.status != ProviderStatus::Ready {
        let detail = info
            .status_detail
            .as_deref()
            .filter(|d| !d.trim().is_empty())
            .map(|d| format!("（{d}）"))
            .unwrap_or_default();
        return Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("Agent「{}」当前不可用{detail}。", info.display_name),
        ));
    }
    Ok(())
}

async fn normalize_and_validate_stages(
    registry: &ProviderRegistry,
    template: WorkflowTemplateKind,
    input_stages: Vec<WorkflowStageSpec>,
    workspace_id: &str,
    workspace_ssh_host: Option<&str>,
    source_task: Option<&Task>,
) -> Result<Vec<WorkflowStageSpec>> {
    if input_stages.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作流水线至少需要包含一个阶段。",
        ));
    }
    if input_stages.len() > MAX_WORKFLOW_STAGES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("单条协作流水线最多支持 {MAX_WORKFLOW_STAGES} 个阶段。"),
        ));
    }

    let defaults = default_stage_specs(template);
    let defaults_by_id: HashMap<&str, &WorkflowStageSpec> = defaults
        .iter()
        .map(|spec| (spec.id.as_str(), spec))
        .collect();

    let mut seen_ids: HashSet<String> = HashSet::with_capacity(input_stages.len());
    let mut normalized: Vec<WorkflowStageSpec> = Vec::with_capacity(input_stages.len());

    for (idx, mut spec) in input_stages.into_iter().enumerate() {
        spec.id = spec.id.trim().to_owned();
        if spec.id.is_empty() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("第 {} 个阶段缺少有效的阶段 ID。", idx + 1),
            ));
        }
        if !seen_ids.insert(spec.id.clone()) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("存在重复的阶段 ID '{}'。", spec.id),
            ));
        }

        let fallback = defaults_by_id
            .get(spec.id.as_str())
            .copied()
            .or_else(|| defaults.get(idx));

        spec.role = spec.role.trim().to_owned();
        if spec.role.is_empty() {
            spec.role = fallback
                .map(|def| def.role.clone())
                .unwrap_or_else(|| "custom".into());
        }
        spec.title = spec.title.trim().to_owned();
        if spec.title.is_empty() {
            spec.title = fallback
                .map(|def| def.title.clone())
                .unwrap_or_else(|| spec.id.clone());
        }
        spec.provider = spec.provider.trim().to_owned();
        spec.model = spec
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(ToOwned::to_owned);
        spec.parallel_group = spec
            .parallel_group
            .as_deref()
            .map(str::trim)
            .filter(|g| !g.is_empty())
            .map(ToOwned::to_owned);
        spec.depends_on = dedup_non_empty_strings(spec.depends_on);
        spec.prompt_template = spec.prompt_template.trim().to_owned();
        if spec.prompt_template.is_empty()
            && let Some(def) = fallback
        {
            spec.prompt_template = def.prompt_template.clone();
        }
        if spec.read_only.is_none() {
            spec.read_only = fallback.and_then(|def| def.read_only);
        }
        if is_stage_read_only(&spec) && spec.use_worktree == Some(true) {
            spec.use_worktree = Some(false);
        }

        normalized.push(spec);
    }

    // Verify all depends_on references exist and there are no cycles or missing entry stages.
    validate_stage_graph(
        normalized
            .iter()
            .map(|spec| (spec.id.as_str(), spec.depends_on.as_slice())),
        &seen_ids,
    )?;

    let reused_entry_idx = source_task.and_then(|_| {
        normalized
            .iter()
            .position(|spec| spec.depends_on.is_empty())
    });
    if let (Some(idx), Some(src)) = (reused_entry_idx, source_task) {
        normalized[idx].provider = src.provider.clone();
        normalized[idx].model = src.model.clone();
        normalized[idx].effort = src.effort.clone();
        normalized[idx].use_worktree = Some(src.worktree.is_some());
    }

    for (idx, spec) in normalized.iter().enumerate() {
        if Some(idx) == reused_entry_idx {
            continue;
        }
        validate_stage_provider(registry, &spec.provider, workspace_id, workspace_ssh_host).await?;
    }

    Ok(normalized)
}

fn normalize_and_validate_custom_template_stages(
    input_stages: Vec<CustomWorkflowStageTemplate>,
) -> Result<Vec<CustomWorkflowStageTemplate>> {
    if input_stages.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "自定义协作模板至少需要包含一个阶段。",
        ));
    }
    if input_stages.len() > MAX_WORKFLOW_STAGES {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("自定义协作模板最多支持 {MAX_WORKFLOW_STAGES} 个阶段。"),
        ));
    }

    let mut seen_ids: HashSet<String> = HashSet::with_capacity(input_stages.len());
    let mut normalized: Vec<CustomWorkflowStageTemplate> = Vec::with_capacity(input_stages.len());

    for (idx, mut stage) in input_stages.into_iter().enumerate() {
        stage.id = stage.id.trim().to_owned();
        if stage.id.is_empty() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("第 {} 个阶段缺少有效的阶段 ID。", idx + 1),
            ));
        }
        if !seen_ids.insert(stage.id.clone()) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("存在重复的阶段 ID '{}'。", stage.id),
            ));
        }

        stage.title = stage.title.trim().to_owned();
        if stage.title.is_empty() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("第 {} 个阶段标题不能为空。", idx + 1),
            ));
        }
        if stage.title.chars().count() > MAX_STAGE_TITLE_CHARS {
            stage.title = truncate_chars(&stage.title, MAX_STAGE_TITLE_CHARS);
        }

        stage.role = stage.role.trim().to_owned();
        if stage.role.is_empty() {
            stage.role = "custom".into();
        }
        stage.default_provider = stage
            .default_provider
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        stage.default_model = stage
            .default_model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        stage.parallel_group = stage
            .parallel_group
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        stage.depends_on = dedup_non_empty_strings(stage.depends_on);
        stage.prompt_template = stage.prompt_template.trim().to_owned();
        if stage.read_only && stage.use_worktree == Some(true) {
            stage.use_worktree = Some(false);
        }
        normalized.push(stage);
    }

    validate_stage_graph(
        normalized
            .iter()
            .map(|stage| (stage.id.as_str(), stage.depends_on.as_slice())),
        &seen_ids,
    )?;

    Ok(normalized)
}

fn dedup_non_empty_strings(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::with_capacity(items.len());
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn validate_stage_graph<'a>(
    stages: impl IntoIterator<Item = (&'a str, &'a [String])>,
    seen_ids: &HashSet<String>,
) -> Result<()> {
    let entries: Vec<(&'a str, &'a [String])> = stages.into_iter().collect();
    for &(id, deps) in &entries {
        for dep in deps {
            if dep == id {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("阶段 '{id}' 不能依赖自身。"),
                ));
            }
            if !seen_ids.contains(dep) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("阶段 '{id}' 引用了不存在的前置阶段 '{dep}'。"),
                ));
            }
        }
    }
    if !entries.iter().any(|&(_, deps)| deps.is_empty()) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作流水线至少需要一个无前置依赖的首阶段。",
        ));
    }
    if has_dependency_cycle(&entries) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作阶段依赖存在循环，无法保存或创建流水线。",
        ));
    }
    Ok(())
}

fn has_dependency_cycle(stages: &[(&str, &[String])]) -> bool {
    let by_id: HashMap<&str, &[String]> = stages.iter().copied().collect();
    let mut state: HashMap<&str, u8> = HashMap::with_capacity(stages.len());

    fn visit<'a>(
        id: &'a str,
        by_id: &HashMap<&'a str, &'a [String]>,
        state: &mut HashMap<&'a str, u8>,
    ) -> bool {
        match state.get(id).copied() {
            Some(1) => return true,
            Some(2) => return false,
            _ => {}
        }
        state.insert(id, 1);
        if let Some(deps) = by_id.get(id) {
            for dep in *deps {
                if visit(dep.as_str(), by_id, state) {
                    return true;
                }
            }
        }
        state.insert(id, 2);
        false
    }

    stages.iter().any(|&(id, _)| visit(id, &by_id, &mut state))
}

fn resolve_upstream_indices(run: &WorkflowRun, target_idx: usize) -> Vec<usize> {
    let target = &run.stages[target_idx];
    if !target.spec.depends_on.is_empty() {
        return target
            .spec
            .depends_on
            .iter()
            .filter_map(|dep_id| run.stages.iter().position(|stage| &stage.spec.id == dep_id))
            .collect();
    }

    // In `devContinuousReview`, re-triggering Stage 1 ("dev") pulls the latest review stage
    // as upstream feedback when the review stage has already run at least once.
    if run.template == WorkflowTemplateKind::DevContinuousReview {
        return run
            .stages
            .iter()
            .enumerate()
            .filter_map(|(idx, stage)| {
                (idx != target_idx && stage.task_id.is_some() && stage.run_count > 0).then_some(idx)
            })
            .collect();
    }

    Vec::new()
}

fn is_read_only_role(role: &str) -> bool {
    matches!(
        role,
        "reviewer" | "continuous_reviewer" | "planner" | "analyst_a" | "analyst_b" | "synthesizer"
    )
}

fn is_stage_read_only(spec: &WorkflowStageSpec) -> bool {
    match spec.read_only {
        Some(value) => value,
        None => is_read_only_role(&spec.role),
    }
}

fn effective_stage_policy(spec: &WorkflowStageSpec, base: &ApprovalPolicy) -> ApprovalPolicy {
    if is_stage_read_only(spec) {
        ApprovalPolicy::Ask
    } else {
        base.clone()
    }
}

fn effective_stage_use_worktree(spec: &WorkflowStageSpec, workspace: Option<&Workspace>) -> bool {
    if is_stage_read_only(spec) {
        return false;
    }
    if spec.use_worktree != Some(true) {
        return false;
    }
    workspace.is_some_and(|ws| ws.is_git)
}

async fn validate_stage_task_cwd(root: &Path, task: &Task) -> Result<PathBuf> {
    let allowed_base = task
        .worktree
        .as_ref()
        .map(|wt| PathBuf::from(&wt.path))
        .unwrap_or_else(|| root.to_path_buf());
    let base_canon = tokio::fs::canonicalize(&allowed_base).await.map_err(|_| {
        BraidError::new(
            BraidError::INVALID_PATH,
            "阶段工作目录或 Worktree 不存在，无法运行验收脚本。",
        )
    })?;
    let cwd_canon = tokio::fs::canonicalize(&task.cwd).await.map_err(|_| {
        BraidError::new(
            BraidError::INVALID_PATH,
            "阶段任务工作目录不存在，无法运行验收脚本。",
        )
    })?;
    if !crate::support::path_starts_with(&cwd_canon, &base_canon) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "阶段任务工作目录超出项目或 Worktree 边界，已拒绝执行验收脚本。",
        ));
    }
    Ok(crate::support::strip_windows_verbatim(cwd_canon))
}

fn format_stage_check_summary(exit_code: i32, duration_ms: u32, raw_output: &str) -> String {
    let header = if exit_code == 0 {
        format!("通过（exit 0，{duration_ms}ms）")
    } else {
        format!("未通过（exit {exit_code}，{duration_ms}ms）")
    };
    let clean = strip_ansi(raw_output);
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return header;
    }
    let body_budget = MAX_CHECK_SUMMARY_CHARS.saturating_sub(header.chars().count() + 1);
    let body = truncate_tail_chars(trimmed, body_budget);
    format!("{header}\n{body}")
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn truncate_tail_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_owned();
    }
    const PREFIX: &str = "...(已截断)\n";
    let prefix_len = PREFIX.chars().count();
    if max_chars <= prefix_len {
        return text.chars().skip(total - max_chars).collect();
    }
    let keep = max_chars - prefix_len;
    let tail: String = text.chars().skip(total - keep).collect();
    format!("{PREFIX}{tail}")
}

fn derive_workflow_title(
    goal: &str,
    template: WorkflowTemplateKind,
    template_name: Option<&str>,
) -> String {
    let first_line = goal
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_else(|| template_name.unwrap_or_else(|| template_label(template)));
    truncate_chars(first_line, MAX_DERIVED_TITLE_CHARS)
}

fn template_label(template: WorkflowTemplateKind) -> &'static str {
    match template {
        WorkflowTemplateKind::ImplementReviewFix => "实现 → 审阅 → 修复",
        WorkflowTemplateKind::PlanImplementTest => "规划 → 实现 → 测试",
        WorkflowTemplateKind::DualAnalyzeSynthesize => "双 Agent 独立分析 → 汇总",
        WorkflowTemplateKind::DevContinuousReview => "开发 → 持续审阅",
        WorkflowTemplateKind::Custom => "自定义协作模板",
    }
}

fn stage_task_title(workflow_title: &str, stage_title: &str) -> String {
    format!("{stage_title} · {workflow_title}")
}

// -----------------------------------------------------------------------------
// Task State Synchronization & Upstream Context Extraction
// -----------------------------------------------------------------------------

fn is_task_active(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
    )
}

async fn stage_is_running(store: &Store, stage: &WorkflowStageState) -> Result<bool> {
    if stage.status == WorkflowStageStatus::Running {
        return Ok(true);
    }
    if let Some(task_id) = stage.task_id.as_deref()
        && let Some(task) = store.tasks().get(task_id).await.map_err(map_store_error)?
    {
        return Ok(is_task_active(&task.status));
    }
    Ok(false)
}

/// Synchronizes every stage in `run` with the persisted `tasks` and `events` tables.
/// Returns `true` if any field on `run` changed.
async fn sync_workflow_run(store: &Store, run: &mut WorkflowRun) -> Result<bool> {
    let mut changed = false;
    let mut latest_activity_ts = run.updated_at;

    for stage in &mut run.stages {
        let Some(task_id) = stage.task_id.clone() else {
            continue;
        };
        let task_opt = store.tasks().get(&task_id).await.map_err(map_store_error)?;
        let Some(task) = task_opt else {
            // Task was deleted externally; avoid sticking in Running forever.
            if stage.status == WorkflowStageStatus::Running {
                stage.status = WorkflowStageStatus::Failed;
                stage.error = Some("关联任务已被删除。".into());
                changed = true;
            }
            continue;
        };

        let next_status = match task.status {
            TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval => {
                WorkflowStageStatus::Running
            }
            TaskStatus::Idle | TaskStatus::Disconnected => WorkflowStageStatus::Completed,
            TaskStatus::Failed | TaskStatus::Cancelled => WorkflowStageStatus::Failed,
        };
        if stage.status != next_status {
            stage.status = next_status;
            changed = true;
        }
        if stage.started_at.is_none() {
            stage.started_at = Some(task.created_at);
            changed = true;
        }
        match next_status {
            WorkflowStageStatus::Completed | WorkflowStageStatus::Failed => {
                if stage.completed_at != Some(task.updated_at) {
                    stage.completed_at = Some(task.updated_at);
                    changed = true;
                }
            }
            WorkflowStageStatus::Running | WorkflowStageStatus::Pending => {
                if stage.completed_at.is_some() {
                    stage.completed_at = None;
                    changed = true;
                }
            }
        }
        if task.updated_at > latest_activity_ts {
            latest_activity_ts = task.updated_at;
        }

        if task.last_event_seq > 0 {
            let (latest_reply, latest_error) =
                extract_task_latest_reply_and_error(store, &task, MAX_SUMMARY_EXCERPT_CHARS)
                    .await?;

            if let Some(reply) = latest_reply
                && stage.summary_excerpt.as_deref() != Some(reply.as_str())
            {
                stage.summary_excerpt = Some(reply);
                changed = true;
            }
            if next_status == WorkflowStageStatus::Failed {
                let err_msg = latest_error.or_else(|| {
                    (task.status == TaskStatus::Cancelled).then(|| "任务已取消。".into())
                });
                if err_msg.is_some() && stage.error != err_msg {
                    stage.error = err_msg;
                    changed = true;
                }
            } else if stage.error.is_some() {
                stage.error = None;
                changed = true;
            }
        }
    }

    let next_run_status = compute_run_status(&run.stages);
    if run.status != next_run_status {
        run.status = next_run_status;
        changed = true;
    }
    if changed && latest_activity_ts > run.updated_at {
        run.updated_at = latest_activity_ts;
    }
    Ok(changed)
}

fn compute_run_status(stages: &[WorkflowStageState]) -> WorkflowRunStatus {
    if stages
        .iter()
        .any(|stage| stage.status == WorkflowStageStatus::Running)
    {
        return WorkflowRunStatus::Active;
    }
    if !stages.is_empty()
        && stages
            .iter()
            .all(|stage| stage.status == WorkflowStageStatus::Completed)
    {
        return WorkflowRunStatus::Completed;
    }
    if stages
        .iter()
        .any(|stage| stage.status == WorkflowStageStatus::Failed)
    {
        return WorkflowRunStatus::Failed;
    }
    WorkflowRunStatus::Active
}

async fn extract_task_latest_reply_and_error(
    store: &Store,
    task: &Task,
    max_reply_chars: usize,
) -> Result<(Option<String>, Option<String>)> {
    let mut cursor = 0;
    let mut pending: HashMap<String, String> = HashMap::new();
    let mut last_done_reply: Option<String> = None;
    let mut last_pending_id: Option<String> = None;
    let mut last_error: Option<String> = None;

    while cursor < task.last_event_seq {
        let page = store
            .events()
            .after(&task.id, cursor, 500)
            .await
            .map_err(map_store_error)?;
        let Some(last) = page.last() else {
            break;
        };
        cursor = last.seq;
        for env in page
            .into_iter()
            .take_while(|e| e.seq <= task.last_event_seq)
        {
            match env.event {
                TaskEvent::MessageDelta { item_id, text } => {
                    let entry = pending.entry(item_id.clone()).or_default();
                    append_bounded(entry, &text, max_reply_chars.saturating_mul(2));
                    last_pending_id = Some(item_id);
                }
                TaskEvent::MessageDone { item_id } => {
                    if let Some(done) = pending
                        .remove(&item_id)
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty())
                    {
                        last_done_reply = Some(done);
                    }
                }
                TaskEvent::Error { message, .. } => {
                    let trimmed = message.trim();
                    if !trimmed.is_empty() {
                        last_error = Some(truncate_chars(trimmed, MAX_ERROR_CHARS));
                    }
                }
                _ => {}
            }
        }
    }

    let reply = last_done_reply
        .or_else(|| {
            last_pending_id
                .and_then(|id| pending.remove(&id))
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .map(|text| truncate_chars(&text, max_reply_chars));

    Ok((reply, last_error))
}

struct UpstreamContext {
    stage_title: String,
    provider: String,
    task_title: String,
    worktree_branch: Option<String>,
    latest_reply: Option<String>,
    changed_files: Vec<FileDiffSummary>,
    diff_markdown: Option<String>,
    check_passed: Option<bool>,
    check_summary: Option<String>,
}

async fn collect_upstream_context(
    store: &Store,
    git: Option<&Git>,
    diffs: &DiffService,
    up_stage: &WorkflowStageState,
    up_task: &Task,
    workspace: Option<&Workspace>,
) -> UpstreamContext {
    let latest_reply =
        extract_task_latest_reply_and_error(store, up_task, MAX_UPSTREAM_REPLY_CHARS)
            .await
            .ok()
            .and_then(|(reply, _)| reply)
            .or_else(|| up_stage.summary_excerpt.clone());

    let mut changed_files = Vec::new();
    let mut diff_markdown = None;

    if let Some(ws) = workspace {
        match diffs.diff_task(&up_task.id).await {
            Ok(files) => {
                changed_files = files;
            }
            Err(err) => {
                debug!(
                    task_id = %up_task.id,
                    error = %err,
                    "Could not read task diff summary while advancing workflow"
                );
            }
        }
        match crate::handoff::preview(store, git, up_task, ws).await {
            Ok(preview) => {
                if changed_files.is_empty() && !preview.changed_files.is_empty() {
                    changed_files = preview
                        .changed_files
                        .into_iter()
                        .map(|path| FileDiffSummary {
                            path,
                            change: braid_protocol::FileChangeKind::Modified,
                            additions: 0,
                            deletions: 0,
                            binary: false,
                        })
                        .collect();
                }
                if let Some(diff_text) = preview
                    .sections
                    .and_then(|sections| sections.diff)
                    .map(|text| text.trim().to_owned())
                    .filter(|text| !text.is_empty())
                {
                    diff_markdown = Some(truncate_chars(&diff_text, MAX_DIFF_SECTION_CHARS));
                }
            }
            Err(err) => {
                debug!(
                    task_id = %up_task.id,
                    error = %err,
                    "Could not build handoff preview while advancing workflow"
                );
            }
        }
    }

    UpstreamContext {
        stage_title: up_stage.spec.title.clone(),
        provider: up_stage.spec.provider.clone(),
        task_title: up_task.title.clone(),
        worktree_branch: up_task.worktree.as_ref().map(|wt| wt.branch.clone()),
        latest_reply,
        changed_files,
        diff_markdown,
        check_passed: up_stage.check_passed,
        check_summary: up_stage.check_summary.clone(),
    }
}

fn build_entry_stage_prompt(
    workflow_title: &str,
    goal: &str,
    spec: &WorkflowStageSpec,
    workspace: Option<&Workspace>,
) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "# 跨 Agent 协作阶段：{}", spec.title);
    let _ = writeln!(out, "- 协作任务：{workflow_title}");
    if let Some(ws) = workspace {
        let _ = writeln!(out, "- 工作区：{}", ws.name);
    }
    let _ = writeln!(out);
    let _ = writeln!(out, "## 协作目标");
    let _ = writeln!(out, "{goal}");
    if !spec.prompt_template.trim().is_empty() {
        let _ = writeln!(out);
        let _ = writeln!(out, "## 本阶段职责");
        let _ = writeln!(out, "{}", spec.prompt_template.trim());
    }
    out
}

fn build_downstream_stage_prompt(
    run: &WorkflowRun,
    target: &WorkflowStageSpec,
    run_number: u32,
    upstreams: &[UpstreamContext],
    custom_prompt: Option<&str>,
    workspace: Option<&Workspace>,
) -> String {
    let mut out = String::new();
    if run_number > 1 {
        let _ = writeln!(
            out,
            "# 跨 Agent 协作阶段：{}（第 {run_number} 轮）",
            target.title
        );
    } else {
        let _ = writeln!(out, "# 跨 Agent 协作阶段：{}", target.title);
    }
    let _ = writeln!(out, "- 协作任务：{}", run.title);
    if let Some(ws) = workspace {
        let _ = writeln!(out, "- 工作区：{}", ws.name);
    }
    let _ = writeln!(out);
    let _ = writeln!(out, "## 协作目标");
    let _ = writeln!(out, "{}", run.goal);

    if !target.prompt_template.trim().is_empty() {
        let _ = writeln!(out);
        let _ = writeln!(out, "## 本阶段职责");
        let _ = writeln!(out, "{}", target.prompt_template.trim());
    }

    if !upstreams.is_empty() {
        let _ = writeln!(out);
        let _ = writeln!(out, "## 上游阶段结论与上下文");
        for up in upstreams {
            let _ = writeln!(out);
            let _ = writeln!(
                out,
                "### {}（Agent：{}，任务：{}）",
                up.stage_title, up.provider, up.task_title
            );
            if let Some(branch) = up.worktree_branch.as_deref() {
                let _ = writeln!(out, "- 独立 Worktree 分支：`{branch}`");
            }
            match up.latest_reply.as_deref() {
                Some(reply) if !reply.trim().is_empty() => {
                    let _ = writeln!(out, "{reply}");
                }
                _ => {
                    let _ = writeln!(out, "（上游阶段暂无文字回复摘录。）");
                }
            }

            if up.check_passed.is_some()
                || up
                    .check_summary
                    .as_deref()
                    .is_some_and(|text| !text.trim().is_empty())
            {
                let _ = writeln!(out);
                let _ = writeln!(out, "#### 上游阶段自动验收结果（braid.json scripts.check）");
                if let Some(passed) = up.check_passed {
                    let _ = writeln!(
                        out,
                        "- 验收状态：{}",
                        if passed { "通过" } else { "未通过" }
                    );
                }
                if let Some(summary) = up
                    .check_summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    let _ = writeln!(out, "```text");
                    let _ = writeln!(out, "{summary}");
                    let _ = writeln!(out, "```");
                }
            }

            if !up.changed_files.is_empty() {
                let _ = writeln!(out);
                let _ = writeln!(
                    out,
                    "#### 上游代码改动文件（共 {} 个）",
                    up.changed_files.len()
                );
                for file in up.changed_files.iter().take(MAX_DIFF_FILES_LISTED) {
                    let safe_path = file.path.replace(['\r', '\n'], " ");
                    if file.binary {
                        let _ = writeln!(out, "- `{safe_path}`（二进制）");
                    } else {
                        let _ = writeln!(
                            out,
                            "- `{safe_path}`（+{} / -{}）",
                            file.additions, file.deletions
                        );
                    }
                }
                if up.changed_files.len() > MAX_DIFF_FILES_LISTED {
                    let _ = writeln!(
                        out,
                        "- 另有 {} 个改动文件，请在工作目录中按需查看。",
                        up.changed_files.len() - MAX_DIFF_FILES_LISTED
                    );
                }
            }

            if let Some(diff_md) = up.diff_markdown.as_deref() {
                let _ = writeln!(out);
                let _ = writeln!(out, "#### 上游 Diff 摘要");
                let _ = writeln!(out, "{diff_md}");
            }
        }
    }

    if let Some(note) = custom_prompt {
        let _ = writeln!(out);
        let _ = writeln!(out, "## 用户补充说明");
        let _ = writeln!(out, "{note}");
    }

    out
}

// -----------------------------------------------------------------------------
// JSON Persistence Helpers (Zero Migration)
// -----------------------------------------------------------------------------

async fn load_runs(store: &Store) -> Result<Vec<WorkflowRun>> {
    let raw = store
        .provider_configs()
        .get(COLLAB_WORKFLOWS_STORAGE_KEY)
        .await
        .map_err(map_store_error)?;
    let Some(value) = raw else {
        return Ok(Vec::new());
    };
    let Value::Array(items) = value else {
        warn!(
            key = COLLAB_WORKFLOWS_STORAGE_KEY,
            "Persisted collab_workflows value had unexpected JSON shape; falling back to empty list"
        );
        return Ok(Vec::new());
    };
    let mut runs = Vec::with_capacity(items.len());
    for item in items {
        match serde_json::from_value::<WorkflowRun>(item) {
            Ok(mut run) => {
                sanitize_loaded_run(&mut run);
                runs.push(run);
            }
            Err(err) => {
                warn!(
                    error = %err,
                    "Skipping corrupted WorkflowRun record in collab_workflows storage"
                );
            }
        }
    }
    Ok(runs)
}

async fn save_runs(store: &Store, runs: &[WorkflowRun]) -> Result<()> {
    let value = serde_json::to_value(runs)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    store
        .provider_configs()
        .set(COLLAB_WORKFLOWS_STORAGE_KEY, &value)
        .await
        .map_err(map_store_error)
}

async fn load_templates(store: &Store) -> Result<Vec<CustomWorkflowTemplate>> {
    let raw = store
        .provider_configs()
        .get(CUSTOM_WORKFLOW_TEMPLATES_STORAGE_KEY)
        .await
        .map_err(map_store_error)?;
    let Some(value) = raw else {
        return Ok(Vec::new());
    };
    let Value::Array(items) = value else {
        warn!(
            key = CUSTOM_WORKFLOW_TEMPLATES_STORAGE_KEY,
            "Persisted custom_workflow_templates value had unexpected JSON shape; falling back to empty list"
        );
        return Ok(Vec::new());
    };
    let mut templates = Vec::with_capacity(items.len());
    for item in items {
        match serde_json::from_value::<CustomWorkflowTemplate>(item) {
            Ok(tpl) => templates.push(tpl),
            Err(err) => {
                warn!(
                    error = %err,
                    "Skipping corrupted CustomWorkflowTemplate record in storage"
                );
            }
        }
    }
    Ok(templates)
}

async fn save_templates(store: &Store, templates: &[CustomWorkflowTemplate]) -> Result<()> {
    let value = serde_json::to_value(templates)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    store
        .provider_configs()
        .set(CUSTOM_WORKFLOW_TEMPLATES_STORAGE_KEY, &value)
        .await
        .map_err(map_store_error)
}

fn sort_templates(templates: &mut [CustomWorkflowTemplate]) {
    templates.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| b.id.cmp(&a.id))
    });
}

fn sanitize_loaded_run(run: &mut WorkflowRun) {
    for stage in &mut run.stages {
        if let Some(excerpt) = stage.summary_excerpt.take() {
            let trimmed = excerpt.trim();
            if !trimmed.is_empty() {
                stage.summary_excerpt = Some(truncate_chars(trimmed, MAX_SUMMARY_EXCERPT_CHARS));
            }
        }
        if let Some(err) = stage.error.take() {
            let trimmed = err.trim();
            if !trimmed.is_empty() {
                stage.error = Some(truncate_chars(trimmed, MAX_ERROR_CHARS));
            }
        }
        if let Some(summary) = stage.check_summary.take() {
            let trimmed = summary.trim();
            if !trimmed.is_empty() {
                stage.check_summary = Some(truncate_tail_chars(trimmed, MAX_CHECK_SUMMARY_CHARS));
            }
        }
    }
}

fn sort_runs(runs: &mut [WorkflowRun]) {
    runs.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| b.id.cmp(&a.id))
    });
}

fn append_bounded(buf: &mut String, chunk: &str, max_chars: usize) {
    if max_chars == 0 {
        return;
    }
    let current = buf.chars().count();
    if current >= max_chars {
        return;
    }
    let remaining = max_chars - current;
    for ch in chunk.chars().take(remaining) {
        buf.push(ch);
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process::Command;
    use std::sync::Arc;
    use std::time::Duration;

    use async_trait::async_trait;
    use braid_git::Git;
    use braid_protocol::{
        AdvanceWorkflowStageInput, ApprovalPolicy, ContentBlock, CreateWorkflowRunInput, Effort,
        ModelInfo, ProviderCapabilities, ProviderInfo, ProviderStatus, ProviderUsage, StopReason,
        TaskEvent, TaskStatus, TurnId, WorkflowRunStatus, WorkflowStageSpec, WorkflowStageStatus,
        WorkflowTemplateKind,
    };
    use braid_store::Store;
    use parking_lot::Mutex;

    use super::*;
    use crate::BraidCore;
    use crate::provider::{EventSink, Provider, ProviderSession, SessionSpec};

    #[derive(Clone)]
    struct RecordedPrompt {
        task_id: String,
        cwd: String,
        text: String,
    }

    struct StubProvider {
        id: String,
        status: ProviderStatus,
        hold_turn: bool,
        reply_text: String,
        prompts: Arc<Mutex<Vec<RecordedPrompt>>>,
    }

    struct StubSession {
        task_id: String,
        cwd: String,
        session_id: String,
        hold_turn: bool,
        reply_text: String,
        sink: EventSink,
        prompts: Arc<Mutex<Vec<RecordedPrompt>>>,
    }

    impl StubProvider {
        fn ready(id: &str, reply_text: &str) -> Self {
            Self {
                id: id.into(),
                status: ProviderStatus::Ready,
                hold_turn: false,
                reply_text: reply_text.into(),
                prompts: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn holding(id: &str) -> Self {
            Self {
                id: id.into(),
                status: ProviderStatus::Ready,
                hold_turn: true,
                reply_text: String::new(),
                prompts: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn unavailable(id: &str) -> Self {
            Self {
                id: id.into(),
                status: ProviderStatus::NotLoggedIn,
                hold_turn: false,
                reply_text: String::new(),
                prompts: Arc::new(Mutex::new(Vec::new())),
            }
        }
    }

    #[async_trait]
    impl Provider for StubProvider {
        fn id(&self) -> String {
            self.id.clone()
        }

        fn display_name(&self) -> &str {
            &self.id
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id.clone(),
                display_name: self.id.clone(),
                status: self.status.clone(),
                version: Some("1.0.0".into()),
                executable: Some("stub".into()),
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: true,
                    images: false,
                    slash_commands: true,
                    plan: true,
                    usage: false,
                },
                status_detail: (self.status != ProviderStatus::Ready)
                    .then(|| "not logged in".into()),
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            let session_id = format!("sess-{}", spec.task_id);
            Ok(Box::new(StubSession {
                task_id: spec.task_id,
                cwd: spec.cwd.to_string_lossy().into_owned(),
                session_id,
                hold_turn: self.hold_turn,
                reply_text: self.reply_text.clone(),
                sink,
                prompts: Arc::clone(&self.prompts),
            }))
        }

        async fn resume(
            &self,
            spec: SessionSpec,
            _provider_session_id: &str,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            self.start(spec, sink).await
        }
    }

    #[async_trait]
    impl ProviderSession for StubSession {
        fn provider_session_id(&self) -> &str {
            &self.session_id
        }

        async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
            let text = content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            self.prompts.lock().push(RecordedPrompt {
                task_id: self.task_id.clone(),
                cwd: self.cwd.clone(),
                text,
            });
            if self.hold_turn {
                return Ok(());
            }
            let sink = self.sink.clone();
            let reply_text = self.reply_text.clone();
            tokio::spawn(async move {
                let item_id = format!("msg-{turn_id}");
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn_id.clone(),
                        content,
                    },
                );
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: item_id.clone(),
                        text: reply_text,
                    },
                );
                sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id,
                        stop_reason: StopReason::EndTurn,
                        usage: None,
                        duration_ms: 8,
                    },
                );
            });
            Ok(())
        }

        async fn cancel(&self) -> Result<()> {
            Ok(())
        }

        async fn set_model(&self, _model: &str) -> Result<()> {
            Ok(())
        }

        async fn set_mode(&self, _mode: &str) -> Result<()> {
            Ok(())
        }

        async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
            Ok(())
        }

        async fn shutdown(&self) -> Result<()> {
            Ok(())
        }
    }

    fn init_git_repo(dir: &std::path::Path) {
        let run = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(dir)
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.email", "test@braid.local"]);
        run(&["config", "user.name", "Braid Test"]);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(
            dir.join("src/auth.rs"),
            "pub fn verify() -> bool { true }\n",
        )
        .unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "initial"]);
    }

    async fn wait_for_status(core: &BraidCore, task_id: &str, expected: TaskStatus) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if core.task_get(task_id).await.unwrap().status == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("timed out waiting for task status");
    }

    fn assign_providers(
        template: WorkflowTemplateKind,
        providers: &[&str],
    ) -> Vec<WorkflowStageSpec> {
        let mut specs = default_stage_specs(template);
        for (spec, &provider) in specs.iter_mut().zip(providers.iter()) {
            spec.provider = provider.into();
        }
        specs
    }

    #[tokio::test]
    async fn implement_review_fix_collects_upstream_summary_and_diff_and_persists_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);

        let store_dir = dir.path().join("store");
        let store = Store::open_in(&store_dir).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_git(store, git.clone());

        let claude = Arc::new(StubProvider::ready(
            "claude",
            "已完成 OTP 登录逻辑实现，并修改 src/auth.rs。",
        ));
        let codex = Arc::new(StubProvider::ready(
            "codex",
            "1. [重要] `src/auth.rs:1` 缺少过期时间校验 — 请补充 TTL 检查。",
        ));
        core.register_provider(claude.clone());
        core.register_provider(codex.clone());

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let created = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: Some("OTP 登录改造".into()),
                workspace_id: ws.id.clone(),
                goal: "为登录流程增加一次性验证码校验".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["claude", "codex", "claude"],
                ),
                approval_policy: Some(ApprovalPolicy::AutoEdit),
                source_task_id: None,
            })
            .await
            .unwrap();

        assert_eq!(created.template, WorkflowTemplateKind::ImplementReviewFix);
        assert_eq!(created.stages.len(), 3);
        let stage1_task_id = created.stages[0].task_id.clone().expect("stage 1 launched");
        assert_eq!(created.stages[0].run_count, 1);
        assert!(created.stages[1].task_id.is_none());
        assert_eq!(created.stages[1].status, WorkflowStageStatus::Pending);
        assert!(created.stages[2].task_id.is_none());

        wait_for_status(&core, &stage1_task_id, TaskStatus::Idle).await;

        // Modify working tree file so Diff context is injected into Stage 2 prompt.
        fs::write(
            repo.join("src/auth.rs"),
            "pub fn verify(code: &str) -> bool { !code.is_empty() }\n",
        )
        .unwrap();

        // Sync via workflow_list and confirm stage 1 summary & Completed status.
        let listed = core.workflow_list().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].stages[0].status, WorkflowStageStatus::Completed);
        assert!(
            listed[0].stages[0]
                .summary_excerpt
                .as_deref()
                .unwrap_or("")
                .contains("OTP 登录逻辑实现")
        );

        // Explicitly advance to Stage 2 (review) with custom focus note.
        let after_review = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: created.id.clone(),
                stage_id: "review".into(),
                custom_prompt: Some("重点检查空验证码与过期窗口".into()),
            })
            .await
            .unwrap();
        let review_task_id = after_review.stages[1]
            .task_id
            .clone()
            .expect("review task created");
        assert_eq!(after_review.stages[1].run_count, 1);
        wait_for_status(&core, &review_task_id, TaskStatus::Idle).await;

        let review_task = core.task_get(&review_task_id).await.unwrap();
        assert_eq!(review_task.approval_policy, ApprovalPolicy::Ask);
        let codex_prompts = codex.prompts.lock().clone();
        assert_eq!(codex_prompts.len(), 1);
        assert_eq!(codex_prompts[0].task_id, review_task_id);
        assert_eq!(codex_prompts[0].cwd, ws.path);
        assert!(codex_prompts[0].text.contains("OTP 登录逻辑实现"));
        assert!(codex_prompts[0].text.contains("src/auth.rs"));
        assert!(codex_prompts[0].text.contains("重点检查空验证码与过期窗口"));

        // Advance to Stage 3 (fix) -> collects review findings & creates fix task.
        let after_fix = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: created.id.clone(),
                stage_id: "fix".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        let fix_task_id = after_fix.stages[2]
            .task_id
            .clone()
            .expect("fix task created");
        wait_for_status(&core, &fix_task_id, TaskStatus::Idle).await;

        let claude_prompts = claude.prompts.lock().clone();
        assert_eq!(claude_prompts.len(), 2);
        assert!(claude_prompts[1].text.contains("缺少过期时间校验"));

        // Shut down core and reopen store to simulate application restart.
        core.shutdown().await;
        drop(core);

        let reopened_store = Store::open_in(&store_dir).await.unwrap();
        let reopened_core = BraidCore::with_git(reopened_store, git);
        let after_restart = reopened_core.workflow_list().await.unwrap();
        assert_eq!(after_restart.len(), 1);
        assert_eq!(after_restart[0].status, WorkflowRunStatus::Completed);
        assert!(
            after_restart[0]
                .stages
                .iter()
                .all(|s| s.status == WorkflowStageStatus::Completed)
        );

        // Delete workflow record: linked tasks MUST remain untouched.
        reopened_core.workflow_delete(&created.id).await.unwrap();
        assert!(reopened_core.workflow_list().await.unwrap().is_empty());
        assert!(reopened_core.task_get(&stage1_task_id).await.is_ok());
        assert!(reopened_core.task_get(&review_task_id).await.is_ok());
        assert!(reopened_core.task_get(&fix_task_id).await.is_ok());

        reopened_core.shutdown().await;
    }

    #[tokio::test]
    async fn dual_analyze_synthesize_launches_two_parallel_tasks_and_blocks_until_both_finish() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store, None);

        let analyst_a = Arc::new(StubProvider::ready(
            "claude",
            "方案 A：推荐 Session Cookie。",
        ));
        let analyst_b = Arc::new(StubProvider::holding("agy"));
        let synth = Arc::new(StubProvider::ready(
            "codex",
            "综合结论：优先短期 JWT + Refresh。",
        ));
        core.register_provider(analyst_a);
        core.register_provider(analyst_b);
        core.register_provider(synth.clone());

        let created = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DualAnalyzeSynthesize,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: "__scratch__".into(),
                goal: "对比 JWT 与 Session Cookie 在桌面远控场景的安全性".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DualAnalyzeSynthesize,
                    &["claude", "agy", "codex"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap();

        let task_a = created.stages[0].task_id.clone().expect("stage 1A started");
        let task_b = created.stages[1].task_id.clone().expect("stage 1B started");
        assert_ne!(task_a, task_b);
        assert!(created.stages[2].task_id.is_none());

        wait_for_status(&core, &task_a, TaskStatus::Idle).await;
        wait_for_status(&core, &task_b, TaskStatus::Running).await;

        // Advancing while analyst_b is still running MUST return CONFLICT.
        let err = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: created.id.clone(),
                stage_id: "synthesize".into(),
                custom_prompt: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);

        // Now test complete dual parallel flow where both finish cleanly.
        let dir2 = tempfile::tempdir().unwrap();
        let store2 = Store::open_in(dir2.path().join("store")).await.unwrap();
        let core2 = BraidCore::with_git(store2, None);
        let a_done = Arc::new(StubProvider::ready(
            "claude",
            "分析 A 结论：强调零状态扩展。",
        ));
        let b_done = Arc::new(StubProvider::ready(
            "agy",
            "分析 B 结论：强调即时吊销能力。",
        ));
        let synth2 = Arc::new(StubProvider::ready("codex", "综合汇总：建议混合令牌方案。"));
        core2.register_provider(a_done);
        core2.register_provider(b_done);
        core2.register_provider(synth2.clone());

        let run2 = core2
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DualAnalyzeSynthesize,
                template_id: None,
                template_name: None,
                title: Some("鉴权方案双视角评估".into()),
                workspace_id: "__scratch__".into(),
                goal: "评估鉴权方案".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DualAnalyzeSynthesize,
                    &["claude", "agy", "codex"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap();
        let id_a = run2.stages[0].task_id.clone().unwrap();
        let id_b = run2.stages[1].task_id.clone().unwrap();
        wait_for_status(&core2, &id_a, TaskStatus::Idle).await;
        wait_for_status(&core2, &id_b, TaskStatus::Idle).await;

        let synthesized = core2
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run2.id.clone(),
                stage_id: "synthesize".into(),
                custom_prompt: Some("请输出对比表格".into()),
            })
            .await
            .unwrap();
        let synth_task_id = synthesized.stages[2].task_id.clone().unwrap();
        wait_for_status(&core2, &synth_task_id, TaskStatus::Idle).await;

        let synth_prompts = synth2.prompts.lock().clone();
        assert_eq!(synth_prompts.len(), 1);
        assert!(synth_prompts[0].text.contains("分析 A 结论"));
        assert!(synth_prompts[0].text.contains("分析 B 结论"));
        assert!(synth_prompts[0].text.contains("请输出对比表格"));

        core.shutdown().await;
        core2.shutdown().await;
    }

    #[tokio::test]
    async fn dev_continuous_review_increments_run_count_and_supports_feedback_loop_to_dev() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_git(store, git);

        let dev_agent = Arc::new(StubProvider::ready("claude", "开发完成第一轮提交。"));
        let review_agent = Arc::new(StubProvider::ready("codex", "复审发现：请补充错误日志。"));
        core.register_provider(dev_agent.clone());
        core.register_provider(review_agent.clone());

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DevContinuousReview,
                template_id: None,
                template_name: None,
                title: Some("支付模块开发与持续审阅".into()),
                workspace_id: ws.id.clone(),
                goal: "实现支付回调幂等校验".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["claude", "codex"],
                ),
                approval_policy: Some(ApprovalPolicy::Ask),
                source_task_id: None,
            })
            .await
            .unwrap();
        let dev_task_id = run.stages[0].task_id.clone().unwrap();
        wait_for_status(&core, &dev_task_id, TaskStatus::Idle).await;

        // First review run -> creates reviewer task (runCount = 1).
        let review1 = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        let review_task_id = review1.stages[1].task_id.clone().unwrap();
        assert_eq!(review1.stages[1].run_count, 1);
        wait_for_status(&core, &review_task_id, TaskStatus::Idle).await;

        // Send review feedback back into existing dev task (runCount: 1 -> 2).
        let dev_feedback = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "dev".into(),
                custom_prompt: Some("优先修日志脱敏".into()),
            })
            .await
            .unwrap();
        assert_eq!(
            dev_feedback.stages[0].task_id.as_deref(),
            Some(dev_task_id.as_str())
        );
        assert_eq!(dev_feedback.stages[0].run_count, 2);
        wait_for_status(&core, &dev_task_id, TaskStatus::Idle).await;

        let dev_prompts = dev_agent.prompts.lock().clone();
        assert_eq!(dev_prompts.len(), 2);
        assert!(dev_prompts[1].text.contains("请补充错误日志"));
        assert!(dev_prompts[1].text.contains("优先修日志脱敏"));

        // Second continuous review reuses the same reviewer task via prompt and increments runCount to 2.
        let review2 = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: Some("复核日志脱敏修复".into()),
            })
            .await
            .unwrap();
        assert_eq!(
            review2.stages[1].task_id.as_deref(),
            Some(review_task_id.as_str())
        );
        assert_eq!(review2.stages[1].run_count, 2);
        wait_for_status(&core, &review_task_id, TaskStatus::Idle).await;

        // Third continuous review increments runCount to 3.
        let review3 = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        assert_eq!(review3.stages[1].run_count, 3);
        wait_for_status(&core, &review_task_id, TaskStatus::Idle).await;
        assert_eq!(review_agent.prompts.lock().len(), 3);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn plan_implement_test_and_validation_guards_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let planner = Arc::new(StubProvider::ready("claude", "规划完成：拆分 3 个模块。"));
        let coder = Arc::new(StubProvider::ready("codex", "已按方案实现全部模块。"));
        let tester = Arc::new(StubProvider::ready("pi", "全部 12 条单测通过。"));
        let unready = Arc::new(StubProvider::unavailable("agy"));
        let remote = Arc::new(StubProvider::ready("ssh:prod:codex", "remote ok"));
        core.register_provider(planner);
        core.register_provider(coder);
        core.register_provider(tester);
        core.register_provider(unready);
        core.register_provider(remote);

        let local_dir = dir.path().join("proj");
        fs::create_dir_all(&local_dir).unwrap();
        let ws = core
            .workspace_add(local_dir.to_str().unwrap())
            .await
            .unwrap();

        // Empty goal rejected.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::PlanImplementTest,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "   ".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::PlanImplementTest,
                    &["claude", "codex", "pi"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);

        // Unavailable provider rejected.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::PlanImplementTest,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "构建模块".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::PlanImplementTest,
                    &["agy", "codex", "pi"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::PROVIDER_UNAVAILABLE);

        // Cross-host SSH provider on local workspace rejected.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::PlanImplementTest,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "构建模块".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::PlanImplementTest,
                    &["claude", "ssh:prod:codex", "pi"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);

        // Valid Plan -> Implement -> Test run succeeds end-to-end.
        let mut specs = assign_providers(
            WorkflowTemplateKind::PlanImplementTest,
            &["claude", "codex", "pi"],
        );
        specs[0].effort = Some(Effort::High);
        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::PlanImplementTest,
                template_id: None,
                template_name: None,
                title: Some("新模块研发".into()),
                workspace_id: ws.id.clone(),
                goal: "实现指标汇总器".into(),
                stages: specs,
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap();
        let t1 = run.stages[0].task_id.clone().unwrap();
        wait_for_status(&core, &t1, TaskStatus::Idle).await;

        // Skipping Stage 2 directly to Stage 3 returns CONFLICT because Stage 2 is Pending.
        let skip_err = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "test".into(),
                custom_prompt: None,
            })
            .await
            .unwrap_err();
        assert_eq!(skip_err.code, BraidError::CONFLICT);

        let r2 = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "implement".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        wait_for_status(
            &core,
            r2.stages[1].task_id.as_deref().unwrap(),
            TaskStatus::Idle,
        )
        .await;

        let r3 = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "test".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        wait_for_status(
            &core,
            r3.stages[2].task_id.as_deref().unwrap(),
            TaskStatus::Idle,
        )
        .await;

        let final_list = core.workflow_list().await.unwrap();
        assert_eq!(final_list[0].status, WorkflowRunStatus::Completed);
        assert!(
            final_list[0].stages[2]
                .summary_excerpt
                .as_deref()
                .unwrap_or("")
                .contains("12 条单测通过")
        );

        core.shutdown().await;
    }

    #[tokio::test]
    async fn ssh_workspace_corrupt_storage_and_running_target_guards_behave_safely() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        // Corrupt JSON in storage gracefully yields empty list instead of failing.
        store
            .provider_configs()
            .set(COLLAB_WORKFLOWS_STORAGE_KEY, &serde_json::json!({"bad": 1}))
            .await
            .unwrap();
        assert!(core.workflow_list().await.unwrap().is_empty());

        let local_claude = Arc::new(StubProvider::ready("claude", "local"));
        let remote_dev = Arc::new(StubProvider::ready("ssh:prod:claude", "远端开发完成"));
        let remote_review = Arc::new(StubProvider::holding("ssh:prod:codex"));
        core.register_provider(local_claude);
        core.register_provider(remote_dev);
        core.register_provider(remote_review);

        let remote_ws = braid_protocol::Workspace {
            id: "ws-remote-prod".into(),
            name: "prod-repo".into(),
            path: "/srv/prod-repo".into(),
            ssh_host_id: Some("prod".into()),
            is_git: true,
            default_provider: Some("ssh:prod:claude".into()),
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&remote_ws).await.unwrap();

        // Mixing local provider into SSH workspace is rejected with CONFLICT.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DevContinuousReview,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: remote_ws.id.clone(),
                goal: "远端重构".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["claude", "ssh:prod:codex"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);

        // Same-host remote providers succeed.
        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DevContinuousReview,
                template_id: None,
                template_name: None,
                title: Some("远端持续审阅".into()),
                workspace_id: remote_ws.id.clone(),
                goal: "远端重构".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["ssh:prod:claude", "ssh:prod:codex"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap();
        wait_for_status(
            &core,
            run.stages[0].task_id.as_deref().unwrap(),
            TaskStatus::Idle,
        )
        .await;

        // Advance into holding review stage -> status becomes Running.
        let reviewing = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        wait_for_status(
            &core,
            reviewing.stages[1].task_id.as_deref().unwrap(),
            TaskStatus::Running,
        )
        .await;

        // Re-triggering review while review is still Running returns CONFLICT.
        let busy_err = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: None,
            })
            .await
            .unwrap_err();
        assert_eq!(busy_err.code, BraidError::CONFLICT);

        // Sending feedback back to dev while review is still Running also returns CONFLICT.
        let feedback_busy = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "dev".into(),
                custom_prompt: None,
            })
            .await
            .unwrap_err();
        assert_eq!(feedback_busy.code, BraidError::CONFLICT);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn summary_excerpt_is_safely_truncated_for_very_long_replies() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store, None);

        let long_reply = "测试总结内容".repeat(300); // 1800 CJK chars > MAX_SUMMARY_EXCERPT_CHARS
        let agent = Arc::new(StubProvider::ready("claude", &long_reply));
        core.register_provider(agent);

        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DevContinuousReview,
                template_id: None,
                template_name: None,
                title: Some("超长摘要截断".into()),
                workspace_id: "__scratch__".into(),
                goal: "输出超长结论".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["claude", "claude"],
                ),
                approval_policy: None,
                source_task_id: None,
            })
            .await
            .unwrap();
        wait_for_status(
            &core,
            run.stages[0].task_id.as_deref().unwrap(),
            TaskStatus::Idle,
        )
        .await;

        let listed = core.workflow_list().await.unwrap();
        let excerpt = listed[0].stages[0].summary_excerpt.as_deref().unwrap();
        assert!(excerpt.ends_with("..."));
        assert!(excerpt.chars().count() <= MAX_SUMMARY_EXCERPT_CHARS + 3);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn custom_workflow_templates_crud_validation_and_custom_run_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let store_dir = dir.path().join("store");
        let store = Store::open_in(&store_dir).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        // Corrupt JSON in custom template storage gracefully falls back to empty list.
        store
            .provider_configs()
            .set(
                CUSTOM_WORKFLOW_TEMPLATES_STORAGE_KEY,
                &serde_json::json!({"invalid": true}),
            )
            .await
            .unwrap();
        assert!(core.workflow_template_list().await.unwrap().is_empty());

        // Validation guards: empty name, empty stages, duplicate ID, missing dep, cycle, no entry.
        let base_stage = |id: &str, title: &str, deps: Vec<&str>| CustomWorkflowStageTemplate {
            id: id.into(),
            role: "custom".into(),
            title: title.into(),
            read_only: false,
            default_provider: Some("claude".into()),
            default_model: None,
            default_effort: None,
            depends_on: deps.into_iter().map(String::from).collect(),
            parallel_group: None,
            prompt_template: "按要求完成本阶段。".into(),
            use_worktree: None,
        };

        assert_eq!(
            core.workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "   ".into(),
                description: String::new(),
                badge: None,
                stages: vec![base_stage("s1", "阶段一", vec![])],
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );
        assert_eq!(
            core.workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "空阶段模板".into(),
                description: String::new(),
                badge: None,
                stages: vec![],
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );
        assert_eq!(
            core.workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "重复 ID 模板".into(),
                description: String::new(),
                badge: None,
                stages: vec![
                    base_stage("dup", "阶段一", vec![]),
                    base_stage("dup", "阶段二", vec![]),
                ],
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );
        assert_eq!(
            core.workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "缺失依赖模板".into(),
                description: String::new(),
                badge: None,
                stages: vec![
                    base_stage("s1", "阶段一", vec![]),
                    base_stage("s2", "阶段二", vec!["ghost"]),
                ],
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );
        assert_eq!(
            core.workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "环依赖模板".into(),
                description: String::new(),
                badge: None,
                stages: vec![
                    base_stage("s1", "阶段一", vec![]),
                    base_stage("s2", "阶段二", vec!["s3"]),
                    base_stage("s3", "阶段三", vec!["s2"]),
                ],
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );
        assert_eq!(
            core.workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "无首阶段模板".into(),
                description: String::new(),
                badge: None,
                stages: vec![
                    base_stage("s1", "阶段一", vec!["s2"]),
                    base_stage("s2", "阶段二", vec!["s1"]),
                ],
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        // Create a valid 3-stage parallel-entry custom template.
        let saved = core
            .workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "安全审计 + 性能分析 → 修复".into(),
                description: "两位专家并行只读排查后由开发 Agent 统一修复".into(),
                badge: Some("3 阶段 · 并行".into()),
                stages: vec![
                    CustomWorkflowStageTemplate {
                        id: "sec".into(),
                        role: "custom".into(),
                        title: "安全审计".into(),
                        read_only: true,
                        default_provider: Some("claude".into()),
                        default_model: None,
                        default_effort: Some(Effort::High),
                        depends_on: vec![],
                        parallel_group: Some("audit".into()),
                        prompt_template: "检查鉴权与输入校验漏洞。".into(),
                        use_worktree: None,
                    },
                    CustomWorkflowStageTemplate {
                        id: "perf".into(),
                        role: "custom".into(),
                        title: "性能分析".into(),
                        read_only: true,
                        default_provider: Some("codex".into()),
                        default_model: None,
                        default_effort: None,
                        depends_on: vec![],
                        parallel_group: Some("audit".into()),
                        prompt_template: "定位热点查询与锁竞争。".into(),
                        use_worktree: None,
                    },
                    CustomWorkflowStageTemplate {
                        id: "patch".into(),
                        role: "implementer".into(),
                        title: "统一修复".into(),
                        read_only: false,
                        default_provider: Some("claude".into()),
                        default_model: None,
                        default_effort: None,
                        depends_on: vec!["sec".into(), "perf".into()],
                        parallel_group: None,
                        prompt_template: "综合上游审计结论落实修复。".into(),
                        use_worktree: None,
                    },
                ],
            })
            .await
            .unwrap();
        assert_eq!(saved.name, "安全审计 + 性能分析 → 修复");
        assert_eq!(saved.stages.len(), 3);

        // Update existing template preserves created_at.
        let updated = core
            .workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: Some(saved.id.clone()),
                name: "安全审计 + 性能分析 → 统一修复".into(),
                description: saved.description.clone(),
                badge: saved.badge.clone(),
                stages: saved.stages.clone(),
            })
            .await
            .unwrap();
        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.created_at, saved.created_at);
        assert_eq!(updated.name, "安全审计 + 性能分析 → 统一修复");
        assert_eq!(core.workflow_template_list().await.unwrap().len(), 1);

        // Launch a WorkflowTemplateKind::Custom run from the custom template.
        let claude = Arc::new(StubProvider::ready(
            "claude",
            "安全排查完成：发现 1 处越权风险。",
        ));
        let codex = Arc::new(StubProvider::ready(
            "codex",
            "性能排查完成：发现 N+1 查询。",
        ));
        core.register_provider(claude.clone());
        core.register_provider(codex.clone());

        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::Custom,
                template_id: Some(updated.id.clone()),
                template_name: Some(updated.name.clone()),
                title: Some("订单服务专项治理".into()),
                workspace_id: "__scratch__".into(),
                goal: "排查并修复订单服务安全与性能隐患".into(),
                stages: updated
                    .stages
                    .iter()
                    .map(|stage| WorkflowStageSpec {
                        id: stage.id.clone(),
                        role: stage.role.clone(),
                        title: stage.title.clone(),
                        provider: stage
                            .default_provider
                            .clone()
                            .unwrap_or_else(|| "claude".into()),
                        model: stage.default_model.clone(),
                        effort: stage.default_effort.clone(),
                        depends_on: stage.depends_on.clone(),
                        parallel_group: stage.parallel_group.clone(),
                        prompt_template: stage.prompt_template.clone(),
                        read_only: Some(stage.read_only),
                        use_worktree: stage.use_worktree,
                    })
                    .collect(),
                approval_policy: Some(ApprovalPolicy::AutoEdit),
                source_task_id: None,
            })
            .await
            .unwrap();

        assert_eq!(run.template, WorkflowTemplateKind::Custom);
        assert_eq!(run.template_id.as_deref(), Some(updated.id.as_str()));
        assert_eq!(
            run.template_name.as_deref(),
            Some("安全审计 + 性能分析 → 统一修复")
        );
        let sec_task_id = run.stages[0].task_id.clone().expect("entry sec started");
        let perf_task_id = run.stages[1].task_id.clone().expect("entry perf started");
        assert!(run.stages[2].task_id.is_none());
        wait_for_status(&core, &sec_task_id, TaskStatus::Idle).await;
        wait_for_status(&core, &perf_task_id, TaskStatus::Idle).await;

        // Explicit `read_only: Some(true)` enforces ApprovalPolicy::Ask even for `"custom"` role.
        assert_eq!(
            core.task_get(&sec_task_id).await.unwrap().approval_policy,
            ApprovalPolicy::Ask
        );
        assert_eq!(
            core.task_get(&perf_task_id).await.unwrap().approval_policy,
            ApprovalPolicy::Ask
        );

        // Advance into downstream `patch` stage (read_only: Some(false)).
        let after_patch = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "patch".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        let patch_task_id = after_patch.stages[2].task_id.clone().unwrap();
        wait_for_status(&core, &patch_task_id, TaskStatus::Idle).await;

        let claude_prompts = claude.prompts.lock().clone();
        assert_eq!(claude_prompts.len(), 2);
        assert!(claude_prompts[1].text.contains("越权风险"));
        assert!(claude_prompts[1].text.contains("N+1 查询"));

        // Deleting the custom template MUST NOT delete or break historical runs.
        core.workflow_template_delete(&updated.id).await.unwrap();
        assert!(core.workflow_template_list().await.unwrap().is_empty());
        assert_eq!(
            core.workflow_template_delete(&updated.id)
                .await
                .unwrap_err()
                .code,
            BraidError::NOT_FOUND
        );

        let runs_after = core.workflow_list().await.unwrap();
        assert_eq!(runs_after.len(), 1);
        assert_eq!(runs_after[0].status, WorkflowRunStatus::Completed);
        assert_eq!(
            runs_after[0].template_name.as_deref(),
            Some("安全审计 + 性能分析 → 统一修复")
        );

        core.shutdown().await;
    }

    #[tokio::test]
    async fn custom_workflow_template_export_import_roundtrip_and_guards() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store, None);

        // Save an original template with worktree on write stage and conflicting worktree on read-only stage.
        let original = core
            .workflow_template_save(SaveCustomWorkflowTemplateInput {
                id: None,
                name: "需求实现 → 独立审计".into(),
                description: "写操作阶段启用 Worktree，只读阶段强制关闭 Worktree".into(),
                badge: Some("便携模板".into()),
                stages: vec![
                    CustomWorkflowStageTemplate {
                        id: "dev".into(),
                        role: "implementer".into(),
                        title: "隔离开发".into(),
                        read_only: false,
                        default_provider: Some("claude".into()),
                        default_model: Some("claude-sonnet".into()),
                        default_effort: Some(Effort::High),
                        depends_on: vec![],
                        parallel_group: None,
                        prompt_template: "在独立分支中实现功能。".into(),
                        use_worktree: Some(true),
                    },
                    CustomWorkflowStageTemplate {
                        id: "audit".into(),
                        role: "reviewer".into(),
                        title: "只读审计".into(),
                        read_only: true,
                        default_provider: Some("codex".into()),
                        default_model: None,
                        default_effort: None,
                        depends_on: vec!["dev".into()],
                        parallel_group: None,
                        prompt_template: "只读审阅代码差异。".into(),
                        use_worktree: Some(true),
                    },
                ],
            })
            .await
            .unwrap();
        // Read-only stage must normalize use_worktree to Some(false).
        assert_eq!(original.stages[0].use_worktree, Some(true));
        assert_eq!(original.stages[1].use_worktree, Some(false));

        // Exporting nonexistent template returns NOT_FOUND.
        assert_eq!(
            core.workflow_template_export("missing-tpl")
                .await
                .unwrap_err()
                .code,
            BraidError::NOT_FOUND
        );

        // Export strips local private id/timestamps and produces portable schema v1 JSON.
        let exported = core.workflow_template_export(&original.id).await.unwrap();
        let exported_val: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(exported_val["schemaVersion"], 1);
        assert_eq!(exported_val["kind"], "braid-workflow-template");
        assert!(exported_val.get("id").is_none());
        assert!(exported_val.get("createdAt").is_none());
        assert!(exported_val.get("updatedAt").is_none());
        assert_eq!(exported_val["name"], "需求实现 → 独立审计");
        assert_eq!(exported_val["stages"][0]["useWorktree"], true);

        // Import round-trip allocates a brand-new ULID and NEVER overwrites the existing template.
        let imported = core.workflow_template_import(&exported).await.unwrap();
        assert_ne!(imported.id, original.id);
        assert_eq!(imported.name, original.name);
        assert_eq!(imported.description, original.description);
        assert_eq!(imported.badge, original.badge);
        assert_eq!(imported.stages, original.stages);
        assert_eq!(core.workflow_template_list().await.unwrap().len(), 2);

        // Even if incoming JSON contains an injected "id" matching original.id, import STILL allocates a new ULID.
        let mut with_injected_id = exported_val.clone();
        with_injected_id["id"] = serde_json::Value::String(original.id.clone());
        let imported_again = core
            .workflow_template_import(&serde_json::to_string(&with_injected_id).unwrap())
            .await
            .unwrap();
        assert_ne!(imported_again.id, original.id);
        assert_ne!(imported_again.id, imported.id);
        assert_eq!(core.workflow_template_list().await.unwrap().len(), 3);

        // Reject malformed JSON, unsupported kind/version, missing fields, cycles, and empty stages.
        for bad_json in [
            "",
            "   ",
            "{not-json",
            r#"{"schemaVersion":1,"kind":"other-kind","name":"x","stages":[{"id":"s1","role":"custom","title":"S1"}]}"#,
            r#"{"schemaVersion":99,"kind":"braid-workflow-template","name":"x","stages":[{"id":"s1","role":"custom","title":"S1"}]}"#,
            r#"{"schemaVersion":1,"kind":"braid-workflow-template","name":"","stages":[{"id":"s1","role":"custom","title":"S1"}]}"#,
            r#"{"schemaVersion":1,"kind":"braid-workflow-template","name":"无阶段","stages":[]}"#,
            r#"{"schemaVersion":1,"kind":"braid-workflow-template","name":"缺标题","stages":[{"id":"s1","role":"custom","title":""}]}"#,
            r#"{"schemaVersion":1,"kind":"braid-workflow-template","name":"自环","stages":[{"id":"s1","role":"custom","title":"S1","dependsOn":["s1"]}]}"#,
            r#"{"schemaVersion":1,"kind":"braid-workflow-template","name":"环依赖","stages":[{"id":"s1","role":"custom","title":"S1","dependsOn":[]},{"id":"s2","role":"custom","title":"S2","dependsOn":["s3"]},{"id":"s3","role":"custom","title":"S3","dependsOn":["s2"]}]}"#,
        ] {
            let err = core.workflow_template_import(bad_json).await.unwrap_err();
            assert_eq!(
                err.code,
                BraidError::CONFLICT,
                "expected CONFLICT for payload: {bad_json}"
            );
        }

        core.shutdown().await;
    }

    #[tokio::test]
    async fn source_task_id_reuses_completed_session_without_reprompting_and_enforces_guards() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let other_repo = dir.path().join("other-repo");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&other_repo).unwrap();
        init_git_repo(&repo);
        init_git_repo(&other_repo);

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_git(store, git);

        let claude = Arc::new(StubProvider::ready(
            "claude",
            "原会话已完成用户认证中间件重构并修改 src/auth.rs。",
        ));
        let codex = Arc::new(StubProvider::ready(
            "codex",
            "审阅完成：未发现回归缺陷，建议补充空 token 测试。",
        ));
        let holding = Arc::new(StubProvider::holding("agy"));
        core.register_provider(claude.clone());
        core.register_provider(codex.clone());
        core.register_provider(holding.clone());

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let other_ws = core
            .workspace_add(other_repo.to_str().unwrap())
            .await
            .unwrap();

        // 1. Create a real completed task in `ws`.
        let source_task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::AutoEdit,
                use_worktree: false,
                base_branch: None,
                title: Some("认证中间件重构".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "请重构认证中间件".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &source_task.id, TaskStatus::Idle).await;
        assert_eq!(claude.prompts.lock().len(), 1);

        // Produce an uncommitted change so Stage 2 also receives git diff context.
        fs::write(
            repo.join("src/auth.rs"),
            "pub fn verify(token: &str) -> bool { token.len() > 8 }\n",
        )
        .unwrap();

        // 2. Guards: missing task, cross-workspace, archived, running task must all be rejected.
        assert_eq!(
            core.workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "续接审阅".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["claude", "codex", "claude"],
                ),
                approval_policy: None,
                source_task_id: Some("missing-task".into()),
            })
            .await
            .unwrap_err()
            .code,
            BraidError::NOT_FOUND
        );

        // Cross-workspace rejected with CONFLICT.
        assert_eq!(
            core.workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: other_ws.id.clone(),
                goal: "跨工作区续接".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["claude", "codex", "claude"],
                ),
                approval_policy: None,
                source_task_id: Some(source_task.id.clone()),
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        // Running task rejected with CONFLICT.
        let running_task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "agy".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("运行中源任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "进行中".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &running_task.id, TaskStatus::Running).await;
        assert_eq!(
            core.workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "运行中续接".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["claude", "codex", "claude"],
                ),
                approval_policy: None,
                source_task_id: Some(running_task.id.clone()),
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        // Archived task rejected with CONFLICT.
        let archived_task = core
            .task_create(CreateTaskInput {
                workspace_id: ws.id.clone(),
                provider: "claude".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("已归档源任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "已完成".into(),
                }],
            })
            .await
            .unwrap();
        wait_for_status(&core, &archived_task.id, TaskStatus::Idle).await;
        core.task_update(
            &archived_task.id,
            braid_protocol::TaskPatch {
                title: None,
                pinned: None,
                archived: Some(true),
                unread: None,
                approval_policy: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            core.workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "归档续接".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["claude", "codex", "claude"],
                ),
                approval_policy: None,
                source_task_id: Some(archived_task.id.clone()),
            })
            .await
            .unwrap_err()
            .code,
            BraidError::CONFLICT
        );

        let prompts_before_promote = claude.prompts.lock().len();

        // 3. Valid promote: Stage 1 directly reuses `source_task`, sends ZERO prompts to it,
        //    marks Completed + runCount=1 + summary_excerpt, and immediately unlocks Stage 2.
        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: Some("认证重构续接审阅".into()),
                workspace_id: ws.id.clone(),
                goal: "审阅并完善认证中间件重构".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["codex", "codex", "claude"],
                ),
                approval_policy: Some(ApprovalPolicy::AutoEdit),
                source_task_id: Some(source_task.id.clone()),
            })
            .await
            .unwrap();

        assert_eq!(
            run.stages[0].task_id.as_deref(),
            Some(source_task.id.as_str())
        );
        assert_eq!(run.stages[0].spec.provider, "claude");
        assert_eq!(run.stages[0].status, WorkflowStageStatus::Completed);
        assert_eq!(run.stages[0].run_count, 1);
        assert!(
            run.stages[0]
                .summary_excerpt
                .as_deref()
                .unwrap_or("")
                .contains("用户认证中间件重构")
        );
        assert_eq!(run.stages[1].status, WorkflowStageStatus::Pending);
        assert!(run.stages[1].task_id.is_none());
        // CRITICAL: no duplicate prompt was ever sent to original session.
        assert_eq!(claude.prompts.lock().len(), prompts_before_promote);
        assert!(codex.prompts.lock().is_empty());

        // 4. Advance Stage 2 immediately: receives original session conclusion + git diff!
        let after_review = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        let review_task_id = after_review.stages[1].task_id.clone().unwrap();
        wait_for_status(&core, &review_task_id, TaskStatus::Idle).await;

        let review_prompts = codex.prompts.lock().clone();
        assert_eq!(review_prompts.len(), 1);
        assert!(review_prompts[0].text.contains("用户认证中间件重构"));
        assert!(review_prompts[0].text.contains("src/auth.rs"));

        core.shutdown().await;
    }

    #[tokio::test]
    async fn stage_worktree_passthrough_and_explicit_stage_check_persist_and_inject_downstream() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_git_repo(&repo);

        // Configure a failing scripts.check first (valid single-command grammar, no shell operators).
        #[cfg(unix)]
        let failing_braid_json = r#"{"scripts":{"check":"cat missing_check_fixture.txt"}}"#;
        #[cfg(windows)]
        let failing_braid_json = r#"{"scripts":{"check":"exit /b 1"}}"#;
        fs::write(repo.join("braid.json"), failing_braid_json).unwrap();
        fs::write(repo.join("check_ok.txt"), "ALL_STAGE_TESTS_PASSED\n").unwrap();

        let store_dir = dir.path().join("store");
        let worktree_dir = dir.path().join("worktrees");
        let store = Store::open_in(&store_dir).await.unwrap();
        let git = Git::detect().await.ok();
        let core = BraidCore::with_worktree_root(store, git.clone(), worktree_dir);

        let claude = Arc::new(StubProvider::ready(
            "claude",
            "已在独立 Worktree 完成首阶段实现。",
        ));
        let codex = Arc::new(StubProvider::ready(
            "codex",
            "审阅已收到上游阶段验收失败日志。",
        ));
        core.register_provider(claude);
        core.register_provider(codex.clone());

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let mut specs = assign_providers(
            WorkflowTemplateKind::ImplementReviewFix,
            &["claude", "codex", "claude"],
        );
        // Enable worktree on write stage 1; also set true on read-only stage 2 to verify guard forces false.
        specs[0].use_worktree = Some(true);
        specs[1].use_worktree = Some(true);

        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::ImplementReviewFix,
                template_id: None,
                template_name: None,
                title: Some("隔离 Worktree 与阶段验收".into()),
                workspace_id: ws.id.clone(),
                goal: "验证阶段 Worktree 隔离与显式自动验收注入".into(),
                stages: specs,
                approval_policy: Some(ApprovalPolicy::AutoEdit),
                source_task_id: None,
            })
            .await
            .unwrap();

        let stage1_task_id = run.stages[0].task_id.clone().unwrap();
        wait_for_status(&core, &stage1_task_id, TaskStatus::Idle).await;

        let stage1_task = core.task_get(&stage1_task_id).await.unwrap();
        if git.is_some() {
            assert!(
                stage1_task.worktree.is_some(),
                "write stage with use_worktree=true must create an isolated Git worktree"
            );
        }
        // Read-only stage 2 must have use_worktree normalized to false.
        assert_eq!(run.stages[1].spec.use_worktree, Some(false));
        // Stage check MUST NOT have run automatically!
        assert_eq!(run.stages[0].check_passed, None);
        assert_eq!(run.stages[0].check_summary, None);

        // Pending stage 2 cannot run check yet.
        assert_eq!(
            core.workflow_run_stage_check(&run.id, "review")
                .await
                .unwrap_err()
                .code,
            BraidError::CONFLICT
        );

        // Explicitly run failing check on Stage 1.
        let checked_fail = core
            .workflow_run_stage_check(&run.id, "implement")
            .await
            .unwrap();
        assert_eq!(checked_fail.stages[0].check_passed, Some(false));
        let fail_summary = checked_fail.stages[0]
            .check_summary
            .as_deref()
            .expect("check_summary persisted");
        assert!(fail_summary.contains("未通过"));

        // Persisted across workflow_list().
        let listed = core.workflow_list().await.unwrap();
        assert_eq!(listed[0].stages[0].check_passed, Some(false));
        assert_eq!(
            listed[0].stages[0].check_summary.as_deref(),
            Some(fail_summary)
        );

        // Advance Stage 2 (read-only review): must NOT create a worktree, and MUST receive Stage 1 check result!
        let after_review = core
            .workflow_advance(AdvanceWorkflowStageInput {
                workflow_id: run.id.clone(),
                stage_id: "review".into(),
                custom_prompt: None,
            })
            .await
            .unwrap();
        let review_task_id = after_review.stages[1].task_id.clone().unwrap();
        wait_for_status(&core, &review_task_id, TaskStatus::Idle).await;

        let review_task = core.task_get(&review_task_id).await.unwrap();
        assert!(
            review_task.worktree.is_none(),
            "read-only stage must never create a Git worktree"
        );
        let review_prompts = codex.prompts.lock().clone();
        assert_eq!(review_prompts.len(), 1);
        assert!(review_prompts[0].text.contains("上游阶段自动验收结果"));
        assert!(review_prompts[0].text.contains("未通过"));
        if let Some(wt) = stage1_task.worktree.as_ref() {
            assert!(review_prompts[0].text.contains(&wt.branch));
        }

        // Now update braid.json scripts.check to pass and re-run check on Stage 1 (note: copy check_ok.txt into cwd if worktree).
        if let Some(wt) = stage1_task.worktree.as_ref() {
            fs::write(
                Path::new(&wt.path).join("check_ok.txt"),
                "ALL_STAGE_TESTS_PASSED\n",
            )
            .unwrap();
        }
        #[cfg(unix)]
        let passing_braid_json = r#"{"scripts":{"check":"cat check_ok.txt"}}"#;
        #[cfg(windows)]
        let passing_braid_json = r#"{"scripts":{"check":"type check_ok.txt"}}"#;
        fs::write(repo.join("braid.json"), passing_braid_json).unwrap();

        let checked_pass = core
            .workflow_run_stage_check(&run.id, "implement")
            .await
            .unwrap();
        assert_eq!(checked_pass.stages[0].check_passed, Some(true));
        assert!(
            checked_pass.stages[0]
                .check_summary
                .as_deref()
                .unwrap_or("")
                .contains("ALL_STAGE_TESTS_PASSED")
        );

        core.shutdown().await;
    }
}
