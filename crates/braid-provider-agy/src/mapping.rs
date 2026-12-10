//! `agy`-specific extra ACP `session/update` mappings.
//!
//! Unlike generic ACP servers that emit `sessionUpdate: "plan"`, `agy` 1.5.x
//! reports task checklists through `tool_call` notifications with
//! `name == "update_steps"` (`rawInput.steps` / `args.steps`) and interactive
//! questionnaires through `tool_call` notifications with `name == "ask_question"`
//! (`rawInput.questions` / `args.questions`).

use braid_protocol::{
    PlanEntry, PlanStatus, QuestionItem, QuestionOption, QuestionReplyMode, TaskEvent,
};
use serde_json::Value;

/// Maps `agy`-specific `session/update` payloads into additional Braid [`TaskEvent`]s.
///
/// Translates:
/// - `tool_call` with `name == "update_steps"` -> [`TaskEvent::PlanUpdated`]
/// - `tool_call` with `name == "ask_question"` -> [`TaskEvent::QuestionRequested`]
///   (`QuestionReplyMode::PromptReply`)
///
/// `tool_call_update` frames are ignored so each update emits exactly once.
pub fn map_extra_update(update: &Value) -> Vec<TaskEvent> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call") {
        return Vec::new();
    }
    match update.get("name").and_then(Value::as_str) {
        Some("update_steps") => map_update_steps(update),
        Some("ask_question") => map_ask_question(update),
        _ => Vec::new(),
    }
}

