//! Braid PC-side remote control gateway (`remote-gateway-v1`).
//!
//! Provides two usage modes:
//! - **Embeddable host library** ([`RemoteGateway`]): attaches HTTP `/api/v1/*` and WebSocket
//!   `/ws/v1/events` endpoints to an existing `Arc<BraidCore>` inside the Tauri desktop app.
//! - **Standalone headless CLI** (`braid-server` binary): bootstraps [`HeadlessRuntime`] against
//!   the shared `data_dir` and serves remote clients without a GUI.

pub mod auth;
pub mod bootstrap;
pub mod config;
pub mod http;
pub mod mcp;
pub mod pairing;
pub mod runtime;
pub mod state_store;
pub mod tailscale;
pub mod ws;

pub use auth::{
    ACCESS_TOKEN_PREFIX, AuthService, AuthenticatedDevice, PairExchangeFailure,
    PairExchangeRequest, PairExchangeResponse, RevocationEvent,
};
pub use bootstrap::HeadlessRuntime;
pub use config::{
    BindMode, CAPABILITIES, DEFAULT_PORT, DevicePlatform, GATEWAY_STATE_FILENAME, GatewayConfig,
    GatewayError, GatewayRuntimeStatus, PROTOCOL_VERSION, PairedDeviceRecord, PairedDeviceSummary,
    PendingPairingRecord, PersistedGatewayState, SERVER_VERSION,
};
pub use pairing::{
    DEFAULT_PAIRING_TTL_SECS, MAX_PAIRING_TTL_SECS, MIN_PAIRING_TTL_SECS, PairExchangeRateLimiter,
    PairingTicket, ParsedPairingUri, QR_QUIET_ZONE_MODULES, build_pairing_uri, clamp_ttl_secs,
    parse_pairing_uri, render_qr_svg,
};
pub use runtime::RemoteGateway;
pub use state_store::GatewayStateStore;
pub use tailscale::{
    ResolvedBind, detect_tailscale_ipv4, is_tailscale_ipv4, parse_ipv4_candidates_from_text,
    parse_tailscale_ip_output, resolve_bind_addr,
};
pub use ws::WS_CLOSE_UNAUTHORIZED;
