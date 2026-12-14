//! Bearer token generation, request authentication, pairing exchange, and device revocation.

use std::collections::HashMap;
use std::fmt;
use std::net::IpAddr;
use std::sync::Arc;

use axum::http::{HeaderMap, Uri, header};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use ulid::Ulid;

use crate::config::{
    DevicePlatform, GatewayConfig, GatewayError, PROTOCOL_VERSION, PairedDeviceRecord,
    PairedDeviceSummary, PendingPairingRecord, SERVER_VERSION, now_ms,
};
use crate::pairing::{
    DEFAULT_PAIRING_TTL_SECS, PairExchangeRateLimiter, PairingTicket, build_pairing_uri,
    clamp_ttl_secs, constant_time_eq, generate_pairing_code, hash_pairing_code,
    normalize_pairing_code, sha256_hex,
};
use crate::state_store::GatewayStateStore;

pub(crate) const LOCAL_PREFIX: &str = "brd_local_";
pub(crate) const LOCAL_FILE: &str = "local-mcp.json";

/// Prefix for issued permanent device access tokens (`remote-gateway-v1` §2.2).
pub const ACCESS_TOKEN_PREFIX: &str = "brd_live_";

/// Minimum interval between persisting `last_seen_at` updates for the same device (60s).
const LAST_SEEN_PERSIST_INTERVAL_MS: i64 = 60_000;

/// Broadcast signal notifying live WebSocket connections when devices are revoked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevocationEvent {
    Device(String),
    All,
}

/// Authenticated device identity extracted from a valid Bearer token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedDevice {
    pub device_id: String,
    pub device_name: String,
    pub platform: DevicePlatform,
}

/// Request payload for `POST /api/v1/pair/exchange`.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairExchangeRequest {
    pub code: String,
    pub device_name: String,
    pub platform: DevicePlatform,
    #[serde(default)]
    pub app_version: Option<String>,
    /// Optional client-supplied persistent identifier for re-pair deduplication.
    #[serde(default)]
    pub client_id: Option<String>,
}

impl fmt::Debug for PairExchangeRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairExchangeRequest")
            .field("code", &"<redacted>")
            .field("device_name", &self.device_name)
            .field("platform", &self.platform)
            .field("app_version", &self.app_version)
            .field("client_id", &self.client_id)
            .finish()
    }
}

/// Response payload for `POST /api/v1/pair/exchange` (returns `accessToken` plaintext once).
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairExchangeResponse {
    pub device_id: String,
    pub access_token: String,
    pub host_name: String,
    pub server_version: String,
    pub protocol_version: String,
}

impl fmt::Debug for PairExchangeResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairExchangeResponse")
            .field("device_id", &self.device_id)
            .field("access_token", &"<redacted>")
            .field("host_name", &self.host_name)
            .field("server_version", &self.server_version)
            .field("protocol_version", &self.protocol_version)
            .finish()
    }
}

/// Failure modes for pairing exchange so HTTP handlers can map exact status codes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairExchangeFailure {
    RateLimited,
    InvalidInput(String),
    Unauthorized(String),
    Internal(String),
}

/// Generates a 256-bit CSPRNG opaque token formatted as `brd_live_<43-char-base64url>`.
pub fn generate_access_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    format!("{ACCESS_TOKEN_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
}

/// Computes lowercase hex `SHA-256(accessToken)`.
pub fn hash_access_token(token: &str) -> String {
    sha256_hex(token.as_bytes())
}

/// Extracts `<token>` from `Authorization: Bearer <token>` if strictly well-formed.
pub fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() || token.chars().any(char::is_whitespace) {
        return None;
    }
    Some(token)
}

/// Returns `true` if a request URI tries to pass a permanent token in query parameters.
///
/// Per `remote-gateway-v1` §2.3, URL query tokens are strictly forbidden.
pub fn has_forbidden_token_query(uri: &Uri) -> bool {
    let Some(query) = uri.query() else {
        return false;
    };
    query.split('&').any(|pair| {
        let key = pair.split('=').next().unwrap_or("");
        key.eq_ignore_ascii_case("token")
            || key.eq_ignore_ascii_case("access_token")
            || key.eq_ignore_ascii_case("accesstoken")
            || key.eq_ignore_ascii_case("bearer")
    })
}

