//! Workspace registration, cached `.gitignore`-aware file search, and external launchers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::ssh::map_ssh_error;
use crate::workspace_backend::{WorkspaceBackend, ssh_for_host};
use braid_git::Git;
use braid_protocol::{
    FileOpenTarget, Task, TaskFilter, Workspace, WorkspaceId, WorkspaceOpenTarget, WorkspacePatch,
};
use braid_store::Store;
use ignore::WalkBuilder;
use parking_lot::RwLock;
use tracing::debug;
use ulid::Ulid;

use crate::error::{BraidError, Result};
use crate::session::SessionManager;
use crate::support::{
    map_store_error, now_ms, paths_equal, resolve_readonly_local_path_layered,
    strip_windows_verbatim,
};

/// Built-in hidden workspace ID used for project-free ("scratch") sessions.
pub const SCRATCH_WORKSPACE_ID: &str = "__scratch__";
/// Display name persisted for the hidden scratch workspace row.
const SCRATCH_WORKSPACE_NAME: &str = "自由会话";
/// Maximum number of files indexed per workspace for `@` file search.
pub const MAX_INDEXED_FILES: usize = 50_000;
/// In-memory file list cache TTL.
const FILE_INDEX_TTL: Duration = Duration::from_secs(30);

/// Returns whether `workspace_id` refers to the built-in hidden scratch workspace.
pub fn is_scratch_workspace_id(workspace_id: &str) -> bool {
    let trimmed = workspace_id.trim();
    trimmed.is_empty() || trimmed == SCRATCH_WORKSPACE_ID
}

/// Ensures the isolated `<dataDir>/scratch` directory and its hidden SQLite workspace row exist.
pub async fn ensure_scratch_workspace(store: &Store) -> Result<Workspace> {
    let scratch_dir = store.paths().data_dir().join("scratch");
    tokio::fs::create_dir_all(&scratch_dir)
        .await
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!(
                    "Failed to create scratch workspace directory '{}': {err}",
                    scratch_dir.display()
                ),
            )
        })?;

    if let Some(existing) = store
        .workspaces()
        .get(SCRATCH_WORKSPACE_ID)
        .await
        .map_err(map_store_error)?
    {
        let existing_dir = PathBuf::from(&existing.path);
        if !existing_dir.exists() {
            let _ = tokio::fs::create_dir_all(&existing_dir).await;
        }
        return Ok(existing);
    }

    let normalized = tokio::fs::canonicalize(&scratch_dir)
        .await
        .map(strip_windows_verbatim)
        .unwrap_or(scratch_dir);
    let workspace = Workspace {
        id: SCRATCH_WORKSPACE_ID.to_owned(),
        name: SCRATCH_WORKSPACE_NAME.to_owned(),
        path: normalized.to_string_lossy().into_owned(),
        ssh_host_id: None,
        is_git: false,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 0,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: Vec::new(),
    };

    match store.workspaces().insert(&workspace).await {
        Ok(()) => Ok(workspace),
        Err(err) => {
            // Handle concurrent idempotent creation cleanly.
            if let Ok(Some(existing)) = store.workspaces().get(SCRATCH_WORKSPACE_ID).await {
                return Ok(existing);
            }
            Err(map_store_error(err))
        }
    }
}

struct CachedFileIndex {
    files: Arc<Vec<String>>,
    indexed_at: Instant,
}

/// Manages local project workspaces, file search indexing, and external app launchers.
pub struct WorkspaceService {
    store: Store,
    git: Option<Git>,
    file_cache: RwLock<HashMap<WorkspaceId, CachedFileIndex>>,
}

impl WorkspaceService {
    /// Creates a workspace service backed by `store` and optional `git`.
    pub(crate) fn new(store: Store, git: Option<Git>) -> Self {
        Self {
            store,
            git,
            file_cache: RwLock::new(HashMap::new()),
        }
    }

    /// Ensures the built-in hidden scratch workspace exists for project-free sessions.
    pub async fn ensure_scratch_workspace(&self) -> Result<Workspace> {
        ensure_scratch_workspace(&self.store).await
    }

    /// Lists all user-registered workspaces in creation order (hiding the internal scratch workspace).
    pub async fn list(&self) -> Result<Vec<Workspace>> {
        let all = self
            .store
            .workspaces()
            .list()
            .await
            .map_err(map_store_error)?;
        Ok(all
            .into_iter()
            .filter(|ws| ws.id != SCRATCH_WORKSPACE_ID)
            .collect())
    }

