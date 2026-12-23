//! Error types and conversions to [`braid_core::error::BraidError`].

use braid_core::error::BraidError;
use thiserror::Error;

use crate::transport::{JSONRPC_QUOTA_EXHAUSTED, JSONRPC_RESOURCE_NOT_FOUND};

/// Stable structured [`BraidError::code`] emitted when an ACP server reports quota exhaustion (`-32003`).
pub const QUOTA_EXHAUSTED_CODE: &str = "quota_exhausted";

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

    /// Returns true if the remote agent reported a missing or cross-surface resource/session (`-32002`).
    pub fn is_resource_not_found(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: JSONRPC_RESOURCE_NOT_FOUND,
                ..
            }
        )
    }

    /// Returns true if the remote agent reported quota exhaustion (`-32003`).
    pub fn is_quota_exhausted(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: JSONRPC_QUOTA_EXHAUSTED,
                ..
            }
        )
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
            AcpError::Rpc {
                code: JSONRPC_QUOTA_EXHAUSTED,
                message,
                data,
            } => {
                let detail = match data {
                    Some(d) => format!(
                        "配额/额度已耗尽（quota exhausted, -32003）：{message}（{d}）。请检查账户额度、等待重置，或切换其他 Agent/模型继续。"
                    ),
                    None => format!(
                        "配额/额度已耗尽（quota exhausted, -32003）：{message}。请检查账户额度、等待重置，或切换其他 Agent/模型继续。"
                    ),
                };
                BraidError::new(QUOTA_EXHAUSTED_CODE, detail)
            }
            AcpError::Rpc { .. } | AcpError::Timeout { .. } | AcpError::Protocol(_) => {
                BraidError::new(BraidError::INTERNAL, err.to_string())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_quota_exhausted_32003_and_detects_resource_not_found_32002() {
        let quota_err = AcpError::Rpc {
            code: JSONRPC_QUOTA_EXHAUSTED,
            message: "Monthly quota exceeded".into(),
            data: Some(serde_json::json!({ "resetAt": "2027-01-01T00:00:00Z" })),
        };
        assert!(quota_err.is_quota_exhausted());
        let braid_err: BraidError = quota_err.into();
        assert_eq!(braid_err.code, QUOTA_EXHAUSTED_CODE);
        assert!(braid_err.message.contains("quota exhausted"));
        assert!(braid_err.message.contains("额度已耗尽"));
        assert!(braid_err.message.contains("-32003"));
        assert!(braid_err.message.contains("Monthly quota exceeded"));

        let missing_err = AcpError::Rpc {
            code: JSONRPC_RESOURCE_NOT_FOUND,
            message: "session not found".into(),
            data: None,
        };
        assert!(missing_err.is_resource_not_found());
        assert!(!missing_err.is_quota_exhausted());
    }
}
