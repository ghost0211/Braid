//! SSH transport and remote provider identity shared by the adapters.

pub use braid_git::ssh::{
    Ssh, SshError, connection_hint, failure_message, posix_quote, valid_absolute_path,
};
use std::path::Path;

use crate::error::{BraidError, Result};

/// Returns the SSH host ID encoded in a remote provider ID.
pub fn provider_host(id: &str) -> Option<&str> {
    let (host, kind) = id.strip_prefix("ssh:")?.split_once(':')?;
    (!host.is_empty() && matches!(kind, "agy" | "codex" | "pi")).then_some(host)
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
    fn provider_host_recognizes_agy_codex_and_pi() {
        assert_eq!(provider_host("ssh:ubuntu-dev:agy"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:codex"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:pi"), Some("ubuntu-dev"));
        assert_eq!(provider_host("ssh:ubuntu-dev:unknown"), None);
        assert_eq!(provider_host("ssh::pi"), None);
        assert_eq!(provider_host("pi"), None);
    }

    #[test]
    fn ensure_provider_target_enforces_host_matching_for_remote_pi() {
        assert!(ensure_provider_target("ssh:ubuntu-dev:pi", Some("ubuntu-dev")).is_ok());
        assert!(ensure_provider_target("ssh:ubuntu-dev:pi", None).is_err());
        assert!(ensure_provider_target("ssh:ubuntu-dev:pi", Some("other-host")).is_err());
        assert!(ensure_provider_target("pi", Some("ubuntu-dev")).is_err());
        assert!(ensure_provider_target("pi", None).is_ok());
    }
}
