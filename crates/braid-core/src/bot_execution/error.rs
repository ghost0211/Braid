//! Typed domain errors for managed Bot task execution, isolation enforcement, cancellation,
//! and persisted outcome extraction (WP-158).
//!
//! All error messages are redacted by construction: they never embed user prompts,
//! Bot memory bodies, rules text, or credential values.

use braid_protocol::BotReasonCode;
use braid_store::StoreError;
use thiserror::Error;

use crate::bot_context::{sanitize_secret_text, truncate_error_text};
use crate::error::BraidError;
use crate::worktree::ManagedWorktreeError;

/// Result alias returned by `bot_execution` operations.
pub type BotExecutionResult<T> = std::result::Result<T, BotExecutionError>;

/// Errors produced by managed Bot step validation, worktree isolation, task launch,
/// turn-scoped cancellation, and persisted outcome reconciliation.
#[derive(Debug, Error)]
pub enum BotExecutionError {
    /// Target `BotStep` row was not found in SQLite.
    #[error("bot step '{step_id}' not found")]
    StepNotFound { step_id: String },

    /// Step row lacked required pre-allocated identifiers or violated expected reservation state.
    #[error("invalid bot step reservation: {detail}")]
    InvalidStepReservation { detail: String },

    /// Bound workspace does not exist in SQLite or was deleted.
    #[error("bound workspace '{workspace_id}' is missing")]
    WorkspaceMissing { workspace_id: String },

    /// Bound workspace is not a Git repository (managed Bot steps never fall back to workspace cwd).
    #[error("{detail}")]
    WorkspaceNotGit { detail: String },

    /// Bound Git repository has no valid commit or `base_commit` is invalid.
    #[error("{detail}")]
    WorkspaceNoCommit { detail: String },

    /// Workspace SSH host changed or no longer matches the Bot's bound host.
    #[error("{detail}")]
    WorkspaceHostMismatch { detail: String },

    /// Target provider host does not match the bound workspace host (cross-host fallback forbidden).
    #[error("{detail}")]
    TargetHostMismatch { detail: String },

    /// Target provider is disabled, unregistered, not ready, or its SSH host is unavailable.
    #[error("{detail}")]
    TargetUnavailable { detail: String },

    /// Managed isolation invariant failed (Ask policy, empty `additional_dirs`, distinct worktree, or pinned commit).
    #[error("{detail}")]
    IsolationViolation { detail: String },

    /// Git worktree creation or pinned commit lookup failed (dispatch closed without fallback).
    #[error("{detail}")]
    WorktreePrepareFailed { detail: String },

    /// Cancellation took effect before the managed turn was dispatched to a provider.
    #[error("{detail}")]
    CancelledBeforeDispatch {
        reason: BotReasonCode,
        detail: String,
    },

    /// Persisting the managed Task or initial `TurnStarted` event failed.
    #[error("{detail}")]
    TaskCreationFailed {
        reason: Option<BotReasonCode>,
        detail: String,
    },

    /// Underlying SQLite storage error.
    #[error("{detail}")]
    Store {
        reason: Option<BotReasonCode>,
        ipc_code: &'static str,
        detail: String,
    },

    /// Unexpected internal failure.
    #[error("{detail}")]
    Internal { detail: String },
}

impl BotExecutionError {
    /// Returns the frozen [`BotReasonCode`] associated with this error, if applicable.
    pub const fn reason_code(&self) -> Option<BotReasonCode> {
        match self {
            Self::StepNotFound { .. } => None,
            Self::InvalidStepReservation { .. } => Some(BotReasonCode::InvalidStateTransition),
            Self::WorkspaceMissing { .. } => Some(BotReasonCode::WorkspaceMissing),
            Self::WorkspaceNotGit { .. } => Some(BotReasonCode::WorkspaceNotGit),
            Self::WorkspaceNoCommit { .. } => Some(BotReasonCode::WorkspaceNoCommit),
            Self::WorkspaceHostMismatch { .. } => Some(BotReasonCode::WorkspaceHostMismatch),
            Self::TargetHostMismatch { .. } => Some(BotReasonCode::TargetHostMismatch),
            Self::TargetUnavailable { .. } => Some(BotReasonCode::TargetUnavailable),
            Self::IsolationViolation { .. } => Some(BotReasonCode::IsolationViolation),
            Self::WorktreePrepareFailed { .. } => Some(BotReasonCode::WorktreePrepareFailed),
            Self::CancelledBeforeDispatch { reason, .. } => Some(*reason),
            Self::TaskCreationFailed { reason, .. } => *reason,
            Self::Store { reason, .. } => *reason,
            Self::Internal { .. } => None,
        }
    }

