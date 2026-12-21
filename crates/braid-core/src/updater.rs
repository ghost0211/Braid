//! Official version checks and bounded CLI self-update execution.

use std::path::Path;
use std::process::{Output, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use braid_protocol::{ProviderInfo, ProviderStatus, ProviderUpdateInfo, ProviderUpdateStatus};
use reqwest::Client;
use semver::Version;
use tokio::process::Command;

use crate::error::{BraidError, Result};

/// Maximum time allowed for an explicit local or remote CLI update.
pub const UPDATE_TIMEOUT: Duration = Duration::from_secs(180);

/// Official release sources. Tests can point these bases at a local HTTP server.
pub struct ProviderUpdateEndpoints {
    pub agy_manifest_base: String,
    pub npm_registry_base: String,
    pub github_api_base: String,
}

impl Default for ProviderUpdateEndpoints {
    fn default() -> Self {
        Self {
            agy_manifest_base:
                "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app".into(),
            npm_registry_base: "https://registry.npmjs.org".into(),
            github_api_base: "https://api.github.com".into(),
        }
    }
}

static HTTP: LazyLock<std::result::Result<Client, reqwest::Error>> = LazyLock::new(|| {
    #[allow(
        deprecated,
        reason = "Use the same locked TLS crypto provider as Tauri's updater"
    )]
    let _ = rustls::crypto::ring::default_provider().install_default();
    Client::builder()
        .timeout(Duration::from_secs(8))
        .connect_timeout(Duration::from_secs(5))
        .user_agent(concat!("Braid/", env!("CARGO_PKG_VERSION")))
        .build()
});

/// Strips release-tag prefixes and validates the semantic version.
pub fn normalize_version(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let version = raw
        .strip_prefix("rust-v")
        .or_else(|| raw.strip_prefix(['v', 'V']))
        .unwrap_or(raw);
    Version::parse(version)
        .ok()
        .map(|version| version.to_string())
}

/// Compares release precedence without treating build metadata as an upgrade.
pub fn is_newer_version(current: &str, latest: &str) -> Option<bool> {
    let current = Version::parse(&normalize_version(current)?).ok()?;
    let latest = Version::parse(&normalize_version(latest)?).ok()?;
    Some(latest.cmp_precedence(&current).is_gt())
}

#[derive(Clone, Copy)]
enum ReleaseSource {
    Agy { remote: bool },
    Codex,
    Claude,
    OpenCode,
    Pi,
}

impl ReleaseSource {
    fn for_provider(id: &str) -> Option<Self> {
        match id {
            "agy" => Some(Self::Agy { remote: false }),
            "codex" => Some(Self::Codex),
            "claude" => Some(Self::Claude),
            "opencode" => Some(Self::OpenCode),
            "pi" => Some(Self::Pi),
            _ => match id.strip_prefix("ssh:")?.split_once(':')? {
                ("", _) => None,
                (_, "agy") => Some(Self::Agy { remote: true }),
                (_, "codex") => Some(Self::Codex),
                (_, "claude") => Some(Self::Claude),
                (_, "opencode") => Some(Self::OpenCode),
                (_, "pi") => Some(Self::Pi),
                _ => None,
            },
        }
    }
}

/// Whether the provider has an official update source supported by Braid.
pub fn supports_updates(id: &str) -> bool {
    ReleaseSource::for_provider(id).is_some()
}

/// Checks the installed version against the official release source.
pub(crate) async fn check_update(id: &str, provider: Option<ProviderInfo>) -> ProviderUpdateInfo {
    check_with_client(
        id,
        provider,
        HTTP.as_ref().map_err(|err| err.to_string()),
        &ProviderUpdateEndpoints::default(),
    )
    .await
}

