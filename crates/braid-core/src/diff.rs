//! Task/turn Git diffs, safe file preview, and single-file revert.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use braid_git::{DiffTarget, Git};
use braid_protocol::{
    DiffStats, FileChangeKind, FileDiff, FileDiffSummary, FileReadResult, GitStatus, NoticeLevel,
    Task, TaskEvent, TaskStatus,
};
use braid_store::{Store, TaskRuntimePatch, Turn};
use tokio::io::AsyncReadExt;
use tracing::warn;

use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::support::{map_git_error, map_store_error, repo_relative_path, resolve_task_path};
use crate::workspace_backend::{WorkspaceBackend, remote_file_relative, remote_repo_relative};

/// Maximum file size (2 MiB) for inline text previews in `file_read`.
const MAX_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;
/// Number of leading bytes inspected to classify large files as binary or text.
const BINARY_SNIFF_BYTES: usize = 8 * 1024;

/// Restores files affected since the target baseline, preserving unrelated new files.
pub(crate) async fn restore_turn_files(git: &Git, cwd: &Path, turns: &[Turn]) -> Result<()> {
    let Some(baseline) = turns.first().and_then(|turn| turn.baseline_tree.as_ref()) else {
        return Ok(());
    };
    let current = git.snapshot(cwd).await.map_err(map_git_error)?;
    let mut recorded_paths = BTreeSet::new();
    for turn in turns {
        if let (Some(before), Some(after)) = (&turn.baseline_tree, &turn.end_tree) {
            for file in git
                .diff_summary(cwd, before, DiffTarget::Tree(after.clone()))
                .await
                .map_err(map_git_error)?
            {
                recorded_paths.insert(file.path);
                if let FileChangeKind::Renamed { from } = file.change {
                    recorded_paths.insert(from);
                }
            }
        }
    }
    let changes = git
        .diff_summary(cwd, baseline, DiffTarget::Tree(current.clone()))
        .await
        .map_err(map_git_error)?;
    let mut paths = BTreeSet::new();
    for file in changes {
        if recorded_paths.contains(&file.path)
            || !matches!(
                file.change,
                FileChangeKind::Added | FileChangeKind::Renamed { .. }
            )
        {
            paths.insert(file.path);
        }
        if let FileChangeKind::Renamed { from } = file.change {
            paths.insert(from);
        }
    }
    git.restore_snapshot_paths(
        cwd,
        &current,
        baseline,
        &paths.into_iter().collect::<Vec<_>>(),
    )
    .await
    .map_err(map_git_error)
}

/// Provides Git status, turn/task diffs, and cwd-confined file reading/reverting.
pub struct DiffService {
    store: Store,
    git: Option<Git>,
    event_bus: Arc<EventBus>,
}

impl DiffService {
    /// Creates a new diff service.
    pub(crate) fn new(store: Store, git: Option<Git>, event_bus: Arc<EventBus>) -> Self {
        Self {
            store,
            git,
            event_bus,
        }
    }

    /// Reads Git branch and working-tree counts for a task's working directory.
    pub async fn git_status(&self, task_id: &str) -> Result<GitStatus> {
        let task = self.get_task(task_id).await?;
        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;
        git.status(Path::new(&task.cwd))
            .await
            .map_err(map_git_error)
    }

    /// Computes cumulative file changes from the task's first baseline snapshot to the working tree.
    pub async fn diff_task(&self, task_id: &str) -> Result<Vec<FileDiffSummary>> {
        let task = self.get_task(task_id).await?;
        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;

        let Some(baseline) = turns.iter().find_map(|turn| turn.baseline_tree.clone()) else {
            return Ok(Vec::new());
        };

        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;
        git.diff_summary(Path::new(&task.cwd), &baseline, DiffTarget::WorkingDir)
            .await
            .map_err(map_git_error)
    }

