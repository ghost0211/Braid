//! WebSocket real-time event stream (`GET /ws/v1/events`) implementing `remote-gateway-v1` §2.3 & §5.

use parking_lot::Mutex as SyncMutex;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, Uri, header};
use axum::response::{IntoResponse, Response};
use braid_core::CoreEvent;
use braid_protocol::{Notification, ProviderInfo, ScheduledTask, TaskEventEnvelope, TaskSnapshot};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast::error::RecvError;
use tracing::debug;

use crate::auth::{
    AuthenticatedDevice, RevocationEvent, extract_bearer_token, has_forbidden_token_query,
};
use crate::config::{PROTOCOL_VERSION, SERVER_VERSION, now_ms};
use crate::http::{ApiError, GatewayAppState};

/// Application-defined WebSocket close code for unauthorized or revoked sessions (`remote-gateway-v1` §2.3).
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;
/// Standard WebSocket close code for server shutdown ("Going Away").
const WS_CLOSE_GOING_AWAY: u16 = 1001;
/// Timeout waiting for the first-frame `{ "type": "auth", "token": "..." }` fallback.
const FIRST_FRAME_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum ServerWsFrame {
    Hello {
        server_version: String,
        protocol_version: String,
        host_name: String,
        device_id: String,
        server_time_ms: i64,
    },
    TaskEvent {
        envelope: TaskEventEnvelope,
    },
    TaskUpdated {
        task: TaskSnapshot,
    },
    ProviderUpdated {
        provider: ProviderInfo,
    },
    Notification {
        notification: Notification,
    },
    ScheduleUpdated {
        schedule: ScheduledTask,
    },
    ScheduleDeleted {
        schedule_id: String,
    },
    Lagged {
        skipped: u64,
    },
    Pong {
        ts: i64,
    },
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum ClientWsFrame {
    Auth {
        token: String,
    },
    Ping {
        #[serde(default)]
        ts: Option<i64>,
    },
    Subscribe {
        #[serde(default)]
        task_ids: Option<Vec<String>>,
    },
}

struct ActiveConnectionGuard(Arc<AtomicUsize>);

impl ActiveConnectionGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}

impl Drop for ActiveConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

struct DeviceOnlineGuard {
    active_by_device: Arc<SyncMutex<HashMap<String, usize>>>,
    device_id: String,
}

impl DeviceOnlineGuard {
    fn new(active_by_device: Arc<SyncMutex<HashMap<String, usize>>>, device_id: String) -> Self {
        {
            let mut map = active_by_device.lock();
            *map.entry(device_id.clone()).or_insert(0) += 1;
        }
        Self {
            active_by_device,
            device_id,
        }
    }
}

impl Drop for DeviceOnlineGuard {
    fn drop(&mut self) {
        let mut map = self.active_by_device.lock();
        if let Some(count) = map.get_mut(&self.device_id) {
            if *count <= 1 {
                map.remove(&self.device_id);
            } else {
                *count -= 1;
            }
        }
    }
}

/// Axum handler for `GET /ws/v1/events`.
///
/// Supports:
/// 1. Handshake `Authorization: Bearer <token>` (preferred).
/// 2. First-frame `{ "type": "auth", "token": "<token>" }` within 5 seconds when no `Authorization` header is present.
/// 3. Strictly rejects URL query token parameters (`?token=...`) with `401`.
pub(crate) async fn ws_events(
    ws: WebSocketUpgrade,
    State(state): State<GatewayAppState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if has_forbidden_token_query(&uri) {
        return ApiError::unauthorized(
            "Permanent tokens must not be passed in URL query parameters",
        )
        .into_response();
    }

    let pre_auth = if headers.contains_key(header::AUTHORIZATION) {
        let Some(token) = extract_bearer_token(&headers) else {
            return ApiError::unauthorized("Invalid or revoked access token").into_response();
        };
        let Some(device) = state.auth.authenticate_bearer(token) else {
            return ApiError::unauthorized("Invalid or revoked access token").into_response();
        };
        Some(device)
    } else {
        None
    };

    ws.on_upgrade(move |socket| handle_socket(socket, state, pre_auth))
}