async fn check_with_client(
    id: &str,
    provider: Option<ProviderInfo>,
    client: std::result::Result<&Client, String>,
    endpoints: &ProviderUpdateEndpoints,
) -> ProviderUpdateInfo {
    let mut info = ProviderUpdateInfo {
        provider_id: id.to_owned(),
        status: ProviderUpdateStatus::Unsupported,
        current_version: None,
        latest_version: None,
        can_auto_update: false,
        error: None,
        checked_at: now_millis(),
    };
    let Some(provider) = provider else {
        return info;
    };
    info.current_version = provider.version;
    let (Some(source), Some(current)) = (ReleaseSource::for_provider(id), &info.current_version)
    else {
        return info;
    };
    if provider.status == ProviderStatus::NotInstalled {
        return info;
    }

    let latest = match client {
        Ok(client) => latest_version(client, endpoints, source).await,
        Err(error) => Err(error),
    };
    match latest.and_then(|latest| {
        let newer = is_newer_version(current, &latest)
            .ok_or_else(|| format!("无法识别已安装版本「{current}」"))?;
        Ok((latest, newer))
    }) {
        Ok((latest, newer)) => {
            info.latest_version = Some(latest);
            info.can_auto_update = true;
            info.status = if newer {
                ProviderUpdateStatus::UpdateAvailable
            } else {
                ProviderUpdateStatus::UpToDate
            };
        }
        Err(error) => {
            info.status = ProviderUpdateStatus::Error;
            info.error = Some(format!("检查更新失败：{error}"));
        }
    }
    info.checked_at = now_millis();
    info
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn agy_platform(remote: bool) -> Option<&'static str> {
    if remote {
        return Some("linux_amd64");
    }
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("windows_amd64"),
        ("windows", "aarch64") => Some("windows_arm64"),
        ("macos", "x86_64") => Some("darwin_amd64"),
        ("macos", "aarch64") => Some("darwin_arm64"),
        ("linux", "x86_64") => Some("linux_amd64"),
        ("linux", "aarch64") => Some("linux_arm64"),
        _ => None,
    }
}

async fn latest_version(
    client: &Client,
    endpoints: &ProviderUpdateEndpoints,
    source: ReleaseSource,
) -> std::result::Result<String, String> {
    let npm = endpoints.npm_registry_base.trim_end_matches('/');
    match source {
        ReleaseSource::Agy { remote } => {
            let platform = agy_platform(remote).ok_or("当前平台没有 agy 更新源")?;
            let base = endpoints.agy_manifest_base.trim_end_matches('/');
            fetch_version(
                client,
                format!("{base}/manifests/{platform}.json"),
                "version",
            )
            .await
        }
        ReleaseSource::Codex => {
            match fetch_version(client, format!("{npm}/@openai/codex/latest"), "version").await {
                Ok(version) => Ok(version),
                Err(npm_error) => {
                    let github = endpoints.github_api_base.trim_end_matches('/');
                    fetch_version(
                        client,
                        format!("{github}/repos/openai/codex/releases/latest"),
                        "tag_name",
                    )
                    .await
                    .map_err(|github_error| format!("npm：{npm_error}，GitHub：{github_error}"))
                }
            }
        }
        ReleaseSource::Claude => {
            fetch_version(
                client,
                format!("{npm}/@anthropic-ai/claude-code/latest"),
                "version",
            )
            .await
        }
        ReleaseSource::OpenCode => {
            fetch_version(client, format!("{npm}/@opencode/cli/latest"), "version").await
        }
        ReleaseSource::Pi => {
            fetch_version(
                client,
                format!("{npm}/@earendil-works/pi-coding-agent/latest"),
                "version",
            )
            .await
        }
    }
}

async fn fetch_version(
    client: &Client,
    url: String,
    field: &str,
) -> std::result::Result<String, String> {
    let response = client.get(url).send().await.map_err(|err| {
        if err.is_timeout() {
            "请求超时".to_owned()
        } else {
            err.to_string()
        }
    })?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let json: serde_json::Value = response.json().await.map_err(|err| {
        if err.is_timeout() {
            "读取响应超时".to_owned()
        } else {
            format!("无法解析响应：{err}")
        }
    })?;
    json.get(field)
        .and_then(serde_json::Value::as_str)
        .and_then(normalize_version)
        .ok_or_else(|| format!("响应缺少有效的 {field} 版本号"))
}

/// Constructs a hidden, non-interactive local CLI command.
pub fn update_command(program: &Path, args: &[impl AsRef<std::ffi::OsStr>]) -> Command {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
}

/// Executes a CLI self-update and returns the output summary.
pub async fn run_update(name: &str, mut command: Command) -> Result<Option<String>> {
    run_update_with_timeout(name, &mut command, UPDATE_TIMEOUT).await
}

async fn run_update_with_timeout(
    name: &str,
    command: &mut Command,
    timeout: Duration,
) -> Result<Option<String>> {
    let output = tokio::time::timeout(timeout, run_command_output(command))
        .await
        .map_err(|_| update_error(format!("{name} 更新超时。")))?
        .map_err(|error| update_error(format!("无法启动 {name} 更新命令：{error}")))?;
    update_output(name, output)
}

