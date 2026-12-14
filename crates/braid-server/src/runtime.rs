//! Embeddable [`RemoteGateway`] lifecycle manager for desktop (`WP-88`) and headless CLI.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use braid_core::BraidCore;
use braid_protocol::LocalMcpStatus;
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

struct LocalEndpoint {
    url: String,
    // None when the remote listener already covers loopback.
    listener: Option<JoinHandle<()>>,
}

impl Drop for LocalEndpoint {
    fn drop(&mut self) {
        if let Some(handle) = self.listener.take() {
            handle.abort();
        }
    }
}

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
    local: SyncMutex<Option<LocalEndpoint>>,
}

impl Drop for RemoteGateway {
    fn drop(&mut self) {
        if self.local.get_mut().take().is_some() {
            let _ = self.auth.clear_local();
        }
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
            local: SyncMutex::new(None),
        }
    }

    fn app_state(
        &self,
        host_name: Option<String>,
        shutdown_rx: watch::Receiver<bool>,
    ) -> GatewayAppState {
        GatewayAppState {
            core: Arc::clone(&self.core),
            auth: Arc::clone(&self.auth),
            host_name_override: host_name,
            active_ws_connections: Arc::clone(&self.active_ws_connections),
            active_ws_by_device: Arc::clone(&self.active_ws_by_device),
            shutdown_rx,
        }
    }

    /// Returns only non-secret connection and executable metadata.
    pub fn local_mcp_status(&self) -> Result<LocalMcpStatus, GatewayError> {
        let enabled = self.auth.store().read_latest()?.local_mcp_enabled;
        let local = self.local.lock();
        let cli_path = std::env::current_exe()
            .ok()
            .map(|exe| exe.with_file_name(format!("braid{}", std::env::consts::EXE_SUFFIX)))
            .filter(|exe| exe.is_file())
            .and_then(|exe| exe.into_os_string().into_string().ok())
            .unwrap_or_else(|| "braid".into());
        Ok(LocalMcpStatus {
            enabled,
            running: local.is_some(),
            base_url: local.as_ref().map(|endpoint| endpoint.url.clone()),
            cli_path,
        })
    }

    // Serialize listener changes with remote starts/stops. A Tailscale-only
    // socket cannot receive loopback traffic, so bind the same port on localhost.
    async fn attach_local(&self, remote: Option<SocketAddr>) -> Result<(), GatewayError> {
        let (addr, listener) = match remote {
            Some(addr) if addr.ip().is_loopback() => (addr, None),
            Some(addr) if addr.ip().is_unspecified() => {
                let ip = if addr.is_ipv6() {
                    IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)
                } else {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                };
                (SocketAddr::new(ip, addr.port()), None)
            }
            _ => {
                let bind = SocketAddr::from((Ipv4Addr::LOCALHOST, remote.map_or(0, |a| a.port())));
                let socket = match TcpListener::bind(bind).await {
                    Ok(socket) => socket,
                    Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
                        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?
                    }
                    Err(err) => return Err(err.into()),
                };
                let addr = socket.local_addr()?;
                let router = build_router(self.app_state(None, watch::channel(false).1), true);
                let listener = tokio::spawn(async move {
                    let service = router.into_make_service_with_connect_info::<SocketAddr>();
                    if let Err(err) = axum::serve(socket, service).await {
                        warn!(error = %err, "Local MCP listener stopped");
                    }
                });
                (addr, Some(listener))
            }
        };
        let endpoint = LocalEndpoint {
            url: ResolvedBind::format_http_base_url(addr),
            listener,
        };
        self.auth.rotate_local(&endpoint.url)?;
        *self.local.lock() = Some(endpoint);
        Ok(())
    }

    /// Restores the desktop preference using a fresh secret on every launch.
    pub async fn restore_local_mcp(&self) -> Result<(), GatewayError> {
        let _guard = self.lifecycle_lock.lock().await;
        if self.local.lock().is_none() {
            self.auth.clear_local()?;
            if self.auth.store().read_latest()?.local_mcp_enabled {
                let remote = self.running.lock().as_ref().map(|r| r.listen_addr);
                self.attach_local(remote).await?;
            }
        }
        Ok(())
    }

    /// Enables or revokes local control independently of mobile pairing.
    pub async fn set_local_mcp_enabled(
        &self,
        enabled: bool,
    ) -> Result<LocalMcpStatus, GatewayError> {
        let _guard = self.lifecycle_lock.lock().await;
        let starting = enabled && self.local.lock().is_none();
        if starting {
            let remote = self.running.lock().as_ref().map(|r| r.listen_addr);
            self.attach_local(remote).await?;
        }
        let saved = self.auth.store().update(|state| {
            state.local_mcp_enabled = enabled;
            Ok(())
        });
        if !enabled || (starting && saved.is_err()) {
            self.local.lock().take();
            self.auth.clear_local()?;
        }
        saved?;
        self.local_mcp_status()
    }

    /// Replaces the current secret without restarting the listener.
    pub async fn rotate_local_mcp_token(&self) -> Result<LocalMcpStatus, GatewayError> {
        let _guard = self.lifecycle_lock.lock().await;
        let url = self
            .local
            .lock()
            .as_ref()
            .map(|endpoint| endpoint.url.clone())
            .ok_or_else(|| GatewayError::InvalidInput("Local MCP is stopped".into()))?;
        self.auth.rotate_local(&url)?;
        self.local_mcp_status()
    }

    /// Revokes the live credential on exit, preserving the next-launch preference.
    pub async fn stop_local_mcp(&self) -> Result<(), GatewayError> {
        let _guard = self.lifecycle_lock.lock().await;
        self.local.lock().take();
        self.auth.clear_local()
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
        let router = build_router(
            self.app_state(normalized.host_name.clone(), shutdown_rx.clone()),
            false,
        );
        if self.local.lock().is_some() {
            self.attach_local(Some(local_addr)).await?;
        }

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
        let shared = self
            .local
            .lock()
            .as_ref()
            .is_some_and(|endpoint| endpoint.listener.is_none());
        if shared && let Err(err) = self.attach_local(None).await {
            // Failure to rebind local MCP must never keep remote access open.
            self.local.lock().take();
            let _ = self.auth.clear_local();
            warn!(error = %err, "Local MCP stopped when remote gateway closed");
        }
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

#[cfg(test)]
mod local_tests {
    use super::*;
    use axum::extract::ConnectInfo;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // Inject peer metadata at the transport layer so this also works offline.
    #[tokio::test]
    async fn non_loopback_local_bearer_returns_401_even_with_spoofed_forwarded_header() {
        let dir = tempfile::tempdir().unwrap();
        let store = braid_store::Store::open_in(dir.path()).await.unwrap();
        let core = Arc::new(BraidCore::with_git(store, None));
        let gateway = RemoteGateway::new(core, dir.path()).unwrap();
        gateway.set_local_mcp_enabled(true).await.unwrap();
        let data: serde_json::Value = serde_json::from_slice(
            &std::fs::read(dir.path().join(crate::auth::LOCAL_FILE)).unwrap(),
        )
        .unwrap();
        let token = data["token"].as_str().unwrap();
        for (peer, expected) in [
            ("192.168.1.5:1234", 401),
            ("100.64.0.1:1234", 401),
            ("[::1]:1234", 200),
        ] {
            let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let addr = socket.local_addr().unwrap();
            let router = build_router(gateway.app_state(None, watch::channel(false).1), false)
                .layer(axum::Extension(ConnectInfo(
                    peer.parse::<SocketAddr>().unwrap(),
                )));
            let handle = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            stream.write_all(format!("GET /api/v1/workspaces HTTP/1.0\r\nHost: localhost\r\nX-Forwarded-For: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n").as_bytes()).await.unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).await.unwrap();
            assert_eq!(
                response.split_whitespace().nth(1),
                Some(expected.to_string().as_str())
            );
            handle.abort();
        }
    }
}
