use super::client::{get, post};
use crate::pairing::percent_encode;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, sleep};

pub(super) struct Tool {
    pub name: &'static str,
    pub command: &'static str,
    description: &'static str,
    required: &'static [&'static str],
    optional: &'static [&'static str],
}

impl Tool {
    const fn new(
        name: &'static str,
        command: &'static str,
        description: &'static str,
        required: &'static [&'static str],
        optional: &'static [&'static str],
    ) -> Self {
        Self {
            name,
            command,
            description,
            required,
            optional,
        }
    }

    pub fn schema(&self) -> Value {
        let mut properties = json!({});
        for &field in self.required.iter().chain(self.optional) {
            properties[field] = match field {
                "useWorktree" => json!({"type":"boolean","default":false}),
                "approvalPolicy" => {
                    json!({"type":"string","enum":["ask","autoEdit","fullAuto"],"default":"ask"})
                }
                "effort" => json!({"type":"string","enum":["low","medium","high","xHigh","max"]}),
                "status" => {
                    json!({"type":"string","enum":["starting","running","awaitingApproval","idle","failed","cancelled","disconnected"]})
                }
                "timeout" => {
                    json!({"type":"integer","minimum":0,"default":30,"description":"Seconds to wait. Zero returns the current snapshot."})
                }
                "path" => {
                    json!({"type":"string","minLength":1,"description":"File path relative to the task workspace"})
                }
                _ => json!({"type":"string","minLength":1}),
            };
        }
        json!({"name":self.name, "description":self.description,
            "inputSchema":{"type":"object","properties":properties,"required":self.required,"additionalProperties":false}})
    }

    pub fn validate(&self, args: &Value) -> Result<()> {
        let fields = args.as_object().context("Expected an arguments object")?;
        for &field in self.required {
            ensure!(fields.contains_key(field), "Missing argument {field}");
        }
        let schema = self.schema();
        for (field, value) in fields {
            let spec = &schema["inputSchema"]["properties"][field];
            let valid = match spec["type"].as_str() {
                Some("integer") => value.is_u64(),
                Some("boolean") => value.is_boolean(),
                Some("string") => value.as_str().is_some_and(|s| !s.trim().is_empty()),
                _ => bail!("Unknown argument"),
            };
            ensure!(
                valid
                    && spec["enum"]
                        .as_array()
                        .is_none_or(|options| options.contains(value)),
                "Invalid {field}"
            );
        }
        Ok(())
    }

    pub async fn execute(&self, mut args: Value) -> Result<Value> {
        let id = args["taskId"].as_str().unwrap_or_default();
        let route = format!("tasks/{}", percent_encode(id));
        let content = json!([{"text":{"text":args["prompt"]}}]);
        match self.command {
            "workspaces" | "providers" => get(self.command).await,
            "tasks" => {
                let query = ["workspaceId", "status"]
                    .iter()
                    .filter_map(|key| {
                        args[key]
                            .as_str()
                            .map(|value| format!("{key}={}", percent_encode(value)))
                    })
                    .collect::<Vec<_>>()
                    .join("&");
                get(&format!("tasks?{query}")).await
            }
            "create" => {
                let fields = args.as_object_mut().context("Expected arguments")?;
                fields.remove("prompt");
                fields.insert("initialPrompt".into(), content);
                fields.entry("approvalPolicy").or_insert(json!("ask"));
                fields.entry("useWorktree").or_insert(json!(false));
                post("tasks", args).await
            }
            "prompt" => post(&format!("{route}/prompt"), json!({"content":content})).await,
            "cancel" => post(&format!("{route}/cancel"), Value::Null).await,
            "diff" => match args["path"].as_str() {
                None => get(&format!("{route}/diff")).await,
                Some(path) => {
                    let file =
                        get(&format!("{route}/diff/file?path={}", percent_encode(path))).await?;
                    Ok(json!({"path":file["path"], "unified":file["unified"]}))
                }
            },
            "status" => snapshot(&route, id, None).await,
            "wait" => {
                snapshot(
                    &route,
                    id,
                    Some(Duration::from_secs(args["timeout"].as_u64().unwrap_or(30))),
                )
                .await
            }
            _ => bail!("Unknown command"),
        }
    }
}

