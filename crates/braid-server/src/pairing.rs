//! One-time pairing code generation, URI encoding/decoding, hashing, and rate limiting.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::net::IpAddr;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{GatewayError, PROTOCOL_VERSION};

/// Default pairing code TTL in seconds (5 minutes).
pub const DEFAULT_PAIRING_TTL_SECS: u64 = 300;
/// Minimum allowed pairing code TTL in seconds.
pub const MIN_PAIRING_TTL_SECS: u64 = 60;
/// Maximum allowed pairing code TTL in seconds.
pub const MAX_PAIRING_TTL_SECS: u64 = 900;

/// Rate-limit sliding window duration for `POST /api/v1/pair/exchange`.
pub const PAIR_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
/// Maximum failed exchange attempts per IP within [`PAIR_RATE_LIMIT_WINDOW`].
pub const PAIR_RATE_LIMIT_MAX_FAILURES: usize = 10;

/// Standard RFC 4648 Base32 alphabet (32 strictly distinct URL-safe characters, no `0`/`1`).
const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// Number of 4-character groups in generated pairing codes (`7 * 4 = 28` chars = 140 bits entropy >= 128 bits).
const PAIRING_GROUPS: usize = 7;
const PAIRING_GROUP_LEN: usize = 4;

/// Clamps pairing TTL into the contract range `60..=900` seconds.
pub fn clamp_ttl_secs(ttl_secs: u64) -> u64 {
    ttl_secs.clamp(MIN_PAIRING_TTL_SECS, MAX_PAIRING_TTL_SECS)
}

/// Generates a CSPRNG one-time pairing code with 140 bits of entropy (28 Base32 chars in 4-char groups).
pub fn generate_pairing_code() -> String {
    let mut rng = rand::rng();
    let total_chars = PAIRING_GROUPS * PAIRING_GROUP_LEN;
    let mut raw = [0u8; PAIRING_GROUPS * PAIRING_GROUP_LEN];
    rng.fill_bytes(&mut raw);

    let mut out = String::with_capacity(total_chars + (PAIRING_GROUPS - 1));
    for (idx, byte) in raw.iter().enumerate() {
        if idx > 0 && idx % PAIRING_GROUP_LEN == 0 {
            out.push('-');
        }
        out.push(BASE32_ALPHABET[(byte & 0x1f) as usize] as char);
    }
    out
}

/// Normalizes a user- or QR-submitted pairing code before hashing/comparison:
/// strips whitespace and hyphens and uppercases ASCII letters.
pub fn normalize_pairing_code(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// Computes lowercase hexadecimal `SHA-256(bytes)`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Computes lowercase hexadecimal `SHA-256(normalize_pairing_code(code))`.
pub fn hash_pairing_code(code: &str) -> String {
    let normalized = normalize_pairing_code(code);
    sha256_hex(normalized.as_bytes())
}

/// Constant-time equality comparison over UTF-8 strings (prevents timing leaks on hash checks).
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    if a_bytes.len() != b_bytes.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a_bytes.iter().zip(b_bytes.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

/// RFC 3986 percent-encoding for query parameter values.
pub fn percent_encode(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if is_unreserved {
            encoded.push(*byte as char);
        } else {
            use fmt::Write as _;
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    encoded
}

/// Decodes RFC 3986 percent-encoded query parameter values.
pub fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Builds a contract-compliant `braid://pair?v=1&url=...&code=...&host=...` QR URI.
pub fn build_pairing_uri(base_url: &str, code: &str, host_name: Option<&str>) -> String {
    let clean_url = base_url.trim().trim_end_matches('/');
    let mut uri = format!(
        "braid://pair?v={}&url={}&code={}",
        PROTOCOL_VERSION,
        percent_encode(clean_url),
        percent_encode(code.trim())
    );
    if let Some(host) = host_name.map(str::trim).filter(|s| !s.is_empty()) {
        uri.push_str("&host=");
        uri.push_str(&percent_encode(host));
    }
    uri
}

/// Parsed fields from a `braid://pair?...` URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPairingUri {
    pub version: String,
    pub url: String,
    pub code: String,
    pub host: Option<String>,
}

/// Parses and validates a `braid://pair?...` URI.
pub fn parse_pairing_uri(uri: &str) -> Option<ParsedPairingUri> {
    let query = uri.strip_prefix("braid://pair?")?;
    let mut version = None;
    let mut url = None;
    let mut code = None;
    let mut host = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=')?;
        let decoded = percent_decode(v)?;
        match k {
            "v" => version = Some(decoded),
            "url" => url = Some(decoded),
            "code" => code = Some(decoded),
            "host" => host = Some(decoded),
            _ => {}
        }
    }

    let version = version?;
    let url = url.filter(|u| !u.is_empty())?;
    let code = code.filter(|c| !c.is_empty())?;
    Some(ParsedPairingUri {
        version,
        url,
        code,
        host,
    })
}

/// Standard ISO/IEC 18004 quiet-zone width in modules around generated QR codes.
pub const QR_QUIET_ZONE_MODULES: usize = 4;

/// Renders `content` into a self-contained ISO/IEC 18004 QR code `<svg>` string.
///
/// Uses a fixed high-contrast white background (`#ffffff`) with a 4-module quiet zone and dark
/// foreground modules (`#111827`), with zero scripts or external references, so mobile cameras can
/// scan reliably even on dark desktop themes.
pub fn render_qr_svg(content: &str) -> Result<String, GatewayError> {
    let code = qrcode::QrCode::with_error_correction_level(content.as_bytes(), qrcode::EcLevel::M)
        .map_err(|err| GatewayError::InvalidInput(format!("failed to encode QR code: {err}")))?;

    let width = code.width();
    let total = width + QR_QUIET_ZONE_MODULES * 2;
    let colors = code.to_colors();

    let mut path = String::with_capacity(width * width * 4);
    for y in 0..width {
        let row_offset = y * width;
        let mut x = 0usize;
        while x < width {
            if colors[row_offset + x] == qrcode::Color::Dark {
                let start_x = x;
                while x < width && colors[row_offset + x] == qrcode::Color::Dark {
                    x += 1;
                }
                let run_len = x - start_x;
                let px = start_x + QR_QUIET_ZONE_MODULES;
                let py = y + QR_QUIET_ZONE_MODULES;
                use fmt::Write as _;
                let _ = write!(&mut path, "M{px} {py}h{run_len}v1h-{run_len}z");
            } else {
                x += 1;
            }
        }
    }

    Ok(format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" shape-rendering="crispEdges" role="img" aria-label="Braid Pairing QR Code"><rect width="{total}" height="{total}" fill="#ffffff"/><path fill="#111827" d="{path}"/></svg>"##
    ))
}