fn map_update_steps(update: &Value) -> Vec<TaskEvent> {
    let Some(steps) = update
        .pointer("/rawInput/steps")
        .or_else(|| update.pointer("/args/steps"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    let entries: Vec<PlanEntry> = steps
        .iter()
        .filter_map(|step| {
            let content = step
                .get("title")
                .or_else(|| step.get("content"))
                .and_then(Value::as_str)?
                .trim();
            if content.is_empty() {
                return None;
            }
            let status = match step.get("status").and_then(Value::as_str) {
                Some("in_progress") => PlanStatus::InProgress,
                Some("completed" | "done") => PlanStatus::Completed,
                _ => PlanStatus::Pending,
            };
            let priority = step
                .get("priority")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            Some(PlanEntry {
                content: content.to_string(),
                status,
                priority,
            })
        })
        .collect();

    vec![TaskEvent::PlanUpdated { entries }]
}

fn map_ask_question(update: &Value) -> Vec<TaskEvent> {
    let Some(raw_questions) = update
        .pointer("/rawInput/questions")
        .or_else(|| update.pointer("/args/questions"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };

    let questions: Vec<QuestionItem> = raw_questions
        .iter()
        .enumerate()
        .filter_map(|(q_idx, q)| {
            let prompt = q
                .get("question")
                .or_else(|| q.get("prompt"))
                .and_then(Value::as_str)?
                .trim();
            if prompt.is_empty() {
                return None;
            }
            let id = q
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("q{}", q_idx + 1));
            let header = q
                .get("header")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let multi_select = q
                .get("is_multi_select")
                .or_else(|| q.get("multiSelect"))
                .or_else(|| q.get("multi_select"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let allow_other = q
                .get("allow_other")
                .or_else(|| q.get("allowOther"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let is_secret = q
                .get("is_secret")
                .or_else(|| q.get("isSecret"))
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let options = q
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .enumerate()
                        .filter_map(|(o_idx, opt)| parse_question_option(o_idx, opt))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();

            Some(QuestionItem {
                id,
                header,
                prompt: prompt.to_string(),
                options,
                multi_select,
                allow_other,
                is_secret,
            })
        })
        .collect();

    if questions.is_empty() {
        return Vec::new();
    }

    let tool_call_id = update
        .get("toolCallId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ask_question")
        .to_string();

    let title = update
        .pointer("/rawInput/title")
        .or_else(|| update.pointer("/args/title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    vec![TaskEvent::QuestionRequested {
        request_id: tool_call_id.clone(),
        item_id: Some(tool_call_id),
        title,
        mode: QuestionReplyMode::PromptReply,
        questions,
    }]
}

fn parse_question_option(index: usize, raw: &Value) -> Option<QuestionOption> {
    if let Some(text) = raw.as_str() {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return None;
        }
        let (label, recommended) = parse_recommended_label(trimmed);
        return Some(QuestionOption {
            id: format!("opt_{}", index + 1),
            label,
            description: None,
            recommended,
        });
    }

    let obj = raw.as_object()?;
    let raw_label = obj
        .get("label")
        .or_else(|| obj.get("title"))
        .and_then(Value::as_str)?
        .trim();
    if raw_label.is_empty() {
        return None;
    }
    let (label, label_recommended) = parse_recommended_label(raw_label);
    let recommended = obj
        .get("recommended")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || label_recommended;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("opt_{}", index + 1));
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Some(QuestionOption {
        id,
        label,
        description,
        recommended,
    })
}

fn parse_recommended_label(raw: &str) -> (String, bool) {
    let mut current = raw.trim();
    let mut recommended = false;

    loop {
        let before = current;
        if let Some(rest) = strip_ascii_prefix_ci(current, "(recommended)")
            .or_else(|| current.strip_prefix("（推荐）"))
            .or_else(|| current.strip_prefix("(推荐)"))
        {
            recommended = true;
            current = rest
                .trim_start_matches([' ', '\t', '-', ':', '：', '—'])
                .trim();
        }
        if let Some(rest) = strip_ascii_suffix_ci(current, "(recommended)")
            .or_else(|| current.strip_suffix("（推荐）"))
            .or_else(|| current.strip_suffix("(推荐)"))
        {
            recommended = true;
            current = rest.trim();
        }
        if current == before {
            break;
        }
    }

    let label = if current.is_empty() {
        raw.trim().to_string()
    } else {
        current.to_string()
    };
    (label, recommended)
}

fn strip_ascii_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

fn strip_ascii_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() >= suffix.len()
        && bytes[bytes.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
    {
        Some(&s[..bytes.len() - suffix.len()])
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_update_steps_tool_call_to_plan_updated() {
        let raw = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_1",
            "name": "update_steps",
            "status": "in_progress",
            "kind": "other",
            "title": "Run update_steps",
            "rawInput": {
                "steps": [
                    {"title": "Read calc.js", "status": "completed"},
                    {"title": "Add multiply", "status": "in_progress"},
                    {"title": "Run tests", "status": "pending"},
                    {"title": "Ship release", "status": "done"}
                ]
            }
        });

        let events = map_extra_update(&raw);
        assert_eq!(
            events,
            vec![TaskEvent::PlanUpdated {
                entries: vec![
                    PlanEntry {
                        content: "Read calc.js".into(),
                        status: PlanStatus::Completed,
                        priority: None,
                    },
                    PlanEntry {
                        content: "Add multiply".into(),
                        status: PlanStatus::InProgress,
                        priority: None,
                    },
                    PlanEntry {
                        content: "Run tests".into(),
                        status: PlanStatus::Pending,
                        priority: None,
                    },
                    PlanEntry {
                        content: "Ship release".into(),
                        status: PlanStatus::Completed,
                        priority: None,
                    },
                ]
            }]
        );
    }

    #[test]
    fn falls_back_to_args_steps_and_ignores_tool_call_update() {
        let from_args = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_2",
            "name": "update_steps",
            "args": {
                "steps": [{"title": "Step A", "status": "pending", "priority": "high"}]
            }
        });
        assert_eq!(
            map_extra_update(&from_args),
            vec![TaskEvent::PlanUpdated {
                entries: vec![PlanEntry {
                    content: "Step A".into(),
                    status: PlanStatus::Pending,
                    priority: Some("high".into()),
                }]
            }]
        );

        let update_frame = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_2",
            "name": "update_steps",
            "status": "completed",
            "rawInput": {
                "steps": [{"title": "Step A", "status": "pending"}]
            }
        });
        assert!(map_extra_update(&update_frame).is_empty());

        let other_tool = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_3",
            "name": "read_file",
            "rawInput": {"Path": "README.md"}
        });
        assert!(map_extra_update(&other_tool).is_empty());
    }

    #[test]
    fn maps_ask_question_tool_call_detects_recommended_and_deduplicates_update() {
        let raw_tool_call = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_ask_01M983",
            "name": "ask_question",
            "status": "in_progress",
            "kind": "other",
            "title": "Run ask_question",
            "rawInput": {
                "questions": [
                    {
                        "question": "希望优先修复哪个部分？",
                        "options": [
                            "(Recommended) 双端协议与交互式卡片",
                            "仅修复 -32602 媒体拦截",
                            "先补齐 Mock 演示数据"
                        ],
                        "is_multi_select": false
                    },
                    {
                        "question": "需要一并覆盖哪些测试？",
                        "options": [
                            "Rust 离线集成测试 (Recommended)",
                            "前端 Vitest 单测",
                            "Edge 实机截图验收"
                        ],
                        "is_multi_select": true
                    }
                ]
            }
        });

        let events = map_extra_update(&raw_tool_call);
        assert_eq!(
            events,
            vec![TaskEvent::QuestionRequested {
                request_id: "call_ask_01M983".into(),
                item_id: Some("call_ask_01M983".into()),
                title: None,
                mode: QuestionReplyMode::PromptReply,
                questions: vec![
                    QuestionItem {
                        id: "q1".into(),
                        header: None,
                        prompt: "希望优先修复哪个部分？".into(),
                        options: vec![
                            QuestionOption {
                                id: "opt_1".into(),
                                label: "双端协议与交互式卡片".into(),
                                description: None,
                                recommended: true,
                            },
                            QuestionOption {
                                id: "opt_2".into(),
                                label: "仅修复 -32602 媒体拦截".into(),
                                description: None,
                                recommended: false,
                            },
                            QuestionOption {
                                id: "opt_3".into(),
                                label: "先补齐 Mock 演示数据".into(),
                                description: None,
                                recommended: false,
                            },
                        ],
                        multi_select: false,
                        allow_other: true,
                        is_secret: false,
                    },
                    QuestionItem {
                        id: "q2".into(),
                        header: None,
                        prompt: "需要一并覆盖哪些测试？".into(),
                        options: vec![
                            QuestionOption {
                                id: "opt_1".into(),
                                label: "Rust 离线集成测试".into(),
                                description: None,
                                recommended: true,
                            },
                            QuestionOption {
                                id: "opt_2".into(),
                                label: "前端 Vitest 单测".into(),
                                description: None,
                                recommended: false,
                            },
                            QuestionOption {
                                id: "opt_3".into(),
                                label: "Edge 实机截图验收".into(),
                                description: None,
                                recommended: false,
                            },
                        ],
                        multi_select: true,
                        allow_other: true,
                        is_secret: false,
                    },
                ],
            }]
        );

        // Subsequent tool_call_update(status="pending") must not emit duplicate QuestionRequested.
        let pending_update = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_ask_01M983",
            "name": "ask_question",
            "status": "pending",
            "rawInput": {
                "questions": [
                    {
                        "question": "希望优先修复哪个部分？",
                        "options": ["(Recommended) 双端协议与交互式卡片"],
                        "is_multi_select": false
                    }
                ]
            }
        });
        assert!(map_extra_update(&pending_update).is_empty());

        // Fallback to args.questions also works and cleans duplicate (Recommended) prefixes.
        let from_args = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_ask_args",
            "name": "ask_question",
            "args": {
                "questions": [
                    {
                        "question": "是否启用自动合并？",
                        "options": ["(Recommended) (Recommended) 启用自动合并"]
                    }
                ]
            }
        });
        let args_events = map_extra_update(&from_args);
        assert!(matches!(
            args_events.as_slice(),
            [TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::PromptReply,
                questions,
                ..
            }] if request_id == "call_ask_args"
                && questions.len() == 1
                && questions[0].options[0].recommended
                && questions[0].options[0].label == "启用自动合并"
                && questions[0].allow_other
        ));
    }
}
