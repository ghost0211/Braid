//! Multi-agent side-by-side comparison orchestration (PRD `FR-HND-02`).

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use braid_git::Git;
use braid_protocol::{
    AdoptComparisonInput, AdoptComparisonResult, CompareCandidateInput, Comparison,
    ComparisonEntry, ComparisonId, ComparisonStatus, ContentBlock, CreateComparisonInput,
    CreateTaskInput, DiscardComparisonInput, Task, TaskPatch, TaskStatus,
};
use braid_store::Store;
use parking_lot::Mutex;
use tracing::warn;
use ulid::Ulid;

use crate::error::{BraidError, Result};
use crate::registry::ProviderRegistry;
use crate::session::SessionManager;
use crate::support::{extract_fallback_title, map_git_error, map_store_error, now_ms};
use crate::workspace::{ensure_scratch_workspace, is_scratch_workspace_id};
use crate::workspace_backend::WorkspaceBackend;
use crate::worktree::WorktreeService;

const MIN_CANDIDATES: usize = 2;
const MAX_CANDIDATES: usize = 8;
const DEFAULT_COMPARISON_TITLE: &str = "多 Agent 对比";
const PROMPT_PREVIEW_MAX_CHARS: usize = 280;

/// Coordinates creating, adopting, discarding, and deleting multi-agent comparisons.
pub struct CompareService {
    store: Store,
    git: Option<Git>,
    registry: Arc<ProviderRegistry>,
    sessions: Arc<SessionManager>,
    worktrees: Arc<WorktreeService>,
    compare_locks: Mutex<HashMap<ComparisonId, Arc<tokio::sync::Mutex<()>>>>,
}

impl CompareService {
    /// Creates a new comparison service sharing core subsystems.
    pub(crate) fn new(
        store: Store,
        git: Option<Git>,
        registry: Arc<ProviderRegistry>,
        sessions: Arc<SessionManager>,
        worktrees: Arc<WorktreeService>,
    ) -> Self {
        Self {
            store,
            git,
            registry,
            sessions,
            worktrees,
            compare_locks: Mutex::new(HashMap::new()),
        }
    }

