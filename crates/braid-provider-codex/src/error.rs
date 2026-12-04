//! Error types for the Codex `app-server` transport and adapter.

use braid_core::error::BraidError;
use serde_json::Value;
use thiserror::Error;

/// Internal error produced by the Codex transport, process pool, or protocol layer.
#[derive(Debug, Error)]
pub enum CodexError {
    /// Failed to spawn or manage the `codex app-server` child process.
    #[error("process error: {0}")]
    Process(String),

    /// Underlying stdio transport closed unexpectedly or process exited.
    #[error("transport closed: {reason}")]
    TransportClosed { reason: String },

    /// Outbound JSON-RPC request timed out before receiving a response.
    #[error("RPC request `{method}` timed out after {timeout_ms}ms")]
    Timeout { method: String, timeout_ms: u64 },

    /// JSON-RPC error returned by `codex app-server`.
    #[error("Codex RPC error ({code}): {message}")]
    Rpc {
        code: i64,
        message: String,
        data: Option<Value>,
    },

    /// Protocol framing or deserialization error.
    #[error("protocol error: {0}")]
    Protocol(String),
}

impl CodexError {
    /// Returns `true` when this error is a standard JSON-RPC `-32601 Method not found`.
    pub fn is_method_not_found(&self) -> bool {
        matches!(self, Self::Rpc { code: -32601, .. })
    }

    /// Returns `true` when this error indicates an authentication/login requirement.
    pub fn is_auth_required(&self) -> bool {
        match self {
            Self::Rpc { code, message, .. } => {
                let lower = message.to_ascii_lowercase();
                (*code == -32600 || *code == -32001 || *code == 401)
                    && (lower.contains("auth")
                        || lower.contains("login")
                        || lower.contains("logged in")
                        || lower.contains("unauthorized")
                        || lower.contains("credential"))
            }
            _ => false,
        }
    }
}

impl From<CodexError> for BraidError {
    fn from(err: CodexError) -> Self {
        match err {
            CodexError::Process(msg) => BraidError::new(BraidError::PROVIDER_UNAVAILABLE, msg),
            CodexError::TransportClosed { reason } => {
                BraidError::new(BraidError::PROVIDER_UNAVAILABLE, reason)
            }
            CodexError::Timeout { method, timeout_ms } => BraidError::new(
                BraidError::INTERNAL,
                format!("Codex RPC `{method}` timed out after {timeout_ms}ms"),
            ),
            CodexError::Rpc {
                code,
                message,
                data,
            } => {
                let detail = match data {
                    Some(d) => format!("Codex RPC error ({code}): {message} ({d})"),
                    None => format!("Codex RPC error ({code}): {message}"),
                };
                BraidError::new(BraidError::INTERNAL, detail)
            }
            CodexError::Protocol(msg) => BraidError::new(BraidError::INTERNAL, msg),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_errors_to_expected_braid_codes() {
        let closed: BraidError = CodexError::TransportClosed {
            reason: "eof".into(),
        }
        .into();
        assert_eq!(closed.code, BraidError::PROVIDER_UNAVAILABLE);

        let rpc = CodexError::Rpc {
            code: -32600,
            message: "codex account authentication required to read rate limits".into(),
            data: None,
        };
        assert!(rpc.is_auth_required());
        let braid: BraidError = rpc.into();
        assert_eq!(braid.code, BraidError::INTERNAL);

        let not_found = CodexError::Rpc {
            code: -32601,
            message: "Method not found".into(),
            data: None,
        };
        assert!(not_found.is_method_not_found());
    }
}