    /// Validates a local directory, detects whether it is a Git repository, and registers it.
    pub async fn add(&self, raw_path: &str) -> Result<Workspace> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "Workspace path cannot be empty",
            ));
        }

        let metadata = tokio::fs::metadata(trimmed).await.map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Workspace path '{trimmed}' does not exist: {err}"),
            )
        })?;
        if !metadata.is_dir() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Workspace path '{trimmed}' is not a directory"),
            ));
        }

        let canonical = tokio::fs::canonicalize(trimmed).await.map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("Failed to resolve workspace path '{trimmed}': {err}"),
            )
        })?;
        let normalized = strip_windows_verbatim(canonical);

        let existing = self
            .store
            .workspaces()
            .list()
            .await
            .map_err(map_store_error)?;
        let scratch_dir = self.store.paths().data_dir().join("scratch");
        if paths_equal(&scratch_dir, &normalized) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Cannot register Braid's internal scratch directory as a workspace",
            ));
        }
        if existing
            .iter()
            .any(|ws| ws.ssh_host_id.is_none() && paths_equal(Path::new(&ws.path), &normalized))
        {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!("Workspace '{}' is already registered", normalized.display()),
            ));
        }

        let is_git = match &self.git {
            Some(git) => git.is_repo(&normalized).await,
            None => normalized.join(".git").exists(),
        };

        let name = normalized
            .file_name()
            .map(|os| os.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| normalized.to_string_lossy().into_owned());

        let default_provider = self
            .store
            .settings()
            .get()
            .await
            .map_err(map_store_error)?
            .default_provider;

        let workspace = Workspace {
            id: Ulid::generate().to_string(),
            name,
            path: normalized.to_string_lossy().into_owned(),
            ssh_host_id: None,
            is_git,
            default_provider,
            pinned: false,
            archived: false,
            created_at: now_ms(),
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };

        self.store
            .workspaces()
            .insert(&workspace)
            .await
            .map_err(map_store_error)?;
        Ok(workspace)
    }

    /// Resolves, validates and adds a remote directory using its saved SSH host.
    pub async fn add_remote(
        &self,
        host_id: &str,
        path: &str,
        name: Option<&str>,
    ) -> Result<Workspace> {
        let ssh = ssh_for_host(&self.store, host_id).await?;
        if !ssh.host().enabled {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "SSH 主机已停用，请在设置中启用。",
            ));
        }
        let path = ssh.canonical_dir(Some(path)).await.map_err(map_ssh_error)?;
        let is_git = Git::over_ssh(ssh)
            .check_repo(Path::new(&path))
            .await
            .or_else(|err| match err {
                braid_git::GitError::NotInstalled(_) => Ok(false),
                err => Err(err),
            })
            .map_err(crate::support::map_git_error)?;
        let name = name
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .or_else(|| path.rsplit('/').next().filter(|seg| !seg.is_empty()))
            .unwrap_or(&path)
            .to_owned();
        let workspace = Workspace {
            id: Ulid::generate().to_string(),
            name,
            path,
            ssh_host_id: Some(host_id.to_owned()),
            is_git,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: now_ms(),
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        self.store
            .workspaces()
            .insert(&workspace)
            .await
            .map_err(map_store_error)?;
        Ok(workspace)
    }

    /// Updates mutable workspace metadata (display name, default provider, pinned, archived, additional paths).
    pub async fn update(&self, workspace_id: &str, mut patch: WorkspacePatch) -> Result<Workspace> {
        if is_scratch_workspace_id(workspace_id) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Cannot modify the built-in scratch workspace",
            ));
        }
        let existing = self.get(workspace_id).await?;
        if let Some(name) = patch.name {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err(BraidError::new(
                    BraidError::INVALID_PATH,
                    "项目名称不能为空",
                ));
            }
            patch.name = Some(trimmed.to_owned());
        }
        if let Some(default_provider) = patch.default_provider {
            let normalized = default_provider.and_then(|value| {
                let trimmed = value.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            });
            if let Some(provider_id) = normalized.as_deref() {
                crate::ssh::ensure_provider_target(provider_id, existing.ssh_host_id.as_deref())?;
            }
            patch.default_provider = Some(normalized);
        }
        if let Some(default_model) = patch.default_model {
            let normalized = default_model.and_then(|value| {
                let trimmed = value.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            });
            patch.default_model = Some(normalized);
        }
        let additional_paths_updated = patch.additional_paths.is_some();
        if let Some(raw_paths) = patch.additional_paths {
            let normalized_paths = self
                .validate_and_normalize_additional_paths(&existing, raw_paths)
                .await?;
            patch.additional_paths = Some(normalized_paths);
        }
        let updated = self
            .store
            .workspaces()
            .update(workspace_id, patch)
            .await
            .map_err(map_store_error)?;
        if additional_paths_updated {
            self.invalidate_file_cache(workspace_id);
        }
        Ok(updated)
    }

    async fn validate_and_normalize_additional_paths(
        &self,
        existing: &Workspace,
        raw_paths: Vec<String>,
    ) -> Result<Vec<String>> {
        let mut normalized_paths: Vec<String> = Vec::new();
        match existing.ssh_host_id.as_deref() {
            None => {
                let primary = Path::new(&existing.path);
                let scratch_dir = self.store.paths().data_dir().join("scratch");
                for raw in raw_paths {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let metadata = tokio::fs::metadata(trimmed).await.map_err(|err| {
                        BraidError::new(
                            BraidError::INVALID_PATH,
                            format!("附加目录 '{trimmed}' 不存在或无法访问：{err}"),
                        )
                    })?;
                    if !metadata.is_dir() {
                        return Err(BraidError::new(
                            BraidError::INVALID_PATH,
                            format!("附加目录 '{trimmed}' 不是文件夹"),
                        ));
                    }
                    let canonical = tokio::fs::canonicalize(trimmed).await.map_err(|err| {
                        BraidError::new(
                            BraidError::INVALID_PATH,
                            format!("无法解析附加目录 '{trimmed}'：{err}"),
                        )
                    })?;
                    let normalized = strip_windows_verbatim(canonical);
                    if paths_equal(&scratch_dir, &normalized) {
                        return Err(BraidError::new(
                            BraidError::CONFLICT,
                            "不能将 Braid 内部自由会话目录添加为附加目录",
                        ));
                    }
                    if paths_equal(primary, &normalized)
                        || normalized_paths
                            .iter()
                            .any(|seen| paths_equal(Path::new(seen), &normalized))
                    {
                        continue;
                    }
                    normalized_paths.push(normalized.to_string_lossy().into_owned());
                }
            }
            Some(host_id) => {
                if raw_paths.iter().all(|raw| raw.trim().is_empty()) {
                    return Ok(Vec::new());
                }
                let ssh = ssh_for_host(&self.store, host_id).await?;
                if !ssh.host().enabled {
                    return Err(BraidError::new(
                        BraidError::CONFLICT,
                        "SSH 主机已停用，请在设置中启用。",
                    ));
                }
                for raw in raw_paths {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let canonical = ssh
                        .canonical_dir(Some(trimmed))
                        .await
                        .map_err(map_ssh_error)?;
                    if canonical == existing.path || normalized_paths.contains(&canonical) {
                        continue;
                    }
                    normalized_paths.push(canonical);
                }
            }
        }
        Ok(normalized_paths)
    }

    /// Re-checks whether a workspace directory is currently a Git repository and persists changes.
    ///
    /// - Skips the built-in hidden scratch workspace (`__scratch__`).
    /// - On transient local I/O errors, disabled SSH hosts, or unreachable SSH hosts, preserves
    ///   the existing `is_git` value instead of clearing `true` back to `false`.
    pub async fn refresh_git(&self, workspace_id: &str) -> Result<Workspace> {
        if is_scratch_workspace_id(workspace_id) {
            return self.ensure_scratch_workspace().await;
        }
        let workspace = self.get(workspace_id).await?;

        let detected = match workspace.ssh_host_id.as_deref() {
            None => {
                let path = Path::new(&workspace.path);
                let is_dir = tokio::fs::metadata(path)
                    .await
                    .map(|meta| meta.is_dir())
                    .unwrap_or(false);
                if !is_dir {
                    None
                } else if let Some(git) = &self.git {
                    match git.check_repo(path).await {
                        Ok(is_repo) => Some(is_repo),
                        Err(braid_git::GitError::NotInstalled(_)) => {
                            Some(path.join(".git").exists())
                        }
                        Err(err) => {
                            debug!(
                                workspace_id = %workspace.id,
                                error = %err,
                                "Local git repo re-check failed; keeping stored is_git value"
                            );
                            None
                        }
                    }
                } else {
                    Some(path.join(".git").exists())
                }
            }
            Some(host_id) => match ssh_for_host(&self.store, host_id).await {
                Ok(ssh) if !ssh.host().enabled => {
                    debug!(
                        workspace_id = %workspace.id,
                        host_id = %host_id,
                        "Skipping remote git repo re-check because SSH host is disabled"
                    );
                    None
                }
                Ok(ssh) => match Git::over_ssh(ssh)
                    .check_repo(Path::new(&workspace.path))
                    .await
                {
                    Ok(is_repo) => Some(is_repo),
                    Err(err) => {
                        debug!(
                            workspace_id = %workspace.id,
                            host_id = %host_id,
                            error = %err,
                            "Remote git repo re-check failed; keeping stored is_git value"
                        );
                        None
                    }
                },
                Err(err) => {
                    debug!(
                        workspace_id = %workspace.id,
                        host_id = %host_id,
                        error = %err,
                        "SSH host unavailable during git repo re-check; keeping stored is_git value"
                    );
                    None
                }
            },
        };

        if let Some(is_git) = detected
            && is_git != workspace.is_git
        {
            return self
                .store
                .workspaces()
                .set_is_git(&workspace.id, is_git)
                .await
                .map_err(map_store_error);
        }

        Ok(workspace)
    }

    /// Removes a workspace after shutting down and deleting all tasks belonging to it.
    pub async fn remove(&self, workspace_id: &str, sessions: &SessionManager) -> Result<()> {
        if workspace_id == SCRATCH_WORKSPACE_ID {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Cannot remove the built-in scratch workspace",
            ));
        }
        let _ = self.get(workspace_id).await?;

        let tasks = sessions
            .list_tasks(Some(TaskFilter {
                workspace_id: Some(workspace_id.to_owned()),
                provider: None,
                status: None,
                archived: None,
                query: None,
            }))
            .await?;

        for task in tasks {
            sessions.delete_task(&task.id).await?;
        }

        self.file_cache.write().remove(workspace_id);
        self.store
            .workspaces()
            .delete(workspace_id)
            .await
            .map_err(map_store_error)?;
        Ok(())
    }

    /// Searches workspace files respecting `.gitignore`, with an in-memory index capped at 50k files.
    pub async fn search_files(
        &self,
        workspace_id: &str,
        query: &str,
        limit: u32,
    ) -> Result<Vec<String>> {
        if is_scratch_workspace_id(workspace_id) {
            return Ok(Vec::new());
        }
        let workspace = self.get(workspace_id).await?;
        if limit == 0 {
            return Ok(Vec::new());
        }

        let files = self.get_or_index_files(&workspace).await?;
        let needle = query.trim();
        let max = limit as usize;

        if needle.is_empty() {
            return Ok(files.iter().take(max).cloned().collect());
        }

        let mut scored: Vec<(i32, &str)> = files
            .iter()
            .filter_map(|path| fuzzy_score(path, needle).map(|score| (score, path.as_str())))
            .collect();

        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.len().cmp(&b.1.len()))
                .then_with(|| a.1.cmp(b.1))
        });

        Ok(scored
            .into_iter()
            .take(max)
            .map(|(_, path)| path.to_owned())
            .collect())
    }

    /// Invalidates the cached file index for a workspace.
    pub fn invalidate_file_cache(&self, workspace_id: &str) {
        self.file_cache.write().remove(workspace_id);
    }

    /// Opens the workspace directory in an external editor, file explorer, or terminal.
    pub async fn open_external(
        &self,
        workspace_id: &str,
        target: WorkspaceOpenTarget,
    ) -> Result<()> {
        let workspace = self.get(workspace_id).await?;
        if workspace.ssh_host_id.is_some() {
            return Err(BraidError::new(
                BraidError::NOT_IMPLEMENTED,
                "请在 SSH 主机上使用编辑器或终端打开远端目录。",
            ));
        }
        let path = PathBuf::from(&workspace.path);
        let metadata = tokio::fs::metadata(&path).await.map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!(
                    "Workspace directory '{}' is unavailable: {err}",
                    workspace.path
                ),
            )
        })?;
        if !metadata.is_dir() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                format!("Workspace path '{}' is not a directory", workspace.path),
            ));
        }

        let editor_pref = if target == WorkspaceOpenTarget::Editor {
            self.store
                .settings()
                .get()
                .await
                .map_err(map_store_error)?
                .external_editor
        } else {
            None
        };

        tokio::task::spawn_blocking(move || spawn_external(&path, target, editor_pref))
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("External launcher task panicked: {err}"),
                )
            })?
    }

    /// Opens or reveals a validated workspace target, approved local agent artifact,
    /// other registered local workspace file, transcript-referenced external file, or
    /// (when `allow_explicit_external` is true) an explicitly authorized non-sensitive local file.
    pub(crate) async fn open_task_file(
        &self,
        task: &Task,
        path: Option<&str>,
        target: FileOpenTarget,
        allow_explicit_external: bool,
    ) -> Result<Option<PathBuf>> {
        if self.get(&task.workspace_id).await?.ssh_host_id.is_some()
            || crate::ssh::provider_host(&task.provider).is_some()
        {
            return Err(BraidError::new(
                BraidError::NOT_IMPLEMENTED,
                "请在 SSH 主机上打开远端文件",
            ));
        }
        let cwd = Path::new(&task.cwd);
        let path = match path {
            Some(path) => {
                resolve_readonly_local_path_layered(
                    &self.store,
                    task,
                    path,
                    allow_explicit_external,
                )
                .await?
                .path
            }
            None => cwd.to_owned(),
        };
        let metadata = tokio::fs::metadata(&path).await.map_err(|err| {
            BraidError::new(
                BraidError::INVALID_PATH,
                format!("无法打开 {}：{err}", path.display()),
            )
        })?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(BraidError::new(
                BraidError::INVALID_PATH,
                "目标必须是文件或目录",
            ));
        }
        let editor = if target == FileOpenTarget::Editor {
            self.store
                .settings()
                .get()
                .await
                .map_err(map_store_error)?
                .external_editor
                .filter(|editor| !editor.trim().is_empty())
        } else {
            None
        };
        if target == FileOpenTarget::Editor && metadata.is_file() && editor.is_none() {
            return Ok(Some(path));
        }
        tokio::task::spawn_blocking(move || match target {
            FileOpenTarget::Editor => spawn_editor(&path, editor),
            FileOpenTarget::Explorer if metadata.is_file() => reveal_file(&path),
            FileOpenTarget::Explorer => spawn_explorer(&path),
        })
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))??;
        Ok(None)
    }

    async fn get(&self, workspace_id: &str) -> Result<Workspace> {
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

    async fn get_or_index_files(&self, workspace: &Workspace) -> Result<Arc<Vec<String>>> {
        if let Some(cached) = self.file_cache.read().get(&workspace.id)
            && cached.indexed_at.elapsed() < FILE_INDEX_TTL
        {
            return Ok(Arc::clone(&cached.files));
        }

        let files = match WorkspaceBackend::for_workspace(&self.store, workspace).await? {
            WorkspaceBackend::Local => {
                let root = PathBuf::from(&workspace.path);
                let extra_roots: Vec<PathBuf> = workspace
                    .additional_paths
                    .iter()
                    .map(PathBuf::from)
                    .collect();
                tokio::task::spawn_blocking(move || {
                    scan_workspace_roots(&root, &extra_roots, MAX_INDEXED_FILES)
                })
                .await
                .map_err(|err| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        format!("File indexing task failed: {err}"),
                    )
                })??
            }
            WorkspaceBackend::Remote(ssh) => {
                let mut files = ssh
                    .list_files(&workspace.path, MAX_INDEXED_FILES)
                    .await
                    .map_err(map_ssh_error)?;
                let mut seen: std::collections::HashSet<String> = files.iter().cloned().collect();
                for extra_dir in &workspace.additional_paths {
                    let remaining = MAX_INDEXED_FILES.saturating_sub(files.len());
                    if remaining == 0 {
                        break;
                    }
                    match ssh.list_files(extra_dir, remaining).await {
                        Ok(extra_files) => {
                            let prefix = extra_dir.trim_end_matches('/');
                            for rel in extra_files {
                                let full = if prefix.is_empty() {
                                    format!("/{rel}")
                                } else {
                                    format!("{prefix}/{rel}")
                                };
                                if seen.insert(full.clone()) {
                                    files.push(full);
                                }
                            }
                        }
                        Err(err) => {
                            debug!(
                                workspace_id = %workspace.id,
                                extra_dir = %extra_dir,
                                error = %err,
                                "Skipping unavailable remote additional directory during file indexing"
                            );
                        }
                    }
                }
                files
            }
        };

        let files = Arc::new(files);
        self.file_cache.write().insert(
            workspace.id.clone(),
            CachedFileIndex {
                files: Arc::clone(&files),
                indexed_at: Instant::now(),
            },
        );
        Ok(files)
    }
}

