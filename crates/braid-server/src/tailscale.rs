//! Tailscale IPv4 (`100.64.0.0/10`) detection and safe bind-address resolution.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use tokio::process::Command;
use tracing::{debug, warn};

use crate::config::{BindMode, GatewayConfig, GatewayError};

/// Timeout for external `tailscale` or local interface inspection commands.
const DETECT_TIMEOUT: Duration = Duration::from_millis(1_500);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Returns `true` if `ip` lies inside the Tailscale CGNAT IPv4 range `100.64.0.0/10`
/// (`100.64.0.0` through `100.127.255.255`).
pub fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 100 && (b & 0b1100_0000) == 64
}

/// Parses the output of `tailscale ip -4` and returns the first valid Tailscale IPv4 address.
pub fn parse_tailscale_ip_output(output: &str) -> Option<Ipv4Addr> {
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(ip) = trimmed.parse::<Ipv4Addr>()
            && is_tailscale_ipv4(ip)
        {
            return Some(ip);
        }
    }
    None
}

/// Scans arbitrary interface output (`ipconfig`, `ip -4 addr`, `ifconfig`) for a valid
/// Tailscale CGNAT IPv4 address (`100.64.0.0/10`).
pub fn parse_ipv4_candidates_from_text(output: &str) -> Option<Ipv4Addr> {
    for token in output.split(|c: char| {
        c.is_whitespace() || matches!(c, '/' | ',' | ';' | '(' | ')' | '[' | ']' | '%')
    }) {
        let candidate = token.trim().trim_matches(':');
        if let Ok(ip) = candidate.parse::<Ipv4Addr>()
            && is_tailscale_ipv4(ip)
        {
            return Some(ip);
        }
    }
    None
}

/// Result of resolving a [`GatewayConfig`] into an actual bind target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedBind {
    pub ip: IpAddr,
    pub port: u16,
    pub tailscale_ip: Option<Ipv4Addr>,
    pub fallback_to_loopback: bool,
    pub fallback_reason: Option<String>,
}

impl ResolvedBind {
    /// Returns the socket address to bind.
    pub fn socket_addr(&self) -> SocketAddr {
        SocketAddr::new(self.ip, self.port)
    }

    /// Formats the HTTP base URL for an actually bound socket address (handles IPv6 brackets).
    pub fn format_http_base_url(addr: SocketAddr) -> String {
        match addr {
            SocketAddr::V4(v4) => format!("http://{}:{}", v4.ip(), v4.port()),
            SocketAddr::V6(v6) => format!("http://[{}]:{}", v6.ip(), v6.port()),
        }
    }
}

/// Resolves the target bind address from `config` and an optional detected Tailscale IPv4.
///
/// Safety guarantees:
/// - Never falls back to `0.0.0.0` or `::`; missing Tailscale always falls back to `127.0.0.1`.
/// - `BindMode::Custom` rejects `0.0.0.0`, `::`, and non-loopback/non-Tailscale addresses unless
///   `config.allow_lan` is explicitly enabled.
pub fn resolve_bind_addr(
    config: &GatewayConfig,
    detected_tailscale: Option<Ipv4Addr>,
) -> Result<ResolvedBind, GatewayError> {
    let valid_tailscale = detected_tailscale.filter(|ip| is_tailscale_ipv4(*ip));

    match config.bind_mode {
        BindMode::Loopback => Ok(ResolvedBind {
            ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: config.port,
            tailscale_ip: valid_tailscale,
            fallback_to_loopback: false,
            fallback_reason: None,
        }),
        BindMode::Tailscale => match valid_tailscale {
            Some(ts_ip) => Ok(ResolvedBind {
                ip: IpAddr::V4(ts_ip),
                port: config.port,
                tailscale_ip: Some(ts_ip),
                fallback_to_loopback: false,
                fallback_reason: None,
            }),
            None => Ok(ResolvedBind {
                ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
                port: config.port,
                tailscale_ip: None,
                fallback_to_loopback: true,
                fallback_reason: Some(
                    "No Tailscale IPv4 (100.64.0.0/10) interface detected; safely fell back to 127.0.0.1"
                        .to_owned(),
                ),
            }),
        },
        BindMode::Custom => {
            let raw = config
                .custom_bind_ip
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    GatewayError::InvalidConfig(
                        "customBindIp is required when bindMode is 'custom'".to_owned(),
                    )
                })?;

            let ip: IpAddr = raw.parse().map_err(|_| {
                GatewayError::InvalidConfig(format!("invalid customBindIp '{raw}'"))
            })?;

            let is_safe_private_target = match ip {
                IpAddr::V4(v4) => v4.is_loopback() || is_tailscale_ipv4(v4),
                IpAddr::V6(v6) => v6.is_loopback(),
            };

            if !is_safe_private_target && !config.allow_lan {
                return Err(GatewayError::UnsafeBind(format!(
                    "refusing to bind '{ip}' without explicit allowLan / --allow-lan opt-in"
                )));
            }

            Ok(ResolvedBind {
                ip,
                port: config.port,
                tailscale_ip: valid_tailscale,
                fallback_to_loopback: false,
                fallback_reason: None,
            })
        }
    }
}