#[cfg(unix)]
async fn run_command_output(command: &mut Command) -> std::io::Result<Output> {
    let mut busy_retries = 0u8;
    loop {
        match command.output().await {
            // On Linux, spawning a freshly written executable can transiently
            // fail with ETXTBSY if another thread concurrently forks.
            Err(error)
                if error.kind() == std::io::ErrorKind::ExecutableFileBusy && busy_retries < 10 =>
            {
                busy_retries += 1;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            result => return result,
        }
    }
}

#[cfg(not(unix))]
async fn run_command_output(command: &mut Command) -> std::io::Result<Output> {
    command.output().await
}

/// Summarizes a local or SSH update, preserving the tail of stdout and stderr.
pub fn update_output(name: &str, output: Output) -> Result<Option<String>> {
    fn tail(bytes: &[u8]) -> String {
        let text = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(2048)..]);
        text.trim().to_owned()
    }
    let summary = [tail(&output.stdout), tail(&output.stderr)]
        .into_iter()
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if output.status.success() {
        return Ok((!summary.is_empty()).then_some(summary));
    }
    let detail = if summary.is_empty() {
        format!("{}。", output.status)
    } else {
        summary
    };
    Err(update_error(format!("{name} 更新失败：{detail}")))
}

fn update_error(message: String) -> BraidError {
    BraidError::new(BraidError::PROVIDER_UNAVAILABLE, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::ProviderCapabilities;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
        task::JoinHandle,
    };

    fn installed(id: &str) -> Option<ProviderInfo> {
        Some(ProviderInfo {
            id: id.into(),
            display_name: id.into(),
            status: ProviderStatus::Ready,
            version: Some("v1.2.3".into()),
            executable: Some(id.into()),
            capabilities: ProviderCapabilities {
                load_session: false,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: None,
        })
    }

    async fn serve(
        routes: Vec<(String, &'static str, &'static str, Duration)>,
    ) -> (ProviderUpdateEndpoints, JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let endpoints = ProviderUpdateEndpoints {
            agy_manifest_base: base.clone(),
            npm_registry_base: base.clone(),
            github_api_base: base,
        };
        let server = tokio::spawn(async move {
            for (path, status, body, delay) in routes {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                assert_eq!(line.trim_end(), format!("GET {path} HTTP/1.1"));
                loop {
                    line.clear();
                    if stream.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                }
                tokio::time::sleep(delay).await;
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.get_mut().write_all(response.as_bytes()).await;
            }
        });
        (endpoints, server)
    }

    fn offline_client(timeout: Duration) -> Client {
        assert!(HTTP.is_ok());
        Client::builder()
            .no_proxy()
            .timeout(timeout)
            .build()
            .unwrap()
    }

    #[test]
    fn compares_semver_precedence_and_normalizes_release_tags() {
        assert_eq!(
            normalize_version(" rust-v1.2.3-rc.1\n"),
            Some("1.2.3-rc.1".into())
        );
        assert_eq!(normalize_version(" V1.2.3 "), Some("1.2.3".into()));
        for (current, latest, expected) in [
            ("v1.2.3", "rust-v1.2.4", Some(true)),
            ("1.2.3-rc.2", "1.2.3", Some(true)),
            ("1.2.3-rc.2", "1.2.3-rc.10", Some(true)),
            ("1.2.3", "1.2.3-beta", Some(false)),
            ("1.2.3+old", "1.2.3+new", Some(false)),
            ("1.2.3", "1.2", None),
            ("broken", "1.2.3", None),
        ] {
            assert_eq!(is_newer_version(current, latest), expected);
        }
    }

    #[tokio::test]
    async fn reads_all_official_routes_and_falls_back_from_npm_to_github() {
        let cases = [
            (
                "agy",
                format!("/manifests/{}.json", agy_platform(false).unwrap()),
                r#"{"version":"1.2.4"}"#,
                "1.2.4",
            ),
            (
                "ssh:vm:agy",
                "/manifests/linux_amd64.json".into(),
                r#"{"version":"1.2.4"}"#,
                "1.2.4",
            ),
            (
                "codex",
                "/@openai/codex/latest".into(),
                r#"{"version":"1.3.0"}"#,
                "1.3.0",
            ),
            (
                "ssh:vm:codex",
                "/repos/openai/codex/releases/latest".into(),
                r#"{"tag_name":"rust-v1.3.1"}"#,
                "1.3.1",
            ),
            (
                "claude",
                "/@anthropic-ai/claude-code/latest".into(),
                r#"{"version":"2.1.342"}"#,
                "2.1.342",
            ),
            (
                "ssh:vm:claude",
                "/@anthropic-ai/claude-code/latest".into(),
                r#"{"version":"2.1.343"}"#,
                "2.1.343",
            ),
            (
                "opencode",
                "/@opencode/cli/latest".into(),
                r#"{"version":"1.2.3"}"#,
                "1.2.3",
            ),
            (
                "ssh:vm:opencode",
                "/@opencode/cli/latest".into(),
                r#"{"version":"1.2.4"}"#,
                "1.2.4",
            ),
            (
                "pi",
                "/@earendil-works/pi-coding-agent/latest".into(),
                r#"{"version":"1.2.5"}"#,
                "1.2.5",
            ),
            (
                "ssh:vm:pi",
                "/@earendil-works/pi-coding-agent/latest".into(),
                r#"{"version":"1.2.6"}"#,
                "1.2.6",
            ),
        ];
        let mut routes = Vec::new();
        for (id, path, body, _) in &cases {
            if *id == "ssh:vm:codex" {
                routes.push((
                    "/@openai/codex/latest".into(),
                    "500 Internal Server Error",
                    "{}",
                    Duration::ZERO,
                ));
            }
            routes.push((path.clone(), "200 OK", *body, Duration::ZERO));
        }
        let (endpoints, server) = serve(routes).await;
        let client = offline_client(Duration::from_secs(2));
        for (id, _, _, latest) in cases {
            let info = check_with_client(id, installed(id), Ok(&client), &endpoints).await;
            assert_eq!(info.latest_version.as_deref(), Some(latest), "{info:?}");
            assert!(info.can_auto_update);
            assert_eq!(
                info.status,
                if latest == "1.2.3" {
                    ProviderUpdateStatus::UpToDate
                } else {
                    ProviderUpdateStatus::UpdateAvailable
                }
            );
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn skips_unavailable_providers_and_returns_inline_http_errors() {
        let (endpoints, server) = serve(vec![
            (
                "/@opencode/cli/latest".into(),
                "500 Internal Server Error",
                "{}",
                Duration::ZERO,
            ),
            (
                "/@earendil-works/pi-coding-agent/latest".into(),
                "200 OK",
                "{",
                Duration::ZERO,
            ),
            (
                "/@opencode/cli/latest".into(),
                "200 OK",
                "{}",
                Duration::from_millis(250),
            ),
        ])
        .await;
        let mut missing = installed("agy").unwrap();
        missing.status = ProviderStatus::NotInstalled;
        let client = offline_client(Duration::from_secs(2));
        for (id, provider) in [
            ("agy", None),
            ("agy", Some(missing)),
            ("mock", installed("mock")),
            ("ssh:vm:acp:opencode", installed("ssh:vm:acp:opencode")),
            ("ssh:vm:acp:hermes", installed("ssh:vm:acp:hermes")),
        ] {
            let info = check_with_client(id, provider, Ok(&client), &endpoints).await;
            assert_eq!(info.status, ProviderUpdateStatus::Unsupported);
            assert!(!info.can_auto_update);
        }
        for (id, message) in [
            ("opencode", "500"),
            ("pi", "无法解析响应"),
            ("opencode", "超时"),
        ] {
            let short_client = offline_client(Duration::from_millis(80));
            let client = if message == "超时" {
                &short_client
            } else {
                &client
            };
            let info = check_with_client(id, installed(id), Ok(client), &endpoints).await;
            assert_eq!(info.status, ProviderUpdateStatus::Error, "{info:?}");
            assert!(info.error.unwrap().contains(message));
            assert!(!info.can_auto_update);
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn stops_waiting_for_a_slow_local_cli() {
        #[cfg(windows)]
        let (program, args) = ("ping.exe", ["-n", "10", "127.0.0.1"]);
        #[cfg(not(windows))]
        let (program, args) = ("sleep", ["10"]);
        assert_eq!(UPDATE_TIMEOUT, Duration::from_secs(180));
        let mut command = update_command(Path::new(program), &args);
        let error = run_update_with_timeout("fake", &mut command, Duration::from_millis(50))
            .await
            .unwrap_err();
        assert!(error.message.contains("更新超时"), "{error:?}");
    }
}
