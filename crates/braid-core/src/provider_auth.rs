//! Built-in agent `/login` & `/logout` orchestration and command builders (contract v1.61).
//!
//! Strictly credential-file free: builds safe argv invocations for official CLI
//! auth subcommands, formats concise non-secret summaries, and validates optional
//! sub-provider target slugs (e.g. `pi auth login <provider>`).

use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use braid_protocol::{ProviderAuthInfo, ProviderAuthLoginMethod, ProviderAuthMode, SshHostConfig};
use tokio::process::Command;

use crate::error::{BraidError, Result};
use crate::ssh::{Ssh, posix_quote};

/// Maximum time allowed for an explicit local or remote CLI logout command.
pub const LOGOUT_TIMEOUT: Duration = Duration::from_secs(25);

/// Suggested sub-provider targets for `pi auth login <provider>` / `logout`.
pub const PI_TARGET_SUGGESTIONS: &[&str] = &[
    "anthropic",
    "openai",
    "google",
    "deepseek",
    "openrouter",
    "github-copilot",
];

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Built-in agent family that supports CLI auth commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuiltinAuthKind {
    Agy,
    Codex,
    Claude,
    OpenCode,
    Pi,
    Kimi,
    MiniMax,
    Mock,
}

/// Resolved provider target parsed from a Braid `ProviderId`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAuthProvider {
    pub kind: BuiltinAuthKind,
    pub ssh_host_id: Option<String>,
}

/// Parses a Braid `ProviderId` into a built-in auth family and optional SSH host ID.
///
/// Custom ACP providers (`acp:<slug>` and `ssh:<host>:acp:<slug>`) return `None`.
pub fn parse_auth_provider(provider_id: &str) -> Option<ParsedAuthProvider> {
    let parse_kind = |raw: &str| match raw {
        "agy" => Some(BuiltinAuthKind::Agy),
        "codex" => Some(BuiltinAuthKind::Codex),
        "claude" => Some(BuiltinAuthKind::Claude),
        "opencode" => Some(BuiltinAuthKind::OpenCode),
        "pi" => Some(BuiltinAuthKind::Pi),
        "kimi" => Some(BuiltinAuthKind::Kimi),
        "minimax" => Some(BuiltinAuthKind::MiniMax),
        "mock" => Some(BuiltinAuthKind::Mock),
        _ => None,
    };

    if let Some(rest) = provider_id.strip_prefix("ssh:") {
        let (host_id, kind_raw) = rest.split_once(':')?;
        if host_id.is_empty() || kind_raw.starts_with("acp:") {
            return None;
        }
        let kind = parse_kind(kind_raw)?;
        if matches!(
            kind,
            BuiltinAuthKind::Kimi | BuiltinAuthKind::MiniMax | BuiltinAuthKind::Mock
        ) {
            return None;
        }
        return Some(ParsedAuthProvider {
            kind,
            ssh_host_id: Some(host_id.to_owned()),
        });
    }

    parse_kind(provider_id).map(|kind| ParsedAuthProvider {
        kind,
        ssh_host_id: None,
    })
}

/// Validates a sub-provider slug passed to CLIs like `pi auth login/logout <provider>`.
pub fn validate_auth_target(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "请选择或输入要操作的模型供应方名称（例如 anthropic、openai、deepseek）。",
        ));
    }
    if trimmed.len() > 64
        || !trimmed
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            format!("无效的供应方标识「{trimmed}」：仅允许字母、数字、点、下划线和短横线。"),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Resolved executable and arguments for running an interactive login CLI command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthCliLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub display_command: String,
    pub env_remove: Vec<String>,
    pub is_remote: bool,
}

