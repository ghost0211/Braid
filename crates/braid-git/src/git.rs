use std::{
    ffi::OsStr,
    path::{Component, Path, PathBuf},
    process::{Output, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use braid_protocol::{FileDiff, FileDiffSummary, GitStatus};
use tokio::process::Command;

use crate::{
    GitError, Result,
    parse::{Numstat, ParsedChange, parse_raw_numstat, parse_status},
    ssh::{Ssh, path_text, valid_relative_path},
};

/// Git object name of a tree written by [`Git::snapshot`].
pub type TreeId = String;

/// The right-hand side of a tree comparison.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiffTarget {
    /// An existing tree object.
    Tree(TreeId),
    /// A snapshot of the current working tree, created inside the operation.
    WorkingDir,
}

/// A configured Git executable.
#[derive(Debug, Clone)]
pub struct Git {
    executable: PathBuf,
    pub(crate) ssh: Option<Ssh>,
}

const MAX_INLINE_DIFF_BYTES: u64 = 2 * 1024 * 1024;
const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
static RESTORE_COUNTER: AtomicU64 = AtomicU64::new(0);

impl Git {
    /// Finds a usable Git executable.
    pub async fn detect() -> Result<Self> {
        let executable = find_git_executable()
            .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "git.exe" } else { "git" }));
        let mut command = Command::new(&executable);
        command
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        hide_window(&mut command);

        let output = command.output().await.map_err(|error| {
            GitError::NotInstalled(format!("{}: {error}", executable.display()))
        })?;
        if !output.status.success() {
            return Err(GitError::NotInstalled(format!(
                "{}: {}",
                executable.display(),
                command_message(&output)
            )));
        }

        Ok(Self {
            executable,
            ssh: None,
        })
    }

    /// Uses Git on the remote host reached through OpenSSH.
    pub fn over_ssh(ssh: Ssh) -> Self {
        Self {
            executable: PathBuf::from("git"),
            ssh: Some(ssh),
        }
    }

    /// Returns whether the Git commands run through SSH.
    pub fn is_remote(&self) -> bool {
        self.ssh.is_some()
    }

    /// Checks the repository and preserves transport errors for callers adding a remote workspace.
    pub async fn check_repo(&self, dir: &Path) -> Result<bool> {
        let output = self
            .output_raw(dir, &["rev-parse", "--is-inside-work-tree"], None)
            .await?;
        Ok(output.status.success() && trim_line(&output.stdout) == b"true")
    }

    /// Returns the executable used for all Git commands.
    pub fn executable(&self) -> &Path {
        &self.executable
    }

    /// Returns whether `dir` is inside a Git working tree.
    pub async fn is_repo(&self, dir: &Path) -> bool {
        self.check_repo(dir).await.unwrap_or(false)
    }

    /// Returns the working tree root containing `dir`.
    pub async fn repo_root(&self, dir: &Path) -> Result<PathBuf> {
        let output = self
            .output_checked(dir, &["rev-parse", "--show-toplevel"], None)
            .await
            .map_err(|error| match error {
                GitError::Command { .. } => GitError::NotRepository(dir.to_path_buf()),
                other => other,
            })?;
        let root = if self.is_remote() {
            let line =
                std::str::from_utf8(output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout))
                    .map_err(|_| GitError::InvalidOutput("remote repo root is not UTF-8".into()))?;
            path_text(Path::new(line))?;
            PathBuf::from(line)
        } else {
            git_path(trim_line(&output.stdout))?
        };
        if root.as_os_str().is_empty() {
            return Err(GitError::NotRepository(dir.to_path_buf()));
        }
        Ok(root)
    }

    /// Reads branch, tracking, and change counts for the repository.
    pub async fn status(&self, dir: &Path) -> Result<GitStatus> {
        let root = self.repo_root(dir).await?;
        let output = self
            .output_checked(
                &root,
                &[
                    "status",
                    "--porcelain=v2",
                    "--branch",
                    "-z",
                    "--untracked-files=normal",
                ],
                None,
            )
            .await?;
        let status = parse_status(&output.stdout)?;
        let is_worktree = self.is_linked_worktree(&root).await?;
        Ok(GitStatus {
            branch: status.branch,
            ahead: status.ahead,
            behind: status.behind,
            changed: status.changed,
            untracked: status.untracked,
            is_worktree,
        })
    }

    /// Writes the working tree, including untracked but not ignored files, to a
    /// tree object using a private temporary index.
    pub async fn snapshot(&self, dir: &Path) -> Result<TreeId> {
        if let Some(ssh) = &self.ssh {
            return self
                .snapshot_and_diff_remote(ssh, dir, None)
                .await
                .map(|(tree, _)| tree);
        }
        let root = self.repo_root(dir).await?;
        self.snapshot_root(&root).await
    }

    /// Snapshots the working tree and optionally computes a summary diff from `from`
    /// in a single repository-root lookup (and a single SSH round-trip for remote repos).
    pub async fn snapshot_and_diff_summary(
        &self,
        dir: &Path,
        from: Option<&TreeId>,
    ) -> Result<(TreeId, Option<Vec<FileDiffSummary>>)> {
        if let Some(baseline) = from {
            validate_tree_id(baseline)?;
        }
        if let Some(ssh) = &self.ssh {
            return self.snapshot_and_diff_remote(ssh, dir, from).await;
        }
        let root = self.repo_root(dir).await?;
        let end_tree = self.snapshot_root(&root).await?;
        let summaries = match from {
            Some(baseline) => Some(self.diff_summary_trees(&root, baseline, &end_tree).await?),
            None => None,
        };
        Ok((end_tree, summaries))
    }

    /// Compares a previously written tree with another tree or the working tree.
    pub async fn diff_summary(
        &self,
        dir: &Path,
        from: &TreeId,
        to: DiffTarget,
    ) -> Result<Vec<FileDiffSummary>> {
        let root = self.repo_root(dir).await?;
        validate_tree_id(from)?;
        let target = self.resolve_target(&root, to).await?;
        self.diff_summary_trees(&root, from, &target).await
    }

    /// Returns the unified patch and available inline text for one changed file.
    pub async fn diff_file(
        &self,
        dir: &Path,
        from: &TreeId,
        to: DiffTarget,
        path: &str,
    ) -> Result<FileDiff> {
        self.validate_relative(path)?;
        let root = self.repo_root(dir).await?;
        validate_tree_id(from)?;
        let target = self.resolve_target(&root, to).await?;
        let changes = self.diff_summary_trees(&root, from, &target).await?;
        let change = changes.iter().find(|entry| entry.path == path);
        let binary = change.is_some_and(|entry| entry.binary);
        let old_path = change
            .and_then(|entry| match &entry.change {
                braid_protocol::FileChangeKind::Renamed { from } => Some(from.as_str()),
                _ => None,
            })
            .unwrap_or(path);

        let (old_entry, new_entry) = tokio::try_join!(
            self.tree_entry(&root, from, old_path),
            self.tree_entry(&root, &target, path)
        )?;
        let large = old_entry
            .as_ref()
            .is_some_and(|entry| entry.size > MAX_INLINE_DIFF_BYTES)
            || new_entry
                .as_ref()
                .is_some_and(|entry| entry.size > MAX_INLINE_DIFF_BYTES);
        let include_text = !binary && !large;
        let (old_text, new_text) = tokio::try_join!(
            self.read_text_entry(&root, old_entry.as_ref(), include_text),
            self.read_text_entry(&root, new_entry.as_ref(), include_text)
        )?;
        let unified = self
            .unified_diff(&root, from, &target, old_path, path)
            .await?;

        Ok(FileDiff {
            path: path.to_owned(),
            old_text,
            new_text,
            unified,
            binary,
        })
    }

    /// Reads a file blob from a tree. Missing files return `None`.
    pub async fn read_file_at(
        &self,
        dir: &Path,
        tree: &TreeId,
        path: &str,
    ) -> Result<Option<Vec<u8>>> {
        self.validate_relative(path)?;
        let root = self.repo_root(dir).await?;
        self.read_file_at_root(&root, tree, path).await
    }

    /// Restores a file from a tree, or removes it when the tree does not contain it.
    pub async fn restore_file(&self, dir: &Path, tree: &TreeId, path: &str) -> Result<()> {
        self.validate_relative(path)?;
        let root = self.repo_root(dir).await?;
        if let Some(ssh) = &self.ssh {
            let entry = self.tree_entry(&root, tree, path).await?;
            let (object, mode) = match entry {
                Some(entry) if matches!(entry.mode.as_str(), "100644" | "100755" | "120000") => {
                    (entry.object, entry.mode)
                }
                Some(_) => return Err(GitError::PathIsDirectory(PathBuf::from(path))),
                None => (String::new(), String::new()),
            };
            return self.restore_remote(ssh, &root, path, &object, &mode).await;
        }

        let data = self.read_file_at_root(&root, tree, path).await?;
        let target = repository_path(&root, path).await?;

        if let Some(data) = data {
            let parent = target
                .parent()
                .ok_or_else(|| GitError::InvalidPath(path.to_owned()))?;
            tokio::fs::create_dir_all(parent).await?;
            match tokio::fs::symlink_metadata(&target).await {
                Ok(metadata) if metadata.is_dir() => {
                    return Err(GitError::PathIsDirectory(target));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }

            let temporary = unique_restore_path(parent);
            let result = async {
                tokio::fs::write(&temporary, data).await?;
                match tokio::fs::symlink_metadata(&target).await {
                    Ok(metadata) if metadata.is_dir() => {
                        return Err(GitError::PathIsDirectory(target.clone()));
                    }
                    Ok(_) => tokio::fs::remove_file(&target).await?,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
                tokio::fs::rename(&temporary, &target).await?;
                Ok(())
            }
            .await;
            if result.is_err() {
                let _ = tokio::fs::remove_file(&temporary).await;
            }
            result
        } else {
            match tokio::fs::symlink_metadata(&target).await {
                Ok(metadata) if metadata.is_dir() => Err(GitError::PathIsDirectory(target)),
                Ok(_) => {
                    tokio::fs::remove_file(target).await?;
                    Ok(())
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error.into()),
            }
        }
    }

    /// Restores only the named files between two local snapshots, preserving the real Git index.
    pub async fn restore_snapshot_paths(
        &self,
        dir: &Path,
        current: &TreeId,
        baseline: &TreeId,
        paths: &[String],
    ) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        if self.is_remote() {
            return Err(GitError::InvalidOutput("local snapshots required".into()));
        }
        validate_tree_id(current)?;
        validate_tree_id(baseline)?;
        let root = self.repo_root(dir).await?;
        let temporary = tempfile::Builder::new()
            .prefix("braid-git-restore-")
            .tempdir()?;
        let index = temporary.path().join("index");
        let pathspec = temporary.path().join("paths");
        let mut names = Vec::new();
        for path in paths {
            self.validate_relative(path)?;
            let target = repository_path(&root, path).await?;
            if tokio::fs::symlink_metadata(&target)
                .await
                .is_ok_and(|metadata| metadata.is_dir())
            {
                return Err(GitError::PathIsDirectory(target));
            }
            for tree in [current, baseline] {
                if self
                    .tree_entry(&root, tree, path)
                    .await?
                    .is_some_and(|entry| !entry.is_blob)
                {
                    return Err(GitError::PathIsDirectory(target));
                }
            }
            names.extend_from_slice(path.as_bytes());
            names.push(0);
        }
        tokio::fs::write(&pathspec, names).await?;
        // The temporary index knows about files added during the reverted turns.
        self.output_checked(&root, &["read-tree", current], Some(&index))
            .await?;
        let args = [
            std::ffi::OsString::from("--literal-pathspecs"),
            "restore".into(),
            format!("--source={baseline}").into(),
            "--worktree".into(),
            format!("--pathspec-from-file={}", pathspec.display()).into(),
            "--pathspec-file-nul".into(),
        ];
        let args = args.each_ref().map(std::ffi::OsString::as_os_str);
        self.output_checked_os(&root, &args, Some(&index)).await?;
        Ok(())
    }

    async fn snapshot_root(&self, root: &Path) -> Result<TreeId> {
        if let Some(ssh) = &self.ssh {
            return self.snapshot_remote(ssh, root).await;
        }
        let canonical_root = tokio::fs::canonicalize(root).await?;
        let temporary = tempfile::Builder::new()
            .prefix("braid-git-index-")
            .tempdir()?;
        let canonical_temporary = tokio::fs::canonicalize(temporary.path()).await?;
        if canonical_temporary.starts_with(&canonical_root) {
            return Err(GitError::InvalidOutput(
                "the system temporary directory is inside the repository".into(),
            ));
        }
        let index = temporary.path().join("index");

        // HEAD seeds tracked paths, including paths that now match ignore rules.
        // The common committed case needs only read-tree. An unborn branch
        // starts with an empty temporary index.
        let seed_args = ["read-tree", "HEAD"];
        let seed = self.output_raw(root, &seed_args, Some(&index)).await?;
        if !seed.status.success() {
            let head = self
                .output_raw(
                    root,
                    &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                    None,
                )
                .await?;
            if head.status.success() {
                return Err(GitError::Command {
                    command: format_args(&seed_args),
                    message: command_message(&seed),
                });
            }
        }
        let add_args = &["add", "-A"][..];
        #[cfg(windows)]
        let add_args = if bulk_snapshot_index(&index).await {
            // Batch new blobs into a pack to avoid creating a loose file per
            // change on Windows. Only add sees this setting, so Git still
            // treats small text blobs as text when computing the diff.
            &["-c", "core.bigFileThreshold=0", "add", "-A"][..]
        } else {
            add_args
        };
        self.output_checked(root, add_args, Some(&index)).await?;
        let output = self
            .output_checked(root, &["write-tree"], Some(&index))
            .await?;
        let tree = String::from_utf8(trim_line(&output.stdout).to_vec())
            .map_err(|_| GitError::InvalidOutput("tree ID is not UTF-8".into()))?;
        validate_tree_id(&tree)?;
        Ok(tree)
    }

    async fn resolve_target(&self, root: &Path, target: DiffTarget) -> Result<TreeId> {
        match target {
            DiffTarget::Tree(tree) => {
                validate_tree_id(&tree)?;
                Ok(tree)
            }
            DiffTarget::WorkingDir => self.snapshot_root(root).await,
        }
    }

    async fn diff_summary_trees(
        &self,
        root: &Path,
        from: &str,
        to: &str,
    ) -> Result<Vec<FileDiffSummary>> {
        let args = [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--ignore-submodules=none",
            "--find-renames",
            "--raw",
            "--numstat",
            "-z",
            from,
            to,
        ];
        let output = self.output_checked(root, &args, None).await?;
        let (changes, mut stats) = parse_raw_numstat(&output.stdout)?;
        Ok(changes
            .into_iter()
            .map(|change| {
                let stat = stats.remove(&change.path);
                summary_from_change(change, stat)
            })
            .collect())
    }

    async fn unified_diff(
        &self,
        root: &Path,
        from: &str,
        to: &str,
        old_path: &str,
        path: &str,
    ) -> Result<String> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--ignore-submodules=none",
            "--find-renames",
            "--unified=3",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            from,
            to,
            "--",
        ];
        if old_path != path {
            args.push(old_path);
        }
        args.push(path);
        let output = self.output_checked(root, &args, None).await?;
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    async fn tree_entry(&self, root: &Path, tree: &str, path: &str) -> Result<Option<TreeEntry>> {
        validate_tree_id(tree)?;
        self.validate_relative(path)?;
        let output = self
            .output_checked(
                root,
                &["ls-tree", "-l", "-z", "--full-tree", tree, "--", path],
                None,
            )
            .await?;
        let records: Vec<&[u8]> = output
            .stdout
            .split(|byte| *byte == 0)
            .filter(|record| !record.is_empty())
            .collect();
        match records.as_slice() {
            [] => Ok(None),
            [record] => {
                let tab = record
                    .iter()
                    .position(|byte| *byte == b'\t')
                    .ok_or_else(|| {
                        GitError::InvalidOutput("ls-tree record has no path separator".into())
                    })?;
                let header = std::str::from_utf8(&record[..tab])
                    .map_err(|_| GitError::InvalidOutput("ls-tree header is not UTF-8".into()))?;
                let fields: Vec<&str> = header.split_whitespace().collect();
                if fields.len() < 4 {
                    return Err(GitError::InvalidOutput(format!(
                        "invalid ls-tree record: {header}"
                    )));
                }
                let object = fields[2].to_owned();
                validate_object_id(&object)?;
                let size = fields[3].parse::<u64>().unwrap_or(0);
                Ok(Some(TreeEntry {
                    object,
                    size,
                    is_blob: fields[1] == "blob",
                    mode: fields[0].to_owned(),
                }))
            }
            _ => Err(GitError::InvalidOutput(
                "ls-tree returned more than one entry for a literal path".into(),
            )),
        }
    }

    async fn read_text_entry(
        &self,
        root: &Path,
        entry: Option<&TreeEntry>,
        include: bool,
    ) -> Result<Option<String>> {
        if !include {
            return Ok(None);
        }
        let Some(entry) = entry.filter(|entry| entry.is_blob) else {
            return Ok(None);
        };
        let bytes = self.read_blob(root, &entry.object).await?;
        Ok(String::from_utf8(bytes).ok())
    }

    async fn read_file_at_root(
        &self,
        root: &Path,
        tree: &str,
        path: &str,
    ) -> Result<Option<Vec<u8>>> {
        let Some(entry) = self.tree_entry(root, tree, path).await? else {
            return Ok(None);
        };
        if !entry.is_blob {
            return Ok(None);
        }
        self.read_blob(root, &entry.object).await.map(Some)
    }

    async fn read_blob(&self, root: &Path, object: &str) -> Result<Vec<u8>> {
        let output = self
            .output_checked(root, &["cat-file", "blob", object], None)
            .await?;
        Ok(output.stdout)
    }

    async fn is_linked_worktree(&self, root: &Path) -> Result<bool> {
        if self.is_remote() {
            let output = self
                .output_checked(
                    root,
                    &[
                        "rev-parse",
                        "--path-format=absolute",
                        "--git-dir",
                        "--git-common-dir",
                    ],
                    None,
                )
                .await?;
            let mut lines = output.stdout.split(|b| *b == b'\n');
            return Ok(lines.next() != lines.next());
        }
        let output = self
            .output_checked(
                root,
                &["rev-parse", "--absolute-git-dir", "--git-common-dir"],
                None,
            )
            .await?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut lines = text.lines();
        let git_dir = lines
            .next()
            .map(PathBuf::from)
            .ok_or_else(|| GitError::InvalidOutput("missing Git directory".into()))?;
        let mut common_dir = lines
            .next()
            .map(PathBuf::from)
            .ok_or_else(|| GitError::InvalidOutput("missing common Git directory".into()))?;
        if !common_dir.is_absolute() {
            common_dir = root.join(common_dir);
        }
        let git_dir = match tokio::fs::canonicalize(&git_dir).await {
            Ok(path) => path,
            Err(_) => git_dir,
        };
        let common_dir = match tokio::fs::canonicalize(&common_dir).await {
            Ok(path) => path,
            Err(_) => common_dir,
        };
        Ok(!paths_equal(&git_dir, &common_dir))
    }

    pub(crate) async fn output_raw(
        &self,
        dir: &Path,
        args: &[&str],
        index_file: Option<&Path>,
    ) -> Result<Output> {
        if let Some(ssh) = &self.ssh {
            return self.remote_command(ssh, dir, args).await;
        }
        let mut command = self.command(dir, index_file);
        command.args(args);
        tokio::time::timeout(LOCAL_GIT_TIMEOUT, command.output())
            .await
            .map_err(|_| GitError::Command {
                command: format_args(args),
                message: format!(
                    "Git command timed out after {}s (check for stale .git/index.lock or oversized working tree)",
                    LOCAL_GIT_TIMEOUT.as_secs()
                ),
            })?
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    GitError::NotInstalled(format!("{}: {error}", self.executable.display()))
                } else {
                    GitError::Io(error)
                }
            })
    }

    pub(crate) async fn output_raw_os(
        &self,
        dir: &Path,
        args: &[&OsStr],
        index_file: Option<&Path>,
    ) -> Result<Output> {
        if let Some(ssh) = &self.ssh {
            let args = args
                .iter()
                .map(|arg| {
                    arg.to_str().ok_or_else(|| {
                        GitError::InvalidOutput("remote Git arg is not UTF-8".into())
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            return self.remote_command(ssh, dir, &args).await;
        }
        let mut command = self.command(dir, index_file);
        command.args(args);
        tokio::time::timeout(LOCAL_GIT_TIMEOUT, command.output())
            .await
            .map_err(|_| GitError::Command {
                command: format_os_args(args),
                message: format!(
                    "Git command timed out after {}s (check for stale .git/index.lock or oversized working tree)",
                    LOCAL_GIT_TIMEOUT.as_secs()
                ),
            })?
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    GitError::NotInstalled(format!("{}: {error}", self.executable.display()))
                } else {
                    GitError::Io(error)
                }
            })
    }

    pub(crate) async fn output_checked(
        &self,
        dir: &Path,
        args: &[&str],
        index_file: Option<&Path>,
    ) -> Result<Output> {
        let output = self.output_raw(dir, args, index_file).await?;
        if output.status.success() {
            Ok(output)
        } else {
            Err(GitError::Command {
                command: format_args(args),
                message: command_message(&output),
            })
        }
    }

    pub(crate) async fn output_checked_os(
        &self,
        dir: &Path,
        args: &[&OsStr],
        index_file: Option<&Path>,
    ) -> Result<Output> {
        let output = self.output_raw_os(dir, args, index_file).await?;
        if output.status.success() {
            Ok(output)
        } else {
            Err(GitError::Command {
                command: format_os_args(args),
                message: command_message(&output),
            })
        }
    }

    fn validate_relative(&self, path: &str) -> Result<()> {
        if self.is_remote() {
            if valid_relative_path(path) {
                Ok(())
            } else {
                Err(GitError::InvalidPath(path.to_owned()))
            }
        } else {
            validate_repo_relative(path)
        }
    }

    async fn remote_command(&self, ssh: &Ssh, dir: &Path, args: &[&str]) -> Result<Output> {
        if args.iter().any(|arg| arg.contains('\0')) {
            return Err(GitError::InvalidPath("Git 参数不能包含 NUL。".into()));
        }
        let args = [path_text(dir)?]
            .into_iter()
            .chain(args.iter().copied())
            .collect::<Vec<_>>();
        let script = format!("{REMOTE_GIT}\ngit_braid \"$@\"");
        let output = ssh.output(&script, &args).await?;
        if output.status.code() == Some(127) {
            return Err(GitError::NotInstalled(
                "远端找不到 Git，请检查安装状态和 PATH。".into(),
            ));
        }
        Ok(output)
    }

    async fn snapshot_remote(&self, ssh: &Ssh, root: &Path) -> Result<TreeId> {
        let script = format!("{REMOTE_GIT}\n{REMOTE_SNAPSHOT}");
        let bytes = ssh.checked_output(&script, &[path_text(root)?]).await?;
        let tree = std::str::from_utf8(trim_line(&bytes))
            .map_err(|_| GitError::InvalidOutput("tree ID is not UTF-8".into()))?
            .to_owned();
        validate_tree_id(&tree)?;
        Ok(tree)
    }

    async fn snapshot_and_diff_remote(
        &self,
        ssh: &Ssh,
        dir: &Path,
        from: Option<&TreeId>,
    ) -> Result<(TreeId, Option<Vec<FileDiffSummary>>)> {
        let script = format!("{REMOTE_GIT}\n{REMOTE_SNAPSHOT_AND_DIFF}");
        let dir_arg = path_text(dir)?;
        let from_arg = from.map(String::as_str).unwrap_or("");
        let bytes = ssh.checked_output(&script, &[dir_arg, from_arg]).await?;
        let newline = bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .unwrap_or(bytes.len());
        let tree = std::str::from_utf8(trim_line(&bytes[..newline]))
            .map_err(|_| GitError::InvalidOutput("tree ID is not UTF-8".into()))?
            .to_owned();
        validate_tree_id(&tree)?;
        let summaries = if from.is_some() {
            let diff_bytes = if newline < bytes.len() {
                &bytes[newline + 1..]
            } else {
                &[]
            };
            let (changes, mut stats) = parse_raw_numstat(diff_bytes)?;
            Some(
                changes
                    .into_iter()
                    .map(|change| {
                        let stat = stats.remove(&change.path);
                        summary_from_change(change, stat)
                    })
                    .collect(),
            )
        } else {
            None
        };
        Ok((tree, summaries))
    }

    async fn restore_remote(
        &self,
        ssh: &Ssh,
        root: &Path,
        path: &str,
        object: &str,
        mode: &str,
    ) -> Result<()> {
        let script = format!("{REMOTE_GIT}\n{REMOTE_RESTORE}");
        let output = ssh
            .output(&script, &[path_text(root)?, path, object, mode])
            .await?;
        match output.status.code() {
            Some(0) => Ok(()),
            Some(45) => Err(GitError::PathOutsideRepository(PathBuf::from(path))),
            Some(46) => Err(GitError::PathIsDirectory(PathBuf::from(path))),
            _ => Err(GitError::Command {
                command: "restore remote file".into(),
                message: command_message(&output),
            }),
        }
    }

    pub(crate) async fn merge_remote(
        &self,
        ssh: &Ssh,
        root: &Path,
        branch: &str,
        strategy: &str,
        message: &str,
        head_before: &str,
    ) -> Result<String> {
        let script = format!("{REMOTE_GIT}\n{REMOTE_MERGE}");
        let output = ssh
            .output(
                &script,
                &[path_text(root)?, branch, strategy, message, head_before],
            )
            .await?;
        match output.status.code() {
            Some(0) => {
                let oid = String::from_utf8_lossy(trim_line(&output.stdout)).into_owned();
                validate_object_id(&oid)?;
                Ok(oid)
            }
            Some(45) => Err(GitError::DirtyWorkingTree(root.to_path_buf())),
            _ => Err(GitError::Command {
                command: format!("git merge --{strategy}"),
                message: command_message(&output),
            }),
        }
    }

    fn command(&self, dir: &Path, index_file: Option<&Path>) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .arg("-C")
            .arg(dir)
            .arg("-c")
            .arg("core.quotepath=false")
            .arg("-c")
            .arg("feature.manyFiles=true")
            .arg("-c")
            .arg("core.fsmonitor=false")
            .arg("-c")
            .arg("index.skipHash=true")
            .arg("--literal-pathspecs")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env_remove("GIT_NAMESPACE")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(index_file) = index_file {
            command.env("GIT_INDEX_FILE", index_file);
        }
        hide_window(&mut command);
        command
    }
}