    /// Returns the stable IPC [`BraidError`] code for this error.
    pub const fn ipc_code(&self) -> &'static str {
        match self {
            Self::StepNotFound { .. } | Self::WorkspaceMissing { .. } => BraidError::NOT_FOUND,
            Self::TargetUnavailable { .. } => BraidError::PROVIDER_UNAVAILABLE,
            Self::InvalidStepReservation { .. }
            | Self::WorkspaceNotGit { .. }
            | Self::WorkspaceNoCommit { .. }
            | Self::WorkspaceHostMismatch { .. }
            | Self::TargetHostMismatch { .. }
            | Self::IsolationViolation { .. }
            | Self::WorktreePrepareFailed { .. }
            | Self::CancelledBeforeDispatch { .. } => BraidError::CONFLICT,
            Self::TaskCreationFailed { reason, .. } => {
                if reason.is_some() {
                    BraidError::CONFLICT
                } else {
                    BraidError::INTERNAL
                }
            }
            Self::Store { ipc_code, .. } => ipc_code,
            Self::Internal { .. } => BraidError::INTERNAL,
        }
    }

    /// Returns a UTF-8 bounded, redacted error text safe to store in `bot_steps.error`.
    pub fn safe_error_text(&self) -> String {
        truncate_error_text(&sanitize_secret_text(&self.to_string()))
    }

    /// Converts this typed error into an IPC-ready [`BraidError`].
    pub fn to_braid_error(&self) -> BraidError {
        BraidError::new(self.ipc_code(), self.safe_error_text())
    }
}

impl From<BotExecutionError> for BraidError {
    fn from(value: BotExecutionError) -> Self {
        value.to_braid_error()
    }
}

impl From<StoreError> for BotExecutionError {
    fn from(err: StoreError) -> Self {
        let reason = err.bot_reason();
        let ipc_code = match &err {
            StoreError::NotFound { .. } => BraidError::NOT_FOUND,
            StoreError::BotConflict { .. } | StoreError::InvalidInput(_) => BraidError::CONFLICT,
            other => {
                let lower = other.to_string().to_ascii_lowercase();
                if lower.contains("unique constraint") || lower.contains("foreign key constraint") {
                    BraidError::CONFLICT
                } else {
                    BraidError::INTERNAL
                }
            }
        };
        Self::Store {
            reason,
            ipc_code,
            detail: truncate_error_text(&sanitize_secret_text(&err.to_string())),
        }
    }
}

impl From<ManagedWorktreeError> for BotExecutionError {
    fn from(err: ManagedWorktreeError) -> Self {
        match err {
            ManagedWorktreeError::NotGit(detail) => Self::WorkspaceNotGit {
                detail: truncate_error_text(&sanitize_secret_text(&detail)),
            },
            ManagedWorktreeError::NoCommit(detail) => Self::WorkspaceNoCommit {
                detail: truncate_error_text(&sanitize_secret_text(&detail)),
            },
            ManagedWorktreeError::IsolationViolation(detail) => Self::IsolationViolation {
                detail: truncate_error_text(&sanitize_secret_text(&detail)),
            },
            ManagedWorktreeError::SshUnavailable(detail) => Self::TargetUnavailable {
                detail: truncate_error_text(&sanitize_secret_text(&detail)),
            },
            ManagedWorktreeError::PrepareFailed(detail) => Self::WorktreePrepareFailed {
                detail: truncate_error_text(&sanitize_secret_text(&detail)),
            },
        }
    }
}
