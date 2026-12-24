//! Task/turn Git diffs, safe file preview, and single-file revert.

use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path};
use std::sync::Arc;

use base64::Engine as _;
use braid_git::{DiffTarget, Git};
use braid_protocol::{
    DiffStats, FileChangeKind, FileDiff, FileDiffSummary, FileReadResult, FileReadScope, GitStatus,
    NoticeLevel, Task, TaskEvent, TaskStatus,
};
use braid_store::{Store, TaskRuntimePatch, Turn};
use tokio::io::AsyncReadExt;
use tracing::warn;

use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::office_preview::{
    DOCX_PREVIEW_MIME, XLSX_PREVIEW_MIME, extract_docx_preview_markdown, extract_xlsx_preview_json,
};
use crate::support::{
    SENSITIVE_PATH_ERROR_MSG, map_git_error, map_store_error, normalize_candidate_path_text,
    repo_relative_path, resolve_readonly_local_path_layered, resolve_task_path,
    task_transcript_mentions_path,
};
use crate::workspace_backend::{WorkspaceBackend, remote_file_relative, remote_repo_relative};

/// Maximum file size (2 MiB) for inline text previews in `file_read`.
const MAX_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;
/// Maximum image file size (10 MiB) for inline Base64 previews in `file_read`.
const MAX_IMAGE_PREVIEW_BYTES: u64 = 10 * 1024 * 1024;
/// Maximum PDF / Office document size (15 MiB) for inline previews in `file_read`.
const MAX_DOCUMENT_PREVIEW_BYTES: u64 = 15 * 1024 * 1024;
const MIME_PDF: &str = "application/pdf";
const MIME_XLSX: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MIME_DOCX: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/// Number of leading bytes inspected to classify large files as binary or text.
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/// Page size used when scanning persisted task events for non-Git fallback diffs.
const FALLBACK_EVENT_PAGE_SIZE: u32 = 500;

struct FallbackFileRecord {
    path: String,
    change: FileChangeKind,
    unified_diff: Option<String>,
}

fn strip_verbatim_slash(input: &str) -> &str {
    input
        .strip_prefix("//?/")
        .or_else(|| input.strip_prefix("//./"))
        .unwrap_or(input)
}

fn normalize_event_path(task_cwd: &str, raw_path: &str) -> Option<String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let cwd_slash = task_cwd.trim().replace('\\', "/");
    let cwd_clean = strip_verbatim_slash(&cwd_slash).trim_end_matches('/');

    let path_slash = trimmed.replace('\\', "/");
    let mut candidate = strip_verbatim_slash(&path_slash);

    if !cwd_clean.is_empty() {
        #[cfg(windows)]
        let stripped = {
            let cand_lower = candidate.to_ascii_lowercase();
            let cwd_lower = cwd_clean.to_ascii_lowercase();
            if cand_lower.starts_with(&cwd_lower)
                && candidate.as_bytes().get(cwd_clean.len()) == Some(&b'/')
            {
                Some(&candidate[cwd_clean.len() + 1..])
            } else {
                None
            }
        };
        #[cfg(not(windows))]
        let stripped = candidate
            .strip_prefix(cwd_clean)
            .and_then(|rest| rest.strip_prefix('/'));

        if let Some(rel) = stripped {
            candidate = rel;
        }
    }

    while let Some(rest) = candidate.strip_prefix("./") {
        candidate = rest;
    }
    let candidate = candidate.trim_start_matches("./").trim();
    if candidate.is_empty() {
        return None;
    }
    Some(candidate.to_owned())
}

fn count_unified_diff_lines(unified: &str) -> (u32, u32) {
    let mut additions: u32 = 0;
    let mut deletions: u32 = 0;
    for line in unified.lines() {
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        if line.starts_with('+') {
            additions = additions.saturating_add(1);
        } else if line.starts_with('-') {
            deletions = deletions.saturating_add(1);
        }
    }
    (additions, deletions)
}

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

/// Maps supported binary document extensions (`.pdf`, `.xlsx`, `.docx`) to their MIME type.
fn document_mime_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    match ext.to_ascii_lowercase().as_str() {
        "pdf" => Some(MIME_PDF),
        "xlsx" => Some(MIME_XLSX),
        "docx" => Some(MIME_DOCX),
        _ => None,
    }
}

fn build_document_preview_result(mime_type: &str, bytes: &[u8], size: u64) -> FileReadResult {
    match mime_type {
        MIME_PDF => FileReadResult {
            text: None,
            binary: true,
            size,
            data_base64: Some(encode_base64(bytes)),
            mime_type: Some(MIME_PDF.to_owned()),
            scope: None,
            workspace_name: None,
        },
        MIME_XLSX => match extract_xlsx_preview_json(bytes) {
            Ok(json) => FileReadResult {
                text: Some(json),
                binary: false,
                size,
                data_base64: None,
                mime_type: Some(XLSX_PREVIEW_MIME.to_owned()),
                scope: None,
                workspace_name: None,
            },
            Err(_) => FileReadResult {
                text: None,
                binary: true,
                size,
                data_base64: None,
                mime_type: Some(MIME_XLSX.to_owned()),
                scope: None,
                workspace_name: None,
            },
        },
        MIME_DOCX => match extract_docx_preview_markdown(bytes) {
            Ok(markdown) => FileReadResult {
                text: Some(markdown),
                binary: false,
                size,
                data_base64: None,
                mime_type: Some(DOCX_PREVIEW_MIME.to_owned()),
                scope: None,
                workspace_name: None,
            },
            Err(_) => FileReadResult {
                text: None,
                binary: true,
                size,
                data_base64: None,
                mime_type: Some(MIME_DOCX.to_owned()),
                scope: None,
                workspace_name: None,
            },
        },
        _ => FileReadResult {
            text: None,
            binary: true,
            size,
            data_base64: None,
            mime_type: None,
            scope: None,
            workspace_name: None,
        },
    }
}

fn enrich_remote_office_preview(mut res: FileReadResult) -> FileReadResult {
    let Some(mime) = res.mime_type.as_deref() else {
        return res;
    };
    if mime != MIME_XLSX && mime != MIME_DOCX {
        return res;
    }
    let Some(encoded) = res.data_base64.take() else {
        return res;
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded.as_bytes()) else {
        return res;
    };
    build_document_preview_result(mime, &bytes, res.size)
}

fn attach_scope(
    mut res: FileReadResult,
    scope: FileReadScope,
    workspace_name: Option<String>,
) -> FileReadResult {
    res.scope = Some(scope);
    res.workspace_name = workspace_name;
    res
}