const REMOTE_GIT: &str = r#"
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE
export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 LC_ALL=C
cd -P "$1" || exit 44
case "$PWD/" in */.[sS][sS][hH]/*) exit 45;; esac
shift
git_braid() {
    git -c core.quotepath=false -c core.fsmonitor=false --literal-pathspecs "$@"
}
"#;

const REMOTE_SNAPSHOT: &str = r#"
set -e
tmp=$(mktemp -d /tmp/braid-idx-XXXXXXXX)
trap 'rm -f "$tmp/index" "$tmp/index.lock"; rmdir "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
temp_path=$(cd -P "$tmp" && pwd -P)
case "$temp_path/" in "${PWD%/}/"*) exit 45;; esac
export GIT_INDEX_FILE="$tmp/index"
if git_braid rev-parse --verify --quiet 'HEAD^{commit}' >/dev/null; then
    git_braid read-tree HEAD
fi
git_braid add -A
git_braid write-tree
"#;

const REMOTE_SNAPSHOT_AND_DIFF: &str = r#"
set -e
root=$(git_braid rev-parse --show-toplevel) || exit 46
cd -P "$root" || exit 44
tmp=$(mktemp -d /tmp/braid-idx-XXXXXXXX)
trap 'rm -f "$tmp/index" "$tmp/index.lock"; rmdir "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
temp_path=$(cd -P "$tmp" && pwd -P)
case "$temp_path/" in "${PWD%/}/"*) exit 45;; esac
export GIT_INDEX_FILE="$tmp/index"
if git_braid rev-parse --verify --quiet 'HEAD^{commit}' >/dev/null; then
    git_braid read-tree HEAD
fi
git_braid add -A
tree=$(git_braid write-tree)
printf '%s\n' "$tree"
if [ -n "${1:-}" ]; then
    unset GIT_INDEX_FILE
    git_braid diff --no-ext-diff --no-textconv --no-color --ignore-submodules=none --find-renames --raw --numstat -z "$1" "$tree"
fi
"#;

const REMOTE_RESTORE: &str = r#"
set -e
root=$PWD
rest=$1
object=$2
mode=$3
while [ "$rest" != "${rest#*/}" ]; do
    part=./${rest%%/*}
    rest=${rest#*/}
    [ ! -L "$part" ] || exit 45
    if [ ! -d "$part" ]; then
        [ -n "$object" ] || exit 0
        mkdir "$part"
    fi
    cd -P "$part"
    case "$PWD/" in "${root%/}/"*) ;; *) exit 45;; esac
