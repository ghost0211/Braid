use std::{io, path::PathBuf};

/// Error returned by Git operations.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
    /// SSH transport failed before Git could return.
    #[error(transparent)]
    Ssh(#[from] crate::ssh::SshError),

    /// Git is not installed or could not be launched.
    #[error("Git is not available: {0}")]
    NotInstalled(String),

    /// The requested directory is not inside a Git working tree.
    #[error("not a Git working tree: {}", .0.display())]
    NotRepository(PathBuf),

    /// A Git command returned a non-zero exit status.
    #[error("Git command failed ({command}): {message}")]
    Command { command: String, message: String },

    /// Git returned data that did not match the documented machine format.
    #[error("unexpected Git output: {0}")]
    InvalidOutput(String),

    /// A tree ID was malformed or could not safely be passed to Git.
    #[error("invalid Git tree ID: {0}")]
    InvalidTreeId(String),

    /// A repository-relative path was malformed or attempted to leave the tree.
    #[error("invalid repository-relative path: {0}")]
    InvalidPath(String),

    /// Restoring a file would write through a path outside the repository.
    #[error("path resolves outside the repository: {}", .0.display())]
    PathOutsideRepository(PathBuf),

    /// Restoring a file would replace a directory.
    #[error("cannot restore over a directory: {}", .0.display())]
    PathIsDirectory(PathBuf),

    /// The repository has no commits yet, so a branch/worktree cannot be created from HEAD.
    #[error("Git repository has no commits yet: {}", .0.display())]
    EmptyRepository(PathBuf),

    /// A Git branch name was empty or rejected by `git check-ref-format`.
    #[error("invalid Git branch name: {0}")]
    InvalidBranch(String),

    /// Creating a branch failed because a local branch with the same name already exists.
    #[error("Git branch already exists: {0}")]
    BranchAlreadyExists(String),

    /// Checking out or referencing a local branch failed because it does not exist.
    #[error("Git branch not found: {0}")]
    BranchNotFound(String),

    /// Checking out a branch failed (for example, due to conflicting uncommitted edits).
    #[error("failed to checkout Git branch '{branch}': {message}")]
    CheckoutFailed { branch: String, message: String },

    /// The requested worktree target directory already exists.
    #[error("worktree path already exists: {}", .0.display())]
    WorktreeExists(PathBuf),

    /// `commit_all` was requested on a clean working tree with nothing to commit.
    #[error("nothing to commit in working tree")]
    NothingToCommit,

    /// The target working tree has uncommitted tracked changes or an active merge/rebase.
    #[error("working tree has uncommitted changes or an in-progress operation: {}", .0.display())]
    DirtyWorkingTree(PathBuf),

    /// Merging a worktree branch would produce conflicts; the source working tree was left clean.
    #[error("merge conflict merging '{branch}' into '{target}' ({} conflicted file(s))", files.len())]
    MergeConflict {
        branch: String,
        target: String,
        files: Vec<String>,
    },

    /// A local filesystem operation failed.
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// Result returned by Git operations.
pub type Result<T> = std::result::Result<T, GitError>;