pub(super) const TOOLS: &[Tool] = &[
    Tool::new(
        "braid_list_workspaces",
        "workspaces",
        "List available Braid workspaces and IDs.",
        &[],
        &[],
    ),
    Tool::new(
        "braid_list_providers",
        "providers",
        "List configured agent providers and their availability.",
        &[],
        &[],
    ),
    Tool::new(
        "braid_list_tasks",
        "tasks",
        "List tasks, optionally filtered by workspace and status.",
        &[],
        &["workspaceId", "status"],
    ),
    Tool::new(
        "braid_get_task",
        "status",
        "Read task metadata, pending counts, diff statistics and the latest reply (up to 8 KiB).",
        &["taskId"],
        &[],
    ),
    Tool::new(
        "braid_create_task",
        "create",
        "Start a task with a prompt. Use useWorktree for isolated changes. Approval defaults to ask.",
        &["workspaceId", "provider", "prompt"],
        &[
            "model",
            "effort",
            "useWorktree",
            "baseBranch",
            "approvalPolicy",
        ],
    ),
    Tool::new(
        "braid_send_prompt",
        "prompt",
        "Send a follow-up to an existing task.",
        &["taskId", "prompt"],
        &[],
    ),
    Tool::new(
        "braid_wait_task",
        "wait",
        "Wait for completion, human input or timeout. Check timedOut, pendingApprovals and pendingQuestions.",
        &["taskId"],
        &["timeout"],
    ),
    Tool::new(
        "braid_get_diff",
        "diff",
        "List file change statistics or supply path for a unified diff.",
        &["taskId"],
        &["path"],
    ),
    Tool::new(
        "braid_cancel_task",
        "cancel",
        "Cancel the current turn of a task.",
        &["taskId"],
        &[],
    ),
];

fn pending(items: &Value, id: &str) -> usize {
    items
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["taskId"] == id)
        .count()
}

async fn snapshot(route: &str, id: &str, wait: Option<Duration>) -> Result<Value> {
    let start = Instant::now();
    loop {
        // Core enqueues before publishing awaitingApproval. Read status first
        // so an earlier queue snapshot cannot hide the new approval/question.
        let mut task = get(route).await?;
        let (approvals, questions) =
            tokio::try_join!(get("approvals/pending"), get("questions/pending"))?;
        let approvals = pending(&approvals, id);
        let questions = pending(&questions, id);
        if (approvals > 0 || questions > 0)
            && matches!(task["status"].as_str(), Some("running" | "starting"))
        {
            task = get(route).await?;
        }
        let busy = matches!(task["status"].as_str(), Some("running" | "starting"))
            && approvals == 0
            && questions == 0;
        if let Some(limit) = wait {
            let remaining = limit.saturating_sub(start.elapsed());
            if busy && !remaining.is_zero() {
                sleep(remaining.min(Duration::from_millis(400))).await;
                continue;
            }
            task["timedOut"] = json!(busy);
        }
        task["pendingApprovals"] = json!(approvals);
        task["pendingQuestions"] = json!(questions);
        let after = task["lastEventSeq"]
            .as_u64()
            .unwrap_or_default()
            .saturating_sub(500);
        let events = get(&format!("{route}/events?afterSeq={after}&limit=500")).await?;
        task["lastReply"] = json!(last_reply(&events["events"]));
        return Ok(task);
    }
}

fn last_reply(events: &Value) -> Option<String> {
    let events = events.as_array()?;
    let last = events
        .iter()
        .rev()
        .find(|e| e["event"]["type"] == "messageDelta")?;
    let mut text = String::new();
    for envelope in events {
        let event = &envelope["event"];
        if envelope["turnId"] == last["turnId"]
            && event["type"] == "messageDelta"
            && event["itemId"] == last["event"]["itemId"]
        {
            text.push_str(event["text"].as_str().unwrap_or_default());
            if text.len() > 8192 {
                text.truncate(text.floor_char_boundary(8189));
                text.push('…');
                break;
            }
        }
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn last_message_is_bounded_at_a_utf8_boundary() {
        let events = json!([
            {"event":{"type":"messageDelta","itemId":"old","text":"old"}},
            {"event":{"type":"messageDelta","itemId":"new","text":"1"}},
            {"event":{"type":"messageDelta","itemId":"new","text":"文".repeat(4000)}}
        ]);
        let text = last_reply(&events).unwrap();
        assert!(text.starts_with("1文") && text.ends_with('…') && text.len() <= 8192);
    }
}
