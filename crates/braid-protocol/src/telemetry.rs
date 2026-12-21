//! Domain types and IPC DTOs for local Agent quality telemetry and recommendations (contract v1.43).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::WorkspaceId;

/// Deterministic local task category inferred from touched file paths and task titles.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS,
)]
#[serde(rename_all = "camelCase")]
pub enum TaskCategoryTag {
    /// Aggregate across all task categories.
    #[default]
    All,
    /// Rust crates, Cargo manifests, and Tauri backend tasks.
    Rust,
    /// UI components, styles, TypeScript/React, and web frontend tasks.
    Frontend,
    /// APIs, services, SQL/migrations, Python/Go/JVM backend tasks.
    Backend,
    /// Documentation, Markdown specs, handoffs, and READMEs.
    Docs,
    /// Uncategorized or general analysis/chat tasks.
    General,
}

/// Query filter for computing a read-only local Agent quality report.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentQualityQuery {
    /// Optional workspace scope; omitted or `null` aggregates across all workspaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_id: Option<WorkspaceId>,
    /// Lookback window in days. Omitted/`null` defaults to 30; `0` includes all history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub days: Option<u32>,
    /// Optional task category filter; omitted/`null` defaults to `all`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub category: Option<TaskCategoryTag>,
}

/// Seven aggregated quality indicators for one canonical Agent provider within a filter scope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentQualityMetric {
    /// Canonical provider ID (e.g. `"codex"`, `"agy"`, `"claude"`, `"opencode"`, `"pi"`).
    pub provider: String,
    /// Number of historical tasks in this provider's sample.
    pub sample_tasks: u32,
    /// Number of turns observed across the sampled tasks.
    pub sample_turns: u32,
    /// Forced `true` whenever `sample_tasks < 3` so low-sample numbers never mislead users.
    pub low_confidence: bool,
    /// Median latency (ms) from `TurnStarted` to the first `ReasoningDelta`/`MessageDelta`/`ToolCallStarted`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub median_first_response_ms: Option<u64>,
    /// Median completed turn duration (ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub median_turn_duration_ms: Option<u64>,
    /// Ratio (`0.0..=1.0`) of tasks with `failed` status or recorded `Error` events.
    pub task_failure_rate: f64,
    /// Mean number of follow-up turns after turn 1 plus `TurnSteered` interventions per task.
    pub avg_correction_turns: f64,
    /// Adoption rate (`0.0..=1.0`) across finalized multi-agent comparisons, or `null` if none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub compare_adoption_rate: Option<f64>,
    /// Number of finalized multi-agent comparison participations backing `compare_adoption_rate`.
    pub compare_sample_count: u32,
    /// First-pass success rate (`0.0..=1.0`) of test/check tool calls per task, or `null` if none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub first_pass_check_rate: Option<f64>,
    /// Number of tasks executing at least one test/check tool call backing `first_pass_check_rate`.
    pub check_sample_count: u32,
    /// Ratio (`0.0..=1.0`) of tasks that encountered context compaction notices or `/compact`.
    pub compaction_rate: f64,
}

/// Restraint-first Agent recommendation backed strictly by local high-confidence history.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecommendation {
    /// Recommended canonical provider ID.
    pub provider: String,
    /// Task category to which the recommendation metrics strictly apply.
    pub category: TaskCategoryTag,
    /// Whether the recommendation is scoped to a specific workspace.
    pub workspace_scoped: bool,
    /// Exact task sample size backing this recommendation.
    pub sample_tasks: u32,
    /// Forced `true` when `sample_tasks < 3`; New Task banner suppresses low-confidence entries.
    pub low_confidence: bool,
    /// Machine-readable metric identifier (e.g. `"firstPassCheckRate"`, `"compareAdoptionRate"`, `"taskSuccessRate"`).
    pub headline_metric: String,
    /// Human-readable formatted headline value (e.g. `"92%"`).
    pub headline_value: String,
    /// Concise factual summary explaining the recommendation basis.
    pub reason: String,
    /// Optional quota health indicator derived strictly from local cached cycle records (`None` when unknown).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub quota_healthy: Option<bool>,
}

