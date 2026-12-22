//! Broadcast bridge forwarding [`CoreEvent`] to Tauri frontend events (`braid://*`).

use std::sync::Arc;

use braid_core::{BraidCore, CoreEvent};
use braid_protocol::TaskSnapshot;
use tauri::{AppHandle, Emitter, Runtime};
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
/// Event name for scheduled task updates (`ScheduledTask`).
pub(crate) const EVENT_SCHEDULE_UPDATED: &str = "braid://schedule-updated";
/// Event name for scheduled task deletions (`String` schedule ID).
pub(crate) const EVENT_SCHEDULE_DELETED: &str = "braid://schedule-deleted";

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
                    let snapshot = core
                        .store()
                        .tasks()
                        .with_activity(task.clone())
                        .await
                        .unwrap_or(TaskSnapshot {
                            task,
                            last_activity: None,
                        });
                    if let Err(err) = app.emit(EVENT_TASK_UPDATED, &snapshot) {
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
                }
                Ok(CoreEvent::ScheduleUpdated(schedule)) => {
                    if let Err(err) = app.emit(EVENT_SCHEDULE_UPDATED, &schedule) {
                        debug!(error = %err, "Failed to emit braid://schedule-updated");
                    }
                }
                Ok(CoreEvent::ScheduleDeleted(schedule_id)) => {
                    if let Err(err) = app.emit(EVENT_SCHEDULE_DELETED, &schedule_id) {
                        debug!(error = %err, "Failed to emit braid://schedule-deleted");
                    }
                }
                Err(RecvError::Lagged(skipped)) => {
                    warn!(
                        skipped,
                        "Tauri event bridge lagged behind BraidCore broadcast channel; resyncing task snapshots"
                    );
                    if let Ok(snapshots) = core.store().tasks().list_with_activity(None).await {
                        for snapshot in snapshots {
                            if let Err(err) = app.emit(EVENT_TASK_UPDATED, &snapshot) {
                                debug!(error = %err, "Failed to emit resynced braid://task-updated");
                                break;
                            }
                        }
                    }
                }
                Err(RecvError::Closed) => {
                    debug!("BraidCore broadcast channel closed; stopping event bridge");
                    break;
                }
            }
        }
    });
}
