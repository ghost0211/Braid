//! Domain types and IPC DTOs for cross-agent detached independent code review (contract v1.37).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Effort, ProviderId, TaskId};

/// Scope of code changes targeted by an independent code review session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum IndependentReviewScope {
    /// Review current uncommitted working-tree changes (or task-level file edits).
    #[default]
    Uncommitted,
    /// Review changes compared against a specified base branch.
    BaseBranch,
}

/// Input payload for launching a detached independent code review against a source task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct StartIndependentReviewInput {
    /// Task whose working directory and code changes will be reviewed.
    pub source_task_id: TaskId,
    /// Optional reviewer provider ID; omitted defaults to same-host Codex (or another ready same-host provider).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub reviewer_provider: Option<ProviderId>,
    /// Optional model override for the reviewer session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    /// Optional reasoning effort override for the reviewer session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub effort: Option<Effort>,
    /// Diff scope to inspect (`uncommitted` | `baseBranch`).
    #[serde(default)]
    pub scope: IndependentReviewScope,
    /// Base branch name used when `scope` is `baseBranch`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub base_branch: Option<String>,
    /// Optional user note specifying areas or risks to focus on during review.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub focus_note: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn independent_review_input_defaults_and_camel_case_roundtrip() {
        let minimal: StartIndependentReviewInput =
            serde_json::from_str(r#"{"sourceTaskId":"task-src"}"#).expect("minimal payload parses");
        assert_eq!(minimal.source_task_id, "task-src");
        assert_eq!(minimal.scope, IndependentReviewScope::Uncommitted);
        assert_eq!(minimal.reviewer_provider, None);
        assert_eq!(minimal.model, None);
        assert_eq!(minimal.effort, None);
        assert_eq!(minimal.base_branch, None);
        assert_eq!(minimal.focus_note, None);

        let full = StartIndependentReviewInput {
            source_task_id: "task-claude".into(),
            reviewer_provider: Some("codex".into()),
            model: Some("codex/gpt-6-luna".into()),
            effort: Some(Effort::High),
            scope: IndependentReviewScope::BaseBranch,
            base_branch: Some("main".into()),
            focus_note: Some("重点关注并发锁和错误恢复".into()),
        };
        let value = serde_json::to_value(&full).expect("serialize full input");
        assert_eq!(value["sourceTaskId"], "task-claude");
        assert_eq!(value["reviewerProvider"], "codex");
        assert_eq!(value["model"], "codex/gpt-6-luna");
        assert_eq!(value["effort"], "high");
        assert_eq!(value["scope"], "baseBranch");
        assert_eq!(value["baseBranch"], "main");
        assert_eq!(value["focusNote"], "重点关注并发锁和错误恢复");

        let back: StartIndependentReviewInput =
            serde_json::from_value(value).expect("deserialize full input");
        assert_eq!(back, full);
    }
}
