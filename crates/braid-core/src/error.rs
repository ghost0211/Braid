//! Errors shared by provider implementations and the desktop bridge.

use serde::Serialize;
use thiserror::Error;

/// Error data returned across the IPC boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Error)]
#[error("{message}")]
pub struct BraidError {
    pub code: String,
    pub message: String,
}

impl BraidError {
    pub const NOT_FOUND: &str = "not_found";
    pub const NOT_IMPLEMENTED: &str = "not_implemented";
    pub const PROVIDER_UNAVAILABLE: &str = "provider_unavailable";
    pub const INVALID_PATH: &str = "invalid_path";
    pub const CONFLICT: &str = "conflict";
    pub const INTERNAL: &str = "internal";

    /// Creates an error with a stable code and a human-readable message.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    /// Reports an IPC command whose implementation is pending.
    pub fn not_implemented(command: &str) -> Self {
        Self::new(
            Self::NOT_IMPLEMENTED,
            format!("Command {command} is not implemented"),
        )
    }
}

/// Result returned by Braid providers and IPC commands.
pub type Result<T> = std::result::Result<T, BraidError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_a_structured_ipc_error() {
        let error = BraidError::not_implemented("task_list");
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({
                "code": "not_implemented",
                "message": "Command task_list is not implemented",
            }),
        );
    }
}