fn remote_binary_for(kind: BuiltinAuthKind, ssh_host: Option<&SshHostConfig>) -> String {
    match kind {
        BuiltinAuthKind::Agy => ssh_host
            .and_then(|h| h.agy_command.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("agy")
            .to_owned(),
        BuiltinAuthKind::Codex => ssh_host
            .and_then(|h| h.codex_command.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("codex")
            .to_owned(),
        BuiltinAuthKind::Claude => ssh_host
            .and_then(|h| h.claude_command.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("claude")
            .to_owned(),
        BuiltinAuthKind::OpenCode => ssh_host
            .and_then(|h| h.opencode_command.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("opencode")
            .to_owned(),
        BuiltinAuthKind::Pi => ssh_host
            .and_then(|h| h.pi_command.as_deref())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("pi")
            .to_owned(),
        BuiltinAuthKind::Kimi => "kimi".to_owned(),
        BuiltinAuthKind::MiniMax => "mcode".to_owned(),
        BuiltinAuthKind::Mock => "mock".to_owned(),
    }
}

fn default_local_binary_for(kind: BuiltinAuthKind) -> &'static str {
    match kind {
        BuiltinAuthKind::Agy => "agy",
        BuiltinAuthKind::Codex => "codex",
        BuiltinAuthKind::Claude => "claude",
        BuiltinAuthKind::OpenCode => "opencode",
        BuiltinAuthKind::Pi => "pi",
        BuiltinAuthKind::Kimi => "kimi",
        BuiltinAuthKind::MiniMax => "mcode",
        BuiltinAuthKind::Mock => "mock",
    }
}

fn login_subcommand_args(
    kind: BuiltinAuthKind,
    is_remote: bool,
    method: ProviderAuthLoginMethod,
    target: Option<&str>,
) -> Vec<String> {
    match kind {
        BuiltinAuthKind::Codex => {
            if is_remote || method == ProviderAuthLoginMethod::DeviceCode {
                vec!["login".into(), "--device-auth".into()]
            } else {
                vec!["login".into()]
            }
        }
        BuiltinAuthKind::Claude => vec!["auth".into(), "login".into()],
        BuiltinAuthKind::Agy => {
            if is_remote {
                vec!["login".into(), "--no-browser".into()]
            } else {
                vec!["login".into()]
            }
        }
        BuiltinAuthKind::OpenCode => vec!["auth".into(), "login".into()],
        BuiltinAuthKind::Pi => {
            let mut args = vec!["auth".into(), "login".into()];
            if let Some(provider_slug) = target.filter(|s| !s.trim().is_empty()) {
                args.push(provider_slug.trim().to_owned());
            }
            if is_remote {
                args.push("--no-browser".into());
            }
            args
        }
        BuiltinAuthKind::Kimi => Vec::new(),
        BuiltinAuthKind::MiniMax => vec!["login".into()],
        BuiltinAuthKind::Mock => Vec::new(),
    }
}

fn logout_display_args(kind: BuiltinAuthKind) -> Option<Vec<&'static str>> {
    match kind {
        BuiltinAuthKind::Codex => Some(vec!["logout"]),
        BuiltinAuthKind::Claude => Some(vec!["auth", "logout"]),
        BuiltinAuthKind::Agy => Some(vec!["logout"]),
        BuiltinAuthKind::OpenCode => Some(vec!["auth", "logout"]),
        BuiltinAuthKind::Pi => Some(vec!["auth", "logout", "<provider>"]),
        BuiltinAuthKind::Kimi | BuiltinAuthKind::MiniMax => None,
        BuiltinAuthKind::Mock => Some(vec!["logout"]),
    }
}

fn format_ssh_display(ssh_host: Option<&SshHostConfig>, remote_cmd: &str) -> String {
    let target = ssh_host
        .map(|h| match h.user.as_deref().filter(|u| !u.is_empty()) {
            Some(user) => format!("{user}@{}", h.host),
            None => h.host.clone(),
        })
        .unwrap_or_else(|| "<host>".to_owned());
    let port = ssh_host
        .and_then(|h| h.port)
        .map(|p| format!(" -p {p}"))
        .unwrap_or_default();
    format!("ssh -t{port} {target} {remote_cmd}")
}

fn needs_shell_quoting(token: &str) -> bool {
    token.is_empty()
        || !token.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'_' | b'-' | b':' | b'@' | b'=')
        })
}

fn format_display_command(program: &str, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(if needs_shell_quoting(program) {
        posix_quote(program)
    } else {
        program.to_owned()
    });
    for arg in args {
        if needs_shell_quoting(arg) {
            parts.push(posix_quote(arg));
        } else {
            parts.push(arg.clone());
        }
    }
    parts.join(" ")
}

/// Builds a POSIX-safe `export KEY='VALUE';` setup snippet for remote SSH auth commands.
/// Skips keys that are not valid POSIX identifiers (`[A-Za-z_][A-Za-z0-9_]*`).
pub fn build_remote_env_setup(env: &[(String, String)]) -> String {
    let mut parts = Vec::new();
    for (key, value) in env {
        let trimmed = key.trim();
        let valid = !trimmed.is_empty()
            && trimmed
                .bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
            && trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if valid {
            parts.push(format!("export {trimmed}={}", posix_quote(value)));
        }
    }
    parts.join("; ")
}