fn scan_workspace_roots(
    primary_root: &Path,
    extra_roots: &[PathBuf],
    max_files: usize,
) -> Result<Vec<String>> {
    let mut files = scan_workspace_files(primary_root, max_files)?;
    if extra_roots.is_empty() || files.len() >= max_files {
        return Ok(files);
    }
    let mut seen: std::collections::HashSet<String> = files.iter().cloned().collect();
    for extra_root in extra_roots {
        let remaining = max_files.saturating_sub(files.len());
        if remaining == 0 {
            break;
        }
        if !extra_root.is_dir() {
            debug!(
                extra_dir = %extra_root.display(),
                "Skipping unavailable local additional directory during file indexing"
            );
            continue;
        }
        if let Ok(extra_rel_files) = scan_workspace_files(extra_root, remaining) {
            let prefix = extra_root.to_string_lossy().replace('\\', "/");
            let prefix_trimmed = prefix.trim_end_matches('/');
            for rel in extra_rel_files {
                let full = if prefix_trimmed.is_empty() {
                    format!("/{rel}")
                } else {
                    format!("{prefix_trimmed}/{rel}")
                };
                if seen.insert(full.clone()) {
                    files.push(full);
                }
            }
        }
    }
    Ok(files)
}

fn scan_workspace_files(root: &Path, limit: usize) -> Result<Vec<String>> {
    if !root.is_dir() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("Workspace directory '{}' does not exist", root.display()),
        ));
    }

    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .parents(true)
        .filter_entry(|entry| !is_git_metadata_dir(entry));

    let mut files = Vec::new();
    for entry in builder.build() {
        let Ok(entry) = entry else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            let normalized = normalize_rel_posix(rel);
            if !normalized.is_empty() {
                files.push(normalized);
                if files.len() >= limit {
                    break;
                }
            }
        }
    }

    files.sort();
    Ok(files)
}

