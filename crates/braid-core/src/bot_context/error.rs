//! Typed domain errors for Bot memory storage, secret scanning, prompt assembly, and plan checks.
//!
//! All error messages are redacted by construction: they never embed raw secret values,
//! memory Markdown bodies, prompt text, or unvalidated JSON fragments.

use std::io::ErrorKind;

use braid_protocol::BotReasonCode;
use thiserror::Error;

use crate::bot_context::secrets::{SecretKind, scan_for_secrets};
use crate::error::BraidError;

/// Result alias returned by `bot_context` operations.
pub type BotContextResult<T> = std::result::Result<T, BotContextError>;

/// Errors produced by Bot Markdown memory storage, secret detection, context assembly,
/// and strict coordinator plan validation.
#[derive(Debug, Error)]
pub enum BotContextError {
    /// Caller supplied a non-canonical or unsafe `BotId`.
    #[error("invalid canonical bot id: {detail}")]
    InvalidBotId { detail: String },

    /// Memory directory chain or `MEMORY.md` failed containment, symlink, reparse point,
    /// hardlink, or regular-file safety checks.
    #[error("unsafe memory path: {detail}")]
    InvalidMemoryPath { detail: String },

    /// Existing `MEMORY.md` could not be decoded as valid UTF-8.
    #[error("failed to decode MEMORY.md as valid UTF-8; refusing to treat as empty or overwrite")]
    MemoryDecodeFailed,

    /// Underlying filesystem I/O error while reading or atomically replacing `MEMORY.md`.
    #[error("memory storage I/O error during {operation}: {kind:?}")]
    MemoryIo {
        operation: &'static str,
        kind: ErrorKind,
        #[source]
        source: std::io::Error,
    },

    /// Optimistic concurrency check failed because on-disk `MEMORY.md` revision changed.
    #[error("memory revision conflict: expected {expected_revision}, actual {actual_revision}")]
    MemoryConflict {
        expected_revision: String,
        actual_revision: String,
    },

    /// Input or file exceeded a frozen UTF-8 byte limit (never silently truncated).
    #[error("{field} exceeds UTF-8 byte limit ({actual_bytes} > {max_bytes} bytes)")]
    ByteLimitExceeded {
        field: &'static str,
        actual_bytes: usize,
        max_bytes: usize,
    },

    /// Potential credential or private key detected in text before saving or injecting.
    ///
    /// Never embeds any matched secret value or excerpt.
    #[error(
        "potential secret detected in {location} (kind: {kind}); remove credentials before continuing"
    )]
    SecretDetected {
        location: &'static str,
        kind: SecretKind,
    },

    /// Field failed structural or semantic validation (e.g. blank required text or invalid limit).
    #[error("validation failed for {field}: {detail}")]
    ValidationFailed { field: &'static str, detail: String },

    /// Coordinator plan output failed strict JSON, duplicate-key, unknown-field, or version checks.
    #[error("plan parse failed: {detail}")]
    PlanParseFailed { detail: String },

    /// Plan contains zero items.
    #[error("plan must contain at least one item")]
    PlanEmpty,

    /// Plan item count exceeded the allowed `max_workers` ceiling.
    #[error("plan item count ({count}) exceeds allowed limit ({max_workers})")]
    PlanLimitExceeded { count: usize, max_workers: usize },

    /// Plan item referenced a `targetKey` outside the explicit worker whitelist.
    #[error("plan item #{item_index} references unauthorized targetKey '{target_key}'")]
    PlanUnauthorizedTarget {
        item_index: usize,
        target_key: String,
    },

    /// Confirmed plan contained a duplicated `BotPlanItemId`.
    #[error("confirmed plan item #{item_index} duplicates item id '{item_id}'")]
    PlanDuplicateItemId { item_index: usize, item_id: String },

    /// Confirmed plan referenced a `BotPlanItemId` not present in the persisted draft plan.
    #[error("confirmed plan item #{item_index} references unknown item id '{item_id}'")]
    PlanUnknownItemId { item_index: usize, item_id: String },
}

