//! Task Git worktree lifecycle: isolation path allocation, commit, merge, discard, and cleanup.

use std::collections::{HashMap, HashSet};
use std::env;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use braid_git::{Git, GitError};
use braid_protocol::{
    MergeStrategy, NoticeLevel, Notification, Task, TaskEvent, TaskStatus, Workspace, WorktreeInfo,
    WorktreePruneResult,
};
use braid_store::Store;
use parking_lot::Mutex;
use tracing::warn;

use crate::approval::ApprovalBroker;
use crate::error::{BraidError, Result};
use crate::event_bus::{EventBus, SessionMap};
use crate::support::{
    format_merge_conflict_message, map_git_error, map_store_error, strip_windows_verbatim,
};
use crate::workspace_backend::{WorkspaceBackend, posix_strip_prefix};

/// Result of creating an isolated Git worktree for a new task.
#[derive(Debug, Clone)]
pub struct PreparedWorktree {
    /// Persisted worktree metadata stored in `Task::worktree`.
    pub info: WorktreeInfo,
    /// Actual task `cwd` (equals `info.path`, or the matching monorepo subdirectory inside it).
    pub cwd: String,
}

/// Internal options controlling worktree preparation isolation semantics.
#[derive(Debug, Clone)]
pub(crate) struct WorktreePrepareOptions {
    /// Whether `braid.json` `worktree.copyFiles` should be executed (ordinary tasks: `true`; Bots: `false`).
    pub copy_project_files: bool,
    /// Optional explicit slug overriding `build_task_slug`.
    pub custom_slug: Option<String>,
}

impl Default for WorktreePrepareOptions {
    fn default() -> Self {
        Self {
            copy_project_files: true,
            custom_slug: None,
        }
    }
}

/// Structured failure categories for managed Bot Git/worktree preparation.
#[derive(Debug, Clone)]
pub(crate) enum ManagedWorktreeError {
    NotGit(String),
    NoCommit(String),
    IsolationViolation(String),
    SshUnavailable(String),
    PrepareFailed(String),
}

/// Returns `true` when `commit` is a strict non-zero 40- or 64-character hexadecimal Git commit OID.
pub(crate) fn is_valid_git_commit_oid(commit: &str) -> bool {
    let trimmed = commit.trim();
    trimmed == commit
        && matches!(trimmed.len(), 40 | 64)
        && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
        && !trimmed.bytes().all(|b| b == b'0')
}

/// Builds a collision-free, Windows/POSIX/Git-safe slug for a managed Bot step worktree
/// without embedding user prompt text into directory or branch names.
pub(crate) fn build_bot_worktree_slug(step_ordinal: u32, task_id: &str) -> String {
    let safe_id: String = task_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .take(32)
        .collect();
    let suffix = if safe_id.is_empty() {
        "step".to_owned()
    } else {
        safe_id
    };
    format!("bot-s{step_ordinal}-{suffix}")
}

/// Coordinates Git worktree allocation, commits, safe merges, and cleanup for tasks.
pub struct WorktreeService {
    store: Store,
    git: Option<Git>,
    event_bus: Arc<EventBus>,
    approvals: Arc<ApprovalBroker>,
    sessions: SessionMap,
    worktree_root_override: Option<PathBuf>,
    repo_locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
}

impl WorktreeService {
    /// Creates a new worktree service using the default per-user worktree root
    /// (`%LOCALAPPDATA%\Braid\worktrees` on Windows, overridable via `BRAID_WORKTREE_DIR`).
    pub(crate) fn new(
        store: Store,
        git: Option<Git>,
        event_bus: Arc<EventBus>,
        approvals: Arc<ApprovalBroker>,
        sessions: SessionMap,
        worktree_root_override: Option<PathBuf>,
    ) -> Self {
        Self {
            store,
            git,
            event_bus,
            approvals,
            sessions,
            worktree_root_override,
            repo_locks: Mutex::new(HashMap::new()),
        }
    }

