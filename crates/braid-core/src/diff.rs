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
/// Maximum image file size (10 MiB) for inline Base64 previews in `file_read`.
const MAX_IMAGE_PREVIEW_BYTES: u64 = 10 * 1024 * 1024;
/// Number of leading bytes inspected to classify large files as binary or text.
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Maps supported image file extensions to their MIME type for inline preview.
pub(crate) fn image_mime_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// Encodes raw bytes with standard RFC 4648 Base64 (`=` padded) without external dependencies.
pub(crate) fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let (chunks, remainder) = input.as_chunks::<3>();
    for chunk in chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(BASE64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(BASE64_TABLE[(n & 0x3f) as usize] as char);
    }
    match remainder {
        [a] => {
            let n = (*a as u32) << 16;
            out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [a, b] => {
            let n = ((*a as u32) << 16) | ((*b as u32) << 8);
            out.push(BASE64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(BASE64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(BASE64_TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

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
        if let Some(mime_type) = image_mime_type(&resolved.absolute) {
            if size > MAX_IMAGE_PREVIEW_BYTES {
                return Ok(FileReadResult {
                    text: None,
                    binary: true,
                    size,
                    data_base64: None,
                    mime_type: None,
                });
            }

            let bytes = tokio::fs::read(&resolved.absolute).await.map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to read file '{path}': {err}"),
                )
            })?;
            let actual_size = bytes.len() as u64;
            if actual_size > MAX_IMAGE_PREVIEW_BYTES {
                return Ok(FileReadResult {
                    text: None,
                    binary: true,
                    size: actual_size,
                    data_base64: None,
                    mime_type: None,
                });
            }

            let encoded = encode_base64(&bytes);
            if mime_type == "image/svg+xml" {
                let has_nul = bytes.contains(&0);
                let utf8_text = if has_nul {
                    None
                } else {
                    String::from_utf8(bytes).ok()
                };
                let binary = utf8_text.is_none();
                let text = utf8_text.filter(|_| actual_size <= MAX_PREVIEW_BYTES);
                return Ok(FileReadResult {
                    text,
                    binary,
                    size: actual_size,
                    data_base64: Some(encoded),
                    mime_type: Some(mime_type.to_owned()),
                });
            }

            return Ok(FileReadResult {
                text: None,
                binary: true,
                size: actual_size,
                data_base64: Some(encoded),
                mime_type: Some(mime_type.to_owned()),
            });
        }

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
                data_base64: None,
                mime_type: None,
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
                data_base64: None,
                mime_type: None,
            });
        }

        match String::from_utf8(bytes) {
            Ok(text) => Ok(FileReadResult {
                text: Some(text),
                binary: false,
                size,
                data_base64: None,
                mime_type: None,
            }),
            Err(_) => Ok(FileReadResult {
                text: None,
                binary: true,
                size,
                data_base64: None,
                mime_type: None,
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use braid_protocol::{ApprovalPolicy, DiffStats, Workspace};

    use super::*;
    use crate::BraidCore;

    async fn setup_task_workspace() -> (tempfile::TempDir, PathBuf, BraidCore, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let ws_dir = dir.path().join("测试 工作区");
        std::fs::create_dir_all(&ws_dir).expect("create workspace dir");

        let store = Store::open_in(&data_dir).await.expect("open store");
        let ws_id = "ws-diff-test".to_owned();
        let task_id = "task-diff-test".to_owned();
        let ws_path = ws_dir.to_string_lossy().into_owned();

        store
            .workspaces()
            .insert(&Workspace {
                id: ws_id.clone(),
                name: "测试 工作区".into(),
                path: ws_path.clone(),
                is_git: false,
                default_provider: None,
                ssh_host_id: None,
                pinned: false,
                archived: false,
                created_at: 1,
            })
            .await
            .expect("insert workspace");

        store
            .tasks()
            .insert(&Task {
                id: task_id.clone(),
                workspace_id: ws_id,
                title: "Image preview test".into(),
                provider: "mock".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                status: TaskStatus::Idle,
                unread: false,
                cwd: ws_path,
                worktree: None,
                provider_session_id: None,
                diff_stats: DiffStats {
                    files: 0,
                    additions: 0,
                    deletions: 0,
                },
                pinned: false,
                archived: false,
                created_at: 1,
                updated_at: 1,
                last_event_seq: 0,
                parent: None,
            })
            .await
            .expect("insert task");

        let core = BraidCore::new(store).await;
        (dir, ws_dir, core, task_id)
    }

    #[test]
    fn base64_encoder_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(
            encode_base64(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "iVBORw0KGgo="
        );
    }

    #[tokio::test]
    async fn file_read_returns_base64_and_mime_for_small_images() {
        let (_dir, ws_dir, core, task_id) = setup_task_workspace().await;
        let assets = ws_dir.join("docs").join("示例 图片");
        std::fs::create_dir_all(&assets).expect("create assets dir");

        let png_bytes: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01];
        std::fs::write(assets.join("shot.png"), png_bytes).expect("write png");

        let jpg_bytes: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
        std::fs::write(assets.join("photo.JPG"), jpg_bytes).expect("write jpg");

        let svg_text = r#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>"#;
        std::fs::write(assets.join("diagram.svg"), svg_text).expect("write svg");

        let png = core
            .file_read(&task_id, "docs/示例 图片/shot.png")
            .await
            .expect("read png");
        assert!(png.binary);
        assert_eq!(png.text, None);
        assert_eq!(png.size, png_bytes.len() as u64);
        assert_eq!(png.mime_type.as_deref(), Some("image/png"));
        assert_eq!(
            png.data_base64.as_deref(),
            Some(encode_base64(png_bytes).as_str())
        );

        let jpg = core
            .file_read(&task_id, "docs/示例 图片/photo.JPG")
            .await
            .expect("read jpg");
        assert!(jpg.binary);
        assert_eq!(jpg.text, None);
        assert_eq!(jpg.size, jpg_bytes.len() as u64);
        assert_eq!(jpg.mime_type.as_deref(), Some("image/jpeg"));
        assert_eq!(
            jpg.data_base64.as_deref(),
            Some(encode_base64(jpg_bytes).as_str())
        );

        let svg = core
            .file_read(&task_id, "docs/示例 图片/diagram.svg")
            .await
            .expect("read svg");
        assert!(!svg.binary);
        assert_eq!(svg.text.as_deref(), Some(svg_text));
        assert_eq!(svg.size, svg_text.len() as u64);
        assert_eq!(svg.mime_type.as_deref(), Some("image/svg+xml"));
        assert_eq!(
            svg.data_base64.as_deref(),
            Some(encode_base64(svg_text.as_bytes()).as_str())
        );

        for (name, expected_mime) in [
            ("anim.gif", "image/gif"),
            ("modern.webp", "image/webp"),
            ("bitmap.bmp", "image/bmp"),
            ("alt.jpeg", "image/jpeg"),
        ] {
            let sample = [1u8, 2, 3, 4];
            std::fs::write(assets.join(name), sample).expect("write sample image");
            let res = core
                .file_read(&task_id, &format!("docs/示例 图片/{name}"))
                .await
                .expect("read sample image");
            assert!(res.binary);
            assert_eq!(res.mime_type.as_deref(), Some(expected_mime));
            assert_eq!(res.data_base64.as_deref(), Some("AQIDBA=="));
        }

        core.shutdown().await;
    }

    #[tokio::test]
    async fn file_read_skips_oversized_images_above_10_mib() {
        let (_dir, ws_dir, core, task_id) = setup_task_workspace().await;
        let big_path = ws_dir.join("huge.png");
        let file = std::fs::File::create(&big_path).expect("create huge png");
        file.set_len(MAX_IMAGE_PREVIEW_BYTES + 1)
            .expect("set_len above 10 MiB");

        let res = core
            .file_read(&task_id, "huge.png")
            .await
            .expect("read oversized png");
        assert!(res.binary);
        assert_eq!(res.text, None);
        assert_eq!(res.size, MAX_IMAGE_PREVIEW_BYTES + 1);
        assert_eq!(res.data_base64, None);
        assert_eq!(res.mime_type, None);

        core.shutdown().await;
    }

    #[tokio::test]
    async fn file_read_preserves_text_directory_and_escape_behavior() {
        let (dir, ws_dir, core, task_id) = setup_task_workspace().await;
        let sub = ws_dir.join("docs");
        std::fs::create_dir_all(&sub).expect("create docs dir");
        std::fs::write(sub.join("guide.md"), "# 标题\n正文内容\n").expect("write md");
        std::fs::write(sub.join("blob.bin"), [0x00, 0x01, 0x02, 0x03]).expect("write bin");
        std::fs::write(dir.path().join("outside.png"), [0x89, 0x50, 0x4E, 0x47])
            .expect("write outside");

        let text = core
            .file_read(&task_id, "docs/guide.md")
            .await
            .expect("read markdown");
        assert!(!text.binary);
        assert_eq!(text.text.as_deref(), Some("# 标题\n正文内容\n"));
        assert_eq!(text.data_base64, None);
        assert_eq!(text.mime_type, None);

        let bin = core
            .file_read(&task_id, "docs/blob.bin")
            .await
            .expect("read binary");
        assert!(bin.binary);
        assert_eq!(bin.text, None);
        assert_eq!(bin.data_base64, None);
        assert_eq!(bin.mime_type, None);

        let dir_err = core
            .file_read(&task_id, "docs")
            .await
            .expect_err("directory must fail");
        assert_eq!(dir_err.code, BraidError::INVALID_PATH);

        let escape_err = core
            .file_read(&task_id, "../outside.png")
            .await
            .expect_err("escape must fail");
        assert_eq!(escape_err.code, BraidError::INVALID_PATH);

        let missing_err = core
            .file_read(&task_id, "docs/missing.png")
            .await
            .expect_err("missing must fail");
        assert_eq!(missing_err.code, BraidError::NOT_FOUND);

        core.shutdown().await;
    }
}