fn is_git_metadata_dir(entry: &ignore::DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    let is_dir = entry.file_type().is_some_and(|ft| ft.is_dir());
    if !is_dir {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    if cfg!(windows) {
        name.eq_ignore_ascii_case(".git")
    } else {
        name == ".git"
    }
}

fn normalize_rel_posix(rel: &Path) -> String {
    rel.components()
        .filter_map(|comp| match comp {
            std::path::Component::Normal(seg) => Some(seg.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Scores a fuzzy subsequence match of `query` against `candidate` (higher is better).
///
/// Evaluates both the full path and the basename alone (with a basename bonus and camelCase
/// boundary recognition) so typing `"tct"` prefers `src/components/TaskCard.tsx` over
/// scattered directory matches.
pub(crate) fn fuzzy_score(candidate: &str, query: &str) -> Option<i32> {
    let q_chars: Vec<char> = query.to_lowercase().chars().collect();
    if q_chars.is_empty() {
        return Some(0);
    }

    let basename = candidate
        .rsplit_once('/')
        .map_or(candidate, |(_, name)| name);
    let query_lower = query.to_lowercase();
    let basename_lower = basename.to_lowercase();
    let candidate_lower = candidate.to_lowercase();

    let full_score = score_subsequence(candidate, &q_chars);
    let base_score = score_subsequence(basename, &q_chars).map(|s| s + 40);

    let mut score = match (full_score, base_score) {
        (Some(a), Some(b)) => a.max(b),
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => return None,
    };

    if basename_lower == query_lower {
        score += 120;
    } else if basename_lower.starts_with(&query_lower) {
        score += 60;
    } else if basename_lower.contains(&query_lower) {
        score += 35;
    } else if candidate_lower.contains(&query_lower) {
        score += 15;
    }

    // Prefer shallower/shorter paths as a mild tiebreaker.
    score -= (candidate.chars().count().min(500) as i32) / 10;
    Some(score)
}

fn score_subsequence(text: &str, query_lower: &[char]) -> Option<i32> {
    let orig_chars: Vec<char> = text.chars().collect();
    let lower_chars: Vec<char> = text.to_lowercase().chars().collect();
    let same_len = orig_chars.len() == lower_chars.len();

    let mut qi = 0usize;
    let mut score: i32 = 0;
    let mut consecutive: i32 = 0;

    for (ci, &ch) in lower_chars.iter().enumerate() {
        if qi < query_lower.len() && ch == query_lower[qi] {
            score += 10;
            consecutive += 1;
            if consecutive > 1 {
                score += consecutive * 6;
            }
            if ci == 0 {
                score += 20;
            } else if matches!(lower_chars[ci - 1], '/' | '_' | '-' | '.' | ' ') {
                score += 14;
            } else if same_len && orig_chars[ci].is_uppercase() && orig_chars[ci - 1].is_lowercase()
            {
                // CamelCase word boundary (e.g. `C` in `TaskCard`).
                score += 14;
            }
            qi += 1;
        } else {
            consecutive = 0;
        }
    }

    (qi == query_lower.len()).then_some(score)
}

fn spawn_external(
    path: &Path,
    target: WorkspaceOpenTarget,
    editor_pref: Option<String>,
) -> Result<()> {
    match target {
        WorkspaceOpenTarget::Explorer => spawn_explorer(path),
        WorkspaceOpenTarget::Editor => spawn_editor(path, editor_pref),
        WorkspaceOpenTarget::Terminal => spawn_terminal(path),
    }
}

fn spawn_explorer(path: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        spawn_detached("explorer.exe", &[path.as_os_str()], None, false)
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &[path.as_os_str()], None, false)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        spawn_detached("xdg-open", &[path.as_os_str()], None, false)
    }
}

fn reveal_file(path: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", path.display()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|err| {
                BraidError::new(BraidError::INTERNAL, format!("无法打开资源管理器：{err}"))
            })
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached("open", &["-R".as_ref(), path.as_os_str()], None, false)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        spawn_explorer(path.parent().unwrap_or(path))
    }
}