    fn repo_lock(&self, canonical_repo: &Path) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.repo_locks.lock();
        Arc::clone(
            locks
                .entry(canonical_repo.to_path_buf())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Resolves the root directory under which Braid places isolated task worktrees.
    pub fn worktree_root(&self) -> PathBuf {
        if let Some(root) = &self.worktree_root_override {
            return root.clone();
        }
        default_worktree_root(&self.store)
    }

    /// Resolves the active worktree root asynchronously with full precedence:
    /// 1. Constructor override (`worktree_root_override`, used in tests)
    /// 2. `BRAID_WORKTREE_DIR` environment variable
    /// 3. Persisted `settings.worktree_root` (valid absolute path without `..`)
    /// 4. Platform default directory
    pub async fn resolve_worktree_root(&self) -> PathBuf {
        let persisted = self
            .store
            .settings()
            .get()
            .await
            .ok()
            .and_then(|s| s.worktree_root);
        resolve_worktree_root_precedence(
            self.worktree_root_override.as_deref(),
            env::var_os("BRAID_WORKTREE_DIR"),
            persisted.as_deref(),
            &self.store,
        )
    }

    /// Allocates and checks out a dedicated Git worktree and `braid/<task-slug>` branch
    /// for a new task under `workspace`, optionally starting from `base_branch` (defaults to `"HEAD"`).
    pub async fn prepare_for_task(
        &self,
        workspace: &Workspace,
        task_id: &str,
        title_hint: Option<&str>,
        base_branch: Option<&str>,
    ) -> Result<PreparedWorktree> {
        self.prepare_for_task_with_options(
            workspace,
            task_id,
            title_hint,
            base_branch,
            WorktreePrepareOptions::default(),
        )
        .await
    }

    /// Resolves the current committed Git `HEAD` OID and optional short branch name for `workspace`
    /// without mutating the working tree or index. Works for both local and SSH Git workspaces.
    pub(crate) async fn resolve_workspace_head(
        &self,
        workspace: &Workspace,
    ) -> std::result::Result<(String, Option<String>), ManagedWorktreeError> {
        if !workspace.is_git {
            return Err(ManagedWorktreeError::NotGit(format!(
                "工作区 '{}' 不是 Git 仓库。",
                workspace.name
            )));
        }
        let backend = self.resolve_managed_backend(workspace).await?;
        let git = backend
            .git(self.git.as_ref())
            .map_err(|err| ManagedWorktreeError::PrepareFailed(err.message))?;
        let ws_path = Path::new(&workspace.path);
        match git.check_repo(ws_path).await {
            Ok(true) => {}
            Ok(false) => {
                return Err(ManagedWorktreeError::NotGit(format!(
                    "工作区 '{}' 不是有效的 Git 仓库。",
                    workspace.name
                )));
            }
            Err(GitError::Ssh(err)) => {
                return Err(ManagedWorktreeError::SshUnavailable(err.to_string()));
            }
            Err(err) => {
                return Err(ManagedWorktreeError::PrepareFailed(
                    map_git_error(err).message,
                ));
            }
        }
        let repo_root = git.repo_root(ws_path).await.map_err(|err| match err {
            GitError::NotRepository(_) => {
                ManagedWorktreeError::NotGit(format!("工作区 '{}' 不是 Git 仓库。", workspace.name))
            }
            GitError::Ssh(e) => ManagedWorktreeError::SshUnavailable(e.to_string()),
            other => ManagedWorktreeError::PrepareFailed(map_git_error(other).message),
        })?;

        let entries = git
            .worktree_list(&repo_root)
            .await
            .map_err(|err| match err {
                GitError::Ssh(e) => ManagedWorktreeError::SshUnavailable(e.to_string()),
                other => ManagedWorktreeError::PrepareFailed(map_git_error(other).message),
            })?;

        let matched = if git.is_remote() {
            let root_norm = crate::ssh::normalize_posix_path(&repo_root.to_string_lossy());
            entries
                .iter()
                .find(|entry| {
                    !entry.is_bare
                        && crate::ssh::normalize_posix_path(&entry.path.to_string_lossy())
                            == root_norm
                })
                .or_else(|| entries.iter().find(|entry| !entry.is_bare))
        } else {
            let root_canon = canonicalize_best_effort(&repo_root).await;
            let mut found = None;
            for entry in &entries {
                if entry.is_bare {
                    continue;
                }
                let entry_canon = canonicalize_best_effort(&entry.path).await;
                if paths_equal(&entry_canon, &root_canon) {
                    found = Some(entry);
                    break;
                }
            }
            found.or_else(|| entries.iter().find(|entry| !entry.is_bare))
        };

        let Some(entry) = matched else {
            return Err(ManagedWorktreeError::NotGit(format!(
                "无法读取工作区 '{}' 的 Git 工作树信息。",
                workspace.name
            )));
        };
        let Some(head) = entry.head.as_deref().filter(|h| is_valid_git_commit_oid(h)) else {
            return Err(ManagedWorktreeError::NoCommit(format!(
                "工作区 '{}' 尚无提交记录，无法确定固定基线。",
                workspace.name
            )));
        };
        git.verify_base_ref(&repo_root, head)
            .await
            .map_err(|err| match err {
                GitError::Ssh(e) => ManagedWorktreeError::SshUnavailable(e.to_string()),
                GitError::BranchNotFound(_) | GitError::EmptyRepository(_) => {
                    ManagedWorktreeError::NoCommit(format!(
                        "工作区 '{}' 的基线提交不可用。",
                        workspace.name
                    ))
                }
                other => ManagedWorktreeError::PrepareFailed(map_git_error(other).message),
            })?;

        Ok((head.to_owned(), entry.branch.clone()))
    }

    /// Allocates an isolated Git worktree strictly pinned to `base_commit` for a managed Bot step.
    ///
    /// Guarantees:
    /// - Rejects non-Git workspaces, missing/invalid `base_commit`, or disabled/unreachable SSH hosts
    ///   without ever falling back to `workspace.path`.
    /// - Never executes `braid.json` `worktree.copyFiles`.
    /// - Verifies post-creation that the checked-out commit equals `base_commit` and the resulting
    ///   worktree directory and `cwd` are strictly distinct from `workspace.path` and `repo_root`.
    pub(crate) async fn prepare_for_managed_bot_step(
        &self,
        workspace: &Workspace,
        task_id: &str,
        step_ordinal: u32,
        base_commit: &str,
    ) -> std::result::Result<PreparedWorktree, ManagedWorktreeError> {
        let base_commit = base_commit.trim();
        if !is_valid_git_commit_oid(base_commit) {
            return Err(ManagedWorktreeError::NoCommit(
                "托管 Bot 步骤必须锁定到有效的完整 Git 提交 OID，已拒绝派发。".into(),
            ));
        }
        if !workspace.is_git {
            return Err(ManagedWorktreeError::NotGit(format!(
                "工作区 '{}' 不是 Git 仓库，托管 Bot 禁止回退到原工作目录。",
                workspace.name
            )));
        }

        let backend = self.resolve_managed_backend(workspace).await?;
        let git = backend
            .git(self.git.as_ref())
            .map_err(|err| ManagedWorktreeError::PrepareFailed(err.message))?;
        let ws_path = Path::new(&workspace.path);
        match git.check_repo(ws_path).await {
            Ok(true) => {}
            Ok(false) => {
                return Err(ManagedWorktreeError::NotGit(format!(
                    "工作区 '{}' 当前不是有效的 Git 仓库，已拒绝派发。",
                    workspace.name
                )));
            }
            Err(GitError::Ssh(err)) => {
                return Err(ManagedWorktreeError::SshUnavailable(err.to_string()));
            }
            Err(err) => {
                return Err(ManagedWorktreeError::PrepareFailed(
                    map_git_error(err).message,
                ));
            }
        }
        let repo_root = git.repo_root(ws_path).await.map_err(|err| match err {
            GitError::NotRepository(_) => ManagedWorktreeError::NotGit(format!(
                "工作区 '{}' 不是 Git 仓库，已拒绝派发。",
                workspace.name
            )),
            GitError::Ssh(e) => ManagedWorktreeError::SshUnavailable(e.to_string()),
            other => ManagedWorktreeError::PrepareFailed(map_git_error(other).message),
        })?;
        git.verify_base_ref(&repo_root, base_commit)
            .await
            .map_err(|err| match err {
                GitError::Ssh(e) => ManagedWorktreeError::SshUnavailable(e.to_string()),
                GitError::BranchNotFound(_) | GitError::InvalidBranch(_) => {
                    ManagedWorktreeError::PrepareFailed(format!(
                        "指定的固定基线提交 '{base_commit}' 在仓库中不存在，已拒绝派发。"
                    ))
                }
                other => ManagedWorktreeError::PrepareFailed(map_git_error(other).message),
            })?;

        let slug = build_bot_worktree_slug(step_ordinal, task_id);
        let prepared = self
            .prepare_for_task_with_options(
                workspace,
                task_id,
                None,
                Some(base_commit),
                WorktreePrepareOptions {
                    copy_project_files: false,
                    custom_slug: Some(slug),
                },
            )
            .await
            .map_err(|err| {
                if err.code == BraidError::PROVIDER_UNAVAILABLE && workspace.ssh_host_id.is_some() {
                    ManagedWorktreeError::SshUnavailable(err.message)
                } else {
                    ManagedWorktreeError::PrepareFailed(err.message)
                }
            })?;

        // Post-creation strict isolation check: commit OID must match exactly and working tree
        // must never alias the main workspace or repo root.
        let commit_matches = prepared.info.base_commit.eq_ignore_ascii_case(base_commit);
        let paths_isolated = if workspace.ssh_host_id.is_some() {
            let wt_norm = crate::ssh::normalize_posix_path(&prepared.info.path);
            let cwd_norm = crate::ssh::normalize_posix_path(&prepared.cwd);
            let ws_norm = crate::ssh::normalize_posix_path(&workspace.path);
            let repo_norm = crate::ssh::normalize_posix_path(&repo_root.to_string_lossy());
            wt_norm != ws_norm && wt_norm != repo_norm && cwd_norm != ws_norm
        } else {
            let wt_canon = canonicalize_best_effort(Path::new(&prepared.info.path)).await;
            let cwd_canon = canonicalize_best_effort(Path::new(&prepared.cwd)).await;
            let ws_canon = canonicalize_best_effort(ws_path).await;
            let repo_canon = canonicalize_best_effort(&repo_root).await;
            !paths_equal(&wt_canon, &ws_canon)
                && !paths_equal(&wt_canon, &repo_canon)
                && !paths_equal(&cwd_canon, &ws_canon)
                && (paths_equal(&cwd_canon, &wt_canon) || is_strictly_under(&cwd_canon, &wt_canon))
        };

        if !commit_matches || !paths_isolated {
            self.rollback_prepared(workspace, &prepared.info).await;
            return Err(ManagedWorktreeError::IsolationViolation(
                "托管 Bot Worktree 隔离核验未通过（基线提交或隔离目录不满足要求），已回滚并拒绝派发。"
                    .into(),
            ));
        }

        Ok(prepared)
    }

    async fn resolve_managed_backend(
        &self,
        workspace: &Workspace,
    ) -> std::result::Result<WorkspaceBackend, ManagedWorktreeError> {
        if let Some(host_id) = workspace.ssh_host_id.as_deref() {
            let host = self
                .store
                .ssh_hosts()
                .get(host_id)
                .await
                .map_err(|err| ManagedWorktreeError::PrepareFailed(map_store_error(err).message))?
                .ok_or_else(|| {
                    ManagedWorktreeError::SshUnavailable(format!(
                        "SSH 主机 '{host_id}' 已删除或不存在。"
                    ))
                })?;
            if !host.enabled {
                return Err(ManagedWorktreeError::SshUnavailable(format!(
                    "SSH 主机 '{}' 已停用。",
                    host.name
                )));
            }
        }
        WorkspaceBackend::for_workspace(&self.store, workspace)
            .await
            .map_err(|err| {
                if workspace.ssh_host_id.is_some() {
                    ManagedWorktreeError::SshUnavailable(err.message)
                } else {
                    ManagedWorktreeError::PrepareFailed(err.message)
                }
            })
    }

    async fn prepare_for_task_with_options(
        &self,
        workspace: &Workspace,
        task_id: &str,
        title_hint: Option<&str>,
        base_branch: Option<&str>,
        options: WorktreePrepareOptions,
    ) -> Result<PreparedWorktree> {
        let backend = WorkspaceBackend::for_workspace(&self.store, workspace).await?;
        let git = backend.git(self.git.as_ref())?;
        let ws_path = Path::new(&workspace.path);
        if !workspace.is_git && !git.is_repo(ws_path).await {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "工作区 '{}' 不是 Git 仓库，无法创建独立 worktree。",
                    workspace.name
                ),
            ));
        }

        let repo_root = git.repo_root(ws_path).await.map_err(map_git_error)?;
        let base_ref = base_branch
            .map(str::trim)
            .filter(|b| !b.is_empty())
            .unwrap_or("HEAD");
        if base_ref != "HEAD" {
            git.verify_base_ref(&repo_root, base_ref)
                .await
                .map_err(map_git_error)?;
        }

        let slug = options
            .custom_slug
            .unwrap_or_else(|| build_task_slug(title_hint, task_id));
        let branch = format!("braid/{slug}");
        if let WorkspaceBackend::Remote(ssh) = backend {
            let canonical_ws = ssh
                .canonical_dir(Some(&workspace.path))
                .await
                .map_err(crate::ssh::map_ssh_error)?;
            let repo = repo_root.to_str().unwrap_or_default();
            let name = repo.rsplit('/').next().unwrap_or_default();
            let bucket = format!(
                "{}-{}",
                repo_bucket_prefix(name),
                fnv1a_hash8(repo.as_bytes())
            );
            let data_dir = ssh
                .checked_output(
                    r#"printf '%s\0' "${XDG_DATA_HOME:-$HOME/.local/share}""#,
                    &[],
                )
                .await
                .map_err(crate::ssh::map_ssh_error)?;
            let data_dir = data_dir
                .strip_suffix(&[0])
                .and_then(|b| std::str::from_utf8(b).ok())
                .filter(|dir| crate::ssh::valid_absolute_path(dir))
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::INVALID_PATH,
                        "远端数据目录须为 POSIX 绝对路径。",
                    )
                })?;
            let worktree_path = format!(
                "{}/braid/worktrees/{bucket}/{slug}",
                data_dir.trim_end_matches('/')
            );
            let subdir = posix_strip_prefix(&canonical_ws, repo).ok_or_else(|| {
                BraidError::new(BraidError::INVALID_PATH, "远端工作区不在 Git 仓库内。")
            })?;
            let info = git
                .worktree_add(&repo_root, Path::new(&worktree_path), &branch, base_ref)
                .await
                .map_err(map_git_error)?;
            let cwd = if subdir.is_empty() {
                info.path.clone()
            } else {
                format!("{}/{subdir}", info.path)
            };
            return Ok(PreparedWorktree { info, cwd });
        }
        let canonical_repo = canonical_clean(&repo_root).await;
        let canonical_ws = canonical_clean(ws_path).await;
        let relative_subdir = relative_subdir(&canonical_ws, &canonical_repo);
        let bucket = repo_bucket_name(&canonical_repo);
        let worktree_path = self.resolve_worktree_root().await.join(bucket).join(&slug);

        // Serialize concurrent `git worktree add` invocations against the same local repository
        // so parallel Bot workers or simultaneous runs never collide on Windows `.git` lockfiles.
        let repo_lock = self.repo_lock(&canonical_repo);
        let _repo_guard = repo_lock.lock().await;
        let info = git
            .worktree_add(&repo_root, &worktree_path, &branch, base_ref)
            .await
            .map_err(map_git_error)?;
        drop(_repo_guard);

        let cwd = match relative_subdir {
            Some(rel) => PathBuf::from(&info.path)
                .join(rel)
                .to_string_lossy()
                .into_owned(),
            None => info.path.clone(),
        };

        if options.copy_project_files {
            let target = PathBuf::from(&info.path);
            let report = tokio::task::spawn_blocking(move || {
                crate::project_config::copy_files(&repo_root, &target)
            })
            .await;
            match report {
                Ok(Ok(None)) => {}
                Ok(Ok(Some(report))) => {
                    let level = if report.rejected.is_empty() {
                        NoticeLevel::Info
                    } else {
                        NoticeLevel::Warning
                    };
                    self.copy_notice(
                        task_id,
                        level,
                        format!(
                            "worktree.copyFiles · 已复制 {}，缺失跳过 {:?}，拒绝 {:?}",
                            report.copied, report.skipped, report.rejected
                        ),
                    );
                }
                Ok(Err(err)) => self.copy_notice(task_id, NoticeLevel::Warning, err.message),
                Err(err) => self.copy_notice(
                    task_id,
                    NoticeLevel::Warning,
                    format!("worktree.copyFiles: {err}"),
                ),
            }
        }
        Ok(PreparedWorktree { info, cwd })
    }

    // Both session creation and handoff insert the task only after prepare_for_task returns.
    // Wait for that row before publishing through the store-first event bus.
    fn copy_notice(&self, task_id: &str, level: NoticeLevel, mut message: String) {
        let bus = self.event_bus.clone();
        let store = self.store.clone();
        let id = task_id.to_owned();
        message.truncate(message.floor_char_boundary(4096));
        tokio::spawn(async move {
            for delay in [10, 25, 50, 100, 250, 500, 1000, 2000, 4000, 8000] {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                if let Ok(Some(_)) = store.tasks().get(&id).await {
                    if let Err(error) = bus
                        .publish_immediate(id, None, TaskEvent::Notice { level, message })
                        .await
                    {
                        warn!(%error,"Failed to publish worktree copy report");
                    }
                    return;
                }
            }
        });
    }

    /// Rolls back a freshly prepared worktree if task creation fails before persisting.
    pub(crate) async fn rollback_prepared(&self, workspace: &Workspace, info: &WorktreeInfo) {
        let Ok(backend) = WorkspaceBackend::for_workspace(&self.store, workspace).await else {
            return;
        };
        let Ok(git) = backend.git(self.git.as_ref()) else {
            return;
        };
        let workspace_path = Path::new(&workspace.path);
        if let Err(err) = git
            .worktree_remove(workspace_path, Path::new(&info.path), true)
            .await
        {
            warn!(path = %info.path, error = %err, "Failed to roll back prepared worktree directory");
        }
        if let Err(err) = git.delete_branch(workspace_path, &info.branch, true).await {
            warn!(branch = %info.branch, error = %err, "Failed to roll back prepared worktree branch");
        }
    }

    /// Commits all pending changes inside a task's isolated worktree.
    pub async fn commit(&self, task_id: &str, message: &str) -> Result<()> {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err(BraidError::new(BraidError::CONFLICT, "提交信息不能为空。"));
        }

        let task = self.get_task(task_id).await?;
        ensure_task_idle_for_worktree(&task, "提交")?;
        let wt = require_worktree(&task)?;
        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;

        let sha = git
            .commit_all(Path::new(&wt.path), trimmed)
            .await
            .map_err(map_git_error)?;
        let short_sha: String = sha.chars().take(8).collect();
        let notice = format!(
            "已在 worktree 分支 {} 提交改动（{short_sha}）：{trimmed}",
            wt.branch
        );

        let _ = self
            .event_bus
            .publish_immediate(
                task.id.clone(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: notice.clone(),
                },
            )
            .await;
        self.event_bus.broadcast_notification(Notification {
            kind: "info".into(),
            task_id: task.id,
            message: notice,
        });
        Ok(())
    }

    /// Merges a task's worktree branch back into the source workspace using `strategy`
    /// (`NoFf` by default). Uncommitted edits in the worktree are committed first so
    /// agent changes are never silently skipped. Conflicts stop cleanly without mutating
    /// the source workspace.
    pub async fn merge(&self, task_id: &str, strategy: Option<MergeStrategy>) -> Result<()> {
        let task = self.get_task(task_id).await?;
        ensure_task_idle_for_worktree(&task, "合并")?;
        let wt = require_worktree(&task)?;
        let workspace = self.get_workspace(&task.workspace_id).await?;
        let backend = WorkspaceBackend::for_workspace(&self.store, &workspace).await?;
        let git = backend.git(self.git.as_ref())?;
        let strategy = strategy.unwrap_or(MergeStrategy::NoFf);

        let wt_path = Path::new(&wt.path);
        if !git.is_remote() && !tokio::fs::try_exists(wt_path).await.unwrap_or(false) {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("worktree 目录 '{}' 不存在，无法合并。", wt.path),
            ));
        }

        // Capture any uncommitted agent changes on the worktree branch before merging.
        if git
            .has_uncommitted_changes(wt_path)
            .await
            .map_err(map_git_error)?
        {
            let auto_msg = format!("braid: {}", task.title);
            git.commit_all(wt_path, &auto_msg)
                .await
                .map_err(map_git_error)?;
        }

        let ws_path = Path::new(&workspace.path);
        let outcome = match git.merge_into(ws_path, &wt.branch, strategy).await {
            Ok(outcome) => outcome,
            Err(GitError::MergeConflict {
                branch,
                target,
                files,
            }) => {
                let message = format_merge_conflict_message(&branch, &target, &files);
                let _ = self
                    .event_bus
                    .publish_immediate(
                        task.id.clone(),
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Warning,
                            message: message.clone(),
                        },
                    )
                    .await;
                return Err(BraidError::new(BraidError::CONFLICT, message));
            }
            Err(err) => return Err(map_git_error(err)),
        };

        let target_name = outcome
            .target_branch
            .as_deref()
            .unwrap_or(wt.base_branch.as_str());
        let short_sha: String = outcome.commit.chars().take(8).collect();
        let strategy_label = match outcome.strategy {
            MergeStrategy::NoFf => "no-ff",
            MergeStrategy::Squash => "squash",
        };
        let notice = if outcome.already_up_to_date {
            format!(
                "分支 {} 的改动已包含在 {} 中，无需重复合并。",
                wt.branch, target_name
            )
        } else {
            format!(
                "已将 {} 合并到 {}（{strategy_label}，提交 {short_sha}）。",
                wt.branch, target_name
            )
        };

        let _ = self
            .event_bus
            .publish_immediate(
                task.id.clone(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: notice.clone(),
                },
            )
            .await;
        self.event_bus.broadcast_notification(Notification {
            kind: "info".into(),
            task_id: task.id,
            message: notice,
        });
        Ok(())
    }

    /// Removes a task's worktree directory, optionally deletes its branch (defaults to `true`),
    /// shuts down any live session bound to the removed directory, and resets the task's `cwd`
    /// back to the workspace root.
    pub async fn discard(&self, task_id: &str, delete_branch: Option<bool>) -> Result<()> {
        let task = self.get_task(task_id).await?;
        ensure_task_idle_for_worktree(&task, "丢弃")?;
        let wt = require_worktree(&task)?;
        let workspace = self.get_workspace(&task.workspace_id).await?;
        let git = WorkspaceBackend::for_workspace(&self.store, &workspace)
            .await?
            .git(self.git.as_ref())?;
        let should_delete_branch = delete_branch.unwrap_or(true);

        // Shut down live session first so child processes release handles inside the worktree on Windows.
        let old_session = self.sessions.write().remove(task_id);
        if let Some(session) = old_session
            && let Err(err) = session.shutdown().await
        {
            warn!(task_id = %task_id, error = %err, "Failed to shut down provider session during worktree discard");
        }
        self.approvals.clear_task_pending(task_id);

        let ws_path = Path::new(&workspace.path);
        git.worktree_remove(ws_path, Path::new(&wt.path), true)
            .await
            .map_err(map_git_error)?;

        let branch_deleted = if should_delete_branch {
            git.delete_branch(ws_path, &wt.branch, true)
                .await
                .map_err(map_git_error)?
        } else {
            false
        };

        let updated = self
            .store
            .tasks()
            .clear_worktree(task_id, &workspace.path)
            .await
            .map_err(map_store_error)?;

        let notice = if branch_deleted {
            format!("已丢弃 worktree 并删除分支 {}。", wt.branch)
        } else if should_delete_branch {
            format!("已丢弃 worktree（分支 {} 已不存在）。", wt.branch)
        } else {
            format!("已丢弃 worktree 目录，分支 {} 已保留。", wt.branch)
        };

        let _ = self
            .event_bus
            .publish_immediate(
                task.id.clone(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: notice.clone(),
                },
            )
            .await;

        // Re-read so `last_event_seq` reflects the Notice event before broadcasting TaskUpdated.
        let latest = self.get_task(task_id).await.unwrap_or(updated);
        self.event_bus.broadcast_task_updated(latest);
        self.event_bus.broadcast_notification(Notification {
            kind: "info".into(),
            task_id: task.id,
            message: notice,
        });
        Ok(())
    }

    /// Best-effort cleanup called when a task with an attached worktree is deleted.
    pub(crate) async fn cleanup_deleted_task(&self, task: &Task) {
        let Some(wt) = &task.worktree else {
            return;
        };
        let Ok(Some(workspace)) = self.store.workspaces().get(&task.workspace_id).await else {
            return;
        };

        let Ok(backend) = WorkspaceBackend::for_workspace(&self.store, &workspace).await else {
            return;
        };
        let Ok(git) = backend.git(self.git.as_ref()) else {
            return;
        };

        let ws_path = Path::new(&workspace.path);
        if let Err(err) = git
            .worktree_remove(ws_path, Path::new(&wt.path), true)
            .await
        {
            warn!(task_id = %task.id, path = %wt.path, error = %err, "Failed to remove worktree during task delete");
        }
        if let Err(err) = git.delete_branch(ws_path, &wt.branch, true).await {
            warn!(task_id = %task.id, branch = %wt.branch, error = %err, "Failed to delete worktree branch during task delete");
        }
    }

    /// Safely removes orphaned worktree directories under [`Self::worktree_root`] that are not
    /// referenced by any task (active or archived) in SQLite, and runs `git worktree prune` on
    /// registered local Git workspaces.
    ///
    /// Never removes any path outside [`Self::worktree_root`] or any worktree referenced by a task.
    pub async fn prune_orphans(&self) -> Result<WorktreePruneResult> {
        let tasks = self
            .store
            .tasks()
            .list(None)
            .await
            .map_err(map_store_error)?;

        let mut protected_keys = HashSet::new();
        let mut protected_dirs = Vec::new();
        let root = self.resolve_worktree_root().await;
        let canonical_root = canonicalize_best_effort(&root).await;
        for task in &tasks {
            if let Some(wt) = &task.worktree {
                let trimmed = wt.path.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let raw_norm = normalize_lexical(Path::new(trimmed));
                protected_keys.insert(path_key(&raw_norm));
                let canon = canonicalize_best_effort(Path::new(trimmed)).await;
                protected_keys.insert(path_key(&canon));
                protected_dirs.push(canon);
            } else if crate::ssh::provider_host(&task.provider).is_none() {
                // A transcript fork may still use the source worktree as its cwd.
                let cwd = canonicalize_best_effort(Path::new(&task.cwd)).await;
                if is_strictly_under(&cwd, &canonical_root) {
                    protected_dirs.push(cwd);
                }
            }
        }

        let workspaces = self
            .store
            .workspaces()
            .list()
            .await
            .map_err(map_store_error)?;

        let mut removed_worktrees: u32 = 0;
        let mut pruned_repos: u32 = 0;
        let mut errors: Vec<String> = Vec::new();
        let mut seen_repos: HashSet<String> = HashSet::new();
        let mut failed_remove_keys: HashSet<String> = HashSet::new();
        let mut reported_missing_git = false;

        for workspace in &workspaces {
            if workspace.ssh_host_id.is_some() || !workspace.is_git {
                continue;
            }
            let ws_path = Path::new(&workspace.path);
            if !tokio::fs::try_exists(ws_path).await.unwrap_or(false) {
                continue;
            }
            let Some(git) = self.git.as_ref() else {
                if !reported_missing_git {
                    errors.push("未检测到 Git 可执行文件，已跳过本地 Git 仓库整理".into());
                    reported_missing_git = true;
                }
                continue;
            };

            let repo_root = match git.repo_root(ws_path).await {
                Ok(root_path) => root_path,
                Err(err) => {
                    errors.push(format!(
                        "无法解析工作区 '{}' 的 Git 仓库根目录：{err}",
                        workspace.name
                    ));
                    continue;
                }
            };
            let canonical_repo = canonicalize_best_effort(&repo_root).await;
            if !seen_repos.insert(path_key(&canonical_repo)) {
                continue;
            }

            match git.worktree_list(&repo_root).await {
                Ok(entries) => {
                    for entry in entries {
                        let entry_canon = canonicalize_best_effort(&entry.path).await;
                        if entry.is_bare || paths_equal(&entry_canon, &canonical_repo) {
                            continue;
                        }
                        if !is_strictly_under(&entry_canon, &canonical_root) {
                            continue;
                        }
                        if is_path_protected(&entry_canon, &protected_keys, &protected_dirs) {
                            continue;
                        }
                        if entry.is_prunable
                            || !tokio::fs::try_exists(&entry.path).await.unwrap_or(false)
                        {
                            continue;
                        }
                        match git.worktree_remove(&repo_root, &entry.path, true).await {
                            Ok(()) => {
                                removed_worktrees = removed_worktrees.saturating_add(1);
                            }
                            Err(err) => {
                                failed_remove_keys.insert(path_key(&entry_canon));
                                errors.push(format!(
                                    "清理孤立 worktree '{}' 失败：{err}",
                                    entry.path.display()
                                ));
                            }
                        }
                    }
                }
                Err(err) => {
                    errors.push(format!(
                        "列举工作区 '{}' 的 worktree 失败：{err}",
                        workspace.name
                    ));
                    continue;
                }
            }

            match git.worktree_prune(&repo_root).await {
                Ok(()) => {
                    pruned_repos = pruned_repos.saturating_add(1);
                }
                Err(err) => {
                    errors.push(format!(
                        "整理工作区 '{}' 的 Git worktree 元数据失败：{err}",
                        workspace.name
                    ));
                }
            }
        }

        if tokio::fs::try_exists(&canonical_root)
            .await
            .unwrap_or(false)
        {
            match tokio::fs::read_dir(&canonical_root).await {
                Ok(mut bucket_entries) => {
                    while let Ok(Some(bucket_entry)) = bucket_entries.next_entry().await {
                        let Ok(bucket_type) = bucket_entry.file_type().await else {
                            continue;
                        };
                        if !bucket_type.is_dir() {
                            continue;
                        }
                        let bucket_path = bucket_entry.path();
                        let bucket_canon = canonicalize_best_effort(&bucket_path).await;
                        if !is_strictly_under(&bucket_canon, &canonical_root) {
                            continue;
                        }

                        match tokio::fs::read_dir(&bucket_path).await {
                            Ok(mut task_entries) => {
                                while let Ok(Some(task_entry)) = task_entries.next_entry().await {
                                    let Ok(task_type) = task_entry.file_type().await else {
                                        continue;
                                    };
                                    if !task_type.is_dir() {
                                        continue;
                                    }
                                    let task_path = task_entry.path();
                                    let task_canon = canonicalize_best_effort(&task_path).await;
                                    if !is_strictly_under(&task_canon, &canonical_root) {
                                        continue;
                                    }
                                    if is_path_protected(
                                        &task_canon,
                                        &protected_keys,
                                        &protected_dirs,
                                    ) {
                                        continue;
                                    }
                                    if failed_remove_keys.contains(&path_key(&task_canon)) {
                                        continue;
                                    }

                                    match tokio::fs::remove_dir_all(&task_path).await {
                                        Ok(()) => {
                                            removed_worktrees = removed_worktrees.saturating_add(1);
                                        }
                                        Err(err) => {
                                            errors.push(format!(
                                                "删除遗留 worktree 目录 '{}' 失败：{err}",
                                                task_path.display()
                                            ));
                                        }
                                    }
                                }
                            }
                            Err(err) => {
                                errors.push(format!(
                                    "扫描 worktree 目录 '{}' 失败：{err}",
                                    bucket_path.display()
                                ));
                                continue;
                            }
                        }

                        // Remove empty `<repo_slug>` container directory when all its children are gone.
                        let _ = tokio::fs::remove_dir(&bucket_path).await;
                    }
                }
                Err(err) => {
                    errors.push(format!(
                        "扫描 worktree 根目录 '{}' 失败：{err}",
                        canonical_root.display()
                    ));
                }
            }
        }

        Ok(WorktreePruneResult {
            removed_worktrees,
            pruned_repos,
            errors,
        })
    }

    async fn get_task(&self, task_id: &str) -> Result<Task> {
        self.store
            .tasks()
            .get(task_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("Task '{task_id}' not found"))
            })
    }

    async fn get_workspace(&self, workspace_id: &str) -> Result<Workspace> {
        self.store
            .workspaces()
            .get(workspace_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Workspace '{workspace_id}' not found"),
                )
            })
    }
}

