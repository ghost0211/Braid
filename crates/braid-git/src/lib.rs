//! Git status, tree snapshots, and diffs for Braid tasks.
//!
//! Snapshots use a temporary index so reading the current working tree never
//! changes the index owned by the user.

mod branch;
mod error;
mod git;
mod github;
mod parse;
mod worktree;

pub use error::{GitError, Result};
pub use git::{DiffTarget, Git, TreeId};
pub use worktree::{MergeOutcome, WorktreeEntry};

pub mod ssh;
