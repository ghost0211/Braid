//! Domain error mapping and transient SQLite retry helpers for [`crate::bot_runner::BotRunner`].
//!
//! All error messages are redacted by construction and prefixed with `[camelCaseReasonCode]`
//! when a [`BotReasonCode`] applies so desktop UI (`parseBotError`) and clients receive stable
//! machine-readable reason codes without leaking prompts, rules, memory text, or secrets.

use std::future::Future;
use std::time::Duration;

use braid_protocol::BotReasonCode;
use braid_store::StoreError;

use crate::bot_context::{scan_for_secrets, truncate_error_text};
use crate::bot_execution::BotExecutionError;
use crate::error::{BraidError, Result};

const STORE_RETRY_DELAYS_MS: &[u64] = &[5, 15, 30, 60, 100];
const REDACTED_SECRET_ERROR: &str = "[已脱敏：错误详情包含疑似密钥片段]";

/// Redacts recognized secret patterns and truncates an error string to `BOT_MAX_ERROR_BYTES`
/// before persisting to `bot_runs.error` / `bot_steps.error` or surfacing over IPC.
pub(crate) fn sanitize_error_text(text: &str) -> String {
    if scan_for_secrets(text).is_empty() {
        truncate_error_text(text)
    } else {
        REDACTED_SECRET_ERROR.to_owned()
    }
}

/// Optional wrapper around [`sanitize_error_text`].
pub(crate) fn sanitize_error_opt(text: Option<&str>) -> Option<String> {
    text.map(sanitize_error_text)
}

/// Returns the canonical camelCase wire string for a [`BotReasonCode`].
pub const fn reason_code_camel(reason: BotReasonCode) -> &'static str {
    match reason {
        BotReasonCode::RevisionMismatch => "revisionMismatch",
        BotReasonCode::IdempotencyConflict => "idempotencyConflict",
        BotReasonCode::BotDisabled => "botDisabled",
        BotReasonCode::BotArchived => "botArchived",
        BotReasonCode::ActiveRunExists => "activeRunExists",
        BotReasonCode::InvalidStateTransition => "invalidStateTransition",
        BotReasonCode::WorkspaceMissing => "workspaceMissing",
        BotReasonCode::WorkspaceNotGit => "workspaceNotGit",
        BotReasonCode::WorkspaceHostMismatch => "workspaceHostMismatch",
        BotReasonCode::WorkspaceImmutable => "workspaceImmutable",
        BotReasonCode::WorkspaceNoCommit => "workspaceNoCommit",
        BotReasonCode::TargetNotFound => "targetNotFound",
        BotReasonCode::TargetUnavailable => "targetUnavailable",
        BotReasonCode::TargetHostMismatch => "targetHostMismatch",
        BotReasonCode::DuplicateTargetKey => "duplicateTargetKey",
        BotReasonCode::IsolationViolation => "isolationViolation",
        BotReasonCode::WorktreePrepareFailed => "worktreePrepareFailed",
        BotReasonCode::ValidationFailed => "validationFailed",
        BotReasonCode::ByteLimitExceeded => "byteLimitExceeded",
        BotReasonCode::SecretDetected => "secretDetected",
        BotReasonCode::InvalidMemoryPath => "invalidMemoryPath",
        BotReasonCode::MemoryDecodeFailed => "memoryDecodeFailed",
        BotReasonCode::MemoryConflict => "memoryConflict",
        BotReasonCode::PlanParseFailed => "planParseFailed",
        BotReasonCode::PlanEmpty => "planEmpty",
        BotReasonCode::PlanDuplicateItemId => "planDuplicateItemId",
        BotReasonCode::PlanUnknownItemId => "planUnknownItemId",
        BotReasonCode::PlanUnauthorizedTarget => "planUnauthorizedTarget",
        BotReasonCode::PlanLimitExceeded => "planLimitExceeded",
        BotReasonCode::DailyStepLimitReached => "dailyStepLimitReached",
        BotReasonCode::DailyTokenLimitReached => "dailyTokenLimitReached",
        BotReasonCode::TokenUsageIncomplete => "tokenUsageIncomplete",
        BotReasonCode::UserCancelled => "userCancelled",
        BotReasonCode::BotDisabledCancelled => "botDisabledCancelled",
        BotReasonCode::StepTimedOut => "stepTimedOut",
        BotReasonCode::TurnMaxTokens => "turnMaxTokens",
        BotReasonCode::TurnRefusal => "turnRefusal",
        BotReasonCode::TurnError => "turnError",
        BotReasonCode::EmptyResponse => "emptyResponse",
        BotReasonCode::TaskDeleted => "taskDeleted",
        BotReasonCode::TaskTakenOver => "taskTakenOver",
        BotReasonCode::ReconciliationPending => "reconciliationPending",
        BotReasonCode::InterruptedOnRestart => "interruptedOnRestart",
        BotReasonCode::StopUnverified => "stopUnverified",
    }
}