done
file=./$rest
case "$PWD/$rest" in */.[sS][sS][hH]/*|*/.codex/auth.json|*/.gemini/oauth_creds.json) exit 45;; esac
[ -L "$file" ] || [ ! -d "$file" ] || exit 46
if [ -z "$object" ]; then
    rm -f "$file"
    exit 0
fi
tmp=$(mktemp -d ./.braid-restore-XXXXXXXX)
trap 'rm -f "$tmp/value"; rmdir "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
if [ "$mode" = 120000 ]; then
    target=$(git_braid cat-file blob "$object" && printf x)
    ln -s -- "${target%x}" "$tmp/value"
else
    git_braid cat-file blob "$object" > "$tmp/value"
    [ "$mode" != 100755 ] || chmod +x "$tmp/value"
fi
# Remove the directory entry itself so mv cannot follow a symlink into a directory.
if [ -L "$file" ]; then rm -f "$file"; fi
mv -f "$tmp/value" "$file"
"#;

const REMOTE_MERGE: &str = r#"
set -e
branch=$1
strategy=$2
message=$3
before=$4
[ "$(git_braid rev-parse HEAD)" = "$before" ] || exit 45
for state in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
    if git_braid rev-parse --verify --quiet "$state" >/dev/null; then exit 45; fi