/// Builds non-secret authentication capability metadata for one provider.
pub fn build_provider_auth_info(
    provider_id: &str,
    ssh_host: Option<&SshHostConfig>,
    auth_source: Option<String>,
) -> ProviderAuthInfo {
    let Some(parsed) = parse_auth_provider(provider_id) else {
        return ProviderAuthInfo {
            provider_id: provider_id.to_owned(),
            supports_login: false,
            supports_logout: false,
            login_mode: ProviderAuthMode::Unsupported,
            is_remote: provider_id.starts_with("ssh:"),
            login_command: String::new(),
            logout_command: None,
            auth_source,
            requires_target: false,
            target_suggestions: Vec::new(),
        };
    };

    let is_remote = parsed.ssh_host_id.is_some();
    let binary = if is_remote {
        remote_binary_for(parsed.kind, ssh_host)
    } else {
        default_local_binary_for(parsed.kind).to_owned()
    };

    let login_args = login_subcommand_args(
        parsed.kind,
        is_remote,
        ProviderAuthLoginMethod::Default,
        if parsed.kind == BuiltinAuthKind::Pi {
            Some("<provider>")
        } else {
            None
        },
    );
    let inner_login = format_display_command(&binary, &login_args);
    let login_command = if is_remote {
        format_ssh_display(ssh_host, &inner_login)
    } else {
        inner_login
    };

    let logout_command = logout_display_args(parsed.kind).map(|args| {
        let owned: Vec<String> = args.into_iter().map(str::to_owned).collect();
        let inner = format_display_command(&binary, &owned);
        if is_remote {
            format_ssh_display(ssh_host, &inner)
        } else {
            inner
        }
    });

    let login_mode = match parsed.kind {
        BuiltinAuthKind::Codex => ProviderAuthMode::Native,
        BuiltinAuthKind::Mock => ProviderAuthMode::Native,
        _ => ProviderAuthMode::Terminal,
    };

    let requires_target = parsed.kind == BuiltinAuthKind::Pi;
    let target_suggestions = if requires_target {
        PI_TARGET_SUGGESTIONS
            .iter()
            .map(|s| (*s).to_owned())
            .collect()
    } else {
        Vec::new()
    };

    ProviderAuthInfo {
        provider_id: provider_id.to_owned(),
        supports_login: true,
        supports_logout: logout_command.is_some(),
        login_mode,
        is_remote,
        login_command,
        logout_command,
        auth_source,
        requires_target,
        target_suggestions,
    }
}

/// Builds the exact executable + argv for launching an interactive CLI login command
/// inside an embedded PTY or external system terminal.
pub fn build_provider_auth_launch(
    provider_id: &str,
    method: ProviderAuthLoginMethod,
    target: Option<&str>,
    local_executable: Option<&Path>,
    ssh: Option<&Ssh>,
    remote_env_setup: &str,
) -> Result<AuthCliLaunch> {
    let parsed = parse_auth_provider(provider_id).ok_or_else(|| {
        BraidError::new(
            BraidError::NOT_IMPLEMENTED,
            format!("Provider '{provider_id}' 不支持内置登录流程。"),
        )
    })?;

    let validated_target = if parsed.kind == BuiltinAuthKind::Pi {
        Some(validate_auth_target(target.unwrap_or_default())?)
    } else {
        None
    };

    let is_remote = parsed.ssh_host_id.is_some();
    let sub_args =
        login_subcommand_args(parsed.kind, is_remote, method, validated_target.as_deref());

    if is_remote {
        let ssh = ssh.ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "未找到对应的 SSH 主机配置，请先在设置中检查 SSH 主机状态。",
            )
        })?;
        let remote_program = remote_binary_for(parsed.kind, Some(ssh.host()));
        let arg_refs: Vec<&str> = sub_args.iter().map(String::as_str).collect();
        let ssh_args = ssh.interactive_agent_argv(&remote_program, &arg_refs, remote_env_setup);
        let inner_display = format_display_command(&remote_program, &sub_args);
        let display_command = format_ssh_display(Some(ssh.host()), &inner_display);
        return Ok(AuthCliLaunch {
            program: ssh.executable().to_path_buf(),
            args: ssh_args,
            display_command,
            env_remove: Vec::new(),
            is_remote: true,
        });
    }

    let program = local_executable
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(default_local_binary_for(parsed.kind)));
    let display_bin = default_local_binary_for(parsed.kind);
    let display_command = format_display_command(display_bin, &sub_args);
    let env_remove = if parsed.kind == BuiltinAuthKind::Claude {
        vec!["CLAUDECODE".into()]
    } else {
        Vec::new()
    };

    Ok(AuthCliLaunch {
        program,
        args: sub_args,
        display_command,
        env_remove,
        is_remote: false,
    })
}

