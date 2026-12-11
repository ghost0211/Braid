//! Error types and conversions to [`braid_core::error::BraidError`].

use braid_core::error::BraidError;
use thiserror::Error;

/// Internal error enum for ACP transport, protocol, and pool operations.
#[derive(Debug, Error)]
pub enum AcpError {
    #[error("JSON-RPC error ({code}): {message}")]
    Rpc {
        code: i64,
        message: String,
        data: Option<serde_json::Value>,
    },

    #[error("ACP request `{method}` timed out after {timeout_ms}ms")]
    Timeout { method: String, timeout_ms: u64 },

    #[error("ACP transport closed: {reason}")]
    TransportClosed { reason: String },

    #[error("ACP protocol error: {0}")]
    Protocol(String),

    #[error("ACP session not found: {0}")]
    SessionNotFound(String),

    #[error("ACP permission request not found: {0}")]
    PermissionNotFound(String),

    #[error("ACP elicitation question request not found: {0}")]
    QuestionNotFound(String),

    #[error("ACP capability not supported: {0}")]
    Unsupported(String),

    #[error(transparent)]
    Core(#[from] BraidError),
}

impl AcpError {
    /// Returns true if the remote agent explicitly reported "method not found" (`-32601`).
    pub fn is_method_not_found(&self) -> bool {
        matches!(self, Self::Rpc { code: -32601, .. })
    }

    /// Returns true if the remote agent rejected media attachments because a pending
    /// interactive question must be answered in plain text (JSON-RPC `-32602`).
    pub fn is_pending_question_media_rejection(&self) -> bool {
        match self {
            Self::Rpc {
                code: -32602,
                message,
                ..
            } => {
                let lower = message.to_ascii_lowercase();
                lower.contains("pending question") || lower.contains("media attachments")
            }
            _ => false,
        }
    }
}

impl From<AcpError> for BraidError {
    fn from(err: AcpError) -> Self {
        match err {
            AcpError::Core(core_err) => core_err,
            AcpError::SessionNotFound(_)
            | AcpError::PermissionNotFound(_)
            | AcpError::QuestionNotFound(_) => {
                BraidError::new(BraidError::NOT_FOUND, err.to_string())
            }
            AcpError::Unsupported(_) => {
                BraidError::new(BraidError::NOT_IMPLEMENTED, err.to_string())
            }
            AcpError::TransportClosed { .. } => {
                BraidError::new(BraidError::PROVIDER_UNAVAILABLE, err.to_string())
            }
            AcpError::Rpc { .. } | AcpError::Timeout { .. } | AcpError::Protocol(_) => {
                BraidError::new(BraidError::INTERNAL, err.to_string())
            }
        }
    }
}