    fn compare_lock(&self, comparison_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.compare_locks.lock();
        Arc::clone(
            locks
                .entry(comparison_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Lists all persisted comparisons ordered by `updated_at DESC`.
    pub async fn list(&self) -> Result<Vec<Comparison>> {
        self.store
            .comparisons()
            .list()
            .await
            .map_err(map_store_error)
    }

    /// Loads one comparison by ID.
    pub async fn get(&self, comparison_id: &str) -> Result<Comparison> {
        self.store
            .comparisons()
            .get(comparison_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Comparison '{comparison_id}' not found"),
                )
            })
    }

    /// Pre-validates candidates and workspace, locks a common Git baseline when `use_worktree`
    /// is enabled, launches 2..=8 candidate tasks, and rolls back previously created candidates
    /// if any candidate fails to create.
    pub async fn create(&self, input: CreateComparisonInput) -> Result<Comparison> {
        if !(MIN_CANDIDATES..=MAX_CANDIDATES).contains(&input.candidates.len()) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "对比至少需要 2 个候选方案，最多支持 8 个。",
            ));
        }

        if !has_non_empty_prompt(&input.initial_prompt) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "对比提示词不能为空。",
            ));
        }

        let is_scratch = is_scratch_workspace_id(&input.workspace_id);
        let workspace = if is_scratch {
            ensure_scratch_workspace(&self.store).await?
        } else {
            self.store
                .workspaces()
                .get(&input.workspace_id)
                .await
                .map_err(map_store_error)?
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("Workspace '{}' not found", input.workspace_id),
                    )
                })?
        };

        let mut resolved_base_branch: Option<String> = None;
        let mut create_base_ref: Option<String> = None;
        if input.use_worktree {
            if is_scratch {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "非 Git 工作区不支持独立 worktree 隔离，请关闭 worktree 后发起纯文本对比。",
                ));
            }
            let backend = WorkspaceBackend::for_workspace(&self.store, &workspace).await?;
            let git = backend.git(self.git.as_ref())?;
            let ws_path = Path::new(&workspace.path);
            if !workspace.is_git && !git.is_repo(ws_path).await {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "非 Git 工作区不支持独立 worktree 隔离，请关闭 worktree 后发起纯文本对比。",
                ));
            }
            let repo_root = git.repo_root(ws_path).await.map_err(map_git_error)?;
            let explicit_base = input
                .base_branch
                .as_deref()
                .map(str::trim)
                .filter(|branch| !branch.is_empty());
            if let Some(base) = explicit_base {
                git.verify_base_ref(&repo_root, base)
                    .await
                    .map_err(map_git_error)?;
                resolved_base_branch = Some(base.to_owned());
                create_base_ref = Some(base.to_owned());
            } else {
                let branches = git.list_branches(&repo_root).await.map_err(map_git_error)?;
                if let Some(current) = branches.current.or(branches.detached_head)
                    && git.verify_base_ref(&repo_root, &current).await.is_ok()
                {
                    resolved_base_branch = Some(current.clone());
                    create_base_ref = Some(current);
                }
            }
        }

        // Pre-validate every candidate provider before creating any task or worktree.
        let mut provider_names = Vec::with_capacity(input.candidates.len());
        let mut provider_counts: HashMap<&str, usize> = HashMap::new();
        for candidate in &input.candidates {
            self.registry.ensure_enabled(&candidate.provider)?;
            let provider = self.registry.get(&candidate.provider)?;
            if is_scratch {
                if candidate.provider.starts_with("ssh:")
                    && crate::ssh::provider_host(&candidate.provider).is_none()
                {
                    return Err(BraidError::new(
                        BraidError::CONFLICT,
                        "请选择有效的本地或 SSH 远程 Agent。",
                    ));
                }
            } else {
                crate::ssh::ensure_provider_target(
                    &candidate.provider,
                    workspace.ssh_host_id.as_deref(),
                )?;
            }
            *provider_counts
                .entry(candidate.provider.as_str())
                .or_insert(0) += 1;
            provider_names.push(provider.display_name().to_owned());
        }

        let title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
            .or_else(|| extract_fallback_title(&input.initial_prompt))
            .unwrap_or_else(|| DEFAULT_COMPARISON_TITLE.to_owned());
        let prompt_preview = build_prompt_preview(&input.initial_prompt, &title);

        let mut created_task_ids: Vec<String> = Vec::with_capacity(input.candidates.len());
        let mut entries: Vec<ComparisonEntry> = Vec::with_capacity(input.candidates.len());

        for (index, candidate) in input.candidates.iter().enumerate() {
            let duplicate_provider = provider_counts
                .get(candidate.provider.as_str())
                .copied()
                .unwrap_or(0)
                > 1;
            let slot_label =
                derive_slot_label(candidate, &provider_names[index], duplicate_provider, index);

            let task_input = CreateTaskInput {
                workspace_id: workspace.id.clone(),
                provider: candidate.provider.clone(),
                model: candidate.model.clone(),
                mode: candidate.mode.clone(),
                effort: candidate.effort.clone(),
                approval_policy: input.approval_policy.clone(),
                use_worktree: input.use_worktree,
                base_branch: create_base_ref.clone(),
                title: Some(format!("{title} · {slot_label}")),
                initial_prompt: input.initial_prompt.clone(),
            };

            match self.sessions.create_task(task_input).await {
                Ok(task) => {
                    if input.use_worktree
                        && let Some(wt) = &task.worktree
                    {
                        if resolved_base_branch.is_none() {
                            resolved_base_branch = Some(wt.base_branch.clone());
                        }
                        // Lock subsequent candidates to the exact same commit SHA / base ref.
                        if create_base_ref.is_none() {
                            create_base_ref = Some(wt.base_commit.clone());
                        }
                    }
                    created_task_ids.push(task.id.clone());
                    entries.push(ComparisonEntry {
                        task_id: task.id,
                        position: index as u32,
                        label: slot_label,
                    });
                }
                Err(err) => {
                    self.rollback_created_tasks(&created_task_ids).await;
                    return Err(err);
                }
            }
        }

        let now = now_ms();
        let comparison = Comparison {
            id: Ulid::generate().to_string(),
            workspace_id: workspace.id,
            title,
            prompt_preview,
            base_branch: resolved_base_branch,
            use_worktree: input.use_worktree,
            status: ComparisonStatus::Active,
            winner_task_id: None,
            entries,
            created_at: now,
            updated_at: now,
        };

        if let Err(err) = self.store.comparisons().insert(&comparison).await {
            self.rollback_created_tasks(&created_task_ids).await;
            return Err(map_store_error(err));
        }

        Ok(comparison)
    }

    /// Adopts one candidate task as the comparison winner.
    ///
    /// Safety guarantee: when the winner uses a worktree, `worktrees.merge` is ALWAYS executed
    /// first. Any merge conflict or dirty-working-tree error aborts immediately without modifying
    /// comparison status, discarding any loser worktrees/branches, or archiving any tasks.
    pub async fn adopt(&self, input: AdoptComparisonInput) -> Result<AdoptComparisonResult> {
        let lock = self.compare_lock(&input.comparison_id);
        let _guard = lock.lock().await;

        let comparison = self.get(&input.comparison_id).await?;
        if comparison.status != ComparisonStatus::Active {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "该对比已结束，无法重复采纳。",
            ));
        }
        if !comparison
            .entries
            .iter()
            .any(|entry| entry.task_id == input.winner_task_id)
        {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                "胜出候选任务不属于当前对比。",
            ));
        }

        let winner = self.sessions.get_task(&input.winner_task_id).await?;
        if task_is_active(&winner.status) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "胜出候选仍在运行中，请先停止或等待本轮结束。",
            ));
        }

        let mut warnings = Vec::new();

        // Merge-first invariant: merge winner before touching any loser or comparison state.
        if winner.worktree.is_some() {
            {
                let winner_lock = self.sessions.task_lock(&winner.id);
                let _winner_guard = winner_lock.lock().await;
                self.worktrees
                    .merge(&winner.id, input.merge_strategy)
                    .await?;
            }

            if input.cleanup_winner_worktree
                && let Err(err) = self.discard_task_worktree(&winner.id).await
            {
                warnings.push(format!("清理胜出者 worktree 失败：{}", err.message));
            }
        }

        // Only after winner merge succeeded (or non-worktree comparison), clean up losers.
        for entry in &comparison.entries {
            if entry.task_id == winner.id {
                continue;
            }
            let Some(loser) = self
                .store
                .tasks()
                .get(&entry.task_id)
                .await
                .map_err(map_store_error)?
            else {
                continue;
            };

            if input.discard_losers {
                if task_is_active(&loser.status)
                    && let Err(err) = self.sessions.force_stop_for_cleanup(&loser.id).await
                {
                    warnings.push(format!(
                        "停止落选候选「{}」失败：{}",
                        entry.label, err.message
                    ));
                }
                let latest_loser = self
                    .store
                    .tasks()
                    .get(&loser.id)
                    .await
                    .map_err(map_store_error)?
                    .unwrap_or(loser);
                if latest_loser.worktree.is_some()
                    && let Err(err) = self.discard_task_worktree(&latest_loser.id).await
                {
                    warnings.push(format!(
                        "丢弃落选候选「{}」的 worktree 失败：{}",
                        entry.label, err.message
                    ));
                }
            }

            if input.archive_losers {
                let latest_loser = self
                    .store
                    .tasks()
                    .get(&entry.task_id)
                    .await
                    .map_err(map_store_error)?;
                if let Some(task) = latest_loser
                    && !task.archived
                    && let Err(err) = self
                        .sessions
                        .update_task(
                            &task.id,
                            TaskPatch {
                                title: None,
                                pinned: None,
                                archived: Some(true),
                                unread: None,
                                approval_policy: None,
                            },
                        )
                        .await
                {
                    warnings.push(format!(
                        "归档落选候选「{}」失败：{}",
                        entry.label, err.message
                    ));
                }
            }
        }

        let updated = self
            .store
            .comparisons()
            .update_status(
                &comparison.id,
                ComparisonStatus::Adopted,
                Some(winner.id),
                now_ms(),
            )
            .await
            .map_err(map_store_error)?;

        Ok(AdoptComparisonResult {
            comparison: updated,
            warnings,
        })
    }

    /// Stops all active candidate tasks, discards all candidate worktrees/branches, optionally
    /// archives candidate tasks, and marks the comparison as [`ComparisonStatus::Discarded`].
    pub async fn discard(&self, input: DiscardComparisonInput) -> Result<AdoptComparisonResult> {
        let lock = self.compare_lock(&input.comparison_id);
        let _guard = lock.lock().await;

        let comparison = self.get(&input.comparison_id).await?;
        if comparison.status == ComparisonStatus::Adopted {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "该对比已采纳胜出方案，无法丢弃全部。",
            ));
        }

        let mut warnings = Vec::new();
        for entry in &comparison.entries {
            let Some(task) = self
                .store
                .tasks()
                .get(&entry.task_id)
                .await
                .map_err(map_store_error)?
            else {
                continue;
            };

            if task_is_active(&task.status)
                && let Err(err) = self.sessions.force_stop_for_cleanup(&task.id).await
            {
                warnings.push(format!("停止候选「{}」失败：{}", entry.label, err.message));
            }

            let latest = self
                .store
                .tasks()
                .get(&task.id)
                .await
                .map_err(map_store_error)?
                .unwrap_or(task);
            if latest.worktree.is_some()
                && let Err(err) = self.discard_task_worktree(&latest.id).await
            {
                warnings.push(format!(
                    "丢弃候选「{}」的 worktree 失败：{}",
                    entry.label, err.message
                ));
            }

            if input.archive_tasks {
                let latest = self
                    .store
                    .tasks()
                    .get(&entry.task_id)
                    .await
                    .map_err(map_store_error)?;
                if let Some(current) = latest
                    && !current.archived
                    && let Err(err) = self
                        .sessions
                        .update_task(
                            &current.id,
                            TaskPatch {
                                title: None,
                                pinned: None,
                                archived: Some(true),
                                unread: None,
                                approval_policy: None,
                            },
                        )
                        .await
                {
                    warnings.push(format!("归档候选「{}」失败：{}", entry.label, err.message));
                }
            }
        }

        let updated = self
            .store
            .comparisons()
            .update_status(&comparison.id, ComparisonStatus::Discarded, None, now_ms())
            .await
            .map_err(map_store_error)?;

        Ok(AdoptComparisonResult {
            comparison: updated,
            warnings,
        })
    }

    /// Deletes a comparison record and, when `delete_tasks == Some(true)`, also deletes all
    /// associated candidate tasks and their worktrees.
    pub async fn delete(&self, comparison_id: &str, delete_tasks: Option<bool>) -> Result<()> {
        let lock = self.compare_lock(comparison_id);
        let guard = lock.lock().await;

        let comparison = self.get(comparison_id).await?;
        let task_ids: Vec<String> = comparison
            .entries
            .iter()
            .map(|entry| entry.task_id.clone())
            .collect();

        if delete_tasks == Some(true) {
            for task_id in task_ids {
                match self.sessions.delete_task(&task_id).await {
                    Ok(()) => {}
                    Err(err) if err.code == BraidError::NOT_FOUND => {}
                    Err(err) => return Err(err),
                }
            }
        }

        self.store
            .comparisons()
            .delete(comparison_id)
            .await
            .map_err(map_store_error)?;

        drop(guard);
        self.compare_locks.lock().remove(comparison_id);
        Ok(())
    }

    async fn discard_task_worktree(&self, task_id: &str) -> Result<()> {
        let task_lock = self.sessions.task_lock(task_id);
        let _task_guard = task_lock.lock().await;
        let _ownership = self.sessions.worktree_ownership.lock().await;
        let task: Task = self.sessions.get_task(task_id).await?;
        if task.worktree.is_none() {
            return Ok(());
        }
        if self.sessions.has_shared_worktree(&task).await? {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "此 Worktree 仍被其他任务使用，已保留。",
            ));
        }
        self.worktrees.discard(task_id, Some(true)).await
    }

    async fn rollback_created_tasks(&self, task_ids: &[String]) {
        for task_id in task_ids.iter().rev() {
            if let Err(err) = self.sessions.delete_task(task_id).await {
                warn!(
                    task_id = %task_id,
                    error = %err,
                    "Failed to roll back candidate task after comparison creation failure"
                );
            }
        }
    }
}

