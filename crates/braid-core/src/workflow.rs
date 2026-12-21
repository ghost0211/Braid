//! Cross-agent collaboration workflow orchestration (contract v1.42).
//!
//! Supports four built-in human-in-the-loop collaboration templates:
//! - [`WorkflowTemplateKind::ImplementReviewFix`]
//! - [`WorkflowTemplateKind::PlanImplementTest`]
//! - [`WorkflowTemplateKind::DualAnalyzeSynthesize`]
//! - [`WorkflowTemplateKind::DevContinuousReview`]
//!
//! Safety invariants:
//! - Entry stages (those with empty `depends_on`) launch on `workflow_create`; all
//!   subsequent stage transitions and continuous re-reviews MUST be explicitly triggered
//!   by the user via `workflow_advance` (no unattended background loops).
//! - Advancing while any required upstream stage or the target stage is still running
//!   returns [`BraidError::CONFLICT`].
//! - Deleting a workflow record removes only the orchestration metadata and NEVER
//!   deletes its linked Braid tasks.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use braid_git::Git;
use braid_protocol::{
    AdvanceWorkflowStageInput, ApprovalPolicy, ContentBlock, CreateTaskInput,
    CreateWorkflowRunInput, FileDiffSummary, ProviderStatus, Task, TaskEvent, TaskStatus,
    WorkflowRun, WorkflowRunStatus, WorkflowStageSpec, WorkflowStageState, WorkflowStageStatus,
    WorkflowTemplateKind, Workspace,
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
use crate::registry::ProviderRegistry;
use crate::session::SessionManager;
use crate::support::{map_store_error, now_ms};
use crate::workspace::is_scratch_workspace_id;

/// Storage key used to persist workflow runs as JSON without requiring SQLite migrations.
pub const COLLAB_WORKFLOWS_STORAGE_KEY: &str = "collab_workflows";

const MAX_WORKFLOW_RUNS: usize = 200;
const MAX_SUMMARY_EXCERPT_CHARS: usize = 600;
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
            },
        ],
    }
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

/// Validates workspace, goal, and stage providers, persists the workflow run, and
/// launches all entry stages (those with empty `depends_on`) as real Braid tasks.
pub(crate) async fn create_workflow(
    ctx: WorkflowContext<'_>,
    input: CreateWorkflowRunInput,
) -> Result<WorkflowRun> {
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

    let specs = normalize_and_validate_stages(
        ctx.registry,
        input.template,
        input.stages,
        &workspace_id,
        host_id,
    )
    .await?;

    let title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| derive_workflow_title(&goal, input.template));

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
        })
        .collect();

    let lock = workflow_lock_for(ctx.store);
    let _guard = lock.lock().await;

    let entry_indices: Vec<usize> = stages
        .iter()
        .enumerate()
        .filter_map(|(idx, stage)| stage.spec.depends_on.is_empty().then_some(idx))
        .collect();

    let mut created_task_ids: Vec<String> = Vec::with_capacity(entry_indices.len());
    for idx in entry_indices {
        let spec = stages[idx].spec.clone();
        let prompt = build_entry_stage_prompt(&title, &goal, &spec, workspace.as_ref());
        let policy = effective_stage_policy(&spec, &base_policy);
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
                use_worktree: false,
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
                // Roll back any entry tasks already created so failed workflow creation leaves no orphans.
                for rollback_id in created_task_ids {
                    let _ = ctx.sessions.delete_task(&rollback_id).await;
                }
                return Err(err);
            }
        }
    }

    let mut run = WorkflowRun {
        id: workflow_id,
        template: input.template,
        title,
        workspace_id,
        goal,
        status: WorkflowRunStatus::Active,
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
                use_worktree: false,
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
    stage.run_count = next_run_number;
    run.status = WorkflowRunStatus::Active;
    run.updated_at = now;

    let mut updated_run = run.clone();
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
) -> Result<Vec<WorkflowStageSpec>> {
    if input_stages.is_empty() {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作流水线至少需要包含一个阶段。",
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
        if spec.role.is_empty()
            && let Some(def) = fallback
        {
            spec.role = def.role.clone();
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
        spec.depends_on = spec
            .depends_on
            .into_iter()
            .map(|dep| dep.trim().to_owned())
            .filter(|dep| !dep.is_empty())
            .collect();
        spec.prompt_template = spec.prompt_template.trim().to_owned();
        if spec.prompt_template.is_empty()
            && let Some(def) = fallback
        {
            spec.prompt_template = def.prompt_template.clone();
        }

        validate_stage_provider(registry, &spec.provider, workspace_id, workspace_ssh_host).await?;
        normalized.push(spec);
    }

    // Verify all depends_on references exist and there are no cycles or missing entry stages.
    for spec in &normalized {
        for dep in &spec.depends_on {
            if dep == &spec.id {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("阶段 '{}' 不能依赖自身。", spec.id),
                ));
            }
            if !seen_ids.contains(dep) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("阶段 '{}' 引用了不存在的前置阶段 '{}'。", spec.id, dep),
                ));
            }
        }
    }
    if !normalized.iter().any(|spec| spec.depends_on.is_empty()) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作流水线至少需要一个无前置依赖的首阶段。",
        ));
    }
    if has_dependency_cycle(&normalized) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "协作阶段依赖存在循环，无法创建流水线。",
        ));
    }

    Ok(normalized)
}