/// One-time pairing ticket returned to the local caller (desktop UI or CLI stdout).
///
/// Custom `Debug` redacts `code` and `uri` so secrets are never accidentally printed to logs.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingTicket {
    pub id: String,
    pub code: String,
    pub uri: String,
    pub base_url: String,
    pub host_name: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub ttl_secs: u64,
}

impl PairingTicket {
    /// Renders this ticket's `braid://pair?...` URI into a standard ISO/IEC 18004 QR `<svg>`.
    pub fn render_qr_svg(&self) -> Result<String, GatewayError> {
        render_qr_svg(&self.uri)
    }
}

impl fmt::Debug for PairingTicket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingTicket")
            .field("id", &self.id)
            .field("code", &"<redacted>")
            .field("uri", &"<redacted>")
            .field("base_url", &self.base_url)
            .field("host_name", &self.host_name)
            .field("created_at", &self.created_at)
            .field("expires_at", &self.expires_at)
            .field("ttl_secs", &self.ttl_secs)
            .finish()
    }
}

/// In-memory per-IP sliding-window rate limiter for failed pairing attempts.
pub struct PairExchangeRateLimiter {
    window: Duration,
    max_failures: usize,
    attempts: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
}

impl Default for PairExchangeRateLimiter {
    fn default() -> Self {
        Self::new(PAIR_RATE_LIMIT_WINDOW, PAIR_RATE_LIMIT_MAX_FAILURES)
    }
}

impl PairExchangeRateLimiter {
    /// Creates a rate limiter rejecting after `max_failures` failures within `window`.
    pub fn new(window: Duration, max_failures: usize) -> Self {
        Self {
            window,
            max_failures,
            attempts: Mutex::new(HashMap::new()),
        }
    }

    /// Returns `true` if `ip` is currently below the failure threshold.
    pub fn check_allowed(&self, ip: IpAddr) -> bool {
        let now = Instant::now();
        let mut map = self.attempts.lock();
        self.prune_locked(&mut map, ip, now);
        map.get(&ip).is_none_or(|q| q.len() < self.max_failures)
    }

    /// Records a failed pairing attempt from `ip`.
    pub fn record_failure(&self, ip: IpAddr) {
        let now = Instant::now();
        let mut map = self.attempts.lock();
        if map.len() > 4096 {
            map.retain(|_, q| {
                while let Some(&front) = q.front() {
                    if now.duration_since(front) >= self.window {
                        q.pop_front();
                    } else {
                        break;
                    }
                }
                !q.is_empty()
            });
        }
        self.prune_locked(&mut map, ip, now);
        map.entry(ip).or_default().push_back(now);
    }

    fn prune_locked(&self, map: &mut HashMap<IpAddr, VecDeque<Instant>>, ip: IpAddr, now: Instant) {
        if let Some(queue) = map.get_mut(&ip) {
            while let Some(&front) = queue.front() {
                if now.duration_since(front) >= self.window {
                    queue.pop_front();
                } else {
                    break;
                }
            }
            if queue.is_empty() {
                map.remove(&ip);
            }
        }
    }
}

