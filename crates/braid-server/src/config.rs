//! Configuration, persisted state schema, runtime status, and errors for `braid-server`.

use std::fmt;
use std::net::SocketAddr;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Default TCP listening port for the Braid remote gateway (`remote-gateway-v1`).
pub const DEFAULT_PORT: u16 = 7433;

/// Wire protocol version implemented by this crate (`remote-gateway-v1`).
pub const PROTOCOL_VERSION: &str = "1";

/// Crate/server version string exposed by `/api/v1/health`, `/api/v1/me`, and WS `hello`.
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Filename persisted under `<data_dir>/remote-gateway.json`.
pub const GATEWAY_STATE_FILENAME: &str = "remote-gateway.json";

/// Capability flags advertised by `GET /api/v1/me` in v1.
pub const CAPABILITIES: &[&str] = &[
    "tasks",
    "approvals",
    "diff",
    "compare",
    "search",
    "ws_events",
    "questions",
];

/// Fallback host name when neither config nor OS provides a usable name.
pub const DEFAULT_HOST_NAME: &str = "Braid-Host";

/// Returns the current UTC Unix timestamp in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

/// Detects a human-readable host name from environment or OS files, falling back to `Braid-Host`.
pub fn detect_system_host_name() -> String {
    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    #[cfg(unix)]
    if let Ok(content) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    DEFAULT_HOST_NAME.to_owned()
}

const fn default_port() -> u16 {
    DEFAULT_PORT
}

/// Network interface binding strategy for the remote gateway.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BindMode {
    /// Prefer auto-detected Tailscale IPv4 (`100.64.0.0/10`), safely falling back to `127.0.0.1`.
    #[default]
    Tailscale,
    /// Bind strictly to `127.0.0.1`.
    Loopback,
    /// Bind to `custom_bind_ip` (rejects unspecified/non-private targets unless `allow_lan` is set).
    Custom,
}

/// Client platform enum defined in `remote-gateway-v1` §2.2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevicePlatform {
    Android,
    Ios,
    Desktop,
    Other,
}

impl fmt::Display for DevicePlatform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Android => f.write_str("android"),
            Self::Ios => f.write_str("ios"),
            Self::Desktop => f.write_str("desktop"),
            Self::Other => f.write_str("other"),
        }
    }
}

/// User-facing remote gateway configuration stored inside `<data_dir>/remote-gateway.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfig {
    /// Whether the desktop-embedded gateway should start automatically.
    #[serde(default)]
    pub enabled: bool,
    /// Bind strategy (`tailscale` | `loopback` | `custom`).
    #[serde(default)]
    pub bind_mode: BindMode,
    /// Explicit IP address used when `bind_mode == BindMode::Custom`.
    #[serde(default)]
    pub custom_bind_ip: Option<String>,
    /// TCP listening port (defaults to `7433`; `0` may be used for ephemeral test ports).
    #[serde(default = "default_port")]
    pub port: u16,
    /// Optional human-readable host name shown during pairing and in `/api/v1/health`.
    #[serde(default)]
    pub host_name: Option<String>,
    /// Explicit opt-in allowing non-loopback, non-Tailscale custom addresses (such as `0.0.0.0`).
    #[serde(default)]
    pub allow_lan: bool,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_mode: BindMode::Tailscale,
            custom_bind_ip: None,
            port: DEFAULT_PORT,
            host_name: None,
            allow_lan: false,
        }
    }
}

impl GatewayConfig {
    /// Returns the configured non-empty host name or auto-detected OS host name.
    pub fn effective_host_name(&self) -> String {
        self.host_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(detect_system_host_name)
    }

    /// Normalizes blank optional fields before persistence.
    pub fn normalized(mut self) -> Self {
        self.custom_bind_ip = self
            .custom_bind_ip
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        self.host_name = self
            .host_name
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        self
    }
}

/// Persisted paired device record (stores only SHA-256 hash of `accessToken`, never plaintext).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedDeviceRecord {
    pub id: String,
    pub name: String,
    pub platform: DevicePlatform,
    #[serde(default)]
    pub app_version: Option<String>,
    /// Optional client-generated stable identifier for deduplicating re-pairs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// Lowercase hex `SHA-256(accessToken)`.
    pub token_hash: String,
    pub created_at: i64,
    pub last_seen_at: i64,
    #[serde(default)]
    pub revoked_at: Option<i64>,
}

impl fmt::Debug for PairedDeviceRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairedDeviceRecord")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("platform", &self.platform)
            .field("app_version", &self.app_version)
            .field("client_id", &self.client_id)
            .field("token_hash", &"<redacted>")
            .field("created_at", &self.created_at)
            .field("last_seen_at", &self.last_seen_at)
            .field("revoked_at", &self.revoked_at)
            .finish()
    }
}

impl PairedDeviceRecord {
    /// Returns `true` when the device has not been revoked.
    pub fn is_active(&self) -> bool {
        self.revoked_at.is_none()
    }
}

