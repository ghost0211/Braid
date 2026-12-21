//! Domain types and IPC DTOs for resuming Braid tasks in native agent CLIs (contract v1.39).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Native CLI resume metadata and shell-safe command payload for a Braid task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskCliResumeInfo {
    /// Whether this task can be resumed in its native agent CLI.
    pub supported: bool,
    /// Underlying provider session identifier when available (with internal Braid prefixes stripped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub provider_session_id: Option<String>,
    /// Pre-escaped single-line command ready to paste or execute in a local terminal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub command_line: Option<String>,
    /// Structured argv (`[program, arg1, ...]`) for direct process spawning without shell parsing.
    #[serde(default)]
    pub argv: Vec<String>,
    /// Working directory of the task (local path or remote POSIX path).
    pub cwd: String,
    /// True when the task targets an SSH remote host.
    #[serde(default)]
    pub is_remote: bool,
    /// True when new turns recorded in the native CLI can be synced back into Braid via `task_sync_external`.
    #[serde(default)]
    pub can_sync_back: bool,
    /// Clear explanation when `supported` is `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub unsupported_reason: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_resume_info_defaults_and_camel_case_roundtrip() {
        let minimal: TaskCliResumeInfo = serde_json::from_str(
            r#"{"supported":false,"cwd":"/tmp/demo","unsupportedReason":"尚未分配会话 ID"}"#,
        )
        .expect("minimal payload parses");
        assert!(!minimal.supported);
        assert_eq!(minimal.provider_session_id, None);
        assert_eq!(minimal.command_line, None);
        assert!(minimal.argv.is_empty());
        assert_eq!(minimal.cwd, "/tmp/demo");
        assert!(!minimal.is_remote);
        assert!(!minimal.can_sync_back);
        assert_eq!(
            minimal.unsupported_reason.as_deref(),
            Some("尚未分配会话 ID")
        );

        let full = TaskCliResumeInfo {
            supported: true,
            provider_session_id: Some("sess-123".into()),
            command_line: Some("codex resume sess-123".into()),
            argv: vec!["codex".into(), "resume".into(), "sess-123".into()],
            cwd: "/home/dev/我的 项目".into(),
            is_remote: false,
            can_sync_back: true,
            unsupported_reason: None,
        };
        let value = serde_json::to_value(&full).expect("serialize full info");
        assert_eq!(value["supported"], true);
        assert_eq!(value["providerSessionId"], "sess-123");
        assert_eq!(value["commandLine"], "codex resume sess-123");
        assert_eq!(value["cwd"], "/home/dev/我的 项目");
        assert_eq!(value["isRemote"], false);
        assert_eq!(value["canSyncBack"], true);
        assert!(value.get("unsupportedReason").is_none());

        let back: TaskCliResumeInfo = serde_json::from_value(value).expect("deserialize full info");
        assert_eq!(back, full);
    }
}