fn ensure_task_idle_for_worktree(task: &Task, action: &str) -> Result<()> {
    if matches!(
        task.status,
        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
    ) {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("任务正在运行中，请先停止或等待本轮结束后再{action}。"),
        ));
    }
    Ok(())
}

fn require_worktree(task: &Task) -> Result<&WorktreeInfo> {
    task.worktree.as_ref().ok_or_else(|| {
        BraidError::new(
            BraidError::CONFLICT,
            format!("Task '{}' does not use a worktree", task.id),
        )
    })
}

/// Validates that a non-empty user-supplied worktree root is an absolute path without `..`.
pub fn validate_worktree_root(raw: &str) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Worktree 根目录必须为合法的绝对路径，且不能包含 ..",
        ));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute()
        || path
            .components()
            .any(|comp| matches!(comp, Component::ParentDir))
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Worktree 根目录必须为合法的绝对路径，且不能包含 ..",
        ));
    }
    Ok(path.to_path_buf())
}

fn resolve_worktree_root_precedence(
    constructor_override: Option<&Path>,
    env_override: Option<std::ffi::OsString>,
    persisted_setting: Option<&str>,
    store: &Store,
) -> PathBuf {
    if let Some(root) = constructor_override {
        return root.to_path_buf();
    }
    if let Some(dir) = env_override.filter(|val| !val.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Some(raw) = persisted_setting
        && let Ok(valid) = validate_worktree_root(raw)
    {
        return valid;
    }
    resolve_worktree_root_with(
        None,
        env::var_os("LOCALAPPDATA"),
        env::var_os("XDG_DATA_HOME"),
        env::var_os("HOME"),
        store.paths().data_dir(),
    )
}

/// Resolves the platform worktree root directory (`%LOCALAPPDATA%\Braid\worktrees` on Windows),
/// honoring `BRAID_WORKTREE_DIR` when explicitly configured.
pub fn default_worktree_root(store: &Store) -> PathBuf {
    resolve_worktree_root_with(
        env::var_os("BRAID_WORKTREE_DIR"),
        env::var_os("LOCALAPPDATA"),
        env::var_os("XDG_DATA_HOME"),
        env::var_os("HOME"),
        store.paths().data_dir(),
    )
}

fn resolve_worktree_root_with(
    override_dir: Option<std::ffi::OsString>,
    local_app_data: Option<std::ffi::OsString>,
    xdg_data_home: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
    fallback_data_dir: &Path,
) -> PathBuf {
    if let Some(dir) = override_dir.filter(|val| !val.is_empty()) {
        return PathBuf::from(dir);
    }

    #[cfg(windows)]
    {
        let _ = (&xdg_data_home, &home);
        if let Some(local) = local_app_data.filter(|val| !val.is_empty()) {
            return PathBuf::from(local).join("Braid").join("worktrees");
        }
    }

    #[cfg(target_os = "macos")]
    {
        let _ = (&local_app_data, &xdg_data_home);
        if let Some(home_dir) = home.filter(|val| !val.is_empty()) {
            return PathBuf::from(home_dir)
                .join("Library")
                .join("Application Support")
                .join("Braid")
                .join("worktrees");
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = &local_app_data;
        if let Some(xdg) = xdg_data_home.filter(|val| !val.is_empty()) {
            return PathBuf::from(xdg).join("Braid").join("worktrees");
        }
        if let Some(home_dir) = home.filter(|val| !val.is_empty()) {
            return PathBuf::from(home_dir)
                .join(".local")
                .join("share")
                .join("Braid")
                .join("worktrees");
        }
    }

    fallback_data_dir.join("worktrees")
}

/// Computes `<repo名>-<hash8>` bucket directory name for a repository root.
pub fn repo_bucket_name(repo_root: &Path) -> String {
    let raw_name = repo_root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let prefix = repo_bucket_prefix(&raw_name);

    let normalized = repo_root.to_string_lossy();
    let hash_input = if cfg!(windows) {
        normalized.to_ascii_lowercase()
    } else {
        normalized.into_owned()
    };
    let hash8 = fnv1a_hash8(hash_input.as_bytes());
    format!("{prefix}-{hash8}")
}

fn repo_bucket_prefix(name: &str) -> String {
    let safe = sanitize_path_segment(name, 40);
    if safe.is_empty() { "repo".into() } else { safe }
}

/// Computes a Windows-safe, Git-branch-safe `<task-slug>` from an optional title hint and task ID.
pub fn build_task_slug(title_hint: Option<&str>, task_id: &str) -> String {
    let suffix: String = task_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    let suffix = if suffix.is_empty() {
        "task".to_owned()
    } else {
        suffix
    };

    let prefix = title_hint
        .map(|hint| sanitize_slug_prefix(hint, 28))
        .unwrap_or_default();

    if prefix.is_empty() {
        format!("task-{suffix}")
    } else {
        format!("{prefix}-{suffix}")
    }
}

fn sanitize_path_segment(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    let mut count = 0usize;

    for ch in input.chars() {
        if count >= max_chars {
            break;
        }
        let forbidden = ch.is_control()
            || matches!(
                ch,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '~' | '^'
            );
        if forbidden || ch.is_whitespace() {
            if !out.is_empty() && !prev_dash {
                out.push('-');
                prev_dash = true;
                count += 1;
            }
        } else {
            out.push(ch);
            prev_dash = ch == '-';
            count += 1;
        }
    }

    out.trim_matches(|ch: char| ch == '-' || ch == '.' || ch.is_whitespace())
        .to_owned()
}

fn sanitize_slug_prefix(input: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    let mut count = 0usize;

    for ch in input.chars() {
        if count >= max_chars {
            break;
        }
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
            count += 1;
        } else if !ch.is_ascii() && ch.is_alphanumeric() {
            out.push(ch);
            prev_dash = false;
            count += 1;
        } else if (ch.is_whitespace() || matches!(ch, '-' | '_' | '/' | '\\' | '.'))
            && !out.is_empty()
            && !prev_dash
        {
            out.push('-');
            prev_dash = true;
            count += 1;
        }
    }

    out.trim_matches('-').to_owned()
}

fn fnv1a_hash8(bytes: &[u8]) -> String {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = OFFSET_BASIS;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    let folded = (hash ^ (hash >> 32)) as u32;
    format!("{folded:08x}")
}

async fn canonical_clean(path: &Path) -> PathBuf {
    match tokio::fs::canonicalize(path).await {
        Ok(canon) => strip_windows_verbatim(canon),
        Err(_) => path.to_path_buf(),
    }
}

async fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = tokio::fs::canonicalize(path).await {
        return normalize_lexical(&strip_windows_verbatim(canon));
    }
    let mut existing = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.as_os_str().is_empty() {
        if let Ok(canon) = tokio::fs::canonicalize(&existing).await {
            let mut combined = strip_windows_verbatim(canon);
            for part in tail.into_iter().rev() {
                combined.push(part);
            }
            return normalize_lexical(&combined);
        }
        let Some(name) = existing.file_name().map(std::ffi::OsStr::to_os_string) else {
            break;
        };
        tail.push(name);
        if !existing.pop() {
            break;
        }
    }
    normalize_lexical(path)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn components_equal(left: Component<'_>, right: Component<'_>) -> bool {
    #[cfg(windows)]
    {
        left.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn paths_equal(left: &Path, right: &Path) -> bool {
    let l: Vec<_> = left.components().collect();
    let r: Vec<_> = right.components().collect();
    l.len() == r.len() && l.into_iter().zip(r).all(|(a, b)| components_equal(a, b))
}

fn is_strictly_under(child: &Path, root: &Path) -> bool {
    let child_comps: Vec<_> = child.components().collect();
    let root_comps: Vec<_> = root.components().collect();
    if root_comps.is_empty() || child_comps.len() <= root_comps.len() {
        return false;
    }
    if !child_comps
        .iter()
        .zip(root_comps.iter())
        .all(|(a, b)| components_equal(*a, *b))
    {
        return false;
    }
    child_comps[root_comps.len()..]
        .iter()
        .all(|comp| matches!(comp, Component::Normal(_)))
}

fn path_key(path: &Path) -> String {
    let normalized = normalize_lexical(path);
    let raw = normalized.to_string_lossy();
    #[cfg(windows)]
    {
        raw.replace('\\', "/").trim_end_matches('/').to_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw.trim_end_matches('/').to_owned()
    }
}

fn is_path_protected(
    candidate: &Path,
    protected_keys: &HashSet<String>,
    protected_dirs: &[PathBuf],
) -> bool {
    if protected_keys.contains(&path_key(candidate)) {
        return true;
    }
    protected_dirs.iter().any(|protected| {
        paths_equal(protected, candidate) || is_strictly_under(protected, candidate)
    })
}

fn relative_subdir(ws: &Path, repo_root: &Path) -> Option<PathBuf> {
    let ws_comps: Vec<_> = ws.components().collect();
    let root_comps: Vec<_> = repo_root.components().collect();
    if ws_comps.len() <= root_comps.len() {
        return None;
    }
    for (left, right) in ws_comps.iter().zip(root_comps.iter()) {
        #[cfg(windows)]
        let same = left
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy());
        #[cfg(not(windows))]
        let same = left == right;
        if !same {
            return None;
        }
    }
    let mut rel = PathBuf::new();
    for comp in &ws_comps[root_comps.len()..] {
        rel.push(comp.as_os_str());
    }
    (!rel.as_os_str().is_empty()).then_some(rel)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_local_app_data_worktree_root_and_override() {
        let fallback = Path::new("/fallback");
        let overridden = resolve_worktree_root_with(
            Some("D:\\custom\\wt".into()),
            Some("C:\\Users\\demo\\AppData\\Local".into()),
            None,
            None,
            fallback,
        );
        assert_eq!(overridden, PathBuf::from("D:\\custom\\wt"));

        #[cfg(windows)]
        {
            let default_win = resolve_worktree_root_with(
                None,
                Some("C:\\Users\\demo\\AppData\\Local".into()),
                None,
                None,
                fallback,
            );
            assert_eq!(
                default_win,
                PathBuf::from("C:\\Users\\demo\\AppData\\Local")
                    .join("Braid")
                    .join("worktrees")
            );
        }
    }

    #[tokio::test]
    async fn worktree_root_precedence_prefers_override_then_env_then_settings_then_default() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(dir.path()).await.expect("open store");
        let ctor_dir = dir.path().join("ctor-wt");
        let env_dir = dir.path().join("env-wt");
        let settings_dir = dir.path().join("settings-wt");
        let settings_str = settings_dir.to_string_lossy().into_owned();

        // 1. Constructor override beats env and settings.
        assert_eq!(
            resolve_worktree_root_precedence(
                Some(&ctor_dir),
                Some(env_dir.as_os_str().to_os_string()),
                Some(&settings_str),
                &store,
            ),
            ctor_dir
        );

        // 2. Environment variable beats persisted settings.
        assert_eq!(
            resolve_worktree_root_precedence(
                None,
                Some(env_dir.as_os_str().to_os_string()),
                Some(&settings_str),
                &store,
            ),
            env_dir
        );

        // 3. Persisted valid setting beats platform default.
        assert_eq!(
            resolve_worktree_root_precedence(None, None, Some(&settings_str), &store),
            settings_dir
        );

        // 4. Invalid persisted setting falls back to default.
        assert_eq!(
            resolve_worktree_root_precedence(None, None, Some("relative/path"), &store),
            resolve_worktree_root_with(
                None,
                env::var_os("LOCALAPPDATA"),
                env::var_os("XDG_DATA_HOME"),
                env::var_os("HOME"),
                store.paths().data_dir(),
            )
        );
    }

    #[test]
    fn builds_repo_bucket_and_task_slug_with_chinese_and_spaces() {
        #[cfg(windows)]
        let repo_path = Path::new(r"D:\proj\中文 项目 repo");
        #[cfg(not(windows))]
        let repo_path = Path::new("/proj/中文 项目 repo");
        let bucket = repo_bucket_name(repo_path);
        assert!(bucket.starts_with("中文-项目-repo-"));
        assert_eq!(bucket.rsplit('-').next().unwrap().len(), 8);

        let slug_en = build_task_slug(Some("Refactor Login / OTP Flow!"), "01JABCDEFGH123456");
        assert_eq!(slug_en, "refactor-login-otp-flow-123456");

        let slug_zh = build_task_slug(Some("修复 登录 流程"), "01JABCDEFGH654321");
        assert_eq!(slug_zh, "修复-登录-流程-654321");

        let slug_empty = build_task_slug(Some("   !!!   "), "01JABCDEFGH999999");
        assert_eq!(slug_empty, "task-999999");
    }

    fn init_temp_git_repo(dir: &Path) {
        std::fs::create_dir_all(dir).expect("create repo dir");
        let run = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .current_dir(dir)
                .args(args)
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run(&["init"]);
        run(&["config", "user.name", "Braid Prune Test"]);
        run(&["config", "user.email", "prune@braid.local"]);
        run(&["config", "core.autocrlf", "false"]);
        run(&["config", "commit.gpgsign", "false"]);
        std::fs::write(dir.join("README.md"), "# Prune Test\n").expect("write README");
        run(&["add", "-A"]);
        run(&["commit", "-m", "initial commit"]);
    }

    fn make_task_record(
        id: &str,
        workspace_id: &str,
        cwd: &str,
        worktree: Option<WorktreeInfo>,
        archived: bool,
    ) -> Task {
        Task {
            id: id.into(),
            workspace_id: workspace_id.into(),
            title: format!("Task {id}"),
            provider: "mock".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: braid_protocol::ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: cwd.into(),
            worktree,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
            last_event_seq: 0,
            parent: None,
        }
    }

    #[tokio::test]
    async fn project_config_copies_before_task_insert_and_publishes_notice() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("中文 仓库");
        init_temp_git_repo(&repo);
        std::fs::write(repo.join(".env"), "local").unwrap();
        std::fs::write(repo.join("braid.json"),r#"{"worktree":{"copyFiles":[".env","missing"]},"scripts":{"setup":"mkdir unexpected"}}"#).unwrap();
        let store = Store::open_in(temp.path().join("store")).await.unwrap();
        let core = crate::BraidCore::with_worktree_root(
            store.clone(),
            Some(Git::detect().await.unwrap()),
            temp.path().join("工作 树"),
        );
        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let id = "TASKCOPY0001";
        let wt = core
            .worktrees()
            .prepare_for_task(&ws, id, None, None)
            .await
            .unwrap();
        let cwd = Path::new(&wt.cwd);
        assert_eq!(std::fs::read(cwd.join(".env")).unwrap(), b"local");
        store
            .tasks()
            .insert(&make_task_record(id, &ws.id, &wt.cwd, Some(wt.info), false))
            .await
            .unwrap();
        let config = core.workspace_project_config(id).await.unwrap().unwrap();
        assert_eq!(config.setup_command.as_deref(), Some("mkdir unexpected"));
        assert!(!cwd.join("unexpected").exists() && !repo.join("unexpected").exists());
        tokio::time::timeout(std::time::Duration::from_secs(5),async {
            loop {
                if store.events().after(id,0,10).await.unwrap().iter().any(|e|matches!(&e.event,TaskEvent::Notice{message,..} if message.contains("已复制 1") && message.contains("missing"))) {break;}
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }).await.unwrap();
    }

    #[tokio::test]
    async fn prune_orphans_respects_safety_boundaries_and_prunes_stale_git_metadata() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store_dir = temp.path().join("store");
        let worktree_root = temp.path().join("managed worktrees");
        let repo_dir = temp.path().join("中文 仓库");
        let external_manual_wt = temp.path().join("manual-outside-worktree");

        init_temp_git_repo(&repo_dir);

        let git = Git::detect().await.expect("detect git");
        let store = Store::open_in(&store_dir).await.expect("open store");
        let core = crate::BraidCore::with_worktree_root(
            store.clone(),
            Some(git.clone()),
            worktree_root.clone(),
        );

        let workspace = core
            .workspace_add(repo_dir.to_str().expect("utf8 repo path"))
            .await
            .expect("register git workspace");

        // 1. Active task worktree (must be protected).
        let active_wt = core
            .worktrees()
            .prepare_for_task(&workspace, "TASKACTIVE01", Some("active"), None)
            .await
            .expect("prepare active wt");
        store
            .tasks()
            .insert(&make_task_record(
                "TASKACTIVE01",
                &workspace.id,
                &active_wt.cwd,
                Some(active_wt.info.clone()),
                false,
            ))
            .await
            .expect("insert active task");

        // 2. Archived task worktree (must ALSO be protected).
        let archived_wt = core
            .worktrees()
            .prepare_for_task(&workspace, "TASKARCHIV02", Some("archived"), None)
            .await
            .expect("prepare archived wt");
        store
            .tasks()
            .insert(&make_task_record(
                "TASKARCHIV02",
                &workspace.id,
                &archived_wt.cwd,
                Some(archived_wt.info.clone()),
                true,
            ))
            .await
            .expect("insert archived task");

        // 3. Orphaned worktree inside worktree_root from a deleted task (must be removed).
        let orphan_wt = core
            .worktrees()
            .prepare_for_task(&workspace, "TASKORPHAN03", Some("orphan"), None)
            .await
            .expect("prepare orphan wt");
        assert!(Path::new(&orphan_wt.info.path).exists());

        // 4. Stale Git worktree whose directory was manually deleted (metadata must be pruned).
        let stale_wt = core
            .worktrees()
            .prepare_for_task(&workspace, "TASKSTALE004", Some("stale"), None)
            .await
            .expect("prepare stale wt");
        std::fs::remove_dir_all(&stale_wt.info.path).expect("manually delete stale wt dir");
        let before_list = git
            .worktree_list(&repo_dir)
            .await
            .expect("worktree list before");
        let stale_canon = canonicalize_best_effort(Path::new(&stale_wt.info.path)).await;
        assert!(
            before_list.iter().any(|entry| {
                let p = normalize_lexical(&entry.path);
                entry.is_prunable && path_key(&p) == path_key(&stale_canon)
            }),
            "expected stale worktree entry to appear as prunable before prune"
        );

        // 5. Stray unreferenced directory under worktree_root from an already-removed workspace.
        let stray_bucket = worktree_root.join("removed-repo-deadbeef");
        let stray_task_dir = stray_bucket.join("stray-task-999999");
        std::fs::create_dir_all(&stray_task_dir).expect("create stray dir");
        std::fs::write(stray_task_dir.join("notes.txt"), "leftover").expect("write stray file");

        // 6. User manual worktree OUTSIDE worktree_root (must NEVER be touched).
        let manual_wt = git
            .worktree_add(&repo_dir, &external_manual_wt, "user/manual-wt", "HEAD")
            .await
            .expect("add manual outside worktree");
        assert!(Path::new(&manual_wt.path).exists());

        let result = core.worktree_prune().await.expect("run worktree_prune");
        assert!(
            result.errors.is_empty(),
            "unexpected prune errors: {:?}",
            result.errors
        );
        assert_eq!(result.removed_worktrees, 2);
        assert_eq!(result.pruned_repos, 1);

        // Protected active & archived task worktrees remain intact.
        assert!(Path::new(&active_wt.info.path).exists());
        assert!(Path::new(&archived_wt.info.path).exists());
        // Manual external worktree remains completely untouched.
        assert!(Path::new(&manual_wt.path).exists());
        // Orphaned worktree & stray directory (plus its empty bucket) are removed.
        assert!(!Path::new(&orphan_wt.info.path).exists());
        assert!(!stray_task_dir.exists());
        assert!(!stray_bucket.exists());

        // Git worktree list retains main + active + archived + external manual, and dropped orphan & stale.
        let after_list = git
            .worktree_list(&repo_dir)
            .await
            .expect("worktree list after");
        let after_keys: HashSet<String> = {
            let mut set = HashSet::new();
            for entry in &after_list {
                set.insert(path_key(&canonicalize_best_effort(&entry.path).await));
            }
            set
        };
        assert_eq!(after_list.len(), 4);
        assert!(after_keys.contains(&path_key(
            &canonicalize_best_effort(Path::new(&active_wt.info.path)).await
        )));
        assert!(after_keys.contains(&path_key(
            &canonicalize_best_effort(Path::new(&archived_wt.info.path)).await
        )));
        assert!(after_keys.contains(&path_key(
            &canonicalize_best_effort(Path::new(&manual_wt.path)).await
        )));
        assert!(!after_keys.contains(&path_key(
            &canonicalize_best_effort(Path::new(&orphan_wt.info.path)).await
        )));
        assert!(!after_keys.contains(&path_key(&stale_canon)));

        // Second run is a safe no-op with 0 removed worktrees and 1 pruned repo.
        let second = core
            .worktree_prune()
            .await
            .expect("run second worktree_prune");
        assert!(second.errors.is_empty());
        assert_eq!(second.removed_worktrees, 0);
        assert_eq!(second.pruned_repos, 1);

        core.shutdown().await;
    }
}