/// Attempts to detect the host's Tailscale IPv4 address (`100.64.0.0/10`).
///
/// 1. Runs `tailscale ip -4` with a 1.5s timeout (hidden window on Windows).
/// 2. Falls back to inspecting local network interface output (`ipconfig` / `ip -4 addr` / `ifconfig`).
pub async fn detect_tailscale_ipv4() -> Option<Ipv4Addr> {
    if let Some(output) = run_command_with_timeout("tailscale", &["ip", "-4"]).await
        && let Some(ip) = parse_tailscale_ip_output(&output)
    {
        debug!(tailscale_ip = %ip, "Detected Tailscale IPv4 via `tailscale ip -4`");
        return Some(ip);
    }

    #[cfg(windows)]
    {
        if let Some(output) = run_command_with_timeout("ipconfig", &[]).await
            && let Some(ip) = parse_ipv4_candidates_from_text(&output)
        {
            debug!(tailscale_ip = %ip, "Detected Tailscale IPv4 via `ipconfig` fallback");
            return Some(ip);
        }
    }

    #[cfg(unix)]
    {
        if let Some(output) = run_command_with_timeout("ip", &["-4", "addr", "show"]).await
            && let Some(ip) = parse_ipv4_candidates_from_text(&output)
        {
            debug!(tailscale_ip = %ip, "Detected Tailscale IPv4 via `ip -4 addr` fallback");
            return Some(ip);
        }
        if let Some(output) = run_command_with_timeout("ifconfig", &[]).await
            && let Some(ip) = parse_ipv4_candidates_from_text(&output)
        {
            debug!(tailscale_ip = %ip, "Detected Tailscale IPv4 via `ifconfig` fallback");
            return Some(ip);
        }
    }

    None
}