done
[ -z "$(git_braid status --porcelain=v2 --untracked-files=no)" ] || exit 45
cleanup_merge() {
    if [ "$(git_braid rev-parse HEAD)" = "$before" ]; then
        if [ "$strategy" = squash ]; then
            git_braid reset --merge >/dev/null 2>&1 || :
            squash_msg=$(git_braid rev-parse --git-path SQUASH_MSG)
            rm -f -- "$squash_msg"
        elif git_braid rev-parse --verify --quiet MERGE_HEAD >/dev/null; then
            git_braid merge --abort >/dev/null 2>&1 || :
        fi
    fi
}
trap 'cleanup_merge' EXIT
trap 'exit 1' HUP INT TERM
if [ "$strategy" = squash ]; then
    git_braid merge --squash -- "$branch" >&2
    if ! git_braid diff --cached --quiet; then git_braid commit -m "$message" >&2; fi
elif [ -n "$message" ]; then
    git_braid merge --no-ff -m "$message" -- "$branch" >&2
else
    git_braid merge --no-ff --no-edit -- "$branch" >&2
fi
git_braid rev-parse HEAD
"#;

struct TreeEntry {
    object: String,
    size: u64,
    is_blob: bool,
    mode: String,
}

#[cfg(windows)]
async fn bulk_snapshot_index(index: &Path) -> bool {
    use tokio::io::AsyncReadExt;

    let Ok(mut file) = tokio::fs::File::open(index).await else {
        return false;
    };
    let mut header = [0; 12];
    if file.read_exact(&mut header).await.is_err() || &header[..4] != b"DIRC" {
        return false;
    }
    // The index header stores the entry count after its signature and
    // version. Read only Braid's private HEAD index, including in worktrees.
    u32::from_be_bytes([header[8], header[9], header[10], header[11]]) >= 1_000
}