/// Per-category rollup included in [`AgentQualityReport`] for filter counts and breakdowns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CategoryQualitySummary {
    /// Non-`all` task category tag.
    pub category: TaskCategoryTag,
    /// Total tasks classified into this category inside the current time and workspace scope.
    pub total_tasks: u32,
    /// Per-provider quality metrics restricted to this category.
    #[serde(default)]
    pub metrics: Vec<AgentQualityMetric>,
    /// Leading high-confidence enabled provider in this category, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub top_provider: Option<String>,
}

/// Aggregated read-only Agent quality report returned by `agent_quality_report`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentQualityReport {
    /// UTC millisecond timestamp when this report was computed.
    pub generated_at: i64,
    /// Effective lookback window in days (`0` means all local history).
    pub window_days: u32,
    /// Optional workspace scope mirrored from the query.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub workspace_id: Option<WorkspaceId>,
    /// Active task category filter mirrored from the query.
    pub category: TaskCategoryTag,
    /// Total number of tasks matching the active workspace, window, and category filter.
    pub total_tasks: u32,
    /// Per-provider quality metrics ordered by confidence and sample volume.
    #[serde(default)]
    pub metrics: Vec<AgentQualityMetric>,
    /// Per-category breakdown across the current workspace and time window.
    #[serde(default)]
    pub category_breakdown: Vec<CategoryQualitySummary>,
    /// High-confidence recommendation when at least one enabled provider has `>= 3` tasks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub recommendation: Option<AgentRecommendation>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn telemetry_query_and_report_camel_case_roundtrip() {
        let minimal: AgentQualityQuery =
            serde_json::from_str("{}").expect("empty query deserializes");
        assert_eq!(minimal, AgentQualityQuery::default());

        let query = AgentQualityQuery {
            workspace_id: Some("ws-braid".into()),
            days: Some(30),
            category: Some(TaskCategoryTag::Rust),
        };
        let query_val = serde_json::to_value(&query).expect("serialize query");
        assert_eq!(query_val["workspaceId"], "ws-braid");
        assert_eq!(query_val["days"], 30);
        assert_eq!(query_val["category"], "rust");
        assert_eq!(
            serde_json::from_value::<AgentQualityQuery>(query_val).expect("roundtrip query"),
            query
        );

        let report = AgentQualityReport {
            generated_at: 1_796_400_000_000,
            window_days: 30,
            workspace_id: Some("ws-braid".into()),
            category: TaskCategoryTag::Rust,
            total_tasks: 12,
            metrics: vec![AgentQualityMetric {
                provider: "codex".into(),
                sample_tasks: 12,
                sample_turns: 20,
                low_confidence: false,
                median_first_response_ms: Some(1_450),
                median_turn_duration_ms: Some(18_200),
                task_failure_rate: 0.083,
                avg_correction_turns: 0.75,
                compare_adoption_rate: Some(0.8),
                compare_sample_count: 5,
                first_pass_check_rate: Some(0.917),
                check_sample_count: 12,
                compaction_rate: 0.083,
            }],
            category_breakdown: vec![CategoryQualitySummary {
                category: TaskCategoryTag::Rust,
                total_tasks: 12,
                metrics: vec![],
                top_provider: Some("codex".into()),
            }],
            recommendation: Some(AgentRecommendation {
                provider: "codex".into(),
                category: TaskCategoryTag::Rust,
                workspace_scoped: true,
                sample_tasks: 12,
                low_confidence: false,
                headline_metric: "firstPassCheckRate".into(),
                headline_value: "92%".into(),
                reason: "92% first-pass check rate across 12 Rust tasks".into(),
                quota_healthy: Some(true),
            }),
        };

        let val = serde_json::to_value(&report).expect("serialize report");
        assert_eq!(val["generatedAt"], 1_796_400_000_000_i64);
        assert_eq!(val["windowDays"], 30);
        assert_eq!(val["workspaceId"], "ws-braid");
        assert_eq!(val["metrics"][0]["sampleTasks"], 12);
        assert_eq!(val["metrics"][0]["lowConfidence"], false);
        assert_eq!(val["metrics"][0]["medianFirstResponseMs"], 1_450);
        assert_eq!(val["metrics"][0]["firstPassCheckRate"], 0.917);
        assert_eq!(val["recommendation"]["workspaceScoped"], true);
        assert_eq!(
            val["recommendation"]["headlineMetric"],
            "firstPassCheckRate"
        );
        assert_eq!(val["recommendation"]["quotaHealthy"], true);

        let back: AgentQualityReport = serde_json::from_value(val).expect("deserialize report");
        assert_eq!(back, report);
    }
}
