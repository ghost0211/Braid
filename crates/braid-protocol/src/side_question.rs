//! Domain types and IPC DTOs for universal `/btw` side questions (contract v1.49).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ProviderId, TaskId};

/// Execution track used to answer a side question.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SideQuestionMode {
    /// Handled natively by the live provider session (e.g. MiniMax `mcode/session/btw`).
    Native,
    /// Handled by a disposable, read-only ephemeral session with a bounded context snapshot.
    Isolated,
}

/// Input payload for `task_side_question_v2`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SideQuestionInput {
    /// Target task whose context the side question refers to.
    pub task_id: TaskId,
    /// Independent side question text (1..=4096 characters after trimming).
    pub question: String,
    /// Optional provider override to answer the side question (defaults to the task's provider).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub provider: Option<ProviderId>,
    /// Optional model override for answering the side question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
}

/// Result payload returned by `task_side_question_v2`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SideQuestionResult {
    /// Answer text returned by the provider (may contain Markdown).
    pub answer: String,
    /// Execution path actually used (`native` or `isolated`).
    pub mode: SideQuestionMode,
    /// Provider that generated this answer.
    pub provider: ProviderId,
    /// Model used to generate this answer, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model: Option<String>,
    /// End-to-end elapsed time in milliseconds.
    pub duration_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn side_question_dtos_camel_case_roundtrip_and_defaults() {
        let minimal: SideQuestionInput =
            serde_json::from_str(r#"{"taskId":"task-1","question":"为什么选方案 A？"}"#)
                .expect("minimal SideQuestionInput parses");
        assert_eq!(minimal.task_id, "task-1");
        assert_eq!(minimal.question, "为什么选方案 A？");
        assert_eq!(minimal.provider, None);
        assert_eq!(minimal.model, None);

        let full = SideQuestionInput {
            task_id: "task-2".into(),
            question: "接口定义在哪个文件？".into(),
            provider: Some("codex".into()),
            model: Some("gpt-5.3-codex".into()),
        };
        let encoded = serde_json::to_value(&full).expect("serialize SideQuestionInput");
        assert_eq!(encoded["taskId"], "task-2");
        assert_eq!(encoded["question"], "接口定义在哪个文件？");
        assert_eq!(encoded["provider"], "codex");
        assert_eq!(encoded["model"], "gpt-5.3-codex");
        let decoded: SideQuestionInput =
            serde_json::from_value(encoded).expect("deserialize SideQuestionInput");
        assert_eq!(decoded, full);

        let result = SideQuestionResult {
            answer: "定义在 `src/api.ts`。".into(),
            mode: SideQuestionMode::Isolated,
            provider: "claude".into(),
            model: None,
            duration_ms: 842,
        };
        let res_json = serde_json::to_value(&result).expect("serialize SideQuestionResult");
        assert_eq!(res_json["answer"], "定义在 `src/api.ts`。");
        assert_eq!(res_json["mode"], "isolated");
        assert_eq!(res_json["provider"], "claude");
        assert!(res_json.get("model").is_none());
        assert_eq!(res_json["durationMs"], 842);

        let native_json = serde_json::json!({
            "answer": "原生回复",
            "mode": "native",
            "provider": "minimax",
            "model": "MiniMax-M1",
            "durationMs": 120
        });
        let native: SideQuestionResult =
            serde_json::from_value(native_json).expect("deserialize native result");
        assert_eq!(native.mode, SideQuestionMode::Native);
        assert_eq!(native.model.as_deref(), Some("MiniMax-M1"));
    }
}
