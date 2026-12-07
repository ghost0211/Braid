//! Git worktree creation, listing, removal, commits, conflict detection, and safe merges.

use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_protocol::{MergeStrategy, WorktreeInfo};

use crate::git::{command_message, git_path, paths_equal, trim_line};
use crate::{Git, GitError, Result, ssh::path_text};

/// One entry returned by [`Git::worktree_list`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeEntry {
    /// Filesystem root of the worktree.
    pub path: PathBuf,
    /// Checked-out commit OID, when available.
    pub head: Option<String>,
    /// Checked-out local branch name (without `refs/heads/`), or `None` if detached/bare.
    pub branch: Option<String>,
    /// Whether this entry is a bare repository root.
    pub is_bare: bool,
    /// Whether HEAD is detached.
    pub is_detached: bool,
    /// Whether the worktree is locked.
    pub is_locked: bool,
    /// Whether Git marks this worktree as prunable (for example, directory missing).
    pub is_prunable: bool,
}

/// Summary returned after [`Git::merge_into`] completes cleanly.
#[derive(Debug, Clone, PartialEq)]
pub struct MergeOutcome {
    /// Merge strategy applied.
    pub strategy: MergeStrategy,
    /// Target branch in the source working tree (`None` if detached HEAD).
    pub target_branch: Option<String>,
    /// Worktree branch that was merged.
    pub source_branch: String,
    /// Resulting HEAD commit OID in the source working tree.
    pub commit: String,
    /// `true` when the branch had no net changes to merge into target HEAD.
    pub already_up_to_date: bool,
}

impl Git {
    /// Creates a new linked worktree at `path` on a newly created branch `branch`
    /// starting from `base` (such as `"HEAD"` or a branch/commit reference).
    pub async fn worktree_add(
        &self,
        repo: &Path,
        path: &Path,
        branch: &str,
        base: &str,
    ) -> Result<WorktreeInfo> {
        let root = self.repo_root(repo).await?;
        self.validate_branch_name(&root, branch).await?;

        let base_ref = base.trim();
        if base_ref.is_empty() {
            return Err(GitError::InvalidBranch(base.to_owned()));
        }

        let base_commit = self.resolve_commit(&root, base_ref).await?;
        let base_branch = self
            .resolve_base_branch(&root, base_ref, &base_commit)
            .await;

        if let Some(ssh) = &self.ssh {
            let text = path_text(path)?;
            let output = ssh
                .output(
                    r#"
if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi
mkdir -p "${1%/*}"
"#,
                    &[text],
                )
                .await?;
            match output.status.code() {
                Some(0) => {}
                Some(17) => return Err(GitError::WorktreeExists(path.to_path_buf())),
                _ => {
                    return Err(GitError::Command {
                        command: "create worktree directory".into(),
                        message: command_message(&output),
                    });
                }
            }
        } else {
            if tokio::fs::try_exists(path).await.unwrap_or(false) {
                return Err(GitError::WorktreeExists(path.to_path_buf()));
            }
            if let Some(parent) = path.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
        }

        let args = [
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("-b"),
            OsStr::new(branch),
            path.as_os_str(),
            OsStr::new(&base_commit),
        ];
        self.output_checked_os(&root, &args, None).await?;

        let resolved_path = if let Some(ssh) = &self.ssh {
            match ssh.canonical_dir(Some(path_text(path)?)).await {
                Ok(remote) => PathBuf::from(remote),
                Err(_) => path.to_path_buf(),
            }
        } else {
            canonical_or_raw(path).await
        };

        Ok(WorktreeInfo {
            path: resolved_path.to_string_lossy().into_owned(),
            branch: branch.to_owned(),
            base_branch,
            base_commit,
        })
    }

    /// Lists all worktrees (main + linked) registered for `repo`.
    pub async fn worktree_list(&self, repo: &Path) -> Result<Vec<WorktreeEntry>> {
        let root = self.repo_root(repo).await?;
        let output = self
            .output_checked(&root, &["worktree", "list", "--porcelain", "-z"], None)
            .await?;
        parse_worktree_list(&output.stdout)
    }