/// Maps a [`BotReasonCode`] to its standard IPC [`BraidError`] code.
pub const fn ipc_code_for_reason(reason: BotReasonCode) -> &'static str {
    match reason {
        BotReasonCode::TargetUnavailable => BraidError::PROVIDER_UNAVAILABLE,
        BotReasonCode::InvalidMemoryPath | BotReasonCode::MemoryDecodeFailed => {
            BraidError::INVALID_PATH
        }
        _ => BraidError::CONFLICT,
    }
}

/// Builds a redacted [`BraidError`] prefixed with `[reasonCode]`.
pub fn bot_reason_error(
    ipc_code: &'static str,
    reason: BotReasonCode,
    message: impl AsRef<str>,
) -> BraidError {
    let safe_msg = sanitize_error_text(message.as_ref());
    let prefix = format!("[{}]", reason_code_camel(reason));
    let formatted = if safe_msg.starts_with(&prefix) {
        safe_msg
    } else {
        truncate_error_text(&format!("{prefix} {safe_msg}"))
    };
    BraidError::new(ipc_code, formatted)
}

/// Builds a `not_found` error for a missing Bot domain entity.
pub fn bot_not_found(entity: &'static str, id: &str) -> BraidError {
    BraidError::new(
        BraidError::NOT_FOUND,
        format!(
            "[{}] {entity} '{id}' 不存在。",
            reason_code_camel(BotReasonCode::ValidationFailed)
        ),
    )
}

/// Converts a [`StoreError`] into a structured, redacted Bot IPC [`BraidError`].
pub fn map_bot_store_error(err: StoreError) -> BraidError {
    match err {
        StoreError::NotFound { entity, id } => {
            let reason = if entity == "workspace" {
                BotReasonCode::WorkspaceMissing
            } else {
                BotReasonCode::ValidationFailed
            };
            bot_reason_error(
                BraidError::NOT_FOUND,
                reason,
                format!("{entity} '{id}' 不存在。"),
            )
        }
        StoreError::BotConflict { reason, message } => {
            bot_reason_error(ipc_code_for_reason(reason), reason, message)
        }
        StoreError::InvalidInput(msg) => {
            bot_reason_error(BraidError::CONFLICT, BotReasonCode::ValidationFailed, msg)
        }
        other => {
            let msg = sanitize_error_text(&other.to_string());
            let lower = msg.to_ascii_lowercase();
            if lower.contains("unique constraint") || lower.contains("foreign key constraint") {
                BraidError::new(BraidError::CONFLICT, msg)
            } else {
                BraidError::new(BraidError::INTERNAL, msg)
            }
        }
    }
}

/// Converts a [`BotExecutionError`] into a structured Bot IPC [`BraidError`] with `[reasonCode]`.
pub fn map_bot_execution_error(err: BotExecutionError) -> BraidError {
    let ipc_code = err.ipc_code();
    let safe_msg = err.safe_error_text();
    match err.reason_code() {
        Some(reason) => bot_reason_error(ipc_code, reason, safe_msg),
        None => BraidError::new(ipc_code, safe_msg),
    }
}

/// Retries a transient `SQLITE_BUSY` / `SQLITE_LOCKED` store operation with bounded backoff.
pub async fn retry_store_op<T, F, Fut>(mut op: F) -> std::result::Result<T, StoreError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = std::result::Result<T, StoreError>>,
{
    let mut attempt = 0usize;
    loop {
        match op().await {
            Ok(val) => return Ok(val),
            Err(err) if err.is_retryable() && attempt < STORE_RETRY_DELAYS_MS.len() => {
                tokio::time::sleep(Duration::from_millis(STORE_RETRY_DELAYS_MS[attempt])).await;
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

/// Helper converting a retried store call directly into `crate::error::Result<T>`.
pub async fn run_store_op<T, F, Fut>(op: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = std::result::Result<T, StoreError>>,
{
    retry_store_op(op).await.map_err(map_bot_store_error)
}

/// Evaluates an async store expression inside a retry loop while keeping temporary repository
/// handles (such as `self.bots_repo()` or `self.store.workspaces()`) alive across `.await`.
macro_rules! run_store_retry {
    ($op:expr) => {
        $crate::bot_runner::error::run_store_op(|| async { ($op).await })
    };
}
pub(crate) use run_store_retry;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_error_text_redacts_embedded_secrets_without_leaking_tokens() {
        let fake_openai = format!(
            "provider error: {} rejected",
            "sk-1234567890abcdef1234567890"
        );
        let sanitized = sanitize_error_text(&fake_openai);
        assert!(!sanitized.contains("sk-1234567890"));
        assert!(sanitized.contains("已脱敏"));

        let ipc_err = bot_reason_error(
            BraidError::CONFLICT,
            BotReasonCode::TurnError,
            format!("token leaked: {}", "ghp_1234567890abcdef1234567890"),
        );
        assert!(ipc_err.message.starts_with("[turnError]"));
        assert!(!ipc_err.message.contains("ghp_1234567890"));
    }
}
