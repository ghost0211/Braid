//! Broadcast bridge forwarding [`CoreEvent`] to Tauri frontend events (`braid://*`)
//! and optional unfocused desktop notifications.

use std::sync::Arc;

use braid_core::{BraidCore, CoreEvent};
use braid_protocol::Notification;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::broadcast::error::RecvError;
use tracing::{debug, warn};

/// Event name for all task stream events (`TaskEventEnvelope`).
pub(crate) const EVENT_TASK_EVENT: &str = "braid://task-event";
/// Event name for task metadata updates (`Task`).
pub(crate) const EVENT_TASK_UPDATED: &str = "braid://task-updated";
/// Event name for provider status changes (`ProviderInfo`).
pub(crate) const EVENT_PROVIDER_UPDATED: &str = "braid://provider-updated";
/// Event name for user notifications (`Notification`).
pub(crate) const EVENT_NOTIFICATION: &str = "braid://notification";

/// Spawns a background task forwarding [`BraidCore`] broadcasts to the Tauri frontend.
pub(crate) fn spawn_event_bridge<R: Runtime>(app: AppHandle<R>, core: Arc<BraidCore>) {
    let mut rx = core.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskEvent(envelope)) => {
                    if let Err(err) = app.emit(EVENT_TASK_EVENT, &envelope) {
                        debug!(error = %err, "Failed to emit braid://task-event");
                    }
                }
                Ok(CoreEvent::TaskUpdated(task)) => {
                    if let Err(err) = app.emit(EVENT_TASK_UPDATED, &task) {
                        debug!(error = %err, "Failed to emit braid://task-updated");
                    }
                }
                Ok(CoreEvent::ProviderUpdated(info)) => {
                    if let Err(err) = app.emit(EVENT_PROVIDER_UPDATED, &info) {
                        debug!(error = %err, "Failed to emit braid://provider-updated");
                    }
                }
                Ok(CoreEvent::Notification(note)) => {
                    if let Err(err) = app.emit(EVENT_NOTIFICATION, &note) {
                        debug!(error = %err, "Failed to emit braid://notification");
                    }
                    maybe_send_desktop_notification(&app, &note);
                }
                Err(RecvError::Lagged(skipped)) => {
                    warn!(
                        skipped,
                        "Tauri event bridge lagged behind BraidCore broadcast channel"
                    );
                }
                Err(RecvError::Closed) => {
                    debug!("BraidCore broadcast channel closed; stopping event bridge");
                    break;
                }
            }
        }
    });
}

fn maybe_send_desktop_notification<R: Runtime>(app: &AppHandle<R>, note: &Notification) {
    let title = match note.kind.as_str() {
        "approval" => "Braid · 需要审批",
        "error" => "Braid · 任务异常",
        _ => return,
    };

    let main_focused = app
        .get_webview_window("main")
        .and_then(|win| win.is_focused().ok())
        .unwrap_or(true);
    if main_focused {
        return;
    }

    if let Err(err) = app
        .notification()
        .builder()
        .title(title)
        .body(&note.message)
        .show()
    {
        debug!(error = %err, kind = %note.kind, "Failed to show OS notification");
    }
}