fn task_is_active(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
    )
}

fn has_non_empty_prompt(content: &[ContentBlock]) -> bool {
    content.iter().any(|block| match block {
        ContentBlock::Text { text } => !text.trim().is_empty(),
        ContentBlock::Image { data_base64, .. } => !data_base64.trim().is_empty(),
        ContentBlock::FileRef { path, .. } => !path.trim().is_empty(),
    })
}

fn build_prompt_preview(content: &[ContentBlock], fallback: &str) -> String {
    let mut parts = Vec::new();
    for block in content {
        match block {
            ContentBlock::Text { text } => {
                let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
                if !collapsed.is_empty() {
                    parts.push(collapsed);
                }
            }
            ContentBlock::FileRef { path, .. } => {
                let trimmed = path.trim();
                if !trimmed.is_empty() {
                    parts.push(format!("@{trimmed}"));
                }
            }
            ContentBlock::Image { .. } => {
                parts.push("[图片]".to_owned());
            }
        }
    }
    let joined = parts.join(" ");
    if joined.is_empty() {
        return fallback.to_owned();
    }
    match joined.char_indices().nth(PROMPT_PREVIEW_MAX_CHARS) {
        Some((offset, _)) => format!("{}…", &joined[..offset]),
        None => joined,
    }
}

fn derive_slot_label(
    candidate: &CompareCandidateInput,
    provider_display_name: &str,
    duplicate_provider: bool,
    index: usize,
) -> String {
    if let Some(explicit) = candidate
        .label
        .as_deref()
        .map(str::trim)
        .filter(|label| !label.is_empty())
    {
        return explicit.to_owned();
    }
    if !duplicate_provider {
        return provider_display_name.to_owned();
    }
    if let Some(model) = candidate
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        format!("{provider_display_name} · {model}")
    } else {
        format!("{provider_display_name} #{}", index + 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(
        provider: &str,
        model: Option<&str>,
        label: Option<&str>,
    ) -> CompareCandidateInput {
        CompareCandidateInput {
            provider: provider.to_owned(),
            model: model.map(str::to_owned),
            mode: None,
            effort: None,
            label: label.map(str::to_owned),
        }
    }

    #[test]
    fn candidate_bounds_allow_two_to_eight() {
        assert_eq!(MIN_CANDIDATES, 2);
        assert_eq!(MAX_CANDIDATES, 8);
        assert!((MIN_CANDIDATES..=MAX_CANDIDATES).contains(&2));
        assert!((MIN_CANDIDATES..=MAX_CANDIDATES).contains(&6));
        assert!((MIN_CANDIDATES..=MAX_CANDIDATES).contains(&8));
        assert!(!(MIN_CANDIDATES..=MAX_CANDIDATES).contains(&1));
        assert!(!(MIN_CANDIDATES..=MAX_CANDIDATES).contains(&9));
    }

    #[test]
    fn slot_labels_prefer_explicit_then_model_for_duplicate_providers() {
        let explicit = candidate("agy", Some("gemini-4-neon"), Some(" 方案甲 "));
        assert_eq!(
            derive_slot_label(&explicit, "Antigravity (agy)", true, 0),
            "方案甲"
        );

        let duplicate = candidate("agy", Some("gemini-4-carbon"), None);
        assert_eq!(
            derive_slot_label(&duplicate, "Antigravity (agy)", true, 1),
            "Antigravity (agy) · gemini-4-carbon"
        );

        let single = candidate("codex", Some("gpt-5.3-codex"), None);
        assert_eq!(derive_slot_label(&single, "Codex", false, 2), "Codex");

        let bare_duplicate = candidate("pi", None, None);
        assert_eq!(derive_slot_label(&bare_duplicate, "Pi", true, 3), "Pi #4");
    }
}