// Compile-time sanity check: ensure alphabet has 32 distinct uppercase ASCII characters.
const _: () = {
    let mut i = 0;
    while i < BASE32_ALPHABET.len() {
        let mut j = i + 1;
        while j < BASE32_ALPHABET.len() {
            assert!(BASE32_ALPHABET[i] != BASE32_ALPHABET[j]);
            j += 1;
        }
        i += 1;
    }
};

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use super::*;

    #[test]
    fn generates_high_entropy_formatted_codes_and_normalizes_flexibly() {
        let code1 = generate_pairing_code();
        let code2 = generate_pairing_code();
        assert_ne!(code1, code2);
        // 7 groups of 4 chars separated by 6 hyphens = 34 chars
        assert_eq!(code1.len(), 34);
        assert_eq!(code1.split('-').count(), 7);
        assert!(code1.split('-').all(|g| g.len() == 4));

        let normalized = normalize_pairing_code(&code1);
        assert_eq!(normalized.len(), 28);
        assert_eq!(
            hash_pairing_code(&code1),
            hash_pairing_code(&format!("  {}  ", code1.to_lowercase().replace('-', "")))
        );
    }

    #[test]
    fn pairing_uri_roundtrips_special_and_cjk_characters() {
        let url = "http://100.88.12.34:7433/";
        let code = "ABCD-EFGH-JKLM-NPQR-STVW-XY23-4567";
        let host = "工作站 Win11 / Main & Dev";
        let uri = build_pairing_uri(url, code, Some(host));
        assert!(uri.starts_with("braid://pair?v=1&url="));
        assert!(!uri.contains("7433%2F"));

        let parsed = parse_pairing_uri(&uri).expect("valid pairing URI");
        assert_eq!(parsed.version, "1");
        assert_eq!(parsed.url, "http://100.88.12.34:7433");
        assert_eq!(parsed.code, code);
        assert_eq!(parsed.host.as_deref(), Some(host));
    }

    #[test]
    fn rate_limiter_blocks_after_threshold_and_isolates_ips() {
        let limiter = PairExchangeRateLimiter::new(Duration::from_secs(60), 3);
        let ip_a = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1));
        let ip_b = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 2));

        assert!(limiter.check_allowed(ip_a));
        limiter.record_failure(ip_a);
        limiter.record_failure(ip_a);
        assert!(limiter.check_allowed(ip_a));
        limiter.record_failure(ip_a);
        assert!(!limiter.check_allowed(ip_a));
        assert!(limiter.check_allowed(ip_b));
    }

    #[test]
    fn constant_time_eq_and_debug_redaction() {
        let h1 = sha256_hex(b"secret-1");
        let h2 = sha256_hex(b"secret-2");
        assert!(constant_time_eq(&h1, &h1));
        assert!(!constant_time_eq(&h1, &h2));
        assert!(!constant_time_eq(&h1, &h1[..10]));

        let ticket = PairingTicket {
            id: "pair-1".into(),
            code: "SUPER-SECRET-CODE".into(),
            uri: "braid://pair?v=1&url=http%3A%2F%2F127.0.0.1%3A7433&code=SUPER-SECRET-CODE".into(),
            base_url: "http://127.0.0.1:7433".into(),
            host_name: "Host".into(),
            created_at: 1,
            expires_at: 2,
            ttl_secs: 300,
        };
        let debug_str = format!("{ticket:?}");
        assert!(!debug_str.contains("SUPER-SECRET-CODE"));
    }

    #[test]
    fn renders_valid_high_contrast_iso_qr_svg_deterministically() {
        let uri_a = build_pairing_uri(
            "http://100.88.12.34:7433",
            "ABCD-EFGH-JKLM-NPQR-STVW-XY23-4567",
            Some("工作站 Win11"),
        );
        let uri_b = build_pairing_uri(
            "http://100.88.12.99:7433",
            "7654-32YX-WVTS-RQPN-MLKJ-HGFE-DCBA",
            Some("Workstation-2"),
        );

        let svg_a1 = render_qr_svg(&uri_a).expect("render QR A1");
        let svg_a2 = render_qr_svg(&uri_a).expect("render QR A2");
        let svg_b = render_qr_svg(&uri_b).expect("render QR B");

        assert_eq!(svg_a1, svg_a2, "QR SVG output must be deterministic");
        assert_ne!(
            svg_a1, svg_b,
            "distinct URIs must produce distinct QR paths"
        );
        assert!(svg_a1.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(svg_a1.ends_with("</svg>"));
        assert!(svg_a1.contains("viewBox=\"0 0 "));
        assert!(svg_a1.contains("<rect "));
        assert!(svg_a1.contains("fill=\"#ffffff\""));
        assert!(svg_a1.contains("<path fill=\"#111827\" d=\"M"));
        assert!(!svg_a1.to_ascii_lowercase().contains("<script"));
        assert!(!svg_a1.contains("http://100.88.12.34"));
    }
}