/// Safe public view of a paired device (never includes `token_hash`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedDeviceSummary {
    pub id: String,
    pub name: String,
    pub platform: DevicePlatform,
    #[serde(default)]
    pub app_version: Option<String>,
    pub created_at: i64,
    pub last_seen_at: i64,
    #[serde(default)]
    pub revoked_at: Option<i64>,
    #[serde(default)]
    pub online: bool,
}

impl From<&PairedDeviceRecord> for PairedDeviceSummary {
    fn from(record: &PairedDeviceRecord) -> Self {
        Self {
            id: record.id.clone(),
            name: record.name.clone(),
            platform: record.platform,
            app_version: record.app_version.clone(),
            created_at: record.created_at,
            last_seen_at: record.last_seen_at,
            revoked_at: record.revoked_at,
            online: false,
        }
    }
}

/// Persisted one-time pairing session record (stores only SHA-256 hash of normalized code).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingRecord {
    pub id: String,
    /// Lowercase hex `SHA-256(normalize_pairing_code(code))`.
    pub code_hash: String,
    pub created_at: i64,
    pub expires_at: i64,
}

impl fmt::Debug for PendingPairingRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingPairingRecord")
            .field("id", &self.id)
            .field("code_hash", &"<redacted>")
            .field("created_at", &self.created_at)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Complete JSON document atomically persisted at `<data_dir>/remote-gateway.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedGatewayState {
    /// Preference only. The live credential is never stored in this file.
    #[serde(default)]
    pub local_mcp_enabled: bool,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub bind_mode: BindMode,
    #[serde(default)]
    pub custom_bind_ip: Option<String>,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub host_name: Option<String>,
    #[serde(default)]
    pub allow_lan: bool,
    #[serde(default)]
    pub devices: Vec<PairedDeviceRecord>,
    #[serde(default)]
    pub pending_pairings: Vec<PendingPairingRecord>,
}

impl Default for PersistedGatewayState {
    fn default() -> Self {
        Self::from_config(GatewayConfig::default())
    }
}

impl PersistedGatewayState {
    /// Builds a fresh state document from a [`GatewayConfig`].
    pub fn from_config(config: GatewayConfig) -> Self {
        let config = config.normalized();
        Self {
            local_mcp_enabled: false,
            enabled: config.enabled,
            bind_mode: config.bind_mode,
            custom_bind_ip: config.custom_bind_ip,
            port: config.port,
            host_name: config.host_name,
            allow_lan: config.allow_lan,
            devices: Vec::new(),
            pending_pairings: Vec::new(),
        }
    }

    /// Extracts the [`GatewayConfig`] fields from this persisted state.
    pub fn config(&self) -> GatewayConfig {
        GatewayConfig {
            enabled: self.enabled,
            bind_mode: self.bind_mode,
            custom_bind_ip: self.custom_bind_ip.clone(),
            port: self.port,
            host_name: self.host_name.clone(),
            allow_lan: self.allow_lan,
        }
    }

    /// Updates only configuration fields while preserving paired devices and pending pairings.
    pub fn apply_config(&mut self, config: GatewayConfig) {
        let config = config.normalized();
        self.enabled = config.enabled;
        self.bind_mode = config.bind_mode;
        self.custom_bind_ip = config.custom_bind_ip;
        self.port = config.port;
        self.host_name = config.host_name;
        self.allow_lan = config.allow_lan;
    }

    /// Removes expired pending pairing entries. Returns `true` if any entry was removed.
    pub fn prune_expired_pairings(&mut self, now_ms: i64) -> bool {
        let before = self.pending_pairings.len();
        self.pending_pairings.retain(|p| p.expires_at > now_ms);
        self.pending_pairings.len() != before
    }

    /// Counts currently active (non-revoked) paired devices.
    pub fn active_device_count(&self) -> usize {
        self.devices.iter().filter(|d| d.is_active()).count()
    }
}

/// Live runtime status snapshot exposed by [`crate::RemoteGateway::status`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayRuntimeStatus {
    pub running: bool,
    pub bind_mode: BindMode,
    pub listen_addr: Option<String>,
    pub base_url: Option<String>,
    pub tailscale_ip: Option<String>,
    pub fallback_to_loopback: bool,
    pub fallback_reason: Option<String>,
    pub host_name: String,
    pub paired_device_count: usize,
    pub active_ws_connections: usize,
}

/// Errors produced by `braid-server` configuration, storage, binding, and runtime management.
#[derive(Debug, Error)]
pub enum GatewayError {
    #[error("invalid gateway configuration: {0}")]
    InvalidConfig(String),
    #[error("unsafe bind address rejected: {0}")]
    UnsafeBind(String),
    #[error("failed to bind gateway listener on {addr}: {source}")]
    BindFailed {
        addr: SocketAddr,
        #[source]
        source: std::io::Error,
    },
    #[error("gateway I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("gateway JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("store error: {0}")]
    Store(String),
    #[error("core error: {0}")]
    Core(#[from] braid_core::error::BraidError),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("not found: {0}")]
    NotFound(String),
}