/// Coordinates pairing sessions, Bearer token authentication, and device revocation.
pub struct AuthService {
    local_hash: parking_lot::Mutex<Option<String>>,
    store: Arc<GatewayStateStore>,
    rate_limiter: PairExchangeRateLimiter,
    revocation_tx: broadcast::Sender<RevocationEvent>,
}

impl AuthService {
    /// Creates a new [`AuthService`] backed by `store`.
    pub fn new(store: Arc<GatewayStateStore>) -> Self {
        Self::with_rate_limiter(store, PairExchangeRateLimiter::default())
    }

    /// Creates a new [`AuthService`] with a custom rate limiter (useful for deterministic tests).
    pub fn with_rate_limiter(
        store: Arc<GatewayStateStore>,
        rate_limiter: PairExchangeRateLimiter,
    ) -> Self {
        let (revocation_tx, _) = broadcast::channel(128);
        Self {
            store,
            rate_limiter,
            revocation_tx,
            local_hash: Default::default(),
        }
    }

    pub(crate) fn rotate_local(&self, base_url: &str) -> Result<(), GatewayError> {
        let token = generate_access_token().replacen(ACCESS_TOKEN_PREFIX, LOCAL_PREFIX, 1);
        let mut hash = self.local_hash.lock();
        crate::state_store::write_atomic(
            &self.store.path().with_file_name(LOCAL_FILE),
            &serde_json::json!({"baseUrl":base_url, "token":token}),
        )?;
        *hash = Some(hash_access_token(&token));
        Ok(())
    }