fn spawn_editor(path: &Path, editor_pref: Option<String>) -> Result<()> {
    let Some(editor) = editor_pref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return spawn_explorer(path);
    };
    let cwd = if path.is_dir() {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    let missing = || {
        BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("找不到外部编辑器「{editor}」，请检查设置中的可执行文件路径"),
        )
    };

    #[cfg(windows)]
    {
        let resolved = resolve_windows_executable(editor).ok_or_else(missing)?;
        let resolved = std::path::absolute(resolved).map_err(|_| missing())?;
        spawn_detached(&resolved, &[path.as_os_str()], Some(cwd), true)
    }
    #[cfg(not(windows))]
    {
        spawn_detached(editor, &[path.as_os_str()], Some(cwd), false).map_err(|err| {
            if err.code == BraidError::PROVIDER_UNAVAILABLE {
                missing()
            } else {
                err
            }
        })
    }
}

fn spawn_terminal(path: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        if let Some(wt) = resolve_windows_executable("wt") {
            return spawn_detached(
                &wt,
                &[std::ffi::OsStr::new("-d"), path.as_os_str()],
                Some(path),
                false,
            );
        }
        spawn_detached(
            "cmd.exe",
            &[
                std::ffi::OsStr::new("/C"),
                std::ffi::OsStr::new("start"),
                std::ffi::OsStr::new(""),
                std::ffi::OsStr::new("/D"),
                path.as_os_str(),
                std::ffi::OsStr::new("powershell.exe"),
            ],
            Some(path),
            true,
        )
    }
    #[cfg(target_os = "macos")]
    {
        spawn_detached(
            "open",
            &[
                std::ffi::OsStr::new("-a"),
                std::ffi::OsStr::new("Terminal"),
                path.as_os_str(),
            ],
            None,
            false,
        )
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for candidate in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
            if spawn_detached(candidate, &[], Some(path), false).is_ok() {
                return Ok(());
            }
        }
        Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            "No supported terminal emulator found on PATH",
        ))
    }
}