impl BotContextError {
    /// Returns the frozen [`BotReasonCode`] associated with this error, if applicable.
    ///
    /// Raw filesystem I/O failures (`MemoryIo`) return `None` and map to `BraidError::INTERNAL`.
    pub const fn reason_code(&self) -> Option<BotReasonCode> {
        match self {
            Self::InvalidBotId { .. } | Self::InvalidMemoryPath { .. } => {
                Some(BotReasonCode::InvalidMemoryPath)
            }
            Self::MemoryDecodeFailed => Some(BotReasonCode::MemoryDecodeFailed),
            Self::MemoryIo { .. } => None,
            Self::MemoryConflict { .. } => Some(BotReasonCode::MemoryConflict),
            Self::ByteLimitExceeded { .. } => Some(BotReasonCode::ByteLimitExceeded),
            Self::SecretDetected { .. } => Some(BotReasonCode::SecretDetected),
            Self::ValidationFailed { .. } => Some(BotReasonCode::ValidationFailed),
            Self::PlanParseFailed { .. } => Some(BotReasonCode::PlanParseFailed),
            Self::PlanEmpty => Some(BotReasonCode::PlanEmpty),
            Self::PlanLimitExceeded { .. } => Some(BotReasonCode::PlanLimitExceeded),
            Self::PlanUnauthorizedTarget { .. } => Some(BotReasonCode::PlanUnauthorizedTarget),
            Self::PlanDuplicateItemId { .. } => Some(BotReasonCode::PlanDuplicateItemId),
            Self::PlanUnknownItemId { .. } => Some(BotReasonCode::PlanUnknownItemId),
        }
    }

    /// Returns the stable IPC [`BraidError`] code for this error.
    pub const fn ipc_code(&self) -> &'static str {
        match self {
            Self::InvalidBotId { .. }
            | Self::InvalidMemoryPath { .. }
            | Self::MemoryDecodeFailed => BraidError::INVALID_PATH,
            Self::MemoryIo { .. } => BraidError::INTERNAL,
            Self::MemoryConflict { .. }
            | Self::ByteLimitExceeded { .. }
            | Self::SecretDetected { .. }
            | Self::ValidationFailed { .. }
            | Self::PlanParseFailed { .. }
            | Self::PlanEmpty
            | Self::PlanLimitExceeded { .. }
            | Self::PlanUnauthorizedTarget { .. }
            | Self::PlanDuplicateItemId { .. }
            | Self::PlanUnknownItemId { .. } => BraidError::CONFLICT,
        }
    }

    /// Converts this typed error into an IPC-ready [`BraidError`] prefixed with `[reasonCode]`
    /// when a domain [`BotReasonCode`] applies.
    pub fn to_braid_error(&self) -> BraidError {
        let message = match self.reason_code() {
            Some(reason) => format!("[{}] {self}", reason_code_camel(reason)),
            None => self.to_string(),
        };
        BraidError::new(self.ipc_code(), message)
    }
}

impl From<BotContextError> for BraidError {
    fn from(value: BotContextError) -> Self {
        value.to_braid_error()
    }
}

/// Sanitizes an untrusted identifier (such as `targetKey` or `itemId`) before placing it into
/// a diagnostic error message so secrets, control characters, or huge strings can never leak.
pub(crate) fn sanitize_identifier_for_error(raw: &str) -> String {
    if !scan_for_secrets(raw).is_empty() {
        return "[redacted]".to_owned();
    }
    let cleaned: String = raw.chars().filter(|ch| !ch.is_control()).take(64).collect();
    if cleaned.is_empty() {
        "<empty>".to_owned()
    } else if raw.chars().count() > 64 {
        format!("{cleaned}...")
    } else {
        cleaned
    }
}

fn reason_code_camel(reason: BotReasonCode) -> &'static str {
    match reason {
        BotReasonCode::InvalidMemoryPath => "invalidMemoryPath",
        BotReasonCode::MemoryDecodeFailed => "memoryDecodeFailed",
        BotReasonCode::MemoryConflict => "memoryConflict",
        BotReasonCode::ByteLimitExceeded => "byteLimitExceeded",
        BotReasonCode::SecretDetected => "secretDetected",
        BotReasonCode::ValidationFailed => "validationFailed",
        BotReasonCode::PlanParseFailed => "planParseFailed",
        BotReasonCode::PlanEmpty => "planEmpty",
        BotReasonCode::PlanLimitExceeded => "planLimitExceeded",
        BotReasonCode::PlanUnauthorizedTarget => "planUnauthorizedTarget",
        BotReasonCode::PlanDuplicateItemId => "planDuplicateItemId",
        BotReasonCode::PlanUnknownItemId => "planUnknownItemId",
        _ => "validationFailed",
    }
}
