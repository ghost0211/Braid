//! `agy`-specific extra ACP `session/update` mappings.
//!
//! Unlike generic ACP servers that emit `sessionUpdate: "plan"`, `agy` 1.5.x
//! reports task checklists through `tool_call` notifications with
//! `name == "update_steps"` and step objects under `rawInput.steps` (or
//! `args.steps`).

use braid_protocol::{PlanEntry, PlanStatus, TaskEvent};
use serde_json::Value;

/// Maps `agy`-specific `session/update` payloads into additional Braid [`TaskEvent`]s.
///
/// Currently translates `tool_call` notifications where `name == "update_steps"`
/// into [`TaskEvent::PlanUpdated`]. `tool_call_update` frames for the same tool
/// are ignored so each checklist update emits `PlanUpdated` exactly once.
pub fn map_extra_update(update: &Value) -> Vec<TaskEvent> {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call") {
        return Vec::new();
    }
    if update.get("name").and_then(Value::as_str) != Some("update_steps") {
        return Vec::new();
    }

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
}