async fn read_remote_file(
    ssh: &braid_git::ssh::Ssh,
    cwd: &str,
    path: &str,
) -> Result<FileReadResult> {
    if let Ok(relative) = remote_file_relative(cwd, path) {
        let res = ssh
            .read_file(cwd, &relative)
            .await
            .map_err(crate::ssh::map_ssh_error)?
            .ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("远端文件不存在：{path}"))
            })?;
        return Ok(attach_scope(
            enrich_remote_office_preview(res),
            FileReadScope::Workspace,
            None,
        ));
    }
    if braid_git::ssh::is_remote_attachment_path(path) {
        let res = ssh
            .read_attachment_file(path)
            .await
            .map_err(crate::ssh::map_ssh_error)?
            .ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("远端附件不存在：{path}"))
            })?;
        return Ok(attach_scope(
            enrich_remote_office_preview(res),
            FileReadScope::Artifact,
            None,
        ));
    }
    Err(BraidError::new(
        BraidError::INVALID_PATH,
        "文件路径必须位于远端工作区内。",
    ))
}

async fn read_remote_file_layered(
    store: &Store,
    ssh: &braid_git::ssh::Ssh,
    task: &Task,
    path: &str,
    allow_explicit_external: bool,
) -> Result<FileReadResult> {
    // Layer 0: current remote workspace or uploaded remote attachment.
    match read_remote_file(ssh, &task.cwd, path).await {
        Ok(res) => return Ok(res),
        Err(err) if err.code != BraidError::INVALID_PATH => return Err(err),
        Err(_) => {}
    }

    let cleaned = normalize_candidate_path_text(path);
    if !braid_git::ssh::valid_absolute_path(&cleaned) || cleaned.ends_with('/') {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "文件路径必须位于远端工作区内。",
        ));
    }
    if braid_git::ssh::is_forbidden_remote_path(&cleaned) {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            SENSITIVE_PATH_ERROR_MSG,
        ));
    }

    // Layer 0c & Layer 1: current remote workspace's additional directories (`Workspace` scope),
    // then other registered remote workspaces (primary or additional) on the SAME SSH host (`OtherWorkspace`).
    let host_id = ssh.host().id.as_str();
    if let Ok(workspaces) = store.workspaces().list().await {
        if let Some(current_ws) = workspaces.iter().find(|ws| {
            ws.id == task.workspace_id
                && ws.ssh_host_id.as_deref() == Some(host_id)
                && !crate::workspace::is_scratch_workspace_id(&ws.id)
        }) {
            for extra_dir in &current_ws.additional_paths {
                if let Ok(relative) = remote_file_relative(extra_dir, &cleaned) {
                    let res = ssh
                        .read_file(extra_dir, &relative)
                        .await
                        .map_err(crate::ssh::map_ssh_error)?
                        .ok_or_else(|| {
                            BraidError::new(
                                BraidError::NOT_FOUND,
                                format!("远端文件不存在：{cleaned}"),
                            )
                        })?;
                    return Ok(attach_scope(
                        enrich_remote_office_preview(res),
                        FileReadScope::Workspace,
                        None,
                    ));
                }
            }
        }

        for ws in workspaces {
            if ws.ssh_host_id.as_deref() != Some(host_id)
                || crate::workspace::is_scratch_workspace_id(&ws.id)
                || ws.id == task.workspace_id
            {
                continue;
            }
            for root_dir in std::iter::once(ws.path.as_str())
                .chain(ws.additional_paths.iter().map(String::as_str))
            {
                if let Ok(relative) = remote_file_relative(root_dir, &cleaned) {
                    let res = ssh
                        .read_file(root_dir, &relative)
                        .await
                        .map_err(crate::ssh::map_ssh_error)?
                        .ok_or_else(|| {
                            BraidError::new(
                                BraidError::NOT_FOUND,
                                format!("远端文件不存在：{cleaned}"),
                            )
                        })?;
                    return Ok(attach_scope(
                        enrich_remote_office_preview(res),
                        FileReadScope::OtherWorkspace,
                        Some(ws.name),
                    ));
                }
            }
        }
    }

    // Layer 2: non-sensitive remote file explicitly referenced in the task's persisted transcript.
    if task_transcript_mentions_path(store, &task.id, &cleaned, None, true).await? {
        let res = ssh
            .read_external_file(&cleaned)
            .await
            .map_err(crate::ssh::map_ssh_error)?
            .ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("远端文件不存在：{cleaned}"))
            })?;
        return Ok(attach_scope(
            enrich_remote_office_preview(res),
            FileReadScope::TranscriptExternal,
            None,
        ));
    }

    // Layer 3: desktop-only explicit one-time read-only preview.
    if allow_explicit_external {
        let res = ssh
            .read_external_file(&cleaned)
            .await
            .map_err(crate::ssh::map_ssh_error)?
            .ok_or_else(|| {
                BraidError::new(BraidError::NOT_FOUND, format!("远端文件不存在：{cleaned}"))
            })?;
        return Ok(attach_scope(
            enrich_remote_office_preview(res),
            FileReadScope::ExplicitExternal,
            None,
        ));
    }

    Err(BraidError::new(
        BraidError::INVALID_PATH,
        "文件路径必须位于远端工作区内。",
    ))
}

