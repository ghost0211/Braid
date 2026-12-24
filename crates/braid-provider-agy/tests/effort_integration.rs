//! Integration test exercising `AgyFlavor::set_effort` against a self-hosted fake ACP server.

use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec};
use braid_protocol::{ApprovalPolicy, ContentBlock, Effort, TaskEvent};
use braid_provider_agy::{AgyConfig, agy_provider_with_config};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const SERVER_ENV: &str = "BRAID_AGY_FAKE_ACP_SERVER";

fn run_fake_agy_acp_server() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut thought_level = "medium".to_string();

    let send = |out: &mut io::StdoutLock<'_>, payload: &Value| {
        let line = serde_json::to_string(payload).unwrap();
        writeln!(out, "{line}").unwrap();
        out.flush().unwrap();
    };

    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line).unwrap();
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialize" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentCapabilities": {
                                    "loadSession": true,
                                    "sessionCapabilities": { "resume": {}, "close": {} }
                                },
                                "agentInfo": { "name": "fake-agy", "version": "1.5.24" }
                            }
                        }),
                    );
                }
            }
            "session/new" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "agy-effort-sess-1",
                                "configOptions": [
                                    {
                                        "id": "model",
                                        "category": "model",
                                        "currentValue": "gemini-4-neon",
                                        "options": [{"value": "gemini-4-neon", "name": "Gemini 4 Neon"}]
                                    },
                                    {
                                        "id": "thought_level",
                                        "category": "thought_level",
                                        "currentValue": thought_level,
                                        "options": [
                                            {"value": "low", "name": "Low"},
                                            {"value": "medium", "name": "Medium"},
                                            {"value": "high", "name": "High"},
                                            {"value": "xhigh", "name": "XHigh"}
                                        ]
                                    },
                                    {
                                        "id": "mode",
                                        "category": "mode",
                                        "currentValue": "default",
                                        "options": [{"value": "default", "name": "Default"}]
                                    }
                                ]
                            }
                        }),
                    );
                }
            }
            "session/set_config_option" => {
                let config_id = params["configId"].as_str().unwrap_or("");
                let value = params["value"].as_str().unwrap_or("");
                if (config_id == "thought_level" && value == "max")
                    || (config_id == "model" && value == "bad-model")
                    || (config_id == "mode" && value == "bad-mode")
                {
                    if let Some(id) = id {
                        send(
                            &mut out,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": {
                                    "code": -32602,
                                    "message": format!("unsupported {config_id}: {value}")
                                }
                            }),
                        );
                    }
                    continue;
                }
                if config_id == "thought_level" {
                    // Simulate agy silently clamping `medium` to `high`.
                    thought_level = if value == "medium" {
                        "high".to_string()
                    } else {
                        value.to_string()
                    };
                }
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "configOptions": [{
                                    "id": "thought_level",
                                    "category": "thought_level",
                                    "currentValue": thought_level,
                                    "options": []
                                }]
                            }
                        }),
                    );
                }
            }
            "session/set_model" => {
                let model_id = params["modelId"].as_str().unwrap_or("");
                if model_id == "bad-model" {
                    if let Some(id) = id {
                        send(
                            &mut out,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": "unsupported model: bad-model" }
                            }),
                        );
                    }
                    continue;
                }
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    );
                }
            }
            "session/set_mode" => {
                let mode_id = params["modeId"].as_str().unwrap_or("");
                if mode_id == "bad-mode" {
                    if let Some(id) = id {
                        send(
                            &mut out,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": "unsupported mode: bad-mode" }
                            }),
                        );
                    }
                    continue;
                }
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    );
                }
            }
            "session/prompt" => {
                let sid = params["sessionId"].as_str().unwrap_or("");
                send(
                    &mut out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": format!("thought_level={thought_level}") }
                            }
                        }
                    }),
                );
                send(
                    &mut out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "usage_update",
                                "used": 30973,
                                "size": 524288
                            }
                        }
                    }),
                );
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "stopReason": "end_turn",
                                "usage": {
                                    "inputTokens": 14504,
                                    "cachedReadTokens": 16167,
                                    "outputTokens": 302,
                                    "thoughtTokens": 91,
                                    "totalTokens": 30973
                                }
                            }
                        }),
                    );
                }
            }
            "session/close" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    );
                }
            }
            _ => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    );
                }
            }
        }
    }
}

