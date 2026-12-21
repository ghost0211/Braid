//! Resolves local and SSH workspaces without interpreting POSIX paths on the desktop host.

use std::path::Path;

use braid_git::{Git, ssh::valid_relative_path};
use braid_protocol::{Task, Workspace};
use braid_store::Store;

use crate::error::{BraidError, Result};
use crate::ssh::{Ssh, map_ssh_error, normalize_posix_path};
use crate::support::map_store_error;

pub(crate) enum WorkspaceBackend {
    Local,
    Remote(Ssh),
}

impl WorkspaceBackend {
    pub(crate) async fn for_workspace(store: &Store, workspace: &Workspace) -> Result<Self> {
        match &workspace.ssh_host_id {
            Some(id) => Ok(Self::Remote(ssh_for_host(store, id).await?)),
            None => Ok(Self::Local),
        }
    }

    pub(crate) async fn for_task(store: &Store, task: &Task) -> Result<Self> {
        let workspace = store
            .workspaces()
            .get(&task.workspace_id)
            .await
            .map_err(map_store_error)?
            .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, "任务所属工作区不存在。"))?;
        if let Some(host_id) = workspace
            .ssh_host_id
            .as_deref()
            .or_else(|| crate::ssh::provider_host(&task.provider))
        {
            return Ok(Self::Remote(ssh_for_host(store, host_id).await?));
        }
        Ok(Self::Local)
    }

    pub(crate) fn git(&self, local: Option<&Git>) -> Result<Git> {
        match self {
            Self::Remote(ssh) => Ok(Git::over_ssh(ssh.clone())),
            Self::Local => local.cloned().ok_or_else(|| {
                BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    "Git executable is not available on this system",
                )
            }),
        }
    }
}

pub(crate) async fn ssh_for_host(store: &Store, id: &str) -> Result<Ssh> {
    let host = store
        .ssh_hosts()
        .get(id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                "SSH 主机已删除或不存在，请在设置中检查远程主机。",
            )
        })?;
    Ssh::new(host).map_err(map_ssh_error)
}

/// Checks segment boundaries with POSIX case and separator rules.
pub(crate) fn posix_strip_prefix<'a>(path: &'a str, root: &str) -> Option<&'a str> {
    if path == root {
        Some("")
    } else {
        path.strip_prefix(root.trim_end_matches('/'))?
            .strip_prefix('/')
    }
}

pub(crate) fn remote_file_relative(cwd: &str, path: &str) -> Result<String> {
    let invalid = || BraidError::new(BraidError::INVALID_PATH, "文件路径必须位于远端工作区内。");
    let path = if path.starts_with('/') {
        posix_strip_prefix(path, cwd).ok_or_else(invalid)?
    } else {
        path
    };
    if path.split('/').any(|part| part == "..") || path.contains('\0') {
        return Err(invalid());
    }
    let relative = normalize_posix_path(path);
    if valid_relative_path(&relative) {
        Ok(relative)
    } else {
        Err(invalid())
    }
}

pub(crate) fn remote_repo_relative(cwd: &str, root: &Path, path: &str) -> Result<String> {
    let relative = remote_file_relative(cwd, path)?;
    let root = root.to_str().unwrap_or_default();
    let subdir = posix_strip_prefix(cwd, root)
        .ok_or_else(|| BraidError::new(BraidError::INVALID_PATH, "远端任务目录不在仓库内。"))?;
    // Git summaries return paths relative to the repo root even when cwd is a subdirectory.
    if subdir.is_empty()
        || (!path.starts_with('/')
            && posix_strip_prefix(&relative, subdir).is_some_and(|tail| !tail.is_empty()))
    {
        Ok(relative)
    } else {
        Ok(format!("{subdir}/{relative}"))
    }
}
