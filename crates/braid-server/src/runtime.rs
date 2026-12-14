//! Embeddable [`RemoteGateway`] lifecycle manager for desktop (`WP-88`) and headless CLI.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use braid_core::BraidCore;
use parking_lot::Mutex as SyncMutex;
use tokio::net::TcpListener;
use tokio::sync::{Mutex as AsyncMutex, watch};
use tokio::task::JoinHandle;
use tracing::{info, warn};

use crate::auth::AuthService;
use crate::config::{
    BindMode, GatewayConfig, GatewayError, GatewayRuntimeStatus, PairedDeviceSummary,
};
use crate::http::{GatewayAppState, build_router};
use crate::pairing::PairingTicket;
use crate::state_store::GatewayStateStore;
use crate::tailscale::{ResolvedBind, detect_tailscale_ipv4, resolve_bind_addr};

const EXTERNAL_REVOKE_POLL_INTERVAL: Duration = Duration::from_secs(1);
const SHUTDOWN_JOIN_TIMEOUT: Duration = Duration::from_secs(3);

struct RunningGateway {
    bind_mode: BindMode,
    listen_addr: SocketAddr,
    base_url: String,
    tailscale_ip: Option<Ipv4Addr>,
    fallback_to_loopback: bool,
    fallback_reason: Option<String>,
    host_name: String,
    shutdown_tx: watch::Sender<bool>,
    server_handle: JoinHandle<()>,
    watcher_handle: JoinHandle<()>,
}

/// Embeddable remote control gateway hosting `remote-gateway-v1` over an existing [`BraidCore`].
///
/// Designed to be mounted directly inside the Tauri desktop process (WP-88) as well as driven
/// by the standalone headless `braid-server` CLI binary.
pub struct RemoteGateway {
    core: Arc<BraidCore>,
    auth: Arc<AuthService>,
    active_ws_connections: Arc<AtomicUsize>,
    active_ws_by_device: Arc<SyncMutex<HashMap<String, usize>>>,
    lifecycle_lock: AsyncMutex<()>,
    running: SyncMutex<Option<RunningGateway>>,
}

impl Drop for RemoteGateway {
    fn drop(&mut self) {
        if let Some(running) = self.running.get_mut().take() {
            let _ = running.shutdown_tx.send(true);
            running.watcher_handle.abort();
            running.server_handle.abort();
        }
    }
}

impl RemoteGateway {
    /// Creates a new [`RemoteGateway`] backed by `core` and `<data_dir>/remote-gateway.json`.
    pub fn new(core: Arc<BraidCore>, data_dir: impl Into<PathBuf>) -> Result<Self, GatewayError> {
        let store = Arc::new(GatewayStateStore::open(data_dir.into())?);
        let auth = Arc::new(AuthService::new(store));
        Ok(Self::with_auth(core, auth))
    }

    /// Creates a [`RemoteGateway`] with a custom [`AuthService`] (useful for tests with custom rate limits).
    pub fn with_auth(core: Arc<BraidCore>, auth: Arc<AuthService>) -> Self {
        Self {
            core,
            auth,
            active_ws_connections: Arc::new(AtomicUsize::new(0)),
            active_ws_by_device: Arc::new(SyncMutex::new(HashMap::new())),
            lifecycle_lock: AsyncMutex::new(()),
            running: SyncMutex::new(None),
        }
    }

    /// Returns the underlying [`BraidCore`] reference.
    pub fn core(&self) -> &Arc<BraidCore> {
        &self.core
    }

    /// Returns the underlying [`AuthService`].
    pub fn auth(&self) -> &Arc<AuthService> {
        &self.auth
    }

    /// Reads the latest persisted [`GatewayConfig`] from `<data_dir>/remote-gateway.json`.
    pub fn config(&self) -> Result<GatewayConfig, GatewayError> {
        self.auth.config()
    }

    /// Validates and persists updated [`GatewayConfig`] settings.
    ///
    /// Changes to bind address or port take effect on the next [`Self::start`] (or stop + start).
    pub async fn update_config(
        &self,
        config: GatewayConfig,
    ) -> Result<GatewayConfig, GatewayError> {
        let normalized = config.normalized();
        if normalized.bind_mode == BindMode::Custom {
            let _ = resolve_bind_addr(&normalized, None)?;
        }
        self.auth.update_config(normalized)
    }