fn spawn_detached<P: AsRef<std::ffi::OsStr>>(
    program: P,
    args: &[&std::ffi::OsStr],
    cwd: Option<&Path>,
    hide_console: bool,
) -> Result<()> {
    let mut cmd = std::process::Command::new(program.as_ref());
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    #[cfg(windows)]
    if hide_console {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = hide_console;

    cmd.spawn().map(|_| ()).map_err(|err| {
        let code = if err.kind() == std::io::ErrorKind::NotFound {
            BraidError::PROVIDER_UNAVAILABLE
        } else {
            BraidError::INTERNAL
        };
        BraidError::new(
            code,
            format!(
                "Failed to launch '{}': {err}",
                program.as_ref().to_string_lossy()
            ),
        )
    })
}

#[cfg(windows)]
fn resolve_windows_executable(program: &str) -> Option<PathBuf> {
    let direct = PathBuf::from(program);
    if direct.is_file() {
        return Some(direct);
    }
    let path_var = std::env::var_os("PATH")?;
    let has_ext = direct.extension().is_some();
    let exts: &[&str] = if has_ext {
        &[""]
    } else {
        &[".exe", ".cmd", ".bat"]
    };
    for dir in std::env::split_paths(&path_var) {
        for ext in exts {
            let candidate = dir.join(format!("{program}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_score_ranks_basename_and_exact_matches_highest() {
        let exact = fuzzy_score("src/components/TaskCard.tsx", "TaskCard.tsx").unwrap();
        let prefix = fuzzy_score("src/components/TaskCard.tsx", "taskcard").unwrap();
        let subseq = fuzzy_score("src/components/TaskCard.tsx", "tct").unwrap();
        let distant = fuzzy_score("src/tools/cache/README.txt", "tct").unwrap();

        assert!(exact > prefix);
        assert!(prefix > subseq);
        assert!(subseq > distant);
        assert!(fuzzy_score("src/main.rs", "zzz").is_none());
        assert!(fuzzy_score("文档/中文 指南.md", "指南").is_some());
    }

    #[tokio::test]
    async fn workspace_update_validates_and_persists_metadata() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(dir.path().join("data"))
            .await
            .expect("store");
        let service = WorkspaceService::new(store.clone(), None);
        let first_dir = dir.path().join("alpha");
        let second_dir = dir.path().join("beta");
        std::fs::create_dir_all(&first_dir).expect("alpha dir");
        std::fs::create_dir_all(&second_dir).expect("beta dir");

        let first = service
            .add(&first_dir.to_string_lossy())
            .await
            .expect("add alpha");
        let second = service
            .add(&second_dir.to_string_lossy())
            .await
            .expect("add beta");

        let blank_err = service
            .update(
                &second.id,
                WorkspacePatch {
                    name: Some("   ".into()),
                    ..Default::default()
                },
            )
            .await
            .expect_err("blank name rejected");
        assert_eq!(blank_err.code, BraidError::INVALID_PATH);

        let host_err = service
            .update(
                &second.id,
                WorkspacePatch {
                    default_provider: Some(Some("ssh:dev:codex".into())),
                    ..Default::default()
                },
            )
            .await
            .expect_err("remote provider on local workspace rejected");
        assert_eq!(host_err.code, BraidError::CONFLICT);

        let scratch_err = service
            .update(
                SCRATCH_WORKSPACE_ID,
                WorkspacePatch {
                    pinned: Some(true),
                    ..Default::default()
                },
            )
            .await
            .expect_err("scratch workspace cannot be modified");
        assert_eq!(scratch_err.code, BraidError::CONFLICT);

        let updated = service
            .update(
                &second.id,
                WorkspacePatch {
                    name: Some("  核心项目  ".into()),
                    default_provider: Some(Some("codex".into())),
                    pinned: Some(true),
                    archived: Some(false),
                    ..Default::default()
                },
            )
            .await
            .expect("update beta");
        assert_eq!(updated.name, "核心项目");
        assert_eq!(updated.default_provider.as_deref(), Some("codex"));
        assert!(updated.pinned);
        assert!(!updated.archived);

        let listed = service.list().await.expect("list");
        assert_eq!(listed[0].id, second.id);
        assert_eq!(listed[1].id, first.id);

        let cleared = service
            .update(
                &second.id,
                WorkspacePatch {
                    default_provider: Some(None),
                    archived: Some(true),
                    ..Default::default()
                },
            )
            .await
            .expect("clear default_provider and archive");
        assert_eq!(cleared.default_provider, None);
        assert!(cleared.pinned);
        assert!(cleared.archived);
    }

    #[tokio::test]
    async fn workspace_additional_paths_validate_dedupe_index_and_clear() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Store::open_in(dir.path().join("data"))
            .await
            .expect("store");
        let service = WorkspaceService::new(store.clone(), None);
        let primary_dir = dir.path().join("主项目");
        let extra_a = dir.path().join("公共 脚本");
        let extra_b = dir.path().join("docs");
        let regular_file = dir.path().join("note.txt");
        std::fs::create_dir_all(&primary_dir).expect("primary dir");
        std::fs::create_dir_all(&extra_a).expect("extra_a dir");
        std::fs::create_dir_all(&extra_b).expect("extra_b dir");
        std::fs::write(primary_dir.join("main.rs"), "fn main() {}").expect("main.rs");
        std::fs::write(extra_a.join("helper.py"), "print(1)").expect("helper.py");
        std::fs::write(extra_b.join("guide.md"), "# Guide").expect("guide.md");
        std::fs::write(&regular_file, "not a dir").expect("file");

        let ws = service
            .add(&primary_dir.to_string_lossy())
            .await
            .expect("add primary");
        assert!(ws.additional_paths.is_empty());

        // Populate file index cache first with only primary dir.
        let before_files = service
            .search_files(&ws.id, "", 50)
            .await
            .expect("search before");
        assert_eq!(before_files, vec!["main.rs"]);

        // Reject missing path and regular file.
        let missing_err = service
            .update(
                &ws.id,
                WorkspacePatch {
                    additional_paths: Some(vec![
                        dir.path().join("does-not-exist").to_string_lossy().into(),
                    ]),
                    ..Default::default()
                },
            )
            .await
            .expect_err("missing dir rejected");
        assert_eq!(missing_err.code, BraidError::INVALID_PATH);

        let file_err = service
            .update(
                &ws.id,
                WorkspacePatch {
                    additional_paths: Some(vec![regular_file.to_string_lossy().into()]),
                    ..Default::default()
                },
            )
            .await
            .expect_err("regular file rejected");
        assert_eq!(file_err.code, BraidError::INVALID_PATH);

        // Add additional directories: duplicates of primary and repeated entries are deduplicated.
        let updated = service
            .update(
                &ws.id,
                WorkspacePatch {
                    additional_paths: Some(vec![
                        primary_dir.to_string_lossy().into(),
                        extra_a.to_string_lossy().into(),
                        extra_a.to_string_lossy().into(),
                        extra_b.to_string_lossy().into(),
                    ]),
                    ..Default::default()
                },
            )
            .await
            .expect("attach additional dirs");
        assert_eq!(updated.additional_paths.len(), 2);

        // Cache was invalidated automatically: search now finds files in primary + additional dirs.
        let after_add = service
            .search_files(&ws.id, "", 50)
            .await
            .expect("search after add");
        assert!(after_add.iter().any(|p| p == "main.rs"));
        assert!(after_add.iter().any(|p| p.ends_with("/helper.py")));
        assert!(after_add.iter().any(|p| p.ends_with("/guide.md")));

        // Removing one additional directory updates index immediately without touching disk.
        let narrowed = service
            .update(
                &ws.id,
                WorkspacePatch {
                    additional_paths: Some(vec![updated.additional_paths[0].clone()]),
                    ..Default::default()
                },
            )
            .await
            .expect("remove one additional dir");
        assert_eq!(narrowed.additional_paths.len(), 1);
        assert!(extra_b.join("guide.md").exists());
        let after_narrow = service
            .search_files(&ws.id, "", 50)
            .await
            .expect("search after narrow");
        assert!(after_narrow.iter().any(|p| p.ends_with("/helper.py")));
        assert!(!after_narrow.iter().any(|p| p.ends_with("/guide.md")));

        // Clearing all additional directories works cleanly.
        let cleared = service
            .update(
                &ws.id,
                WorkspacePatch {
                    additional_paths: Some(Vec::new()),
                    ..Default::default()
                },
            )
            .await
            .expect("clear additional dirs");
        assert!(cleared.additional_paths.is_empty());
        let after_clear = service
            .search_files(&ws.id, "", 50)
            .await
            .expect("search after clear");
        assert_eq!(after_clear, vec!["main.rs"]);
    }
}
