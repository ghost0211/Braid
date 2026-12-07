//! Task Git worktree lifecycle: isolation path allocation, commit, merge, discard, and cleanup.

use std::env;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use braid_git::{Git, GitError};
use braid_protocol::{
    MergeStrategy, NoticeLevel, Notification, Task, TaskEvent, TaskStatus, Workspace, WorktreeInfo,
};
use braid_store::Store;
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

/// Coordinates Git worktree allocation, commits, safe merges, and cleanup for tasks.
pub struct WorktreeService {
    store: Store,
    git: Option<Git>,
    event_bus: Arc<EventBus>,
    approvals: Arc<ApprovalBroker>,
    sessions: SessionMap,
    worktree_root_override: Option<PathBuf>,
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
        }
    }

    /// Resolves the root directory under which Braid places isolated task worktrees.
    pub fn worktree_root(&self) -> PathBuf {
        if let Some(root) = &self.worktree_root_override {
            return root.clone();
        }
        default_worktree_root(&self.store)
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

        let slug = build_task_slug(title_hint, task_id);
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
        let worktree_path = self.worktree_root().join(bucket).join(&slug);

        let info = git
            .worktree_add(&repo_root, &worktree_path, &branch, base_ref)
            .await
            .map_err(map_git_error)?;

        let cwd = match relative_subdir {
            Some(rel) => PathBuf::from(&info.path)
                .join(rel)
                .to_string_lossy()
                .into_owned(),
            None => info.path.clone(),
        };

        Ok(PreparedWorktree { info, cwd })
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

    #[test]
    fn builds_repo_bucket_and_task_slug_with_chinese_and_spaces() {
        let bucket = repo_bucket_name(Path::new(r"D:\proj\中文 项目 repo"));
        assert!(bucket.starts_with("中文-项目-repo-"));
        assert_eq!(bucket.rsplit('-').next().unwrap().len(), 8);

        let slug_en = build_task_slug(Some("Refactor Login / OTP Flow!"), "01JABCDEFGH123456");
        assert_eq!(slug_en, "refactor-login-otp-flow-123456");

        let slug_zh = build_task_slug(Some("修复 登录 流程"), "01JABCDEFGH654321");
        assert_eq!(slug_zh, "修复-登录-流程-654321");

        let slug_empty = build_task_slug(Some("   !!!   "), "01JABCDEFGH999999");
        assert_eq!(slug_empty, "task-999999");
    }
}