fn summary_from_change(change: ParsedChange, stats: Option<Numstat>) -> FileDiffSummary {
    let stats = stats.unwrap_or_default();
    FileDiffSummary {
        path: change.path,
        change: change.change,
        additions: clamp_count(stats.additions),
        deletions: clamp_count(stats.deletions),
        binary: stats.binary,
    }
}

fn clamp_count(value: u64) -> u32 {
    value.min(u64::from(u32::MAX)) as u32
}

fn validate_tree_id(tree: &str) -> Result<()> {
    if matches!(tree.len(), 40 | 64) && tree.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(GitError::InvalidTreeId(tree.to_owned()))
    }
}

fn validate_object_id(object: &str) -> Result<()> {
    if matches!(object.len(), 40 | 64) && object.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(GitError::InvalidOutput(format!(
            "invalid object ID in ls-tree output: {object}"
        )))
    }
}

fn validate_repo_relative(path: &str) -> Result<()> {
    if path.is_empty() || path.contains('\0') {
        return Err(GitError::InvalidPath(path.to_owned()));
    }
    let path = Path::new(path);
    if path.is_absolute() {
        return Err(GitError::InvalidPath(path.display().to_string()));
    }
    let mut has_normal_component = false;
    for component in path.components() {
        match component {
            Component::Normal(value) => {
                has_normal_component = true;
                if is_git_metadata(value) {
                    return Err(GitError::InvalidPath(path.display().to_string()));
                }
            }
            Component::CurDir => {
                return Err(GitError::InvalidPath(path.display().to_string()));
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GitError::InvalidPath(path.display().to_string()));
            }
        }
    }
    if has_normal_component {
        Ok(())
    } else {
        Err(GitError::InvalidPath(path.display().to_string()))
    }
}

