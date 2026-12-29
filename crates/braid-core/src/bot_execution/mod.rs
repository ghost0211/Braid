//! Isolated managed Bot Task execution, turn-scoped cancellation, and persisted outcome
//! extraction (WP-158, contract v1.66).
//!
//! # Public Surface for WP-159 (`BotRunner`)
//! - **Executor**: [`BotStepExecutor`], [`ExecuteBotStepRequest`], [`BotStepExecutionResult`],
//!   [`SettledBotStep`], [`ReconcileBotStep`], [`ResolvedGitHead`].
//! - **Turn-scoped cancellation & liveness**: [`BotStepExecutor::cancel_step`],
//!   [`BotStepExecutor::cancel_managed_turn`], [`BotStepExecutor::is_managed_turn_active`],
//!   [`ManagedCancelOutcome`], [`ManagedTurnActivity`].
//! - **Persisted outcome extraction & recovery**: [`BotStepExecutor::extract_persisted_step_outcome`],
//!   [`BotStepExecutor::reconcile_step_from_store`], [`extract_persisted_step_outcome`],
//!   [`reconcile_step_from_store_with_activity`], [`PersistedStepOutcome`],
//!   [`ExtractedStepOutcome`].
//! - **Isolation validation**: [`validate_workspace_and_target`], [`validate_target_host_match`],
//!   [`verify_managed_session_isolation`].
//! - **Standalone runtime (tests/embedding)**: [`BotExecutionRuntime`], [`BotExecutionRuntimeConfig`].
//! - **Typed errors**: [`BotExecutionError`], [`BotExecutionResult`].

pub mod error;
pub mod executor;
pub mod isolation;
pub mod outcome;
pub mod runtime;
pub mod types;

pub use error::{BotExecutionError, BotExecutionResult};
pub use executor::BotStepExecutor;
pub use isolation::{
    validate_target_host_match, validate_workspace_and_target, verify_managed_session_isolation,
};
pub use outcome::{extract_persisted_step_outcome, reconcile_step_from_store_with_activity};
pub use runtime::{BotExecutionRuntime, BotExecutionRuntimeConfig};
pub use types::{
    BotStepExecutionResult, DEFAULT_CANCEL_CONFIRM_TIMEOUT, DEFAULT_LIVENESS_POLL_INTERVAL,
    ExecuteBotStepRequest, ExtractedStepOutcome, ManagedCancelOutcome, ManagedTurnActivity,
    PersistedStepOutcome, ReconcileBotStep, ResolvedGitHead, SettledBotStep,
};
