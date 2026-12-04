#![allow(
    unused_variables,
    reason = "Terminal commands are scheduled for M3 (WP-41)"
)]

use braid_core::error::Result;
use braid_protocol::{TaskId, TerminalId};
use tauri::ipc::Channel;

use super::not_implemented;

#[tauri::command]
pub(super) fn terminal_open(
    task_id: TaskId,
    cols: u16,
    rows: u16,
    on_output: Channel<String>,
) -> Result<TerminalId> {
    not_implemented("terminal_open")
}

#[tauri::command]
pub(super) fn terminal_write(terminal_id: TerminalId, data: String) -> Result<()> {
    not_implemented("terminal_write")
}

#[tauri::command]
pub(super) fn terminal_resize(terminal_id: TerminalId, cols: u16, rows: u16) -> Result<()> {
    not_implemented("terminal_resize")
}

#[tauri::command]
pub(super) fn terminal_close(terminal_id: TerminalId) -> Result<()> {
    not_implemented("terminal_close")
}