/// Builds a bounded non-interactive command for executing an official CLI logout.
pub fn logout_command<S: AsRef<std::ffi::OsStr>>(program: &Path, args: &[S]) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Runs a local logout command with bounded timeout and returns a concise non-secret summary.
pub async fn run_logout_command(name: &str, mut command: Command) -> Result<Option<String>> {
    let output = tokio::time::timeout(LOGOUT_TIMEOUT, command.output())
        .await
        .map_err(|_| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("{name} 退出登录超时，请稍后重试。"),
            )
        })?
        .map_err(|err| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("无法启动 {name} 退出登录命令：{err}"),
            )
        })?;
    logout_output(name, output)
}

/// Summarizes a local or SSH logout command output without leaking long logs.
pub fn logout_output(name: &str, output: Output) -> Result<Option<String>> {
    fn tail(bytes: &[u8]) -> String {
        let text = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(1024)..]);
        text.trim().to_owned()
    }
    let summary = [tail(&output.stdout), tail(&output.stderr)]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if output.status.success() {
        return Ok((!summary.is_empty()).then_some(summary));
    }
    let detail = if summary.is_empty() {
        format!(
            "{name} 退出登录失败（退出码 {}）。",
            output
                .status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".into())
        )
    } else {
        format!("{name} 退出登录失败：{summary}")
    };
    Err(BraidError::new(BraidError::INTERNAL, detail))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ssh_host() -> SshHostConfig {
        SshHostConfig {
            id: "devbox".into(),
            name: "Devbox".into(),
            host: "dev.example.com".into(),
            port: Some(2222),
            user: Some("alice".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: None,
            agy_command: Some("/opt/agy/bin/agy".into()),
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
            claude_command: None,
        }
    }

    #[test]
    fn builds_accurate_auth_info_for_local_remote_and_custom_acp() {
        let codex = build_provider_auth_info("codex", None, Some("ChatGPT · Plus".into()));
        assert!(codex.supports_login);
        assert!(codex.supports_logout);
        assert_eq!(codex.login_mode, ProviderAuthMode::Native);
        assert_eq!(codex.login_command, "codex login");
        assert_eq!(codex.logout_command.as_deref(), Some("codex logout"));
        assert_eq!(codex.auth_source.as_deref(), Some("ChatGPT · Plus"));

        let host = sample_ssh_host();
        let remote_agy = build_provider_auth_info("ssh:devbox:agy", Some(&host), None);
        assert!(remote_agy.supports_login);
        assert!(remote_agy.supports_logout);
        assert!(remote_agy.is_remote);
        assert_eq!(
            remote_agy.login_command,
            "ssh -t -p 2222 alice@dev.example.com /opt/agy/bin/agy login --no-browser"
        );
        assert_eq!(
            remote_agy.logout_command.as_deref(),
            Some("ssh -t -p 2222 alice@dev.example.com /opt/agy/bin/agy logout")
        );

        let pi = build_provider_auth_info("pi", None, None);
        assert!(pi.requires_target);
        assert!(pi.target_suggestions.iter().any(|s| s == "anthropic"));

        let custom = build_provider_auth_info("acp:custom", None, None);
        assert!(!custom.supports_login);
        assert!(!custom.supports_logout);
        assert_eq!(custom.login_mode, ProviderAuthMode::Unsupported);
    }

    #[test]
    fn validates_pi_target_and_rejects_shell_injection() {
        assert_eq!(validate_auth_target(" anthropic ").unwrap(), "anthropic");
        assert_eq!(
            validate_auth_target("github-copilot").unwrap(),
            "github-copilot"
        );
        assert!(validate_auth_target("").is_err());
        assert!(validate_auth_target("-evil").is_err());
        assert!(validate_auth_target("openai;rm -rf /").is_err());
    }

    #[test]
    fn builds_local_claude_and_remote_codex_launches_safely() {
        let claude = build_provider_auth_launch(
            "claude",
            ProviderAuthLoginMethod::Default,
            None,
            Some(Path::new("/usr/local/bin/claude")),
            None,
            "",
        )
        .unwrap();
        assert_eq!(claude.program, PathBuf::from("/usr/local/bin/claude"));
        assert_eq!(claude.args, vec!["auth", "login"]);
        assert_eq!(claude.env_remove, vec!["CLAUDECODE"]);

        let host = sample_ssh_host();
        let ssh = Ssh::new(host).unwrap();
        let remote_codex = build_provider_auth_launch(
            "ssh:devbox:codex",
            ProviderAuthLoginMethod::Terminal,
            None,
            None,
            Some(&ssh),
            "",
        )
        .unwrap();
        assert!(remote_codex.is_remote);
        assert_eq!(remote_codex.args[0], "-tt");
        assert!(
            remote_codex
                .display_command
                .contains("codex login --device-auth")
        );
    }
}
