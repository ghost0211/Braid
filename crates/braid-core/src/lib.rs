//! Public interfaces and runtime services for Braid's session coordination.

pub mod approval;
pub mod cli_resume;
pub mod compare;
pub mod compare_verify;
pub mod core;
pub mod diff;
pub mod error;
pub mod event_bus;
mod github;
mod handoff;
pub mod inventory;
pub mod lifecycle;
pub mod process;
mod project_config;
pub mod provider;
pub mod question;
pub mod registry;
pub mod review;
pub mod scheduler;
pub mod schedules;
pub mod session;
mod support;
mod sync_align;
pub mod updater;
pub mod workspace;
mod workspace_backend;
pub mod worktree;

pub use approval::ApprovalBroker;
pub use compare::CompareService;
pub use core::BraidCore;
pub use diff::DiffService;
pub use event_bus::{CoreEvent, EventBus};
pub use lifecycle::{CrashDecision, LifecycleConfig, SessionLifecycle};
pub use question::QuestionBroker;
pub use registry::ProviderRegistry;
pub use scheduler::{AcquireOutcome, QueuedTask, SchedulerSnapshot, TaskScheduler};
pub use schedules::{DEFAULT_SCHEDULE_POLL_INTERVAL, ScheduleRunner, compute_next_run_at};
pub use session::SessionManager;
pub use workspace::WorkspaceService;
pub use worktree::{PreparedWorktree, WorktreeService};

pub mod ssh;
pub mod telemetry;
pub mod usage_analytics;
pub mod voice;
pub mod workflow;