/// Provides Git status, turn/task diffs, file previews and workspace-confined reverts.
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
    /// Falls back to persisted `FileChanged` events when no Git baseline exists (non-Git directory).
    pub async fn diff_task(&self, task_id: &str) -> Result<Vec<FileDiffSummary>> {
        let task = self.get_task(task_id).await?;
        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;

        let Some(baseline) = turns.iter().find_map(|turn| turn.baseline_tree.clone()) else {
            return self.fallback_diff_summaries(&task, None).await;
        };

        let git = WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())?;
        git.diff_summary(Path::new(&task.cwd), &baseline, DiffTarget::WorkingDir)
            .await
            .map_err(map_git_error)
    }

    /// Computes file changes for one specific turn (`baseline_tree` to `end_tree`, or `WorkingDir` if in progress).
    /// Falls back to persisted `FileChanged` events for that turn when no Git baseline exists.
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
            return self.fallback_diff_summaries(&task, Some(turn_id)).await;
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
    /// Falls back to persisted `FileChanged` events when the task directory is not a Git repo or has no baseline.
    pub async fn diff_file(&self, task_id: &str, path: &str, scope: &str) -> Result<FileDiff> {
        let task = self.get_task(task_id).await?;
        let turns = self
            .store
            .turns()
            .list_by_task(task_id)
            .await
            .map_err(map_store_error)?;

        let (baseline_opt, target, turn_filter) = if scope == "task" {
            let baseline = turns.iter().find_map(|turn| turn.baseline_tree.clone());
            (baseline, DiffTarget::WorkingDir, None)
        } else {
            let turn = turns.into_iter().find(|t| t.id == scope).ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Turn '{scope}' not found for task '{task_id}'"),
                )
            })?;
            let target = turn
                .end_tree
                .map(DiffTarget::Tree)
                .unwrap_or(DiffTarget::WorkingDir);
            (turn.baseline_tree, target, Some(scope))
        };

        let Some(baseline) = baseline_opt else {
            return self.fallback_diff_file(&task, path, turn_filter).await;
        };

        let cwd = Path::new(&task.cwd);
        let git = match WorkspaceBackend::for_task(&self.store, &task)
            .await?
            .git(self.git.as_ref())
        {
            Ok(git) => git,
            Err(_) => return self.fallback_diff_file(&task, path, turn_filter).await,
        };
        let repo_root = match git.repo_root(cwd).await {
            Ok(root) => root,
            Err(_) => return self.fallback_diff_file(&task, path, turn_filter).await,
        };
        let repo_rel = if git.is_remote() {
            remote_repo_relative(&task.cwd, &repo_root, path)?
        } else {
            let resolved = resolve_task_path(cwd, path).await?;
            repo_relative_path(&repo_root, &resolved).await?
        };

        git.diff_file(cwd, &baseline, target, &repo_rel)
            .await
            .map_err(map_git_error)
    }

    async fn collect_fallback_file_changes(
        &self,
        task: &Task,
        turn_id: Option<&str>,
    ) -> Result<Vec<FallbackFileRecord>> {
        let mut after_seq: u64 = 0;
        let mut order: Vec<String> = Vec::new();
        let mut records: HashMap<String, FallbackFileRecord> = HashMap::new();

        loop {
            let page = self
                .store
                .events()
                .after(&task.id, after_seq, FALLBACK_EVENT_PAGE_SIZE)
                .await
                .map_err(map_store_error)?;
            if page.is_empty() {
                break;
            }
            for envelope in &page {
                after_seq = envelope.seq;
                if let Some(target_turn) = turn_id
                    && envelope.turn_id.as_deref() != Some(target_turn)
                {
                    continue;
                }
                if let TaskEvent::FileChanged {
                    path,
                    change,
                    unified_diff,
                    ..
                } = &envelope.event
                {
                    let Some(norm_path) = normalize_event_path(&task.cwd, path) else {
                        continue;
                    };
                    let normalized_change = match change {
                        FileChangeKind::Renamed { from } => FileChangeKind::Renamed {
                            from: normalize_event_path(&task.cwd, from)
                                .unwrap_or_else(|| from.replace('\\', "/")),
                        },
                        other => other.clone(),
                    };
                    let non_empty_diff = unified_diff
                        .as_ref()
                        .filter(|diff| !diff.trim().is_empty())
                        .cloned();

                    if let Some(existing) = records.get_mut(&norm_path) {
                        existing.change = normalized_change;
                        if non_empty_diff.is_some() {
                            existing.unified_diff = non_empty_diff;
                        }
                    } else {
                        order.push(norm_path.clone());
                        records.insert(
                            norm_path.clone(),
                            FallbackFileRecord {
                                path: norm_path,
                                change: normalized_change,
                                unified_diff: non_empty_diff,
                            },
                        );
                    }
                }
            }
            if (page.len() as u32) < FALLBACK_EVENT_PAGE_SIZE {
                break;
            }
        }

        Ok(order
            .into_iter()
            .filter_map(|key| records.remove(&key))
            .collect())
    }

    async fn fallback_diff_summaries(
        &self,
        task: &Task,
        turn_id: Option<&str>,
    ) -> Result<Vec<FileDiffSummary>> {
        let records = self.collect_fallback_file_changes(task, turn_id).await?;
        Ok(records
            .into_iter()
            .map(|record| {
                let (additions, deletions) = record
                    .unified_diff
                    .as_deref()
                    .map(count_unified_diff_lines)
                    .unwrap_or((0, 0));
                FileDiffSummary {
                    path: record.path,
                    change: record.change,
                    additions,
                    deletions,
                    binary: false,
                }
            })
            .collect())
    }

    async fn fallback_diff_file(
        &self,
        task: &Task,
        path: &str,
        turn_id: Option<&str>,
    ) -> Result<FileDiff> {
        if Path::new(path)
            .components()
            .any(|comp| matches!(comp, Component::ParentDir))
        {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Path '{path}' escapes task directory"),
            ));
        }
        let Some(target_norm) = normalize_event_path(&task.cwd, path) else {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Invalid file path '{path}'"),
            ));
        };
        let records = self.collect_fallback_file_changes(task, turn_id).await?;
        let matched = records
            .into_iter()
            .find(|record| record.path == target_norm)
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("No recorded file change for '{path}' in task '{}'", task.id),
                )
            })?;

        if let Some(unified) = matched.unified_diff {
            return Ok(FileDiff {
                path: matched.path,
                old_text: None,
                new_text: None,
                unified,
                binary: false,
            });
        }

        let mut new_text = None;
        let mut binary = false;
        if !matches!(matched.change, FileChangeKind::Deleted)
            && crate::ssh::provider_host(&task.provider).is_none()
            && let Ok(resolved) = resolve_task_path(Path::new(&task.cwd), &matched.path).await
            && let Ok(metadata) = tokio::fs::metadata(&resolved.absolute).await
            && metadata.is_file()
            && metadata.len() <= MAX_PREVIEW_BYTES
            && let Ok(bytes) = tokio::fs::read(&resolved.absolute).await
        {
            if bytes.contains(&0) {
                binary = true;
            } else if let Ok(text) = String::from_utf8(bytes) {
                new_text = Some(text);
            } else {
                binary = true;
            }
        }

        Ok(FileDiff {
            path: matched.path,
            old_text: None,
            new_text,
            unified: String::new(),
            binary,
        })
    }

    /// Reads a file in the task workspace, controlled artifact/attachment directory,
    /// another registered workspace on the same host, or a non-sensitive file explicitly
    /// referenced in the task transcript.
    pub async fn file_read(&self, task_id: &str, path: &str) -> Result<FileReadResult> {
        self.file_read_with_policy(task_id, path, false).await
    }

    /// Desktop-only explicit one-time read-only preview for non-sensitive external files
    /// outside registered workspaces and the current task transcript.
    pub async fn file_read_external(&self, task_id: &str, path: &str) -> Result<FileReadResult> {
        self.file_read_with_policy(task_id, path, true).await
    }

    async fn file_read_with_policy(
        &self,
        task_id: &str,
        path: &str,
        allow_explicit_external: bool,
    ) -> Result<FileReadResult> {
        let task = self.get_task(task_id).await?;
        if let WorkspaceBackend::Remote(ssh) =
            WorkspaceBackend::for_task(&self.store, &task).await?
        {
            return read_remote_file_layered(
                &self.store,
                &ssh,
                &task,
                path,
                allow_explicit_external,
            )
            .await;
        }
        let resolved_info =
            resolve_readonly_local_path_layered(&self.store, &task, path, allow_explicit_external)
                .await?;
        let resolved = resolved_info.path;
        let scope = resolved_info.scope;
        let workspace_name = resolved_info.workspace_name;

        let metadata = tokio::fs::metadata(&resolved).await.map_err(|err| {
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
        if let Some(mime_type) = image_mime_type(&resolved) {
            if size > MAX_IMAGE_PREVIEW_BYTES {
                return Ok(attach_scope(
                    FileReadResult {
                        text: None,
                        binary: true,
                        size,
                        data_base64: None,
                        mime_type: None,
                        scope: None,
                        workspace_name: None,
                    },
                    scope,
                    workspace_name,
                ));
            }

            let bytes = tokio::fs::read(&resolved).await.map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to read file '{path}': {err}"),
                )
            })?;
            let actual_size = bytes.len() as u64;
            if actual_size > MAX_IMAGE_PREVIEW_BYTES {
                return Ok(attach_scope(
                    FileReadResult {
                        text: None,
                        binary: true,
                        size: actual_size,
                        data_base64: None,
                        mime_type: None,
                        scope: None,
                        workspace_name: None,
                    },
                    scope,
                    workspace_name,
                ));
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
                return Ok(attach_scope(
                    FileReadResult {
                        text,
                        binary,
                        size: actual_size,
                        data_base64: Some(encoded),
                        mime_type: Some(mime_type.to_owned()),
                        scope: None,
                        workspace_name: None,
                    },
                    scope,
                    workspace_name,
                ));
            }

            return Ok(attach_scope(
                FileReadResult {
                    text: None,
                    binary: true,
                    size: actual_size,
                    data_base64: Some(encoded),
                    mime_type: Some(mime_type.to_owned()),
                    scope: None,
                    workspace_name: None,
                },
                scope,
                workspace_name,
            ));
        }

        if let Some(mime_type) = document_mime_type(&resolved) {
            if size > MAX_DOCUMENT_PREVIEW_BYTES {
                return Ok(attach_scope(
                    FileReadResult {
                        text: None,
                        binary: true,
                        size,
                        data_base64: None,
                        mime_type: Some(mime_type.to_owned()),
                        scope: None,
                        workspace_name: None,
                    },
                    scope,
                    workspace_name,
                ));
            }
            let bytes = tokio::fs::read(&resolved).await.map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to read file '{path}': {err}"),
                )
            })?;
            let actual_size = bytes.len() as u64;
            if actual_size > MAX_DOCUMENT_PREVIEW_BYTES {
                return Ok(attach_scope(
                    FileReadResult {
                        text: None,
                        binary: true,
                        size: actual_size,
                        data_base64: None,
                        mime_type: Some(mime_type.to_owned()),
                        scope: None,
                        workspace_name: None,
                    },
                    scope,
                    workspace_name,
                ));
            }
            return Ok(attach_scope(
                build_document_preview_result(mime_type, &bytes, actual_size),
                scope,
                workspace_name,
            ));
        }

        if size > MAX_PREVIEW_BYTES {
            let mut file = tokio::fs::File::open(&resolved).await.map_err(|err| {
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
            return Ok(attach_scope(
                FileReadResult {
                    text: None,
                    binary,
                    size,
                    data_base64: None,
                    mime_type: None,
                    scope: None,
                    workspace_name: None,
                },
                scope,
                workspace_name,
            ));
        }

        let bytes = tokio::fs::read(&resolved).await.map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to read file '{path}': {err}"),
            )
        })?;

        if bytes.contains(&0) {
            return Ok(attach_scope(
                FileReadResult {
                    text: None,
                    binary: true,
                    size,
                    data_base64: None,
                    mime_type: None,
                    scope: None,
                    workspace_name: None,
                },
                scope,
                workspace_name,
            ));
        }

        match String::from_utf8(bytes) {
            Ok(text) => Ok(attach_scope(
                FileReadResult {
                    text: Some(text),
                    binary: false,
                    size,
                    data_base64: None,
                    mime_type: None,
                    scope: None,
                    workspace_name: None,
                },
                scope,
                workspace_name,
            )),
            Err(_) => Ok(attach_scope(
                FileReadResult {
                    text: None,
                    binary: true,
                    size,
                    data_base64: None,
                    mime_type: None,
                    scope: None,
                    workspace_name: None,
                },
                scope,
                workspace_name,
            )),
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
    use crate::support::resolve_readonly_task_or_artifact_path;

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
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
                additional_paths: Vec::new(),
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
    async fn file_read_allows_only_controlled_artifacts_outside_cwd() {
        let (dir, ws, core, id) = setup_task_workspace().await;
        let home = dir.path().join("用户 home");
        let brain = home.join(".gemini/antigravity-cli/brain/abc");
        let plans = home.join(".claude/plans");
        for folder in [&brain, &plans] {
            std::fs::create_dir_all(folder).unwrap();
        }
        crate::support::ARTIFACT_TEST_HOME
            .scope(home.clone(), async {
                for file in [brain.join("report.md"), plans.join("计划.md")] {
                    std::fs::write(&file, "# OK").unwrap();
                    let raw = file.to_str().unwrap();
                    assert_eq!(
                        core.file_read(&id, raw).await.unwrap().text.as_deref(),
                        Some("# OK")
                    );
                    assert!(resolve_task_path(&ws, raw).await.is_err());
                }
                let denied = async |file: PathBuf| {
                    let error = core
                        .file_read(&id, file.to_str().unwrap())
                        .await
                        .unwrap_err();
                    assert_eq!(error.code, BraidError::INVALID_PATH);
                };
                for file in [
                    ".system_generated/logs/transcript.jsonl",
                    ".hidden/report.md",
                    ".env.md",
                    "auth.json",
                    "token.txt",
                    "mySecret.md",
                    "credentials.png",
                    "private-key.jpg",
                    "notes.exe",
                ] {
                    let path = brain.join(file);
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(&path, "fake").unwrap();
                    denied(path).await;
                }
                assert!(
                    resolve_readonly_task_or_artifact_path(&home, ".claude/plans/secret.md")
                        .await
                        .is_err()
                );
                assert!(
                    resolve_readonly_task_or_artifact_path(
                        &home,
                        ".gemini/antigravity-cli/brain/abc/auth.json"
                    )
                    .await
                    .is_err()
                );
                denied(brain.join("../abc/report.md")).await;
                denied("C:/Windows/win.ini".into()).await;
                let outside = dir.path().join("fake-token.json");
                std::fs::write(&outside, "fake").unwrap();
                denied(outside.clone()).await;
                let alias = brain.join("report.json");
                #[cfg(unix)]
                std::os::unix::fs::symlink(&outside, &alias).unwrap();
                #[cfg(windows)]
                if let Err(err) = std::os::windows::fs::symlink_file(&outside, &alias) {
                    // Unprivileged Windows may disallow file symlinks. Exercise a directory junction.
                    assert_eq!(err.raw_os_error(), Some(1314));
                    let link = brain.join("linked");
                    let target = dir.path().join("external");
                    std::fs::create_dir(&target).unwrap();
                    std::fs::write(target.join("report.json"), "fake").unwrap();
                    assert!(
                        std::process::Command::new("cmd")
                            .args(["/d", "/c", "mklink", "/J"])
                            .arg(&link)
                            .arg(&target)
                            .status()
                            .unwrap()
                            .success()
                    );
                    denied(link.join("report.json")).await;
                    return;
                }
                denied(alias).await;
            })
            .await;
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

    #[tokio::test]
    async fn non_git_diff_falls_back_to_file_changed_events_with_dedup_and_line_counts() {
        let (_dir, ws_dir, core, task_id) = setup_task_workspace().await;
        let store = core.store().clone();

        // Create two turns without Git baseline snapshots (non-Git directory).
        store
            .turns()
            .insert(&task_id, "turn-1", 100)
            .await
            .expect("insert turn-1");
        store
            .turns()
            .insert(&task_id, "turn-2", 200)
            .await
            .expect("insert turn-2");

        // Write a local file whose FileChanged event omits unified_diff to test read-only new_text fallback.
        let notes_dir = ws_dir.join("notes");
        std::fs::create_dir_all(&notes_dir).expect("create notes dir");
        std::fs::write(notes_dir.join("summary.md"), "# 会议纪要\n已完成接口整理\n")
            .expect("write summary.md");

        let abs_main = ws_dir.join("src").join("app.ts");
        let diff_v1 = "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n";
        let diff_v2 = "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 30;\n+const c = 40;\n+const d = 50;\n";

        store
            .events()
            .append(
                &task_id,
                vec![
                    (
                        Some("turn-1".into()),
                        TaskEvent::FileChanged {
                            item_id: "fc-1".into(),
                            path: "./src\\app.ts".into(),
                            change: FileChangeKind::Added,
                            unified_diff: Some(diff_v1.into()),
                        },
                        110,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::FileChanged {
                            item_id: "fc-2".into(),
                            path: "notes/summary.md".into(),
                            change: FileChangeKind::Added,
                            unified_diff: None,
                        },
                        120,
                    ),
                    // Same file updated again in turn-2 with absolute path -> should deduplicate at task scope.
                    (
                        Some("turn-2".into()),
                        TaskEvent::FileChanged {
                            item_id: "fc-3".into(),
                            path: abs_main.to_string_lossy().into_owned(),
                            change: FileChangeKind::Modified,
                            unified_diff: Some(diff_v2.into()),
                        },
                        210,
                    ),
                    // Subsequent event with empty unified_diff preserves last non-empty diff while keeping latest change.
                    (
                        Some("turn-2".into()),
                        TaskEvent::FileChanged {
                            item_id: "fc-4".into(),
                            path: "src/app.ts".into(),
                            change: FileChangeKind::Modified,
                            unified_diff: None,
                        },
                        220,
                    ),
                ],
            )
            .await
            .expect("append file changed events");

        // 1. Task-scoped diff deduplicates src/app.ts and computes line counts from diff_v2 (+3, -1).
        let task_summaries = core.diff_task(&task_id).await.expect("diff_task");
        assert_eq!(task_summaries.len(), 2);
        assert_eq!(task_summaries[0].path, "src/app.ts");
        assert_eq!(task_summaries[0].change, FileChangeKind::Modified);
        assert_eq!(task_summaries[0].additions, 3);
        assert_eq!(task_summaries[0].deletions, 1);
        assert_eq!(task_summaries[1].path, "notes/summary.md");
        assert_eq!(task_summaries[1].change, FileChangeKind::Added);
        assert_eq!(task_summaries[1].additions, 0);
        assert_eq!(task_summaries[1].deletions, 0);

        // 2. Turn-scoped diff filters strictly by turn_id.
        let turn1_summaries = core
            .diff_turn(&task_id, "turn-1")
            .await
            .expect("diff_turn 1");
        assert_eq!(turn1_summaries.len(), 2);
        assert_eq!(turn1_summaries[0].additions, 2);
        assert_eq!(turn1_summaries[0].deletions, 1);

        let turn2_summaries = core
            .diff_turn(&task_id, "turn-2")
            .await
            .expect("diff_turn 2");
        assert_eq!(turn2_summaries.len(), 1);
        assert_eq!(turn2_summaries[0].path, "src/app.ts");
        assert_eq!(turn2_summaries[0].additions, 3);
        assert_eq!(turn2_summaries[0].deletions, 1);

        // 3. diff_file returns unified_diff when present, and falls back to local new_text when absent.
        let app_diff = core
            .diff_file(&task_id, "./src\\app.ts", "task")
            .await
            .expect("diff_file app.ts");
        assert_eq!(app_diff.path, "src/app.ts");
        assert_eq!(app_diff.unified, diff_v2);
        assert_eq!(app_diff.old_text, None);
        assert_eq!(app_diff.new_text, None);

        let app_turn1_diff = core
            .diff_file(&task_id, "src/app.ts", "turn-1")
            .await
            .expect("diff_file turn-1");
        assert_eq!(app_turn1_diff.unified, diff_v1);

        let notes_diff = core
            .diff_file(&task_id, "notes/summary.md", "task")
            .await
            .expect("diff_file notes/summary.md");
        assert_eq!(notes_diff.unified, "");
        assert_eq!(
            notes_diff.new_text.as_deref(),
            Some("# 会议纪要\n已完成接口整理\n")
        );

        // 4. Unmatched path returns NOT_FOUND; escaping path returns INVALID_PATH.
        let missing = core
            .diff_file(&task_id, "not-recorded.ts", "task")
            .await
            .expect_err("unmatched path returns not_found");
        assert_eq!(missing.code, BraidError::NOT_FOUND);

        let escape = core
            .diff_file(&task_id, "../secret.txt", "task")
            .await
            .expect_err("escape path rejected");
        assert_eq!(escape.code, BraidError::INVALID_PATH);

        core.shutdown().await;
    }

    fn sample_ssh_host_config() -> braid_protocol::SshHostConfig {
        braid_protocol::SshHostConfig {
            id: "dev".into(),
            name: "Dev Host".into(),
            host: "dev.example".into(),
            port: Some(22),
            user: Some("alice".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/alice".into()),
            agy_command: None,
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
            claude_command: None,
        }
    }

    #[tokio::test]
    async fn remote_file_read_rejects_escapes_and_protected_paths_before_ssh() {
        let ssh = braid_git::ssh::Ssh::with_executable(
            sample_ssh_host_config(),
            PathBuf::from("nonexistent-ssh-bin"),
        )
        .expect("ssh");
        let cwd = "/home/alice/project";
        for forbidden in [
            "../.ssh/id_rsa",
            "/home/alice/.ssh/id_rsa",
            "/home/alice/.braid/attachments/../../.ssh/id_rsa",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/../secret.md",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/auth.json",
            "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/.env",
            "/etc/passwd",
        ] {
            let err = read_remote_file(&ssh, cwd, forbidden)
                .await
                .expect_err("forbidden path must be rejected");
            assert_eq!(
                err.code,
                BraidError::INVALID_PATH,
                "expected INVALID_PATH for {forbidden}, got {err:?}"
            );
        }
    }

    #[tokio::test]
    async fn core_ssh_upload_attachment_checks_host_state_and_local_guards() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(dir.path().join("data"))
            .await
            .expect("open store");
        let core = BraidCore::new(store.clone()).await;

        // Missing host -> NOT_FOUND
        let err = core
            .ssh_upload_attachment("missing-host", "spec.md")
            .await
            .expect_err("missing host");
        assert_eq!(err.code, BraidError::NOT_FOUND);

        // Disabled host -> CONFLICT
        let mut disabled = sample_ssh_host_config();
        disabled.id = "disabled-host".into();
        disabled.enabled = false;
        store.ssh_hosts().save(&disabled).await.unwrap();
        let err = core
            .ssh_upload_attachment("disabled-host", "spec.md")
            .await
            .expect_err("disabled host");
        assert_eq!(err.code, BraidError::CONFLICT);

        // Enabled host + missing local file -> INVALID_PATH
        let enabled = sample_ssh_host_config();
        store.ssh_hosts().save(&enabled).await.unwrap();
        let missing = dir.path().join("nope.md");
        let err = core
            .ssh_upload_attachment(&enabled.id, missing.to_str().unwrap())
            .await
            .expect_err("missing local file");
        assert_eq!(err.code, BraidError::INVALID_PATH);

        core.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_file_read_allows_uploaded_attachments_and_rejects_escapes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let remote_home = dir.path().join("remote home");
        let remote_workspace = remote_home.join("repo");
        let remote_scratch = remote_home.join(".braid/scratch");
        let remote_ssh = remote_home.join(".ssh");
        std::fs::create_dir_all(&remote_workspace).unwrap();
        std::fs::create_dir_all(&remote_scratch).unwrap();
        std::fs::create_dir_all(&remote_ssh).unwrap();
        std::fs::write(remote_workspace.join("README.md"), "# Repo\n").unwrap();
        std::fs::write(remote_ssh.join("id_rsa"), "SECRET-KEY").unwrap();

        let shim = dir.path().join("fake-ssh.sh");
        let quoted_home = braid_git::ssh::posix_quote(remote_home.to_str().unwrap());
        let script = format!(
            r#"#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
    if [ "$1" = "--" ]; then shift; break; fi
    shift
done
remote_cmd=$2
export HOME={quoted_home}
exec /bin/sh -c "$remote_cmd"
"#
        );
        std::fs::write(&shim, script).unwrap();
        let mut perms = std::fs::metadata(&shim).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&shim, perms).unwrap();

        let ssh = braid_git::ssh::Ssh::with_executable(sample_ssh_host_config(), shim).unwrap();

        // Upload a local Markdown doc and a binary doc
        let local_md = dir.path().join("需求 说明.md");
        std::fs::write(&local_md, "# 远端受控预览\n正文内容\n").unwrap();
        let remote_md = ssh.upload_attachment(&local_md).await.expect("upload md");

        let local_bin = dir.path().join("archive.bin");
        std::fs::write(&local_bin, [0x00, 0x01, 0x02, 0xff]).unwrap();
        let remote_bin = ssh.upload_attachment(&local_bin).await.expect("upload bin");

        // Workspace directory remains clean (no uploaded files pollute Git workspace)
        let ws_entries: Vec<_> = std::fs::read_dir(&remote_workspace)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(ws_entries, vec!["README.md"]);

        let ws_cwd = std::fs::canonicalize(&remote_workspace)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let scratch_cwd = std::fs::canonicalize(&remote_scratch)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // 1. Workspace files remain readable
        let readme = read_remote_file(&ssh, &ws_cwd, "README.md")
            .await
            .expect("read workspace README");
        assert_eq!(readme.text.as_deref(), Some("# Repo\n"));

        // 2. Uploaded attachment is readable from both remote project and scratch sessions
        let preview_from_ws = read_remote_file(&ssh, &ws_cwd, &remote_md)
            .await
            .expect("preview uploaded attachment from workspace task");
        assert!(!preview_from_ws.binary);
        assert_eq!(
            preview_from_ws.text.as_deref(),
            Some("# 远端受控预览\n正文内容\n")
        );

        let preview_from_scratch = read_remote_file(&ssh, &scratch_cwd, &remote_md)
            .await
            .expect("preview uploaded attachment from scratch task");
        assert_eq!(
            preview_from_scratch.text.as_deref(),
            Some("# 远端受控预览\n正文内容\n")
        );

        // 3. Binary uploaded attachment detected as binary
        let bin_preview = read_remote_file(&ssh, &ws_cwd, &remote_bin)
            .await
            .expect("preview binary attachment");
        assert!(bin_preview.binary);
        assert_eq!(bin_preview.text, None);

        // 4. Symlink placed inside attachment directory pointing to .ssh/id_rsa is blocked
        let attachment_dir = Path::new(&remote_md).parent().unwrap();
        let evil_link = attachment_dir.join("evil.md");
        std::os::unix::fs::symlink(remote_ssh.join("id_rsa"), &evil_link).unwrap();
        let err = read_remote_file(&ssh, &ws_cwd, evil_link.to_str().unwrap())
            .await
            .expect_err("symlink escape must be rejected");
        assert_eq!(err.code, BraidError::INVALID_PATH);

        // 5. Missing file inside attachment directory returns NOT_FOUND
        let missing = attachment_dir.join("does-not-exist.md");
        let err = read_remote_file(&ssh, &ws_cwd, missing.to_str().unwrap())
            .await
            .expect_err("missing attachment must return NOT_FOUND");
        assert_eq!(err.code, BraidError::NOT_FOUND);
    }

    #[tokio::test]
    async fn file_read_returns_inline_preview_for_pdf_xlsx_and_docx() {
        use std::io::{Cursor, Write};
        use zip::write::SimpleFileOptions;

        let (_dir, ws, core, id) = setup_task_workspace().await;

        // 1. PDF returns application/pdf base64
        let pdf_bytes = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n";
        std::fs::write(ws.join("audit.pdf"), pdf_bytes).unwrap();
        let pdf_res = core.file_read(&id, "audit.pdf").await.expect("read pdf");
        assert!(pdf_res.binary);
        assert_eq!(pdf_res.mime_type.as_deref(), Some("application/pdf"));
        assert_eq!(
            pdf_res.data_base64.as_deref(),
            Some(encode_base64(pdf_bytes).as_str())
        );

        // 2. XLSX extracts structured sheets JSON
        let mut xlsx_buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut xlsx_buf));
            let opts = SimpleFileOptions::default();
            w.start_file("xl/workbook.xml", opts).unwrap();
            w.write_all(br#"<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>"#).unwrap();
            w.start_file("xl/_rels/workbook.xml.rels", opts).unwrap();
            w.write_all(br#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#).unwrap();
            w.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
            w.write_all(br#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Col1</t></is></c></row><row r="2"><c r="A2"><v>99</v></c></row></sheetData></worksheet>"#).unwrap();
            w.finish().unwrap();
        }
        std::fs::write(ws.join("metrics.xlsx"), &xlsx_buf).unwrap();
        let xlsx_res = core
            .file_read(&id, "metrics.xlsx")
            .await
            .expect("read xlsx");
        assert!(!xlsx_res.binary);
        assert_eq!(xlsx_res.mime_type.as_deref(), Some(XLSX_PREVIEW_MIME));
        let xlsx_json: serde_json::Value =
            serde_json::from_str(xlsx_res.text.as_deref().unwrap()).unwrap();
        assert_eq!(xlsx_json["sheets"][0]["name"], "Summary");
        assert_eq!(xlsx_json["sheets"][0]["rows"][1][0], "99");

        // 3. DOCX extracts Markdown text
        let mut docx_buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut docx_buf));
            let opts = SimpleFileOptions::default();
            w.start_file("word/document.xml", opts).unwrap();
            w.write_all(br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Audit Summary</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
            w.finish().unwrap();
        }
        std::fs::write(ws.join("summary.docx"), &docx_buf).unwrap();
        let docx_res = core
            .file_read(&id, "summary.docx")
            .await
            .expect("read docx");
        assert!(!docx_res.binary);
        assert_eq!(docx_res.mime_type.as_deref(), Some(DOCX_PREVIEW_MIME));
        assert!(
            docx_res
                .text
                .as_deref()
                .unwrap()
                .contains("# Audit Summary")
        );
    }

    #[tokio::test]
    async fn file_read_layered_supports_other_workspace_transcript_explicit_and_blocks_sensitive() {
        let (dir, _ws, core, task_id) = setup_task_workspace().await;
        let home = dir.path().join("home-user");
        let ssh_dir = home.join(".ssh");
        std::fs::create_dir_all(&ssh_dir).unwrap();
        let ssh_key = ssh_dir.join("id_rsa");
        std::fs::write(&ssh_key, "PRIVATE-KEY-NEVER-READ").unwrap();

        // Layer 1: another registered local workspace (`Erow-ADT`)
        let other_ws_dir = dir.path().join("Erow-ADT");
        let sql_dir = other_ws_dir.join("db");
        std::fs::create_dir_all(&sql_dir).unwrap();
        let other_sql = sql_dir.join("V1.0.0__UniversalMultiStrategyEngine.sql");
        std::fs::write(&other_sql, "SELECT 1 AS strategy_ok;\n").unwrap();
        let other_env = other_ws_dir.join(".env");
        std::fs::write(&other_env, "DB_PASS=secret\n").unwrap();

        core.workspace_add(other_ws_dir.to_str().unwrap())
            .await
            .expect("register second local workspace");

        // Layer 2: unregistered directory whose file is referenced across streamed MessageDelta chunks
        let extra_dir = dir.path().join("unregistered-repo");
        std::fs::create_dir_all(&extra_dir).unwrap();
        let mentioned_file = extra_dir.join("init_daily_audit_strategy.sql");
        std::fs::write(&mentioned_file, "REPLACE INTO t VALUES (1);\n").unwrap();
        let unmentioned_file = extra_dir.join("standalone_notes.md");
        std::fs::write(&unmentioned_file, "# Standalone\n").unwrap();
        let mentioned_secret = extra_dir.join("auth.json");
        std::fs::write(&mentioned_secret, "{\"token\":\"nope\"}").unwrap();

        let mentioned_str = mentioned_file.to_str().unwrap().replace('\\', "/");
        let split_at = mentioned_str.len() / 2;
        core.store()
            .events()
            .append(
                &task_id,
                vec![
                    (
                        None,
                        TaskEvent::MessageDelta {
                            item_id: "msg-1".into(),
                            text: format!(
                                "请查看 [迁移脚本](file:///{}",
                                &mentioned_str[..split_at]
                            ),
                        },
                        100,
                    ),
                    (
                        None,
                        TaskEvent::MessageDelta {
                            item_id: "msg-1".into(),
                            text: format!(
                                "{}) 以及 `{}`",
                                &mentioned_str[split_at..],
                                mentioned_secret.to_str().unwrap()
                            ),
                        },
                        101,
                    ),
                ],
            )
            .await
            .unwrap();

        crate::support::ARTIFACT_TEST_HOME
            .scope(home.clone(), async {
                // Layer 1: cross-workspace read-only preview succeeds automatically.
                let other_res = core
                    .file_read(&task_id, other_sql.to_str().unwrap())
                    .await
                    .expect("read file from another registered workspace");
                assert_eq!(
                    other_res.text.as_deref(),
                    Some("SELECT 1 AS strategy_ok;\n")
                );
                assert_eq!(other_res.scope, Some(FileReadScope::OtherWorkspace));
                assert_eq!(other_res.workspace_name.as_deref(), Some("Erow-ADT"));

                // Layer 1 still blocks sensitive `.env` in another registered workspace.
                let env_err = core
                    .file_read(&task_id, other_env.to_str().unwrap())
                    .await
                    .unwrap_err();
                assert_eq!(env_err.code, BraidError::INVALID_PATH);
                assert!(env_err.message.contains("sensitive_path"));

                // Layer 2: transcript-mentioned unregistered file succeeds automatically (even split across deltas).
                let mentioned_res = core
                    .file_read(&task_id, mentioned_file.to_str().unwrap())
                    .await
                    .expect("read transcript-referenced external file");
                assert_eq!(
                    mentioned_res.text.as_deref(),
                    Some("REPLACE INTO t VALUES (1);\n")
                );
                assert_eq!(mentioned_res.scope, Some(FileReadScope::TranscriptExternal));

                // Layer 2 still blocks sensitive files even when mentioned in transcript!
                let secret_err = core
                    .file_read(&task_id, mentioned_secret.to_str().unwrap())
                    .await
                    .unwrap_err();
                assert_eq!(secret_err.code, BraidError::INVALID_PATH);
                assert!(secret_err.message.contains("sensitive_path"));

                // Layer 3: unmentioned external file is rejected by `file_read`, allowed by desktop `file_read_external`.
                let denied_err = core
                    .file_read(&task_id, unmentioned_file.to_str().unwrap())
                    .await
                    .unwrap_err();
                assert_eq!(denied_err.code, BraidError::INVALID_PATH);
                assert!(!denied_err.message.contains("sensitive_path"));

                let explicit_res = core
                    .file_read_external(&task_id, unmentioned_file.to_str().unwrap())
                    .await
                    .expect("explicit desktop external preview");
                assert_eq!(explicit_res.text.as_deref(), Some("# Standalone\n"));
                assert_eq!(explicit_res.scope, Some(FileReadScope::ExplicitExternal));

                // Hard blacklist rejects sensitive files even on `file_read_external`!
                for blocked in [&ssh_key, &other_env, &mentioned_secret] {
                    let err = core
                        .file_read_external(&task_id, blocked.to_str().unwrap())
                        .await
                        .unwrap_err();
                    assert_eq!(err.code, BraidError::INVALID_PATH);
                    assert!(err.message.contains("sensitive_path"));
                }

                // Symlink pointing to ~/.ssh/id_rsa is also rejected even under Layer 3.
                #[cfg(unix)]
                {
                    let trick_link = extra_dir.join("innocent.sql");
                    std::os::unix::fs::symlink(&ssh_key, &trick_link).unwrap();
                    let err = core
                        .file_read_external(&task_id, trick_link.to_str().unwrap())
                        .await
                        .unwrap_err();
                    assert_eq!(err.code, BraidError::INVALID_PATH);
                    assert!(err.message.contains("sensitive_path"));
                }
            })
            .await;

        core.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_file_read_layered_supports_same_host_workspace_transcript_explicit_and_blocks_sensitive()
     {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let remote_home = dir.path().join("remote-home");
        let ws_a = remote_home.join("repo-a");
        let ws_b = remote_home.join("repo-b");
        let ws_other_host = remote_home.join("repo-host2");
        let external_dir = remote_home.join("shared-sql");
        let ssh_dir = remote_home.join(".ssh");
        for p in [&ws_a, &ws_b, &ws_other_host, &external_dir, &ssh_dir] {
            std::fs::create_dir_all(p).unwrap();
        }
        std::fs::write(ws_b.join("schema.sql"), "CREATE TABLE b (id INT);\n").unwrap();
        std::fs::write(ws_other_host.join("other.sql"), "SELECT 2;\n").unwrap();
        let remote_mentioned = external_dir.join("deploy.sql");
        std::fs::write(&remote_mentioned, "SELECT 42;\n").unwrap();
        let remote_unmentioned = external_dir.join("notes.md");
        std::fs::write(&remote_unmentioned, "# Remote Notes\n").unwrap();
        let remote_ssh_key = ssh_dir.join("id_rsa");
        std::fs::write(&remote_ssh_key, "SSH-SECRET").unwrap();

        let shim = dir.path().join("fake-ssh-layered.sh");
        let quoted_home = braid_git::ssh::posix_quote(remote_home.to_str().unwrap());
        let script = format!(
            "#!/bin/sh\nexport HOME={quoted_home}\nfor arg in \"$@\"; do cmd=\"$arg\"; done\nexec /bin/sh -c \"$cmd\"\n"
        );
        std::fs::write(&shim, script).unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = Store::open_in(dir.path().join("data")).await.unwrap();
        let host1 = sample_ssh_host_config();
        let mut host2 = sample_ssh_host_config();
        host2.id = "ssh-host-2".into();
        store.ssh_hosts().save(&host1).await.unwrap();
        store.ssh_hosts().save(&host2).await.unwrap();

        let ws_a_canon = std::fs::canonicalize(&ws_a)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let ws_b_canon = std::fs::canonicalize(&ws_b)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let ws_h2_canon = std::fs::canonicalize(&ws_other_host)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let mentioned_canon = std::fs::canonicalize(&remote_mentioned)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let unmentioned_canon = std::fs::canonicalize(&remote_unmentioned)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let ssh_key_canon = std::fs::canonicalize(&remote_ssh_key)
            .unwrap()
            .to_string_lossy()
            .to_string();

        store
            .workspaces()
            .insert(&Workspace {
                id: "ws-remote-a".into(),
                name: "Remote A".into(),
                path: ws_a_canon.clone(),
                ssh_host_id: Some(host1.id.clone()),
                is_git: false,
                default_provider: None,
                pinned: false,
                archived: false,
                created_at: 1,
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
                additional_paths: Vec::new(),
            })
            .await
            .unwrap();
        store
            .workspaces()
            .insert(&Workspace {
                id: "ws-remote-b".into(),
                name: "Remote B".into(),
                path: ws_b_canon.clone(),
                ssh_host_id: Some(host1.id.clone()),
                is_git: false,
                default_provider: None,
                pinned: false,
                archived: false,
                created_at: 2,
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
                additional_paths: Vec::new(),
            })
            .await
            .unwrap();
        store
            .workspaces()
            .insert(&Workspace {
                id: "ws-remote-h2".into(),
                name: "Other Host Repo".into(),
                path: ws_h2_canon.clone(),
                ssh_host_id: Some(host2.id.clone()),
                is_git: false,
                default_provider: None,
                pinned: false,
                archived: false,
                created_at: 3,
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
                additional_paths: Vec::new(),
            })
            .await
            .unwrap();

        let task = Task {
            id: "task-remote-1".into(),
            workspace_id: "ws-remote-a".into(),
            title: "Remote Layered".into(),
            provider: format!("ssh:{}:codex", host1.id),
            provider_session_id: None,
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            worktree: None,
            cwd: ws_a_canon.clone(),
            unread: false,
            pinned: false,
            archived: false,
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            last_event_seq: 0,
            created_at: 10,
            updated_at: 10,
            parent: None,
        };
        store.tasks().insert(&task).await.unwrap();
        store
            .events()
            .append(
                &task.id,
                vec![(
                    None,
                    TaskEvent::FileChanged {
                        item_id: "fc-1".into(),
                        path: mentioned_canon.clone(),
                        change: FileChangeKind::Modified,
                        unified_diff: None,
                    },
                    200,
                )],
            )
            .await
            .unwrap();

        let ssh = braid_git::ssh::Ssh::with_executable(host1, shim).unwrap();

        // Layer 1: same-host registered remote workspace succeeds automatically.
        let b_file = format!("{ws_b_canon}/schema.sql");
        let b_res = read_remote_file_layered(&store, &ssh, &task, &b_file, false)
            .await
            .expect("same-host cross-workspace remote read");
        assert_eq!(b_res.text.as_deref(), Some("CREATE TABLE b (id INT);\n"));
        assert_eq!(b_res.scope, Some(FileReadScope::OtherWorkspace));
        assert_eq!(b_res.workspace_name.as_deref(), Some("Remote B"));

        // Different SSH host's workspace is NOT automatically authorized by Layer 1!
        let h2_file = format!("{ws_h2_canon}/other.sql");
        assert_eq!(
            read_remote_file_layered(&store, &ssh, &task, &h2_file, false)
                .await
                .unwrap_err()
                .code,
            BraidError::INVALID_PATH
        );

        // Layer 2: remote file recorded in transcript succeeds automatically.
        let m_res = read_remote_file_layered(&store, &ssh, &task, &mentioned_canon, false)
            .await
            .expect("transcript-referenced remote external read");
        assert_eq!(m_res.text.as_deref(), Some("SELECT 42;\n"));
        assert_eq!(m_res.scope, Some(FileReadScope::TranscriptExternal));

        // Layer 3: unmentioned remote file denied automatically, allowed on explicit preview.
        assert_eq!(
            read_remote_file_layered(&store, &ssh, &task, &unmentioned_canon, false)
                .await
                .unwrap_err()
                .code,
            BraidError::INVALID_PATH
        );
        let e_res = read_remote_file_layered(&store, &ssh, &task, &unmentioned_canon, true)
            .await
            .expect("explicit remote external read");
        assert_eq!(e_res.text.as_deref(), Some("# Remote Notes\n"));
        assert_eq!(e_res.scope, Some(FileReadScope::ExplicitExternal));

        // Hard blacklist rejects remote sensitive files even on Layer 3!
        for blocked in [ssh_key_canon.as_str(), "/etc/passwd"] {
            let err = read_remote_file_layered(&store, &ssh, &task, blocked, true)
                .await
                .unwrap_err();
            assert_eq!(err.code, BraidError::INVALID_PATH);
            assert!(err.message.contains("sensitive_path"));
        }
    }
}
