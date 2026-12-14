//! Shared Braid domain types and their IPC representation.

mod entities;
mod events;
mod ipc;

pub use entities::*;
pub use events::*;
pub use ipc::*;

mod project_hooks;
pub use project_hooks::*;