fn is_git_metadata(value: &OsStr) -> bool {
    let value = value.to_string_lossy();
    if cfg!(windows) {
        value.eq_ignore_ascii_case(".git")
    } else {
        value == ".git"
    }
}

async fn repository_path(root: &Path, relative: &str) -> Result<PathBuf> {
    let canonical_root = tokio::fs::canonicalize(root).await?;
    let target = root.join(relative);
    let mut ancestor = target.parent().unwrap_or(root).to_path_buf();

    loop {
        match tokio::fs::symlink_metadata(&ancestor).await {
            Ok(_) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                ancestor = ancestor
                    .parent()
                    .ok_or_else(|| GitError::InvalidPath(relative.to_owned()))?
                    .to_path_buf();
            }
            Err(error) => return Err(error.into()),
        }
    }

    let canonical_ancestor = tokio::fs::canonicalize(&ancestor).await?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err(GitError::PathOutsideRepository(target));
    }
    Ok(target)
}

fn unique_restore_path(parent: &Path) -> PathBuf {
    loop {
        let counter = RESTORE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(
            ".braid-restore-{}-{counter}.tmp",
            std::process::id()
        ));
        if !candidate.exists() {
            return candidate;
        }
    }
}

pub(crate) fn git_path(bytes: &[u8]) -> Result<PathBuf> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        Ok(PathBuf::from(std::ffi::OsString::from_vec(bytes.to_vec())))
    }
    #[cfg(windows)]
    {
        String::from_utf8(bytes.to_vec())
            .map(PathBuf::from)
            .map_err(|_| GitError::InvalidOutput("Git path is not UTF-8".into()))
    }
}