    pub(crate) fn clear_local(&self) -> Result<(), GatewayError> {
        let mut hash = self.local_hash.lock();
        *hash = None;
        match std::fs::remove_file(self.store.path().with_file_name(LOCAL_FILE)) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.into()),
            _ => Ok(()),
        }
    }

    pub(crate) fn accepts_local(&self, token: &str, peer: IpAddr) -> bool {
        peer.is_loopback()
            && self
                .local_hash
                .lock()
                .as_ref()
                .is_some_and(|hash| constant_time_eq(hash, &hash_access_token(token)))
    }

    /// Returns a reference to the backing state store.
    pub fn store(&self) -> &Arc<GatewayStateStore> {
        &self.store
    }

    /// Subscribes to live device revocation signals.
    pub fn subscribe_revocations(&self) -> broadcast::Receiver<RevocationEvent> {
        self.revocation_tx.subscribe()
    }

    /// Reads the latest persisted configuration.
    pub fn config(&self) -> Result<GatewayConfig, GatewayError> {
        Ok(self.store.read_latest()?.config())
    }

    /// Updates persisted configuration fields without touching paired devices or pairings.
    pub fn update_config(&self, config: GatewayConfig) -> Result<GatewayConfig, GatewayError> {
        self.store.update(|state| {
            state.apply_config(config);
            Ok(state.config())
        })
    }

    /// Returns the number of currently active (non-revoked) paired devices.
    pub fn active_device_count(&self) -> usize {
        self.store
            .read_latest()
            .map(|s| s.active_device_count())
            .unwrap_or(0)
    }

    /// Issues a one-time pairing ticket, storing only its SHA-256 hash on disk.
    pub fn create_pairing(
        &self,
        base_url: &str,
        ttl_secs: Option<u64>,
        host_name_override: Option<&str>,
    ) -> Result<PairingTicket, GatewayError> {
        let clean_url = base_url.trim().trim_end_matches('/');
        if clean_url.is_empty()
            || (!clean_url.starts_with("http://") && !clean_url.starts_with("https://"))
        {
            return Err(GatewayError::InvalidInput(format!(
                "invalid pairing base URL '{base_url}'; expected http:// or https://"
            )));
        }

        let ttl = clamp_ttl_secs(ttl_secs.unwrap_or(DEFAULT_PAIRING_TTL_SECS));
        let now = now_ms();
        let expires_at = now.saturating_add((ttl as i64).saturating_mul(1_000));
        let id = Ulid::generate().to_string();
        let code = generate_pairing_code();
        let code_hash = hash_pairing_code(&code);

        let host_name = self.store.update(|state| {
            state.pending_pairings.push(PendingPairingRecord {
                id: id.clone(),
                code_hash,
                created_at: now,
                expires_at,
            });
            let resolved_host = host_name_override
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| state.config().effective_host_name());
            Ok(resolved_host)
        })?;

        let uri = build_pairing_uri(clean_url, &code, Some(&host_name));
        Ok(PairingTicket {
            id,
            code,
            uri,
            base_url: clean_url.to_owned(),
            host_name,
            created_at: now,
            expires_at,
            ttl_secs: ttl,
        })
    }

    /// Redeems a one-time pairing code for a permanent device token.
    ///
    /// Guarantees:
    /// - Enforces per-IP sliding-window rate limiting (`429 rate_limited`).
    /// - Validates `deviceName` length `1..=64`.
    /// - Consumes the matching pending pairing atomically so replays and races always fail.
    /// - Persists only `SHA-256(accessToken)`, returning plaintext once in the response.
    pub fn exchange_pairing(
        &self,
        remote_ip: IpAddr,
        req: PairExchangeRequest,
    ) -> Result<PairExchangeResponse, PairExchangeFailure> {
        if !self.rate_limiter.check_allowed(remote_ip) {
            return Err(PairExchangeFailure::RateLimited);
        }

        let normalized_code = normalize_pairing_code(&req.code);
        if normalized_code.is_empty() {
            self.rate_limiter.record_failure(remote_ip);
            return Err(PairExchangeFailure::InvalidInput(
                "code must not be empty".to_owned(),
            ));
        }

        let device_name = req.device_name.trim().to_owned();
        let name_len = device_name.chars().count();
        if name_len == 0 || name_len > 64 {
            return Err(PairExchangeFailure::InvalidInput(
                "deviceName must be between 1 and 64 characters".to_owned(),
            ));
        }

        let app_version = req
            .app_version
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        let client_id = req
            .client_id
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        if let Some(ref cid) = client_id
            && cid.chars().count() > 128
        {
            return Err(PairExchangeFailure::InvalidInput(
                "clientId must be at most 128 characters".to_owned(),
            ));
        }

        let submitted_hash = sha256_hex(normalized_code.as_bytes());
        let now = now_ms();
        let fallback_device_id = Ulid::generate().to_string();
        let access_token = generate_access_token();
        let token_hash = hash_access_token(&access_token);

        let result = self.store.update_if(|state| {
            let mut matched_idx = None;
            for (idx, pending) in state.pending_pairings.iter().enumerate() {
                if pending.expires_at > now
                    && constant_time_eq(&pending.code_hash, &submitted_hash)
                    && matched_idx.is_none()
                {
                    matched_idx = Some(idx);
                }
            }

            let Some(idx) = matched_idx else {
                return Ok((None, false));
            };

            state.pending_pairings.remove(idx);

            let matching_indices: Vec<usize> = state
                .devices
                .iter()
                .enumerate()
                .filter(|(_, existing)| {
                    matches_same_device(existing, req.platform, &device_name, client_id.as_deref())
                })
                .map(|(i, _)| i)
                .collect();

            let (resolved_device_id, kicked_ids) = if matching_indices.is_empty() {
                state.devices.push(PairedDeviceRecord {
                    id: fallback_device_id.clone(),
                    name: device_name.clone(),
                    platform: req.platform,
                    app_version: app_version.clone(),
                    client_id: client_id.clone(),
                    token_hash,
                    created_at: now,
                    last_seen_at: now,
                    revoked_at: None,
                });
                (fallback_device_id.clone(), Vec::new())
            } else {
                // Reuse the most recently active matching record (or most recent revoked record),
                // rotate its token hash, and drop superseded duplicate rows for the same device.
                let survivor_idx = matching_indices
                    .iter()
                    .copied()
                    .max_by_key(|&i| {
                        let d = &state.devices[i];
                        (d.is_active(), d.last_seen_at, d.created_at)
                    })
                    .expect("matching_indices is non-empty");

                let kicked_ids: Vec<String> = matching_indices
                    .iter()
                    .filter(|&&i| state.devices[i].is_active())
                    .map(|&i| state.devices[i].id.clone())
                    .collect();

                let survivor_id = {
                    let survivor = &mut state.devices[survivor_idx];
                    survivor.name = device_name.clone();
                    survivor.platform = req.platform;
                    survivor.app_version = app_version.clone();
                    if client_id.is_some() {
                        survivor.client_id = client_id.clone();
                    }
                    survivor.token_hash = token_hash;
                    survivor.last_seen_at = now;
                    survivor.revoked_at = None;
                    survivor.id.clone()
                };

                for &dup_idx in matching_indices.iter().rev() {
                    if dup_idx != survivor_idx {
                        state.devices.remove(dup_idx);
                    }
                }

                (survivor_id, kicked_ids)
            };

            let host_name = state.config().effective_host_name();
            Ok((Some((resolved_device_id, host_name, kicked_ids)), true))
        });

        match result {
            Ok(Some((device_id, host_name, kicked_ids))) => {
                // Disconnect any live WS sessions still using rotated/superseded credentials
                // before returning the newly issued token to the re-paired client.
                for kicked in kicked_ids {
                    let _ = self.revocation_tx.send(RevocationEvent::Device(kicked));
                }
                Ok(PairExchangeResponse {
                    device_id,
                    access_token,
                    host_name,
                    server_version: SERVER_VERSION.to_owned(),
                    protocol_version: PROTOCOL_VERSION.to_owned(),
                })
            }
            Ok(None) => {
                self.rate_limiter.record_failure(remote_ip);
                Err(PairExchangeFailure::Unauthorized(
                    "Invalid or expired pairing code".to_owned(),
                ))
            }
            Err(err) => Err(PairExchangeFailure::Internal(err.to_string())),
        }
    }

    /// Authenticates a Bearer token using constant-time hash comparison and hot-reloads
    /// state if modified on disk.
    pub fn authenticate_bearer(&self, token: &str) -> Option<AuthenticatedDevice> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        let candidate_hash = hash_access_token(trimmed);
        let state = self.store.read_latest().ok()?;

        let mut matched: Option<(AuthenticatedDevice, i64)> = None;
        for device in &state.devices {
            let hash_matches = constant_time_eq(&device.token_hash, &candidate_hash);
            if hash_matches && device.is_active() {
                matched = Some((
                    AuthenticatedDevice {
                        device_id: device.id.clone(),
                        device_name: device.name.clone(),
                        platform: device.platform,
                    },
                    device.last_seen_at,
                ));
            }
        }

        if let Some((auth, last_seen_at)) = matched {
            let now = now_ms();
            if now.saturating_sub(last_seen_at) >= LAST_SEEN_PERSIST_INTERVAL_MS {
                let _ = self.touch_device_last_seen(&auth.device_id);
            }
            return Some(auth);
        }
        None
    }

    /// Checks whether a specific `device_id` is still active (not revoked).
    pub fn is_device_active(&self, device_id: &str) -> bool {
        self.store
            .read_latest()
            .ok()
            .is_some_and(|s| s.devices.iter().any(|d| d.id == device_id && d.is_active()))
    }

    /// Updates `last_seen_at` for `device_id` if at least 60s elapsed since the last write.
    pub fn touch_device_last_seen(&self, device_id: &str) -> Result<(), GatewayError> {
        let now = now_ms();
        self.store.update_if(|state| {
            if let Some(device) = state
                .devices
                .iter_mut()
                .find(|d| d.id == device_id && d.is_active())
                && now.saturating_sub(device.last_seen_at) >= LAST_SEEN_PERSIST_INTERVAL_MS
            {
                device.last_seen_at = now;
                return Ok(((), true));
            }
            Ok(((), false))
        })
    }

    /// Lists all paired devices (active and revoked) without exposing token hashes.
    pub fn list_devices(&self) -> Result<Vec<PairedDeviceSummary>, GatewayError> {
        let state = self.store.read_latest()?;
        Ok(state
            .devices
            .iter()
            .map(PairedDeviceSummary::from)
            .collect())
    }

    /// Revokes one device by ID and broadcasts a revocation signal to disconnect active WS streams.
    ///
    /// Returns `Ok(true)` if the device existed (even if already revoked), `Ok(false)` if unknown.
    pub fn revoke_device(&self, device_id: &str) -> Result<bool, GatewayError> {
        let now = now_ms();
        let found = self.store.update_if(|state| {
            let Some(device) = state.devices.iter_mut().find(|d| d.id == device_id) else {
                return Ok((false, false));
            };
            if device.revoked_at.is_none() {
                device.revoked_at = Some(now);
                return Ok((true, true));
            }
            Ok((true, false))
        })?;
        if found {
            let _ = self
                .revocation_tx
                .send(RevocationEvent::Device(device_id.to_owned()));
        }
        Ok(found)
    }

    /// Revokes all currently active devices and broadcasts [`RevocationEvent::All`].
    ///
    /// Returns the number of newly revoked devices.
    pub fn revoke_all_devices(&self) -> Result<usize, GatewayError> {
        let now = now_ms();
        let revoked_count = self.store.update_if(|state| {
            let mut count = 0usize;
            for device in &mut state.devices {
                if device.revoked_at.is_none() {
                    device.revoked_at = Some(now);
                    count += 1;
                }
            }
            Ok((count, count > 0))
        })?;
        if revoked_count > 0 {
            let _ = self.revocation_tx.send(RevocationEvent::All);
        }
        Ok(revoked_count)
    }

    /// Permanently removes one device record by ID. If it was still active, also kicks
    /// any live WebSocket connections for that device.
    ///
    /// Returns `Ok(true)` if the device existed and was removed, `Ok(false)` if unknown.
    pub fn delete_device(&self, device_id: &str) -> Result<bool, GatewayError> {
        let (removed, was_active) = self.store.update_if(|state| {
            let Some(idx) = state.devices.iter().position(|d| d.id == device_id) else {
                return Ok(((false, false), false));
            };
            let removed_rec = state.devices.remove(idx);
            Ok(((true, removed_rec.is_active()), true))
        })?;
        if was_active {
            let _ = self
                .revocation_tx
                .send(RevocationEvent::Device(device_id.to_owned()));
        }
        Ok(removed)
    }

    /// Permanently removes all revoked historical device records, keeping active devices intact.
    ///
    /// Returns the number of removed records.
    pub fn clear_revoked_devices(&self) -> Result<usize, GatewayError> {
        self.store.update_if(|state| {
            let before = state.devices.len();
            state.devices.retain(|d| d.is_active());
            let removed = before.saturating_sub(state.devices.len());
            Ok((removed, removed > 0))
        })
    }

    /// Polls disk state for revocations or token rotations performed by external processes
    /// (such as `braid-server devices revoke`) and emits [`RevocationEvent`] notifications.
    pub fn poll_external_revocations(&self) {
        let Ok(Some((previous, current))) = self.store.reload_diff() else {
            return;
        };

        let current_active: HashMap<&str, &str> = current
            .devices
            .iter()
            .filter(|d| d.is_active())
            .map(|d| (d.id.as_str(), d.token_hash.as_str()))
            .collect();

        for prev in previous.devices.iter().filter(|d| d.is_active()) {
            let still_same_token = current_active
                .get(prev.id.as_str())
                .is_some_and(|curr_hash| constant_time_eq(curr_hash, &prev.token_hash));
            if !still_same_token {
                let _ = self
                    .revocation_tx
                    .send(RevocationEvent::Device(prev.id.clone()));
            }
        }
    }
}

