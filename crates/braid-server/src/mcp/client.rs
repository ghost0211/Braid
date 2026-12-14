//! Small, proxy-free client for Braid's local JSON endpoints only.
use std::{env, net::SocketAddr, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use braid_store::DataPaths;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    base_url: String,
    token: String,
}

impl Credentials {
    fn load() -> Result<Self> {
        match (
            env::var_os("BRAID_LOCAL_URL"),
            env::var_os("BRAID_LOCAL_TOKEN"),
        ) {
            (Some(_), Some(_)) => Ok(Self {
                base_url: env::var("BRAID_LOCAL_URL")?,
                token: env::var("BRAID_LOCAL_TOKEN")
                    .map_err(|_| anyhow::anyhow!("Invalid local credential"))?,
            }),
            (None, None) => {
                let path = DataPaths::resolve()?
                    .data_dir()
                    .join(crate::auth::LOCAL_FILE);
                let bytes = std::fs::read(path).context("Enable local MCP in Braid settings")?;
                serde_json::from_slice(&bytes)
                    .map_err(|_| anyhow::anyhow!("Invalid local MCP file"))
            }
            _ => bail!("Set BRAID_LOCAL_URL and BRAID_LOCAL_TOKEN together"),
        }
    }

    fn address(&self) -> Result<SocketAddr> {
        let addr = self
            .base_url
            .trim_end_matches('/')
            .strip_prefix("http://")
            .and_then(|addr| addr.parse::<SocketAddr>().ok())
            .filter(|addr| addr.ip().is_loopback())
            .context("Expected an HTTP loopback socket address")?;
        ensure!(
            !self.token.is_empty() && self.token.bytes().all(|b| b.is_ascii_graphic()),
            "Invalid local credential"
        );
        Ok(addr)
    }
}

pub(super) async fn get(route: &str) -> Result<Value> {
    request("GET", route, None).await
}

pub(super) async fn post(route: &str, body: Value) -> Result<Value> {
    request("POST", route, Some(body)).await
}

// Re-read on every request so a running stdio server follows rotations and
// listener changes. HTTP/1.0 close framing avoids chunking and redirects.
async fn request(method: &str, route: &str, body: Option<Value>) -> Result<Value> {
    timeout(Duration::from_secs(60), async {
        let credentials = Credentials::load()?;
        let addr = credentials.address()?;
        let mut socket = TcpStream::connect(addr).await.context("Cannot connect to local Braid")?;
        let body = body.map(|value| value.to_string()).unwrap_or_default();
        let header = format!("{method} /api/v1/{route} HTTP/1.0\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", credentials.token, body.len());
        socket.write_all(header.as_bytes()).await?;
        socket.write_all(body.as_bytes()).await?;
        let mut bytes = Vec::new();
        const LIMIT: u64 = 64 * 1024 * 1024;
        socket.take(LIMIT).read_to_end(&mut bytes).await?;
        ensure!((bytes.len() as u64) < LIMIT, "Local response too large");
        let end = bytes.windows(4).position(|w| w == b"\r\n\r\n").context("Invalid gateway response")?;
        let code = std::str::from_utf8(&bytes[..end])?.split_whitespace().nth(1)
            .context("Missing HTTP status")?.parse::<u16>()?;
        if code == 204 { return Ok(json!({"ok":true})); }
        let data = &bytes[end+4..];
        if !(200..300).contains(&code) {
            let error: Value = serde_json::from_slice(data).unwrap_or_default();
            let message = error["message"].as_str().unwrap_or("Gateway request failed");
            bail!("HTTP {code}: {}", message.replace(&credentials.token, "[redacted]"));
        }
        Ok(serde_json::from_slice(data)?)
    }).await.context("Local gateway request timed out")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_remote_urls_userinfo_and_header_injection() {
        for base_url in [
            "http://192.168.0.1:80",
            "http://127.0.0.1:80@other:80",
            "http://localhost:80",
            "http://127.0.0.1:80/path",
        ] {
            assert!(
                Credentials {
                    base_url: base_url.into(),
                    token: "test".into()
                }
                .address()
                .is_err()
            );
        }
        assert!(
            Credentials {
                base_url: "http://127.0.0.1:80".into(),
                token: "abc\r\nX: y".into()
            }
            .address()
            .is_err()
        );
    }
}
