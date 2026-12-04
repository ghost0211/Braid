use std::{io, path::PathBuf};

/// Error returned by Git operations.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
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

    /// A local filesystem operation failed.
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// Result returned by Git operations.
pub type Result<T> = std::result::Result<T, GitError>;