    /// Computes file changes for one specific turn (`baseline_tree` to `end_tree`, or `WorkingDir` if in progress).
    pub async fn diff_turn(&self, task_id: &str, turn_id: &str) -> Result<Vec<FileDiffSummary>> {
        let task = self.get_task(task_id).await?;
        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;

        let turn = turns.into_iter().find(|t| t.id == turn_id).ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Turn '{turn_id}' not found for task '{task_id}'"),
            )
        })?;

        let Some(baseline) = turn.baseline_tree else {
            return Ok(Vec::new());
        };

        let target = turn
            .end_tree
            .map(DiffTarget::Tree)
            .unwrap_or(DiffTarget::WorkingDir);

        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;
        git.diff_summary(Path::new(&task.cwd), &baseline, target)
            .await
            .map_err(map_git_error)
    }

    /// Returns the detailed diff for one file within `"task"` scope or a specific `turn_id` scope.
    pub async fn diff_file(&self, task_id: &str, path: &str, scope: &str) -> Result<FileDiff> {
        let task = self.get_task(task_id).await?;
        let cwd = Path::new(&task.cwd);
        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;
        let repo_root = git.repo_root(cwd).await.map_err(map_git_error)?;
        let repo_rel = if git.is_remote() {
            remote_repo_relative(&task.cwd, &repo_root, path)?
        } else {
            let resolved = resolve_task_path(cwd, path).await?;
            repo_relative_path(&repo_root, &resolved).await?
        };

        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;

        let (baseline, target) = if scope == "task" {
            let baseline = turns
                .iter()
                .find_map(|turn| turn.baseline_tree.clone())
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("No Git baseline snapshot recorded for task '{task_id}'"),
                    )
                })?;
            (baseline, DiffTarget::WorkingDir)
        } else {
            let turn = turns.into_iter().find(|t| t.id == scope).ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Turn '{scope}' not found for task '{task_id}'"),
                )
            })?;
            let baseline = turn.baseline_tree.ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Turn '{scope}' has no Git baseline snapshot"),
                )
            })?;
            let target = turn
                .end_tree
                .map(DiffTarget::Tree)
                .unwrap_or(DiffTarget::WorkingDir);
            (baseline, target)
        };

        git.diff_file(cwd, &baseline, target, &repo_rel)
            .await
            .map_err(map_git_error)
    }

    /// Reads a file confined within the task's working directory for preview.
    pub async fn file_read(&self, task_id: &str, path: &str) -> Result<FileReadResult> {
        let task = self.get_task(task_id).await?;
        if let WorkspaceBackend::Remote(ssh) =
            WorkspaceBackend::for_task(&self.store, &task).await?
        {
            let relative = remote_file_relative(&task.cwd, path)?;
            return ssh
                .read_file(&task.cwd, &relative)
                .await
                .map_err(crate::ssh::map_ssh_error)?
                .ok_or_else(|| {
                    BraidError::new(BraidError::NOT_FOUND, format!("远端文件不存在：{path}"))
                });
        }
        let resolved = resolve_task_path(Path::new(&task.cwd), path).await?;

        let metadata = tokio::fs::metadata(&resolved.absolute)
            .await
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::NotFound {
                    BraidError::new(BraidError::NOT_FOUND, format!("File '{path}' not found"))
                } else {
                    BraidError::new(
                        BraidError::INTERNAL,
                        format!("Failed to inspect file '{path}': {err}"),
                    )
                }
            })?;

        if metadata.is_dir() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Path '{path}' is a directory"),
            ));
        }

        let size = metadata.len();
        if size > MAX_PREVIEW_BYTES {
            let mut file = tokio::fs::File::open(&resolved.absolute)
                .await
                .map_err(|err| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        format!("Failed to open file '{path}': {err}"),
                    )
                })?;
            let mut probe = vec![0u8; BINARY_SNIFF_BYTES];
            let read_len = file.read(&mut probe).await.map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to read file '{path}': {err}"),
                )
            })?;
            let binary = probe[..read_len].contains(&0);
            return Ok(FileReadResult {
                text: None,
                binary,
                size,
            });
        }

        let bytes = tokio::fs::read(&resolved.absolute).await.map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to read file '{path}': {err}"),
            )
        })?;

        if bytes.contains(&0) {
            return Ok(FileReadResult {
                text: None,
                binary: true,
                size,
            });
        }

        match String::from_utf8(bytes) {
            Ok(text) => Ok(FileReadResult {
                text: Some(text),
                binary: false,
                size,
            }),
            Err(_) => Ok(FileReadResult {
                text: None,
                binary: true,
                size,
            }),
        }
    }

    /// Reverts a single file back to the task's initial baseline snapshot (or deletes it if newly added).
    pub async fn file_revert(&self, task_id: &str, path: &str) -> Result<()> {
        let task = self.get_task(task_id).await?;
        if matches!(
            task.status,
            TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
        ) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Cannot revert file while task '{task_id}' is active"),
            ));
        }

        let cwd = Path::new(&task.cwd);
        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;
        let repo_root = git.repo_root(cwd).await.map_err(map_git_error)?;
        let repo_rel = if git.is_remote() {
            remote_repo_relative(&task.cwd, &repo_root, path)?
        } else {
            let resolved = resolve_task_path(cwd, path).await?;
            repo_relative_path(&repo_root, &resolved).await?
        };

        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;
        let baseline = turns
            .iter()
            .find_map(|turn| turn.baseline_tree.clone())
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("No Git baseline snapshot recorded for task '{task_id}'"),
                )
            })?;

        // When reverting a renamed file, also restore its original baseline path.
        let renamed_from = git
            .diff_summary(cwd, &baseline, DiffTarget::WorkingDir)
            .await
            .ok()
            .and_then(|entries| {
                entries.into_iter().find_map(|entry| match entry.change {
                    FileChangeKind::Renamed { from } if entry.path == repo_rel => Some(from),
                    _ => None,
                })
            });

        git.restore_file(cwd, &baseline, &repo_rel)
            .await
            .map_err(map_git_error)?;

        if let Some(ref old_path) = renamed_from {
            git.restore_file(cwd, &baseline, old_path)
                .await
                .map_err(map_git_error)?;
        }

        let notice_message = match renamed_from {
            Some(old_path) => format!("已回滚文件：{repo_rel}（已恢复原路径 {old_path}）"),
            None => format!("已回滚文件：{repo_rel}"),
        };
        if let Err(err) = self
            .event_bus
            .publish_immediate(
                task_id.to_owned(),
                None,
                TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: notice_message,
                },
            )
            .await
        {
            warn!(
                task_id = %task_id,
                path = %repo_rel,
                error = %err,
                "Failed to publish file_revert notice event"
            );
        }

        // Refresh cumulative task diff stats after revert.
        if let Ok(summaries) = git
            .diff_summary(cwd, &baseline, DiffTarget::WorkingDir)
            .await
        {
            let mut additions: u32 = 0;
            let mut deletions: u32 = 0;
            for item in &summaries {
                additions = additions.saturating_add(item.additions);
                deletions = deletions.saturating_add(item.deletions);
            }
            if let Ok(updated) = self
                .store
                .tasks()
                .update_runtime(
                    task_id,
                    TaskRuntimePatch {
                        diff_stats: Some(DiffStats {
                            files: summaries.len() as u32,
                            additions,
                            deletions,
                        }),
                        ..Default::default()
                    },
                )
                .await
            {
                self.event_bus.broadcast_task_updated(updated);
            }
        }

        Ok(())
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
}
