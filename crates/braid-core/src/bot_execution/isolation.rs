//! Pre-launch host matching, provider readiness checks, and managed isolation invariants.

use std::path::Path;

use braid_protocol::{ApprovalPolicy, BotTarget, ProviderStatus, Task, Workspace};
use braid_store::Store;

use crate::bot_execution::error::{BotExecutionError, BotExecutionResult};
use crate::provider::SessionSpec;
use crate::registry::ProviderRegistry;
use crate::ssh::{normalize_posix_path, provider_host};
use crate::support::paths_equal;
use crate::workspace::is_scratch_workspace_id;
use crate::worktree::is_valid_git_commit_oid;

/// Strictly verifies workspace binding, SSH host alignment, and target provider readiness
/// without ever substituting another provider or falling back across hosts.
pub async fn validate_workspace_and_target(
    store: &Store,
    registry: &ProviderRegistry,
    workspace_id: &str,
    expected_ssh_host_id: Option<&str>,
    target: &BotTarget,
) -> BotExecutionResult<Workspace> {
    if workspace_id.trim().is_empty() || is_scratch_workspace_id(workspace_id) {
        return Err(BotExecutionError::WorkspaceNotGit {
            detail: "托管 Bot 步骤必须绑定已注册的 Git 工作区，禁止使用临时工作区。".into(),
        });
    }

    let workspace = store.workspaces().get(workspace_id).await?.ok_or_else(|| {
        BotExecutionError::WorkspaceMissing {
            workspace_id: workspace_id.to_owned(),
        }
    })?;

    if !workspace.is_git {
        return Err(BotExecutionError::WorkspaceNotGit {
            detail: format!(
                "工作区 '{}' 不是 Git 仓库，托管 Bot 禁止回退到原工作目录。",
                workspace.name
            ),
        });
    }

    if workspace.ssh_host_id.as_deref() != expected_ssh_host_id {
        return Err(BotExecutionError::WorkspaceHostMismatch {
            detail: "工作区绑定主机与 Bot 配置主机不一致，已拒绝派发。".into(),
        });
    }

    validate_target_host_match(&target.provider, workspace.ssh_host_id.as_deref())?;

    if let Some(host_id) = workspace.ssh_host_id.as_deref() {
        let host = store.ssh_hosts().get(host_id).await?.ok_or_else(|| {
            BotExecutionError::TargetUnavailable {
                detail: format!("工作区绑定的 SSH 主机 '{host_id}' 已删除或不存在。"),
            }
        })?;
        if !host.enabled {
            return Err(BotExecutionError::TargetUnavailable {
                detail: format!("工作区绑定的 SSH 主机 '{}' 已停用。", host.name),
            });
        }
    }

    if !registry.is_enabled(&target.provider) {
        return Err(BotExecutionError::TargetUnavailable {
            detail: format!(
                "目标 Provider '{}' 已停用，托管 Bot 不会自动切换其他 Provider。",
                target.provider
            ),
        });
    }

    let _activity = registry.try_activity(&target.provider).map_err(|err| {
        BotExecutionError::TargetUnavailable {
            detail: err.message,
        }
    })?;

    registry
        .get(&target.provider)
        .map_err(|err| BotExecutionError::TargetUnavailable {
            detail: err.message,
        })?;

    let info = registry
        .cached_or_probe(&target.provider)
        .await
        .map_err(|err| BotExecutionError::TargetUnavailable {
            detail: err.message,
        })?;

    if info.status != ProviderStatus::Ready {
        return Err(BotExecutionError::TargetUnavailable {
            detail: format!(
                "目标 Provider '{}' 当前不可用（状态：{:?}），托管 Bot 不会自动切换其他 Provider。",
                target.provider, info.status
            ),
        });
    }

    Ok(workspace)
}

