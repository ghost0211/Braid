//! Domain types and IPC DTOs for multi-agent comparison verification (contract v1.41).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ComparisonId, ProviderId, TaskId, TaskStatus, WorkspaceId};

/// Execution and outcome status of `braid.json` `scripts.check` for one comparison candidate.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CompareCandidateCheckStatus {
    /// Verification has not been run yet for this candidate.
    #[default]
    NotRun,
    /// Verification script is currently running for this candidate.
    Running,
    /// Verification script exited with code 0.
    Passed,
    /// Verification script failed (non-zero exit code, timeout, or spawn failure).
    Failed,
    /// Candidate was skipped (e.g., currently running, archived, or missing).
    Skipped,
    /// Workspace or candidate cannot run local `braid.json` `scripts.check` (e.g., scratch, SSH, or unconfigured).
    Unsupported,
}

/// Aggregated execution metrics and latest verification result for one comparison candidate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompareCandidateMetrics {
    /// Candidate task identifier.
    pub task_id: TaskId,
    /// Provider adapter identifier that produced this candidate.
    pub provider: ProviderId,
    /// Optional model identifier selected for this candidate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    /// Display slot label recorded when creating the comparison.
    pub label: String,
    /// Zero-based slot position within the comparison.
    pub position: u32,
    /// Current runtime status of the candidate task.
    pub task_status: TaskStatus,
    /// Cumulative elapsed duration of completed turns in milliseconds, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub duration_ms: Option<u64>,
    /// Number of modified/added/deleted files in the candidate diff.
    #[serde(default)]
    pub files_changed: u32,
    /// Total added lines in the candidate diff.
    #[serde(default)]
    pub additions: u32,
    /// Total deleted lines in the candidate diff.
    #[serde(default)]
    pub deletions: u32,
    /// Total tokens consumed across recorded turns of the candidate task.
    #[serde(default)]
    pub total_tokens: u64,
    /// Latest verification check status.
    #[serde(default)]
    pub check_status: CompareCandidateCheckStatus,
    /// Process exit code from the last verification run, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_exit_code: Option<i32>,
    /// Duration of the last verification script execution in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_duration_ms: Option<u64>,
    /// Validated `braid.json` `scripts.check` command string executed for this candidate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_command: Option<String>,
    /// Concise human-readable summary parsed from verification output or error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_summary: Option<String>,
    /// Bounded, redacted tail of stdout/stderr from the last verification run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_log_tail: Option<String>,
    /// Number of passing tests extracted from test runner output, when detected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tests_passed: Option<u32>,
    /// Total number of executed tests extracted from test runner output, when detected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub tests_total: Option<u32>,
    /// Number of lint/compiler warnings extracted from output, when detected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub lint_warnings: Option<u32>,
    /// Explanation when `check_status` is `skipped` or `unsupported`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub skip_reason: Option<String>,
}