    /// Starts the HTTP + WebSocket gateway using the persisted configuration and live Tailscale detection.
    ///
    /// If already running, returns the current [`GatewayRuntimeStatus`].
    pub async fn start(&self) -> Result<GatewayRuntimeStatus, GatewayError> {
        let config = self.auth.config()?;
        let detected_tailscale = if config.bind_mode == BindMode::Tailscale {
            detect_tailscale_ipv4().await
        } else {
            None
        };
        self.start_with_config(config, detected_tailscale).await
    }

    /// Starts the gateway with an explicit runtime [`GatewayConfig`] and pre-resolved optional Tailscale IP.
    ///
    /// Useful for CLI flag overrides (`braid-server serve --bind ... --port ...`) and deterministic tests
    /// without invoking the external `tailscale` binary.
    pub async fn start_with_config(
        &self,
        config: GatewayConfig,
        detected_tailscale: Option<Ipv4Addr>,
    ) -> Result<GatewayRuntimeStatus, GatewayError> {
        let _guard = self.lifecycle_lock.lock().await;

        if self.running.lock().is_some() {
            return Ok(self.status());
        }

        let normalized = config.normalized();
        let resolved = resolve_bind_addr(&normalized, detected_tailscale)?;
        let bind_addr = resolved.socket_addr();

        let listener =
            TcpListener::bind(bind_addr)
                .await
                .map_err(|source| GatewayError::BindFailed {
                    addr: bind_addr,
                    source,
                })?;
        let local_addr = listener.local_addr()?;
        let base_url = ResolvedBind::format_http_base_url(local_addr);
        let host_name = normalized.effective_host_name();

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let app_state = GatewayAppState {
            core: Arc::clone(&self.core),
            auth: Arc::clone(&self.auth),
            host_name_override: normalized.host_name.clone(),
            active_ws_connections: Arc::clone(&self.active_ws_connections),
            active_ws_by_device: Arc::clone(&self.active_ws_by_device),
            shutdown_rx: shutdown_rx.clone(),
        };
        let router = build_router(app_state);

        let mut server_shutdown_rx = shutdown_rx.clone();
        let server_handle = tokio::spawn(async move {
            let service = router.into_make_service_with_connect_info::<SocketAddr>();
            let res = axum::serve(listener, service)
                .with_graceful_shutdown(async move {
                    let _ = server_shutdown_rx.wait_for(|v| *v).await;
                })
                .await;
            if let Err(err) = res {
                warn!(error = %err, "Remote gateway HTTP server exited with error");
            }
        });

        let auth_for_watcher = Arc::clone(&self.auth);
        let mut watcher_shutdown_rx = shutdown_rx;
        let watcher_handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(EXTERNAL_REVOKE_POLL_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await;
            loop {
                tokio::select! {
                    biased;
                    changed = watcher_shutdown_rx.changed() => {
                        if changed.is_err() || *watcher_shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = ticker.tick() => {
                        if *watcher_shutdown_rx.borrow() {
                            break;
                        }
                        auth_for_watcher.poll_external_revocations();
                    }
                }
            }
        });

        info!(
            listen_addr = %local_addr,
            bind_mode = ?normalized.bind_mode,
            fallback_to_loopback = resolved.fallback_to_loopback,
            "Braid remote gateway listening"
        );

        *self.running.lock() = Some(RunningGateway {
            bind_mode: normalized.bind_mode,
            listen_addr: local_addr,
            base_url,
            tailscale_ip: resolved.tailscale_ip,
            fallback_to_loopback: resolved.fallback_to_loopback,
            fallback_reason: resolved.fallback_reason,
            host_name,
            shutdown_tx,
            server_handle,
            watcher_handle,
        });

        Ok(self.status())
    }

    /// Gracefully stops the HTTP/WS listener and closes active WebSocket streams.
    pub async fn stop(&self) -> Result<(), GatewayError> {
        let _guard = self.lifecycle_lock.lock().await;
        let running = self.running.lock().take();
        let Some(running) = running else {
            return Ok(());
        };

        let _ = running.shutdown_tx.send(true);
        let mut watcher = running.watcher_handle;
        let mut server = running.server_handle;

        let joined = tokio::time::timeout(SHUTDOWN_JOIN_TIMEOUT, async {
            let _ = (&mut watcher).await;
            let _ = (&mut server).await;
        })
        .await;

        if joined.is_err() {
            warn!("Timed out waiting for remote gateway shutdown; aborting tasks");
            watcher.abort();
            server.abort();
        }

        info!(listen_addr = %running.listen_addr, "Braid remote gateway stopped");
        Ok(())
    }