fn main() {
    if std::env::var_os(SERVER_ENV).is_some() {
        run_fake_agy_acp_server();
        return;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let exe = std::env::current_exe().unwrap();
        let provider = agy_provider_with_config(
            AgyConfig::new()
                .with_executable(exe)
                .with_log_dir(dir.path().join("agy-logs"))
                .with_env(vec![(SERVER_ENV.into(), "1".into())]),
            Default::default(),
        );

        let (tx, mut rx) = mpsc::unbounded_channel();
        let spec = SessionSpec {
            task_id: "agy-effort-task".into(),
            cwd: dir.path().to_path_buf(),
            additional_dirs: Vec::new(),
            model: Some("gemini-4-neon".into()),
            mode: Some("default".into()),
            effort: Some(Effort::Low),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("raw.jsonl"),
        };
        let session = provider
            .start(spec, EventSink::new("agy-effort-task".into(), tx))
            .await
            .unwrap();

        // Rejected effort/model/mode must propagate errors AND emit recognizable warning notices.
        let effort_err = session.set_effort(Some(Effort::Max)).await.unwrap_err();
        assert!(
            effort_err
                .message
                .contains("unsupported thought_level: max"),
            "{effort_err:?}"
        );
        let model_err = session.set_model("bad-model").await.unwrap_err();
        assert!(
            model_err.message.contains("unsupported model: bad-model"),
            "{model_err:?}"
        );
        let mode_err = session.set_mode("bad-mode").await.unwrap_err();
        assert!(
            mode_err.message.contains("unsupported mode: bad-mode"),
            "{mode_err:?}"
        );

        // Silent clamping (`medium` -> `high`) must emit a structured mapping notice.
        session.set_effort(Some(Effort::Medium)).await.unwrap();

        // Update effort via ProviderSession::set_effort -> session/set_config_option("thought_level", "xhigh").
        session.set_effort(Some(Effort::XHigh)).await.unwrap();
        // Setting None must succeed without error while emitting a deferred-reset warning.
        session.set_effort(None).await.unwrap();

        session
            .prompt(
                "turn-1".into(),
                vec![ContentBlock::Text {
                    text: "ping".into(),
                }],
            )
            .await
            .unwrap();

        let mut saw_effort_reject = false;
        let mut saw_model_reject = false;
        let mut saw_mode_reject = false;
        let mut saw_clamped_mapping = false;
        let mut saw_deferred_reset = false;
        let mut saw_xhigh = false;
        let mut saw_context = false;
        let mut saw_calibrated_usage = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            let msg = tokio::time::timeout(rem, rx.recv())
                .await
                .expect("timeout waiting for turn")
                .expect("sink open");
            match msg.event {
                TaskEvent::Notice { level, message } => {
                    if level == braid_protocol::NoticeLevel::Warning
                        && message.contains("设置 agy 思考强度 `max` 失败")
                    {
                        saw_effort_reject = true;
                    }
                    if level == braid_protocol::NoticeLevel::Warning
                        && message.contains("设置 agy 模型 `bad-model` 失败")
                    {
                        saw_model_reject = true;
                    }
                    if level == braid_protocol::NoticeLevel::Warning
                        && message.contains("设置 agy 模式 `bad-mode` 失败")
                    {
                        saw_mode_reject = true;
                    }
                    if level == braid_protocol::NoticeLevel::Info
                        && message == "agy · effort medium → high"
                    {
                        saw_clamped_mapping = true;
                    }
                    if level == braid_protocol::NoticeLevel::Warning
                        && message == "agy · effort default → unchanged"
                    {
                        saw_deferred_reset = true;
                    }
                }
                TaskEvent::MessageDelta { text, .. } if text == "thought_level=xhigh" => {
                    saw_xhigh = true;
                }
                TaskEvent::ContextUpdated {
                    used_tokens: 30973,
                    context_window: 524288,
                    ..
                } => {
                    saw_context = true;
                }
                TaskEvent::TurnCompleted { usage: Some(u), .. } => {
                    assert_eq!(u.input, 30671);
                    assert_eq!(u.cached, Some(16167));
                    assert_eq!(u.output, 302);
                    saw_calibrated_usage = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(
            saw_effort_reject,
            "Rejected agy set_effort must emit warning notice"
        );
        assert!(
            saw_model_reject,
            "Rejected agy set_model must emit warning notice"
        );
        assert!(
            saw_mode_reject,
            "Rejected agy set_mode must emit warning notice"
        );
        assert!(
            saw_clamped_mapping,
            "Clamped agy thought_level must emit structured mapping notice"
        );
        assert!(
            saw_xhigh,
            "AgyFlavor::set_effort must send thought_level=xhigh"
        );
        assert!(
            saw_deferred_reset,
            "Unsupported reset must not silently succeed"
        );
        assert!(saw_context, "usage_update must produce ContextUpdated");
        assert!(
            saw_calibrated_usage,
            "agy TurnCompleted usage input must be calibrated"
        );

        session.shutdown().await.unwrap();
        provider.shutdown_pool().await;
        let _ = PathBuf::from(dir.path());
    });
}