fn matches_same_device(
    existing: &PairedDeviceRecord,
    platform: DevicePlatform,
    device_name: &str,
    client_id: Option<&str>,
) -> bool {
    if let Some(cid) = client_id {
        if existing.client_id.as_deref() == Some(cid) {
            return true;
        }
        if existing.client_id.is_some() {
            return false;
        }
    }
    existing.platform == platform && existing.name.trim().eq_ignore_ascii_case(device_name)
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;
    use std::time::Duration;

    use super::*;

    fn test_auth(
        dir: &tempfile::TempDir,
        max_failures: usize,
    ) -> (Arc<GatewayStateStore>, AuthService) {
        let store = Arc::new(GatewayStateStore::open(dir.path()).unwrap());
        let auth = AuthService::with_rate_limiter(
            Arc::clone(&store),
            PairExchangeRateLimiter::new(Duration::from_secs(60), max_failures),
        );
        (store, auth)
    }

    #[test]
    fn pairing_is_single_use_and_disk_contains_zero_plaintext_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let (store, auth) = test_auth(&dir, 10);
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);

        let mut cfg = auth.config().unwrap();
        cfg.host_name = Some("Win-Box".into());
        auth.update_config(cfg).unwrap();

        let ticket = auth
            .create_pairing("http://127.0.0.1:7433", Some(300), None)
            .unwrap();
        assert_eq!(ticket.host_name, "Win-Box");
        let raw_before = std::fs::read_to_string(store.path()).unwrap();
        assert!(!raw_before.contains(&ticket.code));
        assert!(!raw_before.contains(&normalize_pairing_code(&ticket.code)));

        // First exchange succeeds (even with lowercase and stripped hyphens).
        let res = auth
            .exchange_pairing(
                ip,
                PairExchangeRequest {
                    code: ticket.code.to_lowercase().replace('-', ""),
                    device_name: "Pixel 9 Pro".into(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.4.0".into()),
                    client_id: None,
                },
            )
            .unwrap();
        assert!(res.access_token.starts_with(ACCESS_TOKEN_PREFIX));
        assert_eq!(res.access_token.len(), ACCESS_TOKEN_PREFIX.len() + 43);
        assert_eq!(res.host_name, "Win-Box");

        // Disk still contains zero plaintext pairing code and zero plaintext access token.
        let raw_after = std::fs::read_to_string(store.path()).unwrap();
        assert!(!raw_after.contains(&ticket.code));
        assert!(!raw_after.contains(&res.access_token));
        assert!(raw_after.contains(&hash_access_token(&res.access_token)));

        // Replay of the exact same pairing code must fail.
        let replay = auth.exchange_pairing(
            ip,
            PairExchangeRequest {
                code: ticket.code.clone(),
                device_name: "Second Phone".into(),
                platform: DevicePlatform::Ios,
                app_version: None,
                client_id: None,
            },
        );
        assert!(matches!(replay, Err(PairExchangeFailure::Unauthorized(_))));

        // Bearer authentication succeeds until revoked.
        let authed = auth.authenticate_bearer(&res.access_token).unwrap();
        assert_eq!(authed.device_id, res.device_id);
        assert_eq!(authed.device_name, "Pixel 9 Pro");

        // Cross-instance revocation immediately invalidates the token via hot-reload.
        let cli_store = Arc::new(GatewayStateStore::open(dir.path()).unwrap());
        let cli_auth = AuthService::new(cli_store);
        assert!(cli_auth.revoke_device(&res.device_id).unwrap());
        assert!(auth.authenticate_bearer(&res.access_token).is_none());
    }

    #[test]
    fn expired_pairing_code_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let (store, auth) = test_auth(&dir, 10);
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);

        let code = "ABCD-EFGH-JKLM-NPQR-STVW-XY23-4567";
        let now = now_ms();
        store
            .update(|s| {
                s.pending_pairings.push(PendingPairingRecord {
                    id: "expired-1".into(),
                    code_hash: hash_pairing_code(code),
                    created_at: now - 10_000,
                    expires_at: now - 1,
                });
                Ok(())
            })
            .unwrap();

        let err = auth
            .exchange_pairing(
                ip,
                PairExchangeRequest {
                    code: code.into(),
                    device_name: "Expired Test".into(),
                    platform: DevicePlatform::Android,
                    app_version: None,
                    client_id: None,
                },
            )
            .unwrap_err();
        assert!(matches!(err, PairExchangeFailure::Unauthorized(_)));
    }

    #[test]
    fn concurrent_exchange_allows_only_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let (_, auth) = test_auth(&dir, 100);
        let auth = Arc::new(auth);
        let ticket = auth
            .create_pairing("http://127.0.0.1:7433", Some(300), None)
            .unwrap();

        let mut handles = Vec::new();
        for idx in 0..8 {
            let auth_clone = Arc::clone(&auth);
            let code = ticket.code.clone();
            handles.push(std::thread::spawn(move || {
                auth_clone.exchange_pairing(
                    IpAddr::V4(Ipv4Addr::LOCALHOST),
                    PairExchangeRequest {
                        code,
                        device_name: format!("Phone-{idx}"),
                        platform: DevicePlatform::Android,
                        app_version: None,
                        client_id: None,
                    },
                )
            }));
        }

        let mut successes = 0;
        let mut unauthorized = 0;
        for handle in handles {
            match handle.join().unwrap() {
                Ok(_) => successes += 1,
                Err(PairExchangeFailure::Unauthorized(_)) => unauthorized += 1,
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert_eq!(successes, 1);
        assert_eq!(unauthorized, 7);
    }

    #[test]
    fn detects_forbidden_token_query_params() {
        let allowed: Uri = "/api/v1/tasks?status=running&query=token".parse().unwrap();
        assert!(!has_forbidden_token_query(&allowed));

        for forbidden in [
            "/ws/v1/events?token=brd_live_abc",
            "/api/v1/me?access_token=brd_live_abc",
            "/api/v1/tasks?workspaceId=w1&accessToken=brd_live_abc",
            "/ws/v1/events?Bearer=xyz",
        ] {
            let uri: Uri = forbidden.parse().unwrap();
            assert!(
                has_forbidden_token_query(&uri),
                "expected forbidden query for {forbidden}"
            );
        }
    }

    #[test]
    fn repairing_same_device_reuses_record_rotates_token_and_prunes_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let (store, auth) = test_auth(&dir, 10);
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let mut rev_rx = auth.subscribe_revocations();

        // Seed legacy duplicate active + revoked rows for the same Android device.
        let now = now_ms();
        store
            .update(|s| {
                s.devices.push(PairedDeviceRecord {
                    id: "legacy-revoked".into(),
                    name: "TB323FU".into(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.3.9".into()),
                    client_id: None,
                    token_hash: hash_access_token("old-revoked"),
                    created_at: now - 30_000,
                    last_seen_at: now - 25_000,
                    revoked_at: Some(now - 20_000),
                });
                s.devices.push(PairedDeviceRecord {
                    id: "legacy-active-1".into(),
                    name: "TB323FU".into(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.4.0".into()),
                    client_id: None,
                    token_hash: hash_access_token("old-active-1"),
                    created_at: now - 15_000,
                    last_seen_at: now - 10_000,
                    revoked_at: None,
                });
                s.devices.push(PairedDeviceRecord {
                    id: "legacy-active-2".into(),
                    name: "tb323fu".into(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.4.0".into()),
                    client_id: None,
                    token_hash: hash_access_token("old-active-2"),
                    created_at: now - 8_000,
                    last_seen_at: now - 5_000,
                    revoked_at: None,
                });
                s.devices.push(PairedDeviceRecord {
                    id: "other-phone".into(),
                    name: "iPhone".into(),
                    platform: DevicePlatform::Ios,
                    app_version: Some("0.4.0".into()),
                    client_id: None,
                    token_hash: hash_access_token("ios-token"),
                    created_at: now - 5_000,
                    last_seen_at: now - 2_000,
                    revoked_at: None,
                });
                Ok(())
            })
            .unwrap();

        // Re-pair TB323FU with a newer appVersion -> reuses most recent active ID, drops duplicates, rotates token.
        let t1 = auth
            .create_pairing("http://127.0.0.1:7433", Some(300), None)
            .unwrap();
        let res1 = auth
            .exchange_pairing(
                ip,
                PairExchangeRequest {
                    code: t1.code,
                    device_name: "TB323FU".into(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.4.1".into()),
                    client_id: None,
                },
            )
            .unwrap();
        assert_eq!(res1.device_id, "legacy-active-2");
        assert!(auth.authenticate_bearer("old-active-1").is_none());
        assert!(auth.authenticate_bearer("old-active-2").is_none());
        assert!(auth.authenticate_bearer(&res1.access_token).is_some());
        assert!(auth.authenticate_bearer("ios-token").is_some());

        let devices = auth.list_devices().unwrap();
        assert_eq!(devices.len(), 2);
        let tb = devices.iter().find(|d| d.id == "legacy-active-2").unwrap();
        assert_eq!(tb.name, "TB323FU");
        assert_eq!(tb.app_version.as_deref(), Some("0.4.1"));
        assert!(tb.revoked_at.is_none());

        // Both superseded active IDs receive revocation signals so old WS connections are kicked.
        let mut kicked = Vec::new();
        while let Ok(ev) = rev_rx.try_recv() {
            kicked.push(ev);
        }
        assert!(kicked.contains(&RevocationEvent::Device("legacy-active-1".into())));
        assert!(kicked.contains(&RevocationEvent::Device("legacy-active-2".into())));

        // Distinct client_id keeps two same-name iOS devices separate.
        let t2 = auth
            .create_pairing("http://127.0.0.1:7433", Some(300), None)
            .unwrap();
        let ios_a = auth
            .exchange_pairing(
                ip,
                PairExchangeRequest {
                    code: t2.code,
                    device_name: "iPhone".into(),
                    platform: DevicePlatform::Ios,
                    app_version: Some("0.4.1".into()),
                    client_id: Some("ios-uid-a".into()),
                },
            )
            .unwrap();
        // Adopted the legacy iOS record without client_id.
        assert_eq!(ios_a.device_id, "other-phone");

        let t3 = auth
            .create_pairing("http://127.0.0.1:7433", Some(300), None)
            .unwrap();
        let ios_b = auth
            .exchange_pairing(
                ip,
                PairExchangeRequest {
                    code: t3.code,
                    device_name: "iPhone".into(),
                    platform: DevicePlatform::Ios,
                    app_version: Some("0.4.1".into()),
                    client_id: Some("ios-uid-b".into()),
                },
            )
            .unwrap();
        assert_ne!(ios_b.device_id, ios_a.device_id);
        assert_eq!(auth.list_devices().unwrap().len(), 3);
    }

    #[test]
    fn delete_and_clear_revoked_devices_preserve_active_records() {
        let dir = tempfile::tempdir().unwrap();
        let (_, auth) = test_auth(&dir, 10);
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);

        let pair = |name: &str, platform: DevicePlatform| {
            let t = auth
                .create_pairing("http://127.0.0.1:7433", Some(300), None)
                .unwrap();
            auth.exchange_pairing(
                ip,
                PairExchangeRequest {
                    code: t.code,
                    device_name: name.into(),
                    platform,
                    app_version: Some("0.4.0".into()),
                    client_id: None,
                },
            )
            .unwrap()
        };

        let d1 = pair("Phone-1", DevicePlatform::Android);
        let d2 = pair("Phone-2", DevicePlatform::Android);
        let d3 = pair("iPhone", DevicePlatform::Ios);

        assert!(auth.revoke_device(&d1.device_id).unwrap());
        assert!(auth.revoke_device(&d2.device_id).unwrap());

        // Single delete removes d1 only.
        assert!(auth.delete_device(&d1.device_id).unwrap());
        assert!(!auth.delete_device(&d1.device_id).unwrap());
        assert_eq!(auth.list_devices().unwrap().len(), 2);

        // Clear revoked removes d2, leaving active d3 intact.
        assert_eq!(auth.clear_revoked_devices().unwrap(), 1);
        assert_eq!(auth.clear_revoked_devices().unwrap(), 0);
        let remaining = auth.list_devices().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, d3.device_id);
        assert!(auth.authenticate_bearer(&d3.access_token).is_some());
    }
}