pub(crate) fn trim_line(bytes: &[u8]) -> &[u8] {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    bytes.strip_suffix(b"\r").unwrap_or(bytes)
}

pub(crate) fn command_message(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    if stderr.is_empty() {
        output.status.code().map_or_else(
            || output.status.to_string(),
            |code| format!("exit code {code}"),
        )
    } else {
        stderr.to_owned()
    }
}

fn format_args(args: &[&str]) -> String {
    let mut message = String::from("git");
    for arg in args {
        message.push(' ');
        message.push_str(&format!("{arg:?}"));
    }
    message
}

fn format_os_args(args: &[&OsStr]) -> String {
    let mut message = String::from("git");
    for arg in args {
        message.push(' ');
        message.push_str(&format!("{:?}", arg.to_string_lossy()));
    }
    message
}

fn find_git_executable() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path) {
        for name in git_names() {
            let candidate = directory.join(name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn git_names() -> &'static [&'static str] {
    #[cfg(windows)]
    {
        &["git.exe"]
    }
    #[cfg(not(windows))]
    {
        &["git"]
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(windows)]
    {
        metadata.is_file()
    }
}

fn hide_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = command;
    }
}

pub(crate) fn paths_equal(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_repository_paths_with_unicode_and_spaces() {
        validate_repo_relative("目录 with spaces/file.txt").unwrap();
        validate_repo_relative(".gitignore").unwrap();
    }

    #[test]
    fn rejects_paths_that_could_escape_or_mutate_git_metadata() {
        for path in [
            "",
            ".",
            "./file.txt",
            "../file.txt",
            "dir/../file.txt",
            ".git/config",
        ] {
            assert!(
                matches!(validate_repo_relative(path), Err(GitError::InvalidPath(_))),
                "{path:?} should be rejected"
            );
        }
    }

    #[test]
    fn validates_sha1_and_sha256_tree_ids() {
        validate_tree_id(&"a".repeat(40)).unwrap();
        validate_tree_id(&"0".repeat(64)).unwrap();
        assert!(matches!(
            validate_tree_id("not-a-tree"),
            Err(GitError::InvalidTreeId(_))
        ));
        assert!(matches!(
            validate_tree_id(&"g".repeat(40)),
            Err(GitError::InvalidTreeId(_))
        ));
    }

    #[tokio::test]
    async fn snapshot_and_diff_summary_returns_end_tree_and_diff_in_one_call() {
        let dir = tempfile::tempdir().expect("tempdir");
        let git = Git::detect().await.expect("git installed");
        let init = Command::new(git.executable())
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status()
            .await
            .expect("git init");
        assert!(init.success());

        std::fs::write(dir.path().join("README.md"), "line1\n").unwrap();
        let baseline = git.snapshot(dir.path()).await.expect("baseline snapshot");

        std::fs::write(dir.path().join("README.md"), "line1\nline2\n").unwrap();
        std::fs::write(dir.path().join("report.csv"), "a,b\n1,2\n").unwrap();

        let (end_tree, summaries) = git
            .snapshot_and_diff_summary(dir.path(), Some(&baseline))
            .await
            .expect("combined snapshot + diff");
        assert_ne!(end_tree, baseline);
        let summaries = summaries.expect("diff summaries present");
        assert_eq!(summaries.len(), 2);
        assert!(
            summaries
                .iter()
                .any(|s| s.path == "README.md" && s.additions == 1)
        );
        assert!(
            summaries
                .iter()
                .any(|s| s.path == "report.csv" && s.additions == 2)
        );
    }
}
