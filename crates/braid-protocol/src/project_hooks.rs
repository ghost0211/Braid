//! Local project automation and GitHub collaboration.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Allowed non-interactive project actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProjectScriptKind {
    Setup,
    Check,
}

/// Development command with optional preview destination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScriptDef {
    pub command: String,
    pub preview_url: Option<String>,
}

/// Read-only snapshot of the source project configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConfigInfo {
    pub sha256: String,
    pub setup_command: Option<String>,
    pub dev: Option<ProjectScriptDef>,
    pub check_command: Option<String>,
}

/// Bounded output from a confirmed script.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScriptRunResult {
    pub exit_code: i32,
    pub duration_ms: u32,
    pub output: String,
    pub truncated: bool,
}

/// Local file-copy summary without file contents.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCopyReport {
    pub copied: u32,
    pub skipped: Vec<String>,
    pub rejected: Vec<String>,
}

/// Reason for showing a limited GitHub panel.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GitHubAvailability {
    #[default]
    NotGitHub,
    Detached,
    MissingCli,
    SignedOut,
    Unavailable,
    NoPr,
    Ready,
}

/// Local snapshot shown before a remote write. Repository excludes credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchTarget {
    pub repository: String,
    pub branch: String,
    pub head: String,
}

/// A status context or Actions job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCheckRun {
    pub name: String,
    pub status: String,
    pub run_id: Option<String>,
}

/// Latest comment in an unresolved review thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitHubReviewComment {
    pub path: String,
    pub line: Option<u32>,
    pub author: String,
    pub body: String,
}

/// PR for the active local branch and cached origin commit summary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPrStatus {
    pub availability: GitHubAvailability,
    pub target: Option<GitBranchTarget>,
    pub commits: Vec<String>,
    pub number: Option<u32>,
    pub title: String,
    pub url: String,
    pub state: String,
    pub draft: bool,
    pub review_decision: Option<String>,
    pub checks: Vec<GitHubCheckRun>,
    pub comments: Vec<GitHubReviewComment>,
    pub reviews_available: bool,
}

/// Redacted tail of failed job logs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitHubCheckLogResult {
    pub output: String,
    pub truncated: bool,
}

/// Confirmed branch published to origin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GitPushResult {
    pub branch: String,
}

/// Fields reviewed in the create dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreatePrInput {
    pub target: GitBranchTarget,
    pub base: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
}

/// URL returned by GitHub CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreatePrResult {
    pub url: String,
}

#[test]
fn script_allowlist_is_closed() {
    for kind in [ProjectScriptKind::Setup, ProjectScriptKind::Check] {
        let json = serde_json::to_string(&kind).unwrap();
        assert_eq!(
            serde_json::from_str::<ProjectScriptKind>(&json).unwrap(),
            kind
        );
    }
    assert!(serde_json::from_str::<ProjectScriptKind>(r#""dev""#).is_err());
}