    /// Prunes stale worktree administrative files whose directories no longer exist.
    pub async fn worktree_prune(&self, repo: &Path) -> Result<()> {
        let root = self.repo_root(repo).await?;
        self.output_checked(&root, &["worktree", "prune"], None)
            .await?;
        Ok(())
    }

    /// Removes a linked worktree registered under `repo`.
    ///
    /// When `force` is `true`, uncommitted or untracked changes inside the worktree
    /// are discarded (`git worktree remove --force`). If the directory was already
    /// removed on disk, prunes stale Git metadata cleanly.
    pub async fn worktree_remove(&self, repo: &Path, path: &Path, force: bool) -> Result<()> {
        let root = self.repo_root(repo).await?;
        if let Some(ssh) = &self.ssh {
            let target = path_text(path)?;
            let root_text = path_text(&root)?;
            if target == root_text {
                return Err(GitError::InvalidPath(
                    "cannot remove the main repository working tree".into(),
                ));
            }
            let mut args = vec!["worktree", "remove"];
            if force {
                args.push("--force");
            }
            args.extend(["--", target]);
            if let Err(error) = self.output_checked(&root, &args, None).await {
                let output = ssh
                    .output(r#"test ! -e "$1" && test ! -L "$1""#, &[target])
                    .await?;
                if !output.status.success() {
                    return Err(error);
                }
                self.output_checked(&root, &["worktree", "prune", "--expire", "now"], None)
                    .await?;
            }
            let _ = ssh
                .output(r#"rmdir "${1%/*}" 2>/dev/null || :"#, &[target])
                .await;
            return Ok(());
        }
        let canonical_root = canonical_or_raw(&root).await;
        let canonical_target = canonical_or_raw(path).await;
        if paths_equal(&canonical_root, &canonical_target) {
            return Err(GitError::InvalidPath(
                "cannot remove the main repository working tree".into(),
            ));
        }

        let exists_on_disk = tokio::fs::try_exists(path).await.unwrap_or(false);
        if !exists_on_disk {
            let _ = self.worktree_prune(&root).await;
            return Ok(());
        }

        let mut args: Vec<&OsStr> = vec![OsStr::new("worktree"), OsStr::new("remove")];
        if force {
            args.push(OsStr::new("--force"));
        }
        args.push(path.as_os_str());

        let mut last_err = self.output_checked_os(&root, &args, None).await.err();

        // On Windows, recently exited child processes can release directory handles
        // slightly asynchronously; retry once after a short delay when forcing removal.
        if last_err.is_some() && force {
            tokio::time::sleep(Duration::from_millis(120)).await;
            last_err = self.output_checked_os(&root, &args, None).await.err();
        }

        if let Some(err) = last_err {
            // If the directory is no longer registered as a worktree, fall back to pruning.
            let still_registered = self
                .worktree_list(&root)
                .await
                .map(|entries| {
                    entries
                        .iter()
                        .any(|entry| paths_equal(&entry.path, &canonical_target))
                })
                .unwrap_or(true);
            if still_registered {
                return Err(err);
            }
            if force && tokio::fs::try_exists(path).await.unwrap_or(false) {
                tokio::fs::remove_dir_all(path).await?;
            }
        }

        let _ = self.worktree_prune(&root).await;

        // Clean up empty parent `<repo>-<hash8>` container directory when possible.
        if let Some(parent) = path.parent() {
            let _ = tokio::fs::remove_dir(parent).await;
        }

        Ok(())
    }

    /// Deletes a local branch in `repo`. Returns `Ok(true)` if deleted, or `Ok(false)` if
    /// the branch did not exist.
    pub async fn delete_branch(&self, repo: &Path, branch: &str, force: bool) -> Result<bool> {
        let root = self.repo_root(repo).await?;
        self.validate_branch_name(&root, branch).await?;

        let full_ref = format!("refs/heads/{branch}");
        let exists = self
            .output_raw(&root, &["show-ref", "--verify", "--quiet", &full_ref], None)
            .await?;
        if !exists.status.success() {
            return Ok(false);
        }

        let flag = if force { "-D" } else { "-d" };
        self.output_checked(&root, &["branch", flag, branch], None)
            .await?;
        Ok(true)
    }

    /// Stages all changes (`git add -A`) and creates a commit in `dir`, returning the new commit OID.
    pub async fn commit_all(&self, dir: &Path, message: &str) -> Result<String> {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err(GitError::InvalidOutput(
                "commit message must not be empty".into(),
            ));
        }

        let root = self.repo_root(dir).await?;
        if !self.has_uncommitted_changes(&root).await? {
            return Err(GitError::NothingToCommit);
        }

        self.output_checked(&root, &["add", "-A"], None).await?;
        self.output_checked(&root, &["commit", "-m", trimmed], None)
            .await?;

        self.resolve_commit(&root, "HEAD").await
    }

    /// Returns `true` when `dir` has staged, unstaged, or untracked non-ignored changes.
    pub async fn has_uncommitted_changes(&self, dir: &Path) -> Result<bool> {
        let root = self.repo_root(dir).await?;
        let output = self
            .output_checked(
                &root,
                &["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
                None,
            )
            .await?;
        Ok(!output.stdout.is_empty())
    }

    /// Performs an in-memory 3-way merge check between `HEAD` of `source_dir` and `branch`
    /// without modifying the working tree or index. Returns the sorted list of conflicted file paths.
    pub async fn detect_merge_conflicts(
        &self,
        source_dir: &Path,
        branch: &str,
    ) -> Result<Vec<String>> {
        let root = self.repo_root(source_dir).await?;
        self.validate_branch_name(&root, branch).await?;
        let _ = self.resolve_commit(&root, "HEAD").await?;
        let _ = self.resolve_commit(&root, branch).await?;

        let output = self
            .output_raw(
                &root,
                &[
                    "merge-tree",
                    "--write-tree",
                    "--name-only",
                    "--no-messages",
                    "-z",
                    "HEAD",
                    branch,
                ],
                None,
            )
            .await?;

        match output.status.code() {
            Some(0) => Ok(Vec::new()),
            Some(1) => parse_merge_tree_conflicts(&output.stdout),
            _ => Err(GitError::Command {
                command: format!("git merge-tree --write-tree HEAD {branch:?}"),
                message: command_message(&output),
            }),
        }
    }

    /// Merges `branch` into the current `HEAD` of `source_dir` using `strategy`.
    ///
    /// Guarantees that `source_dir` is never left in a conflicted or half-merged state:
    /// - Rejects dirty tracked state or an in-progress merge/rebase before touching anything.
    /// - Runs an in-memory conflict check (`git merge-tree --write-tree`) first.
    /// - Aborts/resets defensively if the actual Git merge fails unexpectedly.
    pub async fn merge_into(
        &self,
        source_dir: &Path,
        branch: &str,
        strategy: MergeStrategy,
    ) -> Result<MergeOutcome> {
        self.merge_into_with_message(source_dir, branch, strategy, None)
            .await
    }

    /// Same as [`Git::merge_into`] with an optional custom merge/squash commit message.
    pub async fn merge_into_with_message(
        &self,
        source_dir: &Path,
        branch: &str,
        strategy: MergeStrategy,
        message: Option<&str>,
    ) -> Result<MergeOutcome> {
        let root = self.repo_root(source_dir).await?;
        self.validate_branch_name(&root, branch).await?;
        let head_before = self.resolve_commit(&root, "HEAD").await?;
        let _ = self.resolve_commit(&root, branch).await?;

        if self.has_in_progress_operation(&root).await? || self.has_tracked_changes(&root).await? {
            return Err(GitError::DirtyWorkingTree(root));
        }

        let target_branch = self.current_branch_short(&root).await;
        let target_label = target_branch.clone().unwrap_or_else(|| "HEAD".to_owned());

        // Fast check: branch already fully contained in HEAD.
        let ancestor = self
            .output_raw(
                &root,
                &["merge-base", "--is-ancestor", branch, "HEAD"],
                None,
            )
            .await?;
        if ancestor.status.success() {
            return Ok(MergeOutcome {
                strategy,
                target_branch,
                source_branch: branch.to_owned(),
                commit: head_before,
                already_up_to_date: true,
            });
        }

        // Layer 1: zero-touch conflict preflight using `git merge-tree --write-tree`.
        let conflicts = self.detect_merge_conflicts(&root, branch).await?;
        if !conflicts.is_empty() {
            return Err(GitError::MergeConflict {
                branch: branch.to_owned(),
                target: target_label,
                files: conflicts,
            });
        }

        let custom_msg = message.map(str::trim).filter(|msg| !msg.is_empty());

        if let Some(ssh) = &self.ssh {
            let default_msg = format!("Merge branch '{branch}' (squash)");
            let message = custom_msg.unwrap_or(match strategy {
                MergeStrategy::NoFf => "",
                MergeStrategy::Squash => &default_msg,
            });
            let strategy_arg = match strategy {
                MergeStrategy::NoFf => "no-ff",
                MergeStrategy::Squash => "squash",
            };
            let commit = self
                .merge_remote(ssh, &root, branch, strategy_arg, message, &head_before)
                .await?;
            return Ok(MergeOutcome {
                strategy,
                target_branch,
                source_branch: branch.to_owned(),
                already_up_to_date: commit == head_before,
                commit,
            });
        }

        // Layer 2: execute actual merge with defensive rollback on unexpected failure.
        match strategy {
            MergeStrategy::NoFf => {
                let output = match custom_msg {
                    Some(msg) => {
                        self.output_raw(&root, &["merge", "--no-ff", "-m", msg, branch], None)
                            .await?
                    }
                    None => {
                        self.output_raw(&root, &["merge", "--no-ff", "--no-edit", branch], None)
                            .await?
                    }
                };
                if !output.status.success() {
                    let unmerged = self.list_unmerged_files(&root).await.unwrap_or_default();
                    let _ = self.output_raw(&root, &["merge", "--abort"], None).await;
                    if !unmerged.is_empty() {
                        return Err(GitError::MergeConflict {
                            branch: branch.to_owned(),
                            target: target_label,
                            files: unmerged,
                        });
                    }
                    return Err(GitError::Command {
                        command: format!("git merge --no-ff {branch:?}"),
                        message: command_message(&output),
                    });
                }

                let head_after = self.resolve_commit(&root, "HEAD").await?;
                Ok(MergeOutcome {
                    strategy: MergeStrategy::NoFf,
                    target_branch,
                    source_branch: branch.to_owned(),
                    already_up_to_date: head_after == head_before,
                    commit: head_after,
                })
            }
            MergeStrategy::Squash => {
                let output = self
                    .output_raw(&root, &["merge", "--squash", branch], None)
                    .await?;
                if !output.status.success() {
                    let unmerged = self.list_unmerged_files(&root).await.unwrap_or_default();
                    let _ = self.output_raw(&root, &["reset", "--merge"], None).await;
                    self.remove_squash_msg(&root).await;
                    if !unmerged.is_empty() {
                        return Err(GitError::MergeConflict {
                            branch: branch.to_owned(),
                            target: target_label,
                            files: unmerged,
                        });
                    }
                    return Err(GitError::Command {
                        command: format!("git merge --squash {branch:?}"),
                        message: command_message(&output),
                    });
                }

                let diff_cached = self
                    .output_raw(&root, &["diff", "--cached", "--quiet"], None)
                    .await?;
                if diff_cached.status.success() {
                    self.remove_squash_msg(&root).await;
                    return Ok(MergeOutcome {
                        strategy: MergeStrategy::Squash,
                        target_branch,
                        source_branch: branch.to_owned(),
                        commit: head_before,
                        already_up_to_date: true,
                    });
                }

                let default_msg = format!("Merge branch '{branch}' (squash)");
                let commit_msg = custom_msg.unwrap_or(&default_msg);
                let commit_out = self
                    .output_raw(&root, &["commit", "-m", commit_msg], None)
                    .await?;
                if !commit_out.status.success() {
                    let _ = self.output_raw(&root, &["reset", "--merge"], None).await;
                    self.remove_squash_msg(&root).await;
                    return Err(GitError::Command {
                        command: "git commit (squash)".into(),
                        message: command_message(&commit_out),
                    });
                }

                let head_after = self.resolve_commit(&root, "HEAD").await?;
                Ok(MergeOutcome {
                    strategy: MergeStrategy::Squash,
                    target_branch,
                    source_branch: branch.to_owned(),
                    commit: head_after,
                    already_up_to_date: false,
                })
            }
        }
    }

    pub(crate) async fn validate_branch_name(&self, root: &Path, branch: &str) -> Result<()> {
        let trimmed = branch.trim();
        if trimmed.is_empty() || trimmed != branch || trimmed.starts_with('-') {
            return Err(GitError::InvalidBranch(branch.to_owned()));
        }
        let output = self
            .output_raw(root, &["check-ref-format", "--branch", branch], None)
            .await?;
        if output.status.success() {
            Ok(())
        } else {
            Err(GitError::InvalidBranch(branch.to_owned()))
        }
    }

    async fn resolve_commit(&self, root: &Path, rev: &str) -> Result<String> {
        let spec = format!("{rev}^{{commit}}");
        let output = self
            .output_raw(root, &["rev-parse", "--verify", "--quiet", &spec], None)
            .await?;
        if !output.status.success() {
            if rev == "HEAD" {
                return Err(GitError::EmptyRepository(root.to_path_buf()));
            }
            return Err(GitError::Command {
                command: format!("git rev-parse --verify {spec:?}"),
                message: command_message(&output),
            });
        }
        let oid = String::from_utf8(trim_line(&output.stdout).to_vec())
            .map_err(|_| GitError::InvalidOutput("commit OID is not UTF-8".into()))?;
        if matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit()) {
            Ok(oid)
        } else {
            Err(GitError::InvalidOutput(format!(
                "invalid commit OID for {rev}: {oid}"
            )))
        }
    }

    pub(crate) async fn current_branch_short(&self, root: &Path) -> Option<String> {
        let output = self
            .output_raw(root, &["symbolic-ref", "--short", "-q", "HEAD"], None)
            .await
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let name = String::from_utf8(trim_line(&output.stdout).to_vec()).ok()?;
        if name.is_empty() { None } else { Some(name) }
    }

    async fn resolve_base_branch(&self, root: &Path, base_ref: &str, base_commit: &str) -> String {
        if base_ref == "HEAD" {
            return self
                .current_branch_short(root)
                .await
                .unwrap_or_else(|| base_commit.chars().take(8).collect());
        }
        let local_ref = format!("refs/heads/{base_ref}");
        if let Ok(output) = self
            .output_raw(root, &["show-ref", "--verify", "--quiet", &local_ref], None)
            .await
            && output.status.success()
        {
            return base_ref.to_owned();
        }
        base_ref.to_owned()
    }

    async fn has_tracked_changes(&self, root: &Path) -> Result<bool> {
        let output = self
            .output_checked(
                root,
                &["status", "--porcelain=v2", "-z", "--untracked-files=no"],
                None,
            )
            .await?;
        Ok(!output.stdout.is_empty())
    }

    async fn has_in_progress_operation(&self, root: &Path) -> Result<bool> {
        for sentinel in [
            "MERGE_HEAD",
            "REBASE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
        ] {
            let output = self
                .output_raw(root, &["rev-parse", "--verify", "--quiet", sentinel], None)
                .await?;
            if output.status.success() {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn list_unmerged_files(&self, root: &Path) -> Result<Vec<String>> {
        let output = self
            .output_checked(
                root,
                &["diff", "--name-only", "--diff-filter=U", "-z"],
                None,
            )
            .await?;
        let mut files = BTreeSet::new();
        for field in output.stdout.split(|b| *b == 0) {
            if !field.is_empty() {
                files.insert(String::from_utf8_lossy(field).into_owned());
            }
        }
        Ok(files.into_iter().collect())
    }

    async fn remove_squash_msg(&self, root: &Path) {
        if let Ok(output) = self
            .output_raw(root, &["rev-parse", "--git-path", "SQUASH_MSG"], None)
            .await
            && output.status.success()
            && let Ok(rel_or_abs) = git_path(trim_line(&output.stdout))
        {
            let full = if rel_or_abs.is_absolute() {
                rel_or_abs
            } else {
                root.join(rel_or_abs)
            };
            let _ = tokio::fs::remove_file(full).await;
        }
    }
}

async fn canonical_or_raw(path: &Path) -> PathBuf {
    match tokio::fs::canonicalize(path).await {
        Ok(canon) => strip_windows_verbatim(canon),
        Err(_) => path.to_path_buf(),
    }
}

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
        path
    }
    #[cfg(not(windows))]
    {
        path
    }
}

pub(crate) fn parse_worktree_list(output: &[u8]) -> Result<Vec<WorktreeEntry>> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeEntry> = None;

    for record in output.split(|byte| *byte == 0) {
        if record.is_empty() {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            continue;
        }

        if let Some(raw_path) = record.strip_prefix(b"worktree ") {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            let path = git_path(raw_path)?;
            current = Some(WorktreeEntry {
                path,
                head: None,
                branch: None,
                is_bare: false,
                is_detached: false,
                is_locked: false,
                is_prunable: false,
            });
            continue;
        }

        let Some(entry) = current.as_mut() else {
            return Err(GitError::InvalidOutput(format!(
                "unexpected worktree record before path: {}",
                String::from_utf8_lossy(record)
            )));
        };

        if let Some(head) = record.strip_prefix(b"HEAD ") {
            entry.head = Some(String::from_utf8_lossy(head).into_owned());
        } else if let Some(branch) = record.strip_prefix(b"branch ") {
            let full = String::from_utf8_lossy(branch);
            let short = full.strip_prefix("refs/heads/").unwrap_or(&full);
            entry.branch = Some(short.to_owned());
        } else if record == b"bare" {
            entry.is_bare = true;
        } else if record == b"detached" {
            entry.is_detached = true;
        } else if record == b"locked" || record.starts_with(b"locked ") {
            entry.is_locked = true;
        } else if record == b"prunable" || record.starts_with(b"prunable ") {
            entry.is_prunable = true;
        }
    }

    if let Some(entry) = current {
        entries.push(entry);
    }

    Ok(entries)
}

pub(crate) fn parse_merge_tree_conflicts(output: &[u8]) -> Result<Vec<String>> {
    // Format from `git merge-tree --write-tree --name-only --no-messages -z`:
    //   <merged-tree-oid>\0<conflicted-path-1>\0<conflicted-path-2>\0...[\0<messages...>]
    let mut parts = output.split(|byte| *byte == 0);
    let _tree_oid = parts
        .next()
        .ok_or_else(|| GitError::InvalidOutput("empty merge-tree output".into()))?;

    let mut files = BTreeSet::new();
    for field in parts {
        if field.is_empty() {
            // Empty NUL-delimited field separates conflicted filenames from informational messages.
            break;
        }
        files.insert(String::from_utf8_lossy(field).into_owned());
    }

    Ok(files.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_z_worktree_list_with_unicode_and_flags() {
        let raw = concat!(
            "worktree C:/Users/demo/中文 仓库\0",
            "HEAD 1111111111111111111111111111111111111111\0",
            "branch refs/heads/main\0",
            "\0",
            "worktree C:/Users/demo/worktrees/任务 一\0",
            "HEAD 2222222222222222222222222222222222222222\0",
            "branch refs/heads/braid/任务-1\0",
            "locked reason text\0",
            "\0",
            "worktree C:/Users/demo/worktrees/detached\0",
            "HEAD 3333333333333333333333333333333333333333\0",
            "detached\0",
            "prunable gitdir file points to non-existent location\0",
            "\0"
        );
        let entries = parse_worktree_list(raw.as_bytes()).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].path, PathBuf::from("C:/Users/demo/中文 仓库"));
        assert_eq!(entries[0].branch.as_deref(), Some("main"));
        assert!(!entries[0].is_locked);

        assert_eq!(
            entries[1].path,
            PathBuf::from("C:/Users/demo/worktrees/任务 一")
        );
        assert_eq!(entries[1].branch.as_deref(), Some("braid/任务-1"));
        assert!(entries[1].is_locked);

        assert!(entries[2].is_detached);
        assert!(entries[2].is_prunable);
        assert!(entries[2].branch.is_none());
    }

    #[test]
    fn parses_merge_tree_conflicts_deduplicated_and_sorted() {
        let raw = concat!(
            "eaad00227d459d28c4e01ef22d40805ed673984c\0",
            "b 空格.txt\0",
            "a.txt\0",
            "b 空格.txt\0",
            "\0",
            "1\0",
            "ignored message\0"
        );
        let files = parse_merge_tree_conflicts(raw.as_bytes()).unwrap();
        assert_eq!(files, vec!["a.txt", "b 空格.txt"]);
    }
}
