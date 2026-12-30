//! Bot orchestration, scheduling, budget enforcement, cancellation, and startup recovery
//! service (WP-159).

mod aggregate;
mod error;
mod recovery;
mod runner;

pub use aggregate::{
    RunSettlementDecision, build_cancelled_result, build_plan_rejected_result,
    classify_and_aggregate_run,
};
pub use error::{
    bot_not_found, bot_reason_error, ipc_code_for_reason, map_bot_execution_error,
    map_bot_store_error, reason_code_camel, retry_store_op, run_store_op,
};
pub use recovery::{BotRecoveryReport, BotRunRecoveryAction};
pub use runner::{
    BotRunner, BotRunnerConfig, BotRunnerFaultHook, DEFAULT_BOT_SHUTDOWN_GRACE_TIMEOUT,
};