/// Unified verification report for a multi-agent comparison returned by
/// `compare_verification_summary` and `compare_run_verification`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CompareVerificationReport {
    /// Identifier of the comparison being summarized or verified.
    pub comparison_id: ComparisonId,
    /// Identifier of the workspace associated with the comparison.
    pub workspace_id: WorkspaceId,
    /// Validated `braid.json` `scripts.check` command when configured on a local workspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub check_command: Option<String>,
    /// Epoch timestamp in milliseconds when this report snapshot was generated.
    #[serde(default)]
    pub generated_at: i64,
    /// Ordered candidate metrics and verification results (`position ASC`).
    #[serde(default)]
    pub candidates: Vec<CompareCandidateMetrics>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compare_check_status_camel_case_variants() {
        assert_eq!(
            serde_json::to_value(CompareCandidateCheckStatus::NotRun).unwrap(),
            "notRun"
        );
        assert_eq!(
            serde_json::to_value(CompareCandidateCheckStatus::Running).unwrap(),
            "running"
        );
        assert_eq!(
            serde_json::to_value(CompareCandidateCheckStatus::Passed).unwrap(),
            "passed"
        );
        assert_eq!(
            serde_json::to_value(CompareCandidateCheckStatus::Failed).unwrap(),
            "failed"
        );
        assert_eq!(
            serde_json::to_value(CompareCandidateCheckStatus::Skipped).unwrap(),
            "skipped"
        );
        assert_eq!(
            serde_json::to_value(CompareCandidateCheckStatus::Unsupported).unwrap(),
            "unsupported"
        );
    }

    #[test]
    fn compare_verification_report_defaults_and_roundtrip() {
        let minimal: CompareVerificationReport = serde_json::from_str(
            r#"{
                "comparisonId": "cmp-1",
                "workspaceId": "ws-1",
                "candidates": [{
                    "taskId": "task-1",
                    "provider": "codex",
                    "label": "Codex",
                    "position": 0,
                    "taskStatus": "idle"
                }]
            }"#,
        )
        .expect("minimal report parses");
        assert_eq!(minimal.comparison_id, "cmp-1");
        assert_eq!(minimal.workspace_id, "ws-1");
        assert_eq!(minimal.check_command, None);
        assert_eq!(minimal.generated_at, 0);
        assert_eq!(minimal.candidates.len(), 1);
        assert_eq!(
            minimal.candidates[0].check_status,
            CompareCandidateCheckStatus::NotRun
        );
        assert_eq!(minimal.candidates[0].files_changed, 0);
        assert_eq!(minimal.candidates[0].total_tokens, 0);

        let full = CompareVerificationReport {
            comparison_id: "cmp-otp".into(),
            workspace_id: "ws-braid".into(),
            check_command: Some("pnpm check".into()),
            generated_at: 1_766_100_000_000,
            candidates: vec![
                CompareCandidateMetrics {
                    task_id: "task-agy".into(),
                    provider: "agy".into(),
                    model: Some("gemini-4-neon".into()),
                    label: "Antigravity (agy)".into(),
                    position: 0,
                    task_status: TaskStatus::Idle,
                    duration_ms: Some(7850),
                    files_changed: 3,
                    additions: 64,
                    deletions: 12,
                    total_tokens: 24798,
                    check_status: CompareCandidateCheckStatus::Failed,
                    check_exit_code: Some(1),
                    check_duration_ms: Some(1420),
                    check_command: Some("pnpm check".into()),
                    check_summary: Some("3/4 tests passed · 1 warning".into()),
                    check_log_tail: Some("FAIL tests/otp.spec.ts".into()),
                    tests_passed: Some(3),
                    tests_total: Some(4),
                    lint_warnings: Some(1),
                    skip_reason: None,
                },
                CompareCandidateMetrics {
                    task_id: "task-codex".into(),
                    provider: "codex".into(),
                    model: Some("gpt-5.3-codex".into()),
                    label: "Codex".into(),
                    position: 1,
                    task_status: TaskStatus::Idle,
                    duration_ms: Some(6120),
                    files_changed: 2,
                    additions: 31,
                    deletions: 5,
                    total_tokens: 18400,
                    check_status: CompareCandidateCheckStatus::Passed,
                    check_exit_code: Some(0),
                    check_duration_ms: Some(980),
                    check_command: Some("pnpm check".into()),
                    check_summary: Some("5/5 tests passed".into()),
                    check_log_tail: Some("PASS tests/otp.spec.ts".into()),
                    tests_passed: Some(5),
                    tests_total: Some(5),
                    lint_warnings: Some(0),
                    skip_reason: None,
                },
            ],
        };

        let value = serde_json::to_value(&full).expect("serialize full report");
        assert_eq!(value["comparisonId"], "cmp-otp");
        assert_eq!(value["workspaceId"], "ws-braid");
        assert_eq!(value["checkCommand"], "pnpm check");
        assert_eq!(value["generatedAt"], 1_766_100_000_000_i64);
        assert_eq!(value["candidates"][0]["checkStatus"], "failed");
        assert_eq!(value["candidates"][0]["checkExitCode"], 1);
        assert_eq!(value["candidates"][0]["testsPassed"], 3);
        assert_eq!(value["candidates"][0]["testsTotal"], 4);
        assert_eq!(value["candidates"][0]["lintWarnings"], 1);
        assert!(value["candidates"][0].get("skipReason").is_none());
        assert_eq!(value["candidates"][1]["checkStatus"], "passed");

        let back: CompareVerificationReport =
            serde_json::from_value(value).expect("deserialize full report");
        assert_eq!(back, full);
    }
}
