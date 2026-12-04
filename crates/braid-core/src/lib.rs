//! Public interfaces and runtime services for Braid's session coordination.

pub mod approval;
pub mod core;
pub mod diff;
pub mod error;
pub mod event_bus;
pub mod process;
pub mod provider;
pub mod registry;
pub mod session;
mod support;
pub mod workspace;
pub mod worktree;

pub use approval::ApprovalBroker;
pub use core::BraidCore;
pub use diff::DiffService;
pub use event_bus::{CoreEvent, EventBus};
pub use registry::ProviderRegistry;
pub use session::SessionManager;
pub use workspace::WorkspaceService;
pub use worktree::{PreparedWorktree, WorktreeService};
