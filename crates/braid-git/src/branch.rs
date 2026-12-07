//! Local Git branch listing, checkout, and creation without discarding user changes.

use std::path::Path;

use braid_protocol::GitBranchList;

use crate::git::{command_message, trim_line};
use crate::{Git, GitError, Result};

impl Git {
    /// Lists all local branches in `repo` sorted by most recent commit, with the current
    /// checked-out branch placed first, along with detached HEAD and dirty-tree status.
    pub async fn list_branches(&self, repo: &Path) -> Result<GitBranchList> {
        let root = self.repo_root(repo).await?;
        let current = self.current_branch_short(&root).await;
        let detached_head = if current.is_none() {
            self.detached_head_short(&root).await
        } else {
            None
        };

        let output = self
            .output_checked(
                &root,
                &[
                    "for-each-ref",
                    "--sort=-committerdate",
                    "--format=%(refname:short)",
                    "refs/heads",
                ],
                None,
            )
            .await?;

        let mut branches = parse_branch_lines(&output.stdout);
        if let Some(cur) = &current {
            if let Some(pos) = branches.iter().position(|b| b == cur) {
                if pos > 0 {
                    let active = branches.remove(pos);
                    branches.insert(0, active);
                }
            } else {
                // Unborn initial branch (empty repository with no commits yet).
                branches.insert(0, cur.clone());
            }
        }

        let is_dirty = self.has_uncommitted_changes(&root).await?;
        Ok(GitBranchList {
            current,
            detached_head,
            branches,
            is_dirty,
        })
    }

    /// Switches `repo` to an existing local branch (`create == false`) or creates and checks
    /// out a new local branch from current `HEAD` (`create == true`), returning the refreshed
    /// [`GitBranchList`]. Never forces checkout or discards uncommitted user edits.
    pub async fn checkout_branch(
        &self,
        repo: &Path,
        branch: &str,
        create: bool,
    ) -> Result<GitBranchList> {
        let root = self.repo_root(repo).await?;
        self.validate_branch_name(&root, branch).await?;

        let exists = self.local_branch_exists(&root, branch).await?;
        if create {
            if exists {
                return Err(GitError::BranchAlreadyExists(branch.to_owned()));
            }
            let output = self
                .output_raw(&root, &["checkout", "-b", branch], None)
                .await?;
            if !output.status.success() {
                return Err(GitError::CheckoutFailed {
                    branch: branch.to_owned(),
                    message: format_checkout_failure(&command_message(&output)),
                });
            }
        } else {
            if !exists {
                return Err(GitError::BranchNotFound(branch.to_owned()));
            }
            if self.current_branch_short(&root).await.as_deref() == Some(branch) {
                return self.list_branches(&root).await;
            }
            let output = self.output_raw(&root, &["checkout", branch], None).await?;
            if !output.status.success() {
                return Err(GitError::CheckoutFailed {
                    branch: branch.to_owned(),
                    message: format_checkout_failure(&command_message(&output)),
                });
            }
        }

        self.list_branches(&root).await
    }

    /// Verifies that `base` is a safe branch or commit reference resolvable in `repo`.
    pub async fn verify_base_ref(&self, repo: &Path, base: &str) -> Result<()> {
        let root = self.repo_root(repo).await?;
        let trimmed = base.trim();
        if trimmed.is_empty() || trimmed != base || trimmed.starts_with('-') {
            return Err(GitError::InvalidBranch(base.to_owned()));
        }
        if trimmed == "HEAD" {
            return Ok(());
        }
        self.validate_branch_name(&root, trimmed).await?;
        if !self.local_branch_exists(&root, trimmed).await? {
            let spec = format!("{trimmed}^{{commit}}");
            let rev = self
                .output_raw(&root, &["rev-parse", "--verify", "--quiet", &spec], None)
                .await?;
            if !rev.status.success() {
                return Err(GitError::BranchNotFound(trimmed.to_owned()));
            }
        }
        Ok(())
    }

    async fn local_branch_exists(&self, root: &Path, branch: &str) -> Result<bool> {
        let full_ref = format!("refs/heads/{branch}");
        let output = self
            .output_raw(root, &["show-ref", "--verify", "--quiet", &full_ref], None)
            .await?;
        Ok(output.status.success())
    }

    async fn detached_head_short(&self, root: &Path) -> Option<String> {
        let output = self
            .output_raw(root, &["rev-parse", "--short", "--verify", "HEAD"], None)
            .await
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let sha = String::from_utf8(trim_line(&output.stdout).to_vec()).ok()?;
        if sha.is_empty() { None } else { Some(sha) }
    }
}

fn parse_branch_lines(stdout: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn format_checkout_failure(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("would be overwritten")
        || lower.contains("local changes")
        || lower.contains("untracked working tree files")
    {
        return format!(
            "工作区存在未提交改动，切换会覆盖本地修改，请先提交或暂存后再切换（{raw}）"
        );
    }
    if lower.contains("already used by worktree") {
        return format!(
            "该分支已被其他 worktree 检出，请先切换目标或直接基于该分支新建 worktree（{raw}）"
        );
    }
    raw.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_branch_lines_trimming_crlf_and_blanks() {
        let raw = "feat/a\r\nmain\n\n  fix/中文分支  \r\n".as_bytes();
        assert_eq!(
            parse_branch_lines(raw),
            vec!["feat/a", "main", "fix/中文分支"]
        );
    }

    #[test]
    fn formats_dirty_checkout_failure_with_readable_chinese_hint() {
        let msg = format_checkout_failure(
            "error: Your local changes to the following files would be overwritten by checkout",
        );
        assert!(msg.contains("工作区存在未提交改动"));
    }
}
