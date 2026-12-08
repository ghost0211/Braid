//! Integrated terminal commands backed by [`braid_pty::PtyManager`].

use std::path::PathBuf;
use std::sync::Arc;

use braid_core::error::{BraidError, Result};
use braid_protocol::{TaskId, TerminalId};
use braid_pty::{PtyError, PtyManager};
use tauri::State;
use tauri::ipc::Channel;

use crate::state::AppState;

const SSH_TERMINAL_UNSUPPORTED: &str =
    "SSH 远程工作区暂不支持本地内置终端，请使用本地工作区任务或本机 SSH 客户端";

#[tauri::command]
pub(super) async fn terminal_open(
    state: State<'_, Arc<AppState>>,
    task_id: TaskId,
    cols: u16,
    rows: u16,
    on_output: Channel<String>,
) -> Result<TerminalId> {
    let task = state.core().task_get(&task_id).await?;
    let workspace = state
        .core()
        .store()
        .workspaces()
        .get(&task.workspace_id)
        .await
        .map_err(|error| BraidError::new(BraidError::INTERNAL, error.to_string()))?;

    if workspace
        .as_ref()
        .is_some_and(|workspace| workspace.ssh_host_id.is_some())
    {
        return Err(BraidError::new(
            BraidError::NOT_IMPLEMENTED,
            SSH_TERMINAL_UNSUPPORTED,
        ));
    }

    let cwd = if task.cwd.trim().is_empty() {
        workspace
            .as_ref()
            .map(|workspace| PathBuf::from(&workspace.path))
            .unwrap_or_else(|| PathBuf::from(&task.cwd))
    } else {
        PathBuf::from(&task.cwd)
    };

    let channel = on_output.clone();
    let output: Box<dyn Fn(String) + Send + Sync> = Box::new(move |text| {
        let _ = channel.send(text);
    });

    let pty = state.pty().clone();
    tokio::task::spawn_blocking(move || pty.open(task_id, cwd, cols, rows, output))
        .await
        .map_err(|error| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("终端启动任务异常终止：{error}"),
            )
        })?
        .map_err(map_pty_error)
}

#[tauri::command]
pub(super) fn terminal_write(
    state: State<'_, Arc<AppState>>,
    terminal_id: TerminalId,
    data: String,
) -> Result<()> {
    state
        .pty()
        .write(&terminal_id, &data)
        .map_err(map_pty_error)
}

#[tauri::command]
pub(super) fn terminal_resize(
    state: State<'_, Arc<AppState>>,
    terminal_id: TerminalId,
    cols: u16,
    rows: u16,
) -> Result<()> {
    state
        .pty()
        .resize(&terminal_id, cols, rows)
        .map_err(map_pty_error)
}

#[tauri::command]
pub(super) async fn terminal_close(
    state: State<'_, Arc<AppState>>,
    terminal_id: TerminalId,
) -> Result<()> {
    let pty: PtyManager = state.pty().clone();
    let id = terminal_id.clone();
    tokio::task::spawn_blocking(move || pty.close(&id))
        .await
        .map_err(|error| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("终端关闭任务异常终止：{error}"),
            )
        })?
        .map_err(map_pty_error)
}

fn map_pty_error(error: PtyError) -> BraidError {
    let code = match &error {
        PtyError::NotFound(_) => BraidError::NOT_FOUND,
        PtyError::InvalidCwd(_) => BraidError::INVALID_PATH,
        _ => BraidError::INTERNAL,
    };
    let message = match &error {
        PtyError::NotFound(_) => "终端会话不存在或已关闭。".to_owned(),
        PtyError::InvalidCwd(path) => format!("终端工作目录不存在或不可访问：{path}"),
        PtyError::Open(detail) => format!("无法创建本地终端：{detail}"),
        PtyError::Spawn(detail) => format!("无法启动本地终端 shell：{detail}"),
        PtyError::Write(detail) => format!("终端写入失败：{detail}"),
        PtyError::Resize(detail) => format!("终端窗口调整失败：{detail}"),
        PtyError::Worker(detail) => format!("无法启动终端后台线程：{detail}"),
    };
    BraidError::new(code, message)
}
