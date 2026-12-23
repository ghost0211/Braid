//! SSH transport and remote provider identity shared by the adapters.

pub use braid_git::ssh::{
    SSH_HEALTH_TIMEOUT, Ssh, SshError, connection_hint, failure_message,
    is_transient_network_error, posix_quote, valid_absolute_path,
};
use std::path::Path;

use crate::error::{BraidError, Result};

/// Recoverable notice persisted when a remote SSH agent session drops due to network/sleep.
pub const SSH_DISCONNECT_NOTICE: &str = "SSH 连接已断开，下次发送消息将自动重连并恢复会话";

/// Returns `true` when `provider_id` is remote over SSH and `message` describes a transient
/// network interruption or sleep/wake disconnect rather than a permanent configuration error.
pub fn is_ssh_disconnect_error(provider_id: &str, message: &str) -> bool {
    provider_host(provider_id).is_some() && is_transient_network_error(message)
}

/// Returns `true` when `slug` matches Braid's custom ACP identifier grammar
/// (`[a-z0-9][a-z0-9_-]{0,39}`).
pub fn is_valid_custom_acp_slug(slug: &str) -> bool {
    let alphanumeric = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    !slug.is_empty()
        && slug.len() <= 40
        && slug.bytes().next().is_some_and(alphanumeric)
        && slug
            .bytes()
            .all(|b| alphanumeric(b) || b == b'_' || b == b'-')
}

/// Returns the SSH host ID encoded in a remote provider ID (`ssh:<host>:<kind>`
/// where `<kind>` is `agy`, `codex`, `claude`, `opencode`, `pi`, or `acp:<slug>`).
pub fn provider_host(id: &str) -> Option<&str> {
    let (host, kind) = id.strip_prefix("ssh:")?.split_once(':')?;
    if host.is_empty() {
        return None;
    }
    if matches!(kind, "agy" | "codex" | "claude" | "opencode" | "pi") {
        return Some(host);
    }
    if let Some(slug) = kind.strip_prefix("acp:")
        && is_valid_custom_acp_slug(slug)
    {
        return Some(host);
    }
    None
}

/// Rejects a workspace/provider mismatch before launching an agent.
pub(crate) fn ensure_provider_target(id: &str, host: Option<&str>) -> Result<()> {
    if provider_host(id) == host && (!id.starts_with("ssh:") || host.is_some()) {
        Ok(())
    } else {
        Err(BraidError::new(
            BraidError::CONFLICT,
            "请选择与工作区位于同一主机的 Agent。",
        ))
    }
}

/// Formats SSH failures for the IPC boundary.
pub fn map_ssh_error(error: SshError) -> BraidError {
    let code = if matches!(error, SshError::Invalid(_)) {
        BraidError::INVALID_PATH
    } else {
        BraidError::PROVIDER_UNAVAILABLE
    };
    BraidError::new(code, error.to_string())
}

/// Normalizes POSIX path segments lexically, preserving case, backslash and literal percent.
pub fn normalize_posix_path(raw: &str) -> String {
    let absolute = raw.starts_with('/');
    let mut parts = Vec::new();
    for segment in raw.split('/') {
        match segment {
            "" | "." => {}
            ".." if parts.last().is_some_and(|part| *part != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            _ => parts.push(segment),
        }
    }
    if absolute {
        format!("/{}", parts.join("/"))
    } else if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}

/// Compares a POSIX path to the workspace root using case-sensitive slash boundaries.
pub fn posix_workspace_relative(path: &str, cwd: &Path) -> Option<String> {
    if path.is_empty() || path.contains('\0') {
        return None;
    }
    let cwd = normalize_posix_path(cwd.to_str()?);
    let full = if path.starts_with('/') {
        normalize_posix_path(path)
    } else {
        normalize_posix_path(&format!("{cwd}/{path}"))
    };
    if full == cwd {
        Some(".".into())
    } else {
        full.strip_prefix(&format!("{}/", cwd.trim_end_matches('/')))
            .map(str::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_host_recognizes_builtins_and_custom_acp() {
        assert_eq!(provider_host("ssh:ubuntu-dev:agy"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:codex"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:claude"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:opencode"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:pi"), Some("ubuntu-dev"));
        assert_eq!(
            provider_host("ssh:ubuntu-dev:acp:hermes"),
            Some("ubuntu-dev")
        );
        assert_eq!(
            provider_host("ssh:ubuntu-dev:acp:open_claw-2"),
            Some("ubuntu-dev")
        );
        assert_eq!(provider_host("ssh:ubuntu-dev:unknown"), None);
        assert_eq!(provider_host("ssh:ubuntu-dev:acp:"), None);
        assert_eq!(provider_host("ssh:ubuntu-dev:acp:-bad"), None);
        assert_eq!(provider_host("ssh:ubuntu-dev:acp:BadCase"), None);
        assert_eq!(provider_host("ssh:ubuntu-dev:acp:a:b"), None);
        assert_eq!(
            provider_host(&format!("ssh:ubuntu-dev:acp:{}", "a".repeat(41))),
            None
        );
        assert_eq!(provider_host("ssh::claude"), None);
        assert_eq!(provider_host("ssh::pi"), None);
        assert_eq!(provider_host("ssh::opencode"), None);
        assert_eq!(provider_host("ssh::acp:hermes"), None);
        assert_eq!(provider_host("claude"), None);
        assert_eq!(provider_host("pi"), None);
        assert_eq!(provider_host("opencode"), None);
        assert_eq!(provider_host("acp:hermes"), None);
    }

    #[test]
    fn ensure_provider_target_enforces_host_matching_for_remote_agents() {
        for remote in [
            "ssh:ubuntu-dev:claude",
            "ssh:ubuntu-dev:pi",
            "ssh:ubuntu-dev:opencode",
            "ssh:ubuntu-dev:acp:hermes",
        ] {
            assert!(ensure_provider_target(remote, Some("ubuntu-dev")).is_ok());
            assert!(ensure_provider_target(remote, None).is_err());
            assert!(ensure_provider_target(remote, Some("other-host")).is_err());
        }
        assert!(ensure_provider_target("ssh:ubuntu-dev:acp:BadSlug", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("ssh:ubuntu-dev:acp:", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("claude", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("pi", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("opencode", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("acp:hermes", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("claude", None).is_ok());
        assert!(ensure_provider_target("pi", None).is_ok());
        assert!(ensure_provider_target("opencode", None).is_ok());
        assert!(ensure_provider_target("acp:hermes", None).is_ok());
    }
}
