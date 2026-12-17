//! Local origin inspection and confirmed branch publication.
use crate::{Git, GitError, Result};
use braid_protocol::GitBranchTarget;
use std::path::Path;

fn repository(raw: &str) -> Option<String> {
    let raw = raw.trim_end_matches(['\r', '\n']);
    let path = [
        "https://github.com/",
        "git@github.com:",
        "ssh://git@github.com/",
    ]
    .into_iter()
    .find_map(|prefix| raw.strip_prefix(prefix))?
    .trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, name) = path.split_once('/')?;
    for part in [owner, name] {
        if part.is_empty()
            || part.starts_with('-')
            || matches!(part, "." | "..")
            || !part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return None;
        }
    }
    Some(path.into())
}

impl Git {
    /// Only accept a single GitHub push destination identical to the fetch repository.
    pub async fn github_origin(&self, cwd: &Path) -> Option<String> {
        if self.is_remote() {
            return None;
        }
        let fetch = self
            .output_checked(cwd, &["remote", "get-url", "origin"], None)
            .await
            .ok()?;
        let repo = repository(std::str::from_utf8(&fetch.stdout).ok()?)?;
        let push = self
            .output_checked(
                cwd,
                &["remote", "get-url", "--push", "--all", "origin"],
                None,
            )
            .await
            .ok()?;
        let target = repository(std::str::from_utf8(&push.stdout).ok()?)?;
        (repo == target).then_some(repo)
    }

    /// Validate a literal branch name (including a user-entered PR base).
    pub async fn check_literal_branch(&self, cwd: &Path, name: &str) -> Result<()> {
        if name.contains("@{") || name.chars().any(char::is_control) {
            return Err(GitError::InvalidBranch(name.into()));
        }
        self.validate_branch_name(cwd, name).await
    }

    /// Snapshot the active local branch, repository and commit for the dialog.
    pub async fn github_target(&self, cwd: &Path, repository: String) -> Result<GitBranchTarget> {
        let branch = self
            .current_branch_short(cwd)
            .await
            .ok_or_else(|| GitError::InvalidBranch("HEAD".into()))?;
        self.check_literal_branch(cwd, &branch).await?;
        let head = self
            .output_checked(cwd, &["rev-parse", "--verify", "HEAD"], None)
            .await?;
        Ok(GitBranchTarget {
            repository,
            branch,
            head: String::from_utf8_lossy(&head.stdout).trim().into(),
        })
    }

    /// Recent commits not yet reachable from cached origin refs.
    pub async fn commits_ahead(&self, cwd: &Path) -> Result<Vec<String>> {
        let out = self
            .output_checked(
                cwd,
                &[
                    "log",
                    "--no-color",
                    "-20",
                    "--oneline",
                    "HEAD",
                    "--not",
                    "--remotes=origin",
                    "--",
                ],
                None,
            )
            .await?;
        Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|s| s.chars().take(240).collect())
            .collect())
    }

    /// Push only the explicitly reviewed local branch, without forcing or publishing tags.
    pub async fn push_confirmed(&self, cwd: &Path, expected: &GitBranchTarget) -> Result<()> {
        let stale = || {
            GitError::InvalidOutput("Origin or branch changed, refresh and confirm again".into())
        };
        let repo = self.github_origin(cwd).await.ok_or_else(stale)?;
        if &self.github_target(cwd, repo).await? != expected {
            return Err(stale());
        }
        let branch = format!("refs/heads/{}", expected.branch);
        let out = self
            .output_raw(
                cwd,
                &[
                    "push",
                    "--no-follow-tags",
                    "--recurse-submodules=no",
                    "-u",
                    "--",
                    "origin",
                    &branch,
                ],
                None,
            )
            .await?;
        if !out.status.success() {
            // Push stderr can include credentials embedded in a transport URL.
            return Err(GitError::Command {
                command: "git push".into(),
                message: "Push rejected. Check permissions and remote changes.".into(),
            });
        }
        Ok(())
    }
}

#[test]
fn origin_is_exact_and_single() {
    for raw in [
        "git@github.com:owner/repo.git",
        "https://github.com/owner/repo",
        "ssh://git@github.com/owner/repo.git\n",
    ] {
        assert_eq!(repository(raw).as_deref(), Some("owner/repo"));
    }
    for raw in [
        "https://github.com.evil/a/b",
        "https://token@github.com/a/b",
        "https://github.com/a/b\nother",
        "git@github.com:-a/b",
        "https://github.com/a/b/c",
    ] {
        assert!(repository(raw).is_none());
    }
}