    /// Returns a snapshot of current runtime state, listener address, and device/WS counts.
    pub fn status(&self) -> GatewayRuntimeStatus {
        let paired_device_count = self.auth.active_device_count();
        let active_ws_connections = self.active_ws_connections.load(Ordering::Relaxed);

        if let Some(running) = self.running.lock().as_ref() {
            return GatewayRuntimeStatus {
                running: true,
                bind_mode: running.bind_mode,
                listen_addr: Some(running.listen_addr.to_string()),
                base_url: Some(running.base_url.clone()),
                tailscale_ip: running.tailscale_ip.map(|ip| ip.to_string()),
                fallback_to_loopback: running.fallback_to_loopback,
                fallback_reason: running.fallback_reason.clone(),
                host_name: running.host_name.clone(),
                paired_device_count,
                active_ws_connections,
            };
        }

        let cfg = self.auth.config().unwrap_or_default();
        GatewayRuntimeStatus {
            running: false,
            bind_mode: cfg.bind_mode,
            listen_addr: None,
            base_url: None,
            tailscale_ip: None,
            fallback_to_loopback: false,
            fallback_reason: None,
            host_name: cfg.effective_host_name(),
            paired_device_count,
            active_ws_connections,
        }
    }

    /// Issues a one-time pairing ticket persisted only by SHA-256 hash in `remote-gateway.json`.
    pub fn create_pairing(
        &self,
        ttl_secs: Option<u64>,
        public_url_override: Option<&str>,
    ) -> Result<PairingTicket, GatewayError> {
        let (running_url, running_host) = {
            let guard = self.running.lock();
            match guard.as_ref() {
                Some(r) => (Some(r.base_url.clone()), Some(r.host_name.clone())),
                None => (None, None),
            }
        };

        let base_url = if let Some(override_url) =
            public_url_override.map(str::trim).filter(|s| !s.is_empty())
        {
            override_url.to_owned()
        } else if let Some(url) = running_url {
            url
        } else {
            let cfg = self.auth.config()?;
            let ip: IpAddr = match cfg.bind_mode {
                BindMode::Custom => cfg
                    .custom_bind_ip
                    .as_deref()
                    .and_then(|raw| raw.parse::<IpAddr>().ok())
                    .filter(|ip| !ip.is_unspecified())
                    .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST)),
                BindMode::Tailscale | BindMode::Loopback => IpAddr::V4(Ipv4Addr::LOCALHOST),
            };
            let port = if cfg.port == 0 {
                crate::config::DEFAULT_PORT
            } else {
                cfg.port
            };
            ResolvedBind::format_http_base_url(SocketAddr::new(ip, port))
        };

        self.auth
            .create_pairing(&base_url, ttl_secs, running_host.as_deref())
    }

    /// Lists all paired devices (without exposing `token_hash`), annotated with live WS presence.
    pub fn list_devices(&self) -> Result<Vec<PairedDeviceSummary>, GatewayError> {
        let mut devices = self.auth.list_devices()?;
        let active_map = self.active_ws_by_device.lock();
        for device in &mut devices {
            device.online =
                device.revoked_at.is_none() && active_map.get(&device.id).copied().unwrap_or(0) > 0;
        }
        Ok(devices)
    }

    /// Revokes one device by ID and kicks any active WebSocket connections for it with close code `4401`.
    pub fn revoke_device(&self, device_id: &str) -> Result<bool, GatewayError> {
        self.auth.revoke_device(device_id)
    }

    /// Revokes all active devices and kicks all active WebSocket connections with close code `4401`.
    pub fn revoke_all_devices(&self) -> Result<usize, GatewayError> {
        self.auth.revoke_all_devices()
    }

    /// Permanently removes one device record by ID (also kicking any active WS if still authorized).
    pub fn delete_device(&self, device_id: &str) -> Result<bool, GatewayError> {
        self.auth.delete_device(device_id)
    }

    /// Permanently removes all revoked historical device records.
    pub fn clear_revoked_devices(&self) -> Result<usize, GatewayError> {
        self.auth.clear_revoked_devices()
    }
}