async fn handle_socket(
    socket: WebSocket,
    state: GatewayAppState,
    pre_auth: Option<AuthenticatedDevice>,
) {
    let _conn_guard = ActiveConnectionGuard::new(Arc::clone(&state.active_ws_connections));
    let mut revocation_rx = state.auth.subscribe_revocations();
    let mut shutdown_rx = state.shutdown_rx.clone();
    let (mut ws_tx, mut ws_rx) = socket.split();

    let device = match pre_auth {
        Some(device) => {
            // Re-verify active status after subscribing to revocations to close any race window.
            if !state.auth.is_device_active(&device.device_id) {
                let _ = close_with_code(&mut ws_tx, WS_CLOSE_UNAUTHORIZED, "Device revoked").await;
                return;
            }
            device
        }
        None => {
            let auth_result = tokio::time::timeout(
                FIRST_FRAME_AUTH_TIMEOUT,
                wait_for_first_frame_auth(&mut ws_tx, &mut ws_rx, &state),
            )
            .await;

            match auth_result {
                Ok(Some(device)) => device,
                Ok(None) => {
                    let _ =
                        close_with_code(&mut ws_tx, WS_CLOSE_UNAUTHORIZED, "Unauthorized").await;
                    return;
                }
                Err(_) => {
                    let _ =
                        close_with_code(&mut ws_tx, WS_CLOSE_UNAUTHORIZED, "Auth timeout").await;
                    return;
                }
            }
        }
    };

    // Track per-device live WebSocket presence once authenticated.
    let _device_online_guard = DeviceOnlineGuard::new(
        Arc::clone(&state.active_ws_by_device),
        device.device_id.clone(),
    );

    // Subscribe to CoreEvent before sending `hello` so no live event is lost across the handshake.
    let mut core_rx = state.core.subscribe();

    let hello = ServerWsFrame::Hello {
        server_version: SERVER_VERSION.to_owned(),
        protocol_version: PROTOCOL_VERSION.to_owned(),
        host_name: state.effective_host_name(),
        device_id: device.device_id.clone(),
        server_time_ms: now_ms(),
    };
    if send_json_frame(&mut ws_tx, &hello).await.is_err() {
        return;
    }

    let mut subscribed_task_ids: Option<HashSet<String>> = None;

    loop {
        tokio::select! {
            biased;

            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    let _ = close_with_code(&mut ws_tx, WS_CLOSE_GOING_AWAY, "Server shutting down").await;
                    break;
                }
            }

            rev = revocation_rx.recv() => {
                let revoked = match rev {
                    Ok(RevocationEvent::All) => true,
                    Ok(RevocationEvent::Device(id)) => id == device.device_id,
                    Err(RecvError::Lagged(_)) => !state.auth.is_device_active(&device.device_id),
                    Err(RecvError::Closed) => false,
                };
                if revoked {
                    debug!(device_id = %device.device_id, "Closing WebSocket for revoked device");
                    let _ = close_with_code(&mut ws_tx, WS_CLOSE_UNAUTHORIZED, "Device revoked").await;
                    break;
                }
            }

            core_event = core_rx.recv() => {
                match core_event {
                    Ok(CoreEvent::TaskEvent(envelope)) => {
                        let allowed = subscribed_task_ids
                            .as_ref()
                            .is_none_or(|ids| ids.contains(&envelope.task_id));
                        if allowed
                            && send_json_frame(&mut ws_tx, &ServerWsFrame::TaskEvent { envelope })
                                .await
                                .is_err()
                        {
                            break;
                        }
                    }
                    Ok(CoreEvent::TaskUpdated(task)) => {
                        let snapshot = state
                            .core
                            .store()
                            .tasks()
                            .with_activity(task.clone())
                            .await
                            .unwrap_or(TaskSnapshot {
                                task,
                                last_activity: None,
                            });
                        if send_json_frame(&mut ws_tx, &ServerWsFrame::TaskUpdated { task: snapshot })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(CoreEvent::ProviderUpdated(provider)) => {
                        if send_json_frame(&mut ws_tx, &ServerWsFrame::ProviderUpdated { provider })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(CoreEvent::Notification(notification)) => {
                        if send_json_frame(&mut ws_tx, &ServerWsFrame::Notification { notification })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(CoreEvent::ScheduleUpdated(schedule)) => {
                        if send_json_frame(&mut ws_tx, &ServerWsFrame::ScheduleUpdated { schedule })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(CoreEvent::ScheduleDeleted(schedule_id)) => {
                        if send_json_frame(
                            &mut ws_tx,
                            &ServerWsFrame::ScheduleDeleted { schedule_id },
                        )
                        .await
                        .is_err()
                        {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        if send_json_frame(&mut ws_tx, &ServerWsFrame::Lagged { skipped })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(RecvError::Closed) => {
                        let _ = close_with_code(&mut ws_tx, WS_CLOSE_GOING_AWAY, "Event bus closed").await;
                        break;
                    }
                }
            }

            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        // Never log raw client text frames in case a client resends an auth frame.
                        match serde_json::from_str::<ClientWsFrame>(&text) {
                            Ok(ClientWsFrame::Ping { ts }) => {
                                let _ = state.auth.touch_device_last_seen(&device.device_id);
                                let pong = ServerWsFrame::Pong {
                                    ts: ts.unwrap_or_else(now_ms),
                                };
                                if send_json_frame(&mut ws_tx, &pong).await.is_err() {
                                    break;
                                }
                            }
                            Ok(ClientWsFrame::Subscribe { task_ids }) => {
                                subscribed_task_ids =
                                    task_ids.map(|ids| ids.into_iter().collect());
                            }
                            Ok(ClientWsFrame::Auth { .. }) => {
                                // Already authenticated; ignore duplicate auth frame.
                            }
                            Err(_) => {
                                debug!(device_id = %device.device_id, "Ignored unrecognized WebSocket client frame");
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = state.auth.touch_device_last_seen(&device.device_id);
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        let _ = state.auth.touch_device_last_seen(&device.device_id);
                    }
                    Some(Ok(Message::Binary(_))) => {
                        // Text JSON protocol only; ignore binary frames.
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        break;
                    }
                }
            }
        }
    }
}

async fn wait_for_first_frame_auth(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    ws_rx: &mut futures_util::stream::SplitStream<WebSocket>,
    state: &GatewayAppState,
) -> Option<AuthenticatedDevice> {
    while let Some(msg) = ws_rx.next().await {
        match msg {
            Ok(Message::Text(text)) => {
                let Ok(ClientWsFrame::Auth { token }) = serde_json::from_str(&text) else {
                    return None;
                };
                return state.auth.authenticate_bearer(&token);
            }
            Ok(Message::Ping(payload)) => {
                if ws_tx.send(Message::Pong(payload)).await.is_err() {
                    return None;
                }
            }
            Ok(Message::Pong(_)) => continue,
            Ok(Message::Binary(_)) | Ok(Message::Close(_)) | Err(_) => return None,
        }
    }
    None
}

async fn send_json_frame(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    frame: &ServerWsFrame,
) -> Result<(), axum::Error> {
    let payload = serde_json::to_string(frame).expect("ServerWsFrame serialization is infallible");
    ws_tx.send(Message::Text(payload.into())).await
}

async fn close_with_code(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    code: u16,
    reason: &'static str,
) -> Result<(), axum::Error> {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = ws_tx.send(Message::Close(Some(frame))).await;
    ws_tx.close().await
}