async fn run_command_with_timeout(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            debug!(program, error = %err, "Interface probe command unavailable");
            return None;
        }
    };

    match tokio::time::timeout(DETECT_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(output)) if output.status.success() => {
            Some(String::from_utf8_lossy(&output.stdout).into_owned())
        }
        Ok(Ok(output)) => {
            debug!(program, status = ?output.status.code(), "Interface probe command returned non-zero status");
            None
        }
        Ok(Err(err)) => {
            debug!(program, error = %err, "Interface probe command failed");
            None
        }
        Err(_) => {
            warn!(
                program,
                timeout_ms = DETECT_TIMEOUT.as_millis() as u64,
                "Interface probe command timed out"
            );
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tailscale_cgnat_boundaries() {
        // Inside 100.64.0.0/10
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 64, 0, 0)));
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 88, 12, 34)));
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 127, 255, 254)));
        assert!(is_tailscale_ipv4(Ipv4Addr::new(100, 127, 255, 255)));

        // Outside 100.64.0.0/10
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(100, 63, 255, 255)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(100, 128, 0, 0)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(100, 128, 0, 1)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(192, 168, 1, 1)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(10, 0, 0, 1)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(0, 0, 0, 0)));
        assert!(!is_tailscale_ipv4(Ipv4Addr::new(8, 8, 8, 8)));
    }

    #[test]
    fn parses_tailscale_ip_command_output() {
        assert_eq!(
            parse_tailscale_ip_output("100.88.12.34\n"),
            Some(Ipv4Addr::new(100, 88, 12, 34))
        );
        assert_eq!(
            parse_tailscale_ip_output("\n  100.127.255.254  \nfd7a:115c:a1e0::1\n"),
            Some(Ipv4Addr::new(100, 127, 255, 254))
        );
        // Rejects non-CGNAT IPv4
        assert_eq!(parse_tailscale_ip_output("192.168.1.50\n"), None);
        assert_eq!(parse_tailscale_ip_output("100.63.255.255\n"), None);
        assert_eq!(parse_tailscale_ip_output("100.128.0.1\n"), None);
        assert_eq!(parse_tailscale_ip_output(""), None);
    }

    #[test]
    fn parses_tailscale_ip_from_interface_listing() {
        let windows_ipconfig = r#"
Unknown adapter Tailscale:
   Connection-specific DNS Suffix  . :
   IPv4 Address. . . . . . . . . . . : 100.101.202.5
   Subnet Mask . . . . . . . . . . . : 255.255.255.255
"#;
        assert_eq!(
            parse_ipv4_candidates_from_text(windows_ipconfig),
            Some(Ipv4Addr::new(100, 101, 202, 5))
        );

        let linux_ip_addr = r#"
3: tailscale0: <POINTOPOINT,MULTICAST,NOARP,UP,LOWER_UP> mtu 1280
    inet 100.64.9.10/32 scope global tailscale0
"#;
        assert_eq!(
            parse_ipv4_candidates_from_text(linux_ip_addr),
            Some(Ipv4Addr::new(100, 64, 9, 10))
        );

        let no_tailscale = "inet 127.0.0.1/8\ninet 192.168.1.25/24\n";
        assert_eq!(parse_ipv4_candidates_from_text(no_tailscale), None);
    }

    #[test]
    fn resolves_bind_address_with_safe_fallback_and_unsafe_rejection() {
        let ts_ip = Ipv4Addr::new(100, 88, 12, 34);

        // Tailscale mode with detected Tailscale IP
        let cfg = GatewayConfig::default();
        let resolved = resolve_bind_addr(&cfg, Some(ts_ip)).unwrap();
        assert_eq!(resolved.ip, IpAddr::V4(ts_ip));
        assert_eq!(resolved.port, 7433);
        assert!(!resolved.fallback_to_loopback);
        assert_eq!(resolved.tailscale_ip, Some(ts_ip));

        // Tailscale mode without Tailscale IP -> safe fallback to 127.0.0.1 (NEVER 0.0.0.0)
        let fallback = resolve_bind_addr(&cfg, None).unwrap();
        assert_eq!(fallback.ip, IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert!(fallback.fallback_to_loopback);
        assert!(fallback.fallback_reason.is_some());

        // Loopback mode ignores Tailscale for bind target
        let loop_cfg = GatewayConfig {
            bind_mode: BindMode::Loopback,
            ..Default::default()
        };
        let loop_res = resolve_bind_addr(&loop_cfg, Some(ts_ip)).unwrap();
        assert_eq!(loop_res.ip, IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert!(!loop_res.fallback_to_loopback);

        // Custom mode rejects 0.0.0.0 and :: without allow_lan
        for dangerous in ["0.0.0.0", "::", "192.168.1.10", "8.8.8.8"] {
            let custom_cfg = GatewayConfig {
                bind_mode: BindMode::Custom,
                custom_bind_ip: Some(dangerous.to_owned()),
                allow_lan: false,
                ..Default::default()
            };
            let err = resolve_bind_addr(&custom_cfg, None).unwrap_err();
            assert!(
                matches!(err, GatewayError::UnsafeBind(_)),
                "expected UnsafeBind for {dangerous}, got {err:?}"
            );
        }

        // Custom mode allows 0.0.0.0 only with explicit allow_lan = true
        let allow_lan_cfg = GatewayConfig {
            bind_mode: BindMode::Custom,
            custom_bind_ip: Some("0.0.0.0".to_owned()),
            allow_lan: true,
            ..Default::default()
        };
        let allowed = resolve_bind_addr(&allow_lan_cfg, None).unwrap();
        assert_eq!(allowed.ip, IpAddr::V4(Ipv4Addr::UNSPECIFIED));

        // Custom mode allows loopback & Tailscale IPs without allow_lan
        let custom_ts = GatewayConfig {
            bind_mode: BindMode::Custom,
            custom_bind_ip: Some("100.64.1.2".to_owned()),
            allow_lan: false,
            ..Default::default()
        };
        assert_eq!(
            resolve_bind_addr(&custom_ts, None).unwrap().ip,
            IpAddr::V4(Ipv4Addr::new(100, 64, 1, 2))
        );
    }
}