fn has_dependency_cycle(stages: &[WorkflowStageSpec]) -> bool {
    let by_id: HashMap<&str, &WorkflowStageSpec> =
        stages.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut state: HashMap<&str, u8> = HashMap::with_capacity(stages.len());

    fn visit<'a>(
        id: &'a str,
        by_id: &HashMap<&'a str, &'a WorkflowStageSpec>,
        state: &mut HashMap<&'a str, u8>,
    ) -> bool {
        match state.get(id).copied() {
            Some(1) => return true,
            Some(2) => return false,
            _ => {}
        }
        state.insert(id, 1);
        if let Some(spec) = by_id.get(id) {
            for dep in &spec.depends_on {
                if visit(dep.as_str(), by_id, state) {
                    return true;
                }
            }
        }
        state.insert(id, 2);
        false
    }

    stages
        .iter()
        .any(|spec| visit(spec.id.as_str(), &by_id, &mut state))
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

fn effective_stage_policy(spec: &WorkflowStageSpec, base: &ApprovalPolicy) -> ApprovalPolicy {
    if is_read_only_role(&spec.role) {
        ApprovalPolicy::Ask
    } else {
        base.clone()
    }
}

fn derive_workflow_title(goal: &str, template: WorkflowTemplateKind) -> String {
    let first_line = goal
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_else(|| template_label(template));
    truncate_chars(first_line, MAX_DERIVED_TITLE_CHARS)
}

fn template_label(template: WorkflowTemplateKind) -> &'static str {
    match template {
        WorkflowTemplateKind::ImplementReviewFix => "实现 → 审阅 → 修复",
        WorkflowTemplateKind::PlanImplementTest => "规划 → 实现 → 测试",
        WorkflowTemplateKind::DualAnalyzeSynthesize => "双 Agent 独立分析 → 汇总",
        WorkflowTemplateKind::DevContinuousReview => "开发 → 持续审阅",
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
    latest_reply: Option<String>,
    changed_files: Vec<FileDiffSummary>,
    diff_markdown: Option<String>,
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
        latest_reply,
        changed_files,
        diff_markdown,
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
            match up.latest_reply.as_deref() {
                Some(reply) if !reply.trim().is_empty() => {
                    let _ = writeln!(out, "{reply}");
                }
                _ => {
                    let _ = writeln!(out, "（上游阶段暂无文字回复摘录。）");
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
                title: Some("OTP 登录改造".into()),
                workspace_id: ws.id.clone(),
                goal: "为登录流程增加一次性验证码校验".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::ImplementReviewFix,
                    &["claude", "codex", "claude"],
                ),
                approval_policy: Some(ApprovalPolicy::AutoEdit),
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
                title: None,
                workspace_id: "__scratch__".into(),
                goal: "对比 JWT 与 Session Cookie 在桌面远控场景的安全性".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DualAnalyzeSynthesize,
                    &["claude", "agy", "codex"],
                ),
                approval_policy: None,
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
                title: Some("鉴权方案双视角评估".into()),
                workspace_id: "__scratch__".into(),
                goal: "评估鉴权方案".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DualAnalyzeSynthesize,
                    &["claude", "agy", "codex"],
                ),
                approval_policy: None,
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
                title: Some("支付模块开发与持续审阅".into()),
                workspace_id: ws.id.clone(),
                goal: "实现支付回调幂等校验".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["claude", "codex"],
                ),
                approval_policy: Some(ApprovalPolicy::Ask),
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
                title: None,
                workspace_id: ws.id.clone(),
                goal: "   ".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::PlanImplementTest,
                    &["claude", "codex", "pi"],
                ),
                approval_policy: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);

        // Unavailable provider rejected.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::PlanImplementTest,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "构建模块".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::PlanImplementTest,
                    &["agy", "codex", "pi"],
                ),
                approval_policy: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::PROVIDER_UNAVAILABLE);

        // Cross-host SSH provider on local workspace rejected.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::PlanImplementTest,
                title: None,
                workspace_id: ws.id.clone(),
                goal: "构建模块".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::PlanImplementTest,
                    &["claude", "ssh:prod:codex", "pi"],
                ),
                approval_policy: None,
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
                title: Some("新模块研发".into()),
                workspace_id: ws.id.clone(),
                goal: "实现指标汇总器".into(),
                stages: specs,
                approval_policy: None,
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
        };
        store.workspaces().insert(&remote_ws).await.unwrap();

        // Mixing local provider into SSH workspace is rejected with CONFLICT.
        let err = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DevContinuousReview,
                title: None,
                workspace_id: remote_ws.id.clone(),
                goal: "远端重构".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["claude", "ssh:prod:codex"],
                ),
                approval_policy: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::CONFLICT);

        // Same-host remote providers succeed.
        let run = core
            .workflow_create(CreateWorkflowRunInput {
                template: WorkflowTemplateKind::DevContinuousReview,
                title: Some("远端持续审阅".into()),
                workspace_id: remote_ws.id.clone(),
                goal: "远端重构".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["ssh:prod:claude", "ssh:prod:codex"],
                ),
                approval_policy: None,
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
                title: Some("超长摘要截断".into()),
                workspace_id: "__scratch__".into(),
                goal: "输出超长结论".into(),
                stages: assign_providers(
                    WorkflowTemplateKind::DevContinuousReview,
                    &["claude", "claude"],
                ),
                approval_policy: None,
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
}