/// Strictly checks that `provider_id` lives on the exact same host as `workspace_ssh_host_id`.
///
/// Rejects local-vs-SSH mismatches, cross-SSH-host mismatches, and malformed `ssh:` provider IDs.
pub fn validate_target_host_match(
    provider_id: &str,
    workspace_ssh_host_id: Option<&str>,
) -> BotExecutionResult<()> {
    let trimmed = provider_id.trim();
    if trimmed.is_empty() {
        return Err(BotExecutionError::TargetUnavailable {
            detail: "目标 Provider 标识为空。".into(),
        });
    }
    if trimmed.starts_with("ssh:") {
        let Some(target_host) = provider_host(trimmed) else {
            return Err(BotExecutionError::TargetHostMismatch {
                detail: format!("无效的 SSH Provider 标识 '{trimmed}'。"),
            });
        };
        if workspace_ssh_host_id != Some(target_host) {
            return Err(BotExecutionError::TargetHostMismatch {
                detail: "目标 Provider 所在 SSH 主机与工作区主机不一致，禁止跨主机派发。".into(),
            });
        }
        return Ok(());
    }

    if workspace_ssh_host_id.is_some() {
        return Err(BotExecutionError::TargetHostMismatch {
            detail: "远端 SSH 工作区禁止使用本机 Provider，已拒绝跨主机派发。".into(),
        });
    }
    Ok(())
}

/// Verifies every mandatory isolation invariant for a managed Bot first turn before
/// launching a provider session:
///
/// 1. `ApprovalPolicy::Ask` on both [`Task`] and [`SessionSpec`] (never inherits `FullAuto` or `AutoEdit`).
/// 2. `SessionSpec.additional_dirs` is strictly empty (never inherits `workspace.additional_paths`).
/// 3. Task has an attached `WorktreeInfo` whose `base_commit` matches `expected_base_commit`.
/// 4. Task `cwd`, `SessionSpec.cwd`, and worktree path are strictly distinct from `workspace_path`.
pub fn verify_managed_session_isolation(
    task: &Task,
    spec: &SessionSpec,
    workspace_path: &str,
    expected_base_commit: &str,
    is_remote: bool,
) -> BotExecutionResult<()> {
    if task.approval_policy != ApprovalPolicy::Ask || spec.approval_policy != ApprovalPolicy::Ask {
        return Err(BotExecutionError::IsolationViolation {
            detail: "托管 Bot 首轮必须固定使用 Ask 审批策略，已拒绝非 Ask 策略启动。".into(),
        });
    }

    if !spec.additional_dirs.is_empty() {
        return Err(BotExecutionError::IsolationViolation {
            detail: "托管 Bot 首轮禁止透传工作区 additional_dirs，已拒绝启动。".into(),
        });
    }

    let Some(wt) = task.worktree.as_ref() else {
        return Err(BotExecutionError::IsolationViolation {
            detail: "托管 Bot 首轮缺少独立 Git Worktree，禁止回退原工作目录。".into(),
        });
    };

    if !is_valid_git_commit_oid(expected_base_commit)
        || !wt.base_commit.eq_ignore_ascii_case(expected_base_commit)
    {
        return Err(BotExecutionError::IsolationViolation {
            detail: "托管 Bot Worktree 基线提交与 Run 固定 baseCommit 不一致，已拒绝启动。".into(),
        });
    }

    let spec_cwd_text = spec.cwd.to_string_lossy();
    let isolated = if is_remote {
        let ws = normalize_posix_path(workspace_path);
        let wt_path = normalize_posix_path(&wt.path);
        let task_cwd = normalize_posix_path(&task.cwd);
        let spec_cwd = normalize_posix_path(&spec_cwd_text);
        wt_path != ws && task_cwd != ws && spec_cwd != ws && spec_cwd == task_cwd
    } else {
        let ws = Path::new(workspace_path);
        let wt_path = Path::new(&wt.path);
        let task_cwd = Path::new(&task.cwd);
        !paths_equal(wt_path, ws)
            && !paths_equal(task_cwd, ws)
            && !paths_equal(&spec.cwd, ws)
            && paths_equal(&spec.cwd, task_cwd)
    };

    if !isolated {
        return Err(BotExecutionError::IsolationViolation {
            detail: "托管 Bot 工作目录与源工作区未隔离，已拒绝启动。".into(),
        });
    }

    Ok(())
}
