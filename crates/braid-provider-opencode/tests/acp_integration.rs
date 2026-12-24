//! Offline end-to-end integration tests for `braid-provider-opencode` using a
//! self-hosted fake OpenCode CLI + ACP v1 JSON-RPC server.
//!
//! Does NOT depend on a real `opencode` binary or network access.

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use braid_acp::{AcpPoolConfig, ProcessMode};
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, FileChangeKind, NoticeLevel, PermissionKind,
    ProviderStatus, QuestionAnswer, QuestionReplyMode, StopReason, TaskEvent, ToolStatus,
};
use braid_provider_opencode::{OpenCodeConfig, opencode_provider_with_config};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const FAKE_ENV: &str = "BRAID_OPENCODE_FAKE_CLI";
const FAKE_MODE_ENV: &str = "BRAID_OPENCODE_FAKE_MODE";
const FAKE_HISTORY_CWD_ENV: &str = "BRAID_OPENCODE_FAKE_HISTORY_CWD";
const FAKE_WP112_ENV: &str = "BRAID_OPENCODE_FAKE_WP112";

fn normalize_path_for_compare(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy();
    let stripped = text.strip_prefix(r"\\?\").unwrap_or(&text);
    let unified = stripped.replace('/', "\\");
    if cfg!(windows) {
        unified.to_ascii_lowercase()
    } else {
        unified
    }
}

fn run_fake_cli() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = std::env::var(FAKE_MODE_ENV).unwrap_or_else(|_| "ready".to_string());

    match args.first().map(String::as_str) {
        Some("--version") => {
            println!("opencode v2.4.5");
        }
        Some("models") => match mode.as_str() {
            "not_logged_in" => {
                eprintln!(
                    "Error: Authentication required. Run `opencode auth login` to authenticate."
                );
                std::process::exit(1);
            }
            "empty" => {
                // Exit 0 with empty stdout -> maps to NotLoggedIn
            }
            "error" => {
                eprintln!("dial tcp: connection refused");
                std::process::exit(2);
            }
            _ => {
                println!("INFO loading provider catalog...");
                println!("opencode/big-pickle");
                println!("opencode/deepseek-v4.1-flash-free");
                println!("opencode/flint-40b-free");
                if std::env::var_os(FAKE_WP112_ENV).is_some() {
                    println!("openai/gpt-5.3-codex");
                    println!("local/fast-chat");
                }
            }
        },
        Some("acp") => {
            run_fake_acp_server();
        }
        _ => {
            eprintln!("unexpected args: {args:?}");
            std::process::exit(1);
        }
    }
}

#[derive(Default)]
struct ServerState {
    model: String,
    effort: String,
    mode: String,
    cwd: String,
    cancel_requested: bool,
    supports_elicitation_form: bool,
    pending_perm_id: Option<Value>,
    pending_perm_outcome: Option<String>,
    pending_elicit_id: Option<Value>,
    pending_elicit_result: Option<Value>,
}

fn build_config_options(state: &ServerState) -> Value {
    if std::env::var_os(FAKE_WP112_ENV).is_some() {
        let mut opts = vec![json!({
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": state.model,
            "options": [
                { "value": "opencode/big-pickle", "name": "OpenCode / Big Pickle" },
                { "value": "opencode/deepseek-v4.1-flash-free", "name": "OpenCode / DeepSeek V4.1 Flash Free" },
                { "value": "opencode/flint-40b-free", "name": "OpenCode / Flint 40B Free" },
                { "value": "openai/gpt-5.3-codex", "name": "OpenAI / GPT 5.3 Codex" },
                { "value": "local/fast-chat", "name": "Local / Fast Chat" }
            ]
        })];

        match state.model.as_str() {
            "openai/gpt-5.3-codex" => {
                // Model supports `variant` with [low, medium, high, xhigh, default] (no `max`).
                opts.push(json!({
                    "id": "variant",
                    "name": "Reasoning Variant",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": state.effort,
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" },
                        { "value": "high", "name": "High" },
                        { "value": "xhigh", "name": "XHigh" },
                        { "value": "default", "name": "Default" }
                    ]
                }));
            }
            "local/fast-chat" => {
                // Non-reasoning model omits effort/variant configOption completely.
            }
            _ => {
                opts.push(json!({
                    "id": "effort",
                    "name": "Effort",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": state.effort,
                    "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "high", "name": "High" },
                        { "value": "max", "name": "Max" },
                        { "value": "default", "name": "Default" }
                    ]
                }));
            }
        }

        opts.push(json!({
            "id": "agent",
            "name": "Agent",
            "category": "mode",
            "type": "select",
            "currentValue": state.mode,
            "options": [
                { "value": "build", "name": "Build", "description": "Default build agent." },
                { "value": "plan", "name": "Plan", "description": "Read-only planning agent." },
                { "value": "security-reviewer", "name": "Security Reviewer", "description": "Custom project security audit agent." },
                { "value": "docs-writer", "name": "Docs Writer", "description": "Custom documentation agent." }
            ]
        }));
        return Value::Array(opts);
    }

    json!([
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": state.model,
            "options": [
                { "value": "opencode/big-pickle", "name": "OpenCode API / Big Pickle" },
                { "value": "opencode/deepseek-v4.1-flash-free", "name": "OpenCode API / DeepSeek V4.1 Flash Free" },
                { "value": "opencode/flint-40b-free", "name": "OpenCode API / Flint 40B Free" }
            ]
        },
        {
            "id": "effort",
            "name": "Effort",
            "category": "thought_level",
            "type": "select",
            "currentValue": state.effort,
            "options": [
                { "value": "low", "name": "Low" },
                { "value": "high", "name": "High" },
                { "value": "max", "name": "Max" },
                { "value": "default", "name": "Default" }
            ]
        },
        {
            "id": "mode",
            "name": "Session Mode",
            "category": "mode",
            "type": "select",
            "currentValue": state.mode,
            "options": [
                { "value": "build", "name": "Build", "description": "Default build agent." },
                { "value": "plan", "name": "Plan", "description": "Read-only planning agent." }
            ]
        }
    ])
}

fn send_json(out: &Arc<Mutex<io::Stdout>>, payload: &Value) {
    let line = serde_json::to_string(payload).unwrap();
    let mut guard = out.lock().unwrap();
    writeln!(guard, "{line}").unwrap();
    guard.flush().unwrap();
}

fn run_fake_acp_server() {
    let out = Arc::new(Mutex::new(io::stdout()));
    let state = Arc::new(Mutex::new(ServerState {
        model: "opencode/deepseek-v4.1-flash-free".into(),
        effort: "default".into(),
        mode: "build".into(),
        cwd: String::new(),
        cancel_requested: false,
        supports_elicitation_form: false,
        pending_perm_id: None,
        pending_perm_outcome: None,
        pending_elicit_id: None,
        pending_elicit_result: None,
    }));
    let history_cwd =
        std::env::var(FAKE_HISTORY_CWD_ENV).unwrap_or_else(|_| "C:\\work\\demo".into());

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line).unwrap();

        // Response from client (e.g. reply to `session/request_permission` or `elicitation/create`).
        if msg.get("method").is_none() && msg.get("id").is_some() {
            let mut st = state.lock().unwrap();
            if st.pending_perm_id.as_ref() == msg.get("id") {
                let outcome = msg["result"]["outcome"]["optionId"]
                    .as_str()
                    .or_else(|| msg["result"]["outcome"]["outcome"].as_str())
                    .unwrap_or("unknown")
                    .to_string();
                st.pending_perm_outcome = Some(outcome);
                st.pending_perm_id = None;
            } else if st.pending_elicit_id.as_ref() == msg.get("id") {
                st.pending_elicit_result = Some(msg.get("result").cloned().unwrap_or(Value::Null));
                st.pending_elicit_id = None;
            }
            continue;
        }

        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialize" => {
                let supports_form = params
                    .pointer("/clientCapabilities/elicitation/form")
                    .is_some_and(|v| !v.is_null());
                state.lock().unwrap().supports_elicitation_form = supports_form;
                if let Some(id) = id {
                    send_json(
                        &out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentCapabilities": {
                                    "loadSession": true,
                                    "promptCapabilities": { "embeddedContext": true, "image": true },
                                    "sessionCapabilities": {
                                        "additionalDirectories": {},
                                        "close": {},
                                        "delete": {},
                                        "fork": {},
                                        "list": {},
                                        "resume": {}
                                    }
                                },
                                "authMethods": [{
                                    "id": "opencode-login",
                                    "name": "Login with opencode",
                                    "description": "Run `opencode auth login` in the terminal"
                                }],
                                "agentInfo": { "name": "OpenCode", "version": "2.5.1" }
                            }
                        }),
                    );
                }
            }
            "session/new" => {
                let cwd = params["cwd"].as_str().unwrap_or("").to_string();
                let cfg = {
                    let mut st = state.lock().unwrap();
                    st.model = "opencode/deepseek-v4.1-flash-free".into();
                    st.effort = "default".into();
                    st.mode = "build".into();
                    st.cwd = cwd;
                    build_config_options(&st)
                };
                if let Some(id) = id {
                    send_json(
                        &out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "ses_fake_opencode_1",
                                "configOptions": cfg
                            }
                        }),
                    );
                }
                send_json(
                    &out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": "ses_fake_opencode_1",
                            "update": {
                                "sessionUpdate": "available_commands_update",
                                "availableCommands": [
                                    { "name": "compact", "description": "Compact session context" },
                                    { "name": "review", "description": "Review repository changes" },
                                    { "name": "custom-skill", "description": "Workspace custom skill" }
                                ]
                            }
                        }
                    }),
                );
            }
            "session/set_config_option" => {
                let config_id = params["configId"].as_str().unwrap_or("");
                let value = params["value"].as_str().unwrap_or("");
                if value == "invalid/model"
                    || (config_id == "mode" && value == "invalid-mode")
                    || (config_id == "effort"
                        && value == "max"
                        && state.lock().unwrap().model == "opencode/deepseek-v4.1-flash-free")
                {
                    if let Some(id) = id {
                        send_json(
                            &out,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": format!("Unsupported {config_id} {value}") }
                            }),
                        );
                    }
                    continue;
                }
                let cfg = {
                    let mut st = state.lock().unwrap();
                    match config_id {
                        "model" => {
                            st.model = value.to_string();
                            if std::env::var_os(FAKE_WP112_ENV).is_some() {
                                if st.model == "openai/gpt-5.3-codex" && st.effort == "max" {
                                    st.effort = "xhigh".into();
                                } else if st.model == "local/fast-chat" {
                                    st.effort = "default".into();
                                }
                            }
                        }
                        "effort" | "variant" => st.effort = value.to_string(),
                        "mode" | "agent" => st.mode = value.to_string(),
                        _ => {}
                    }
                    build_config_options(&st)
                };
                if let Some(id) = id {
                    send_json(
                        &out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "configOptions": cfg }
                        }),
                    );
                }
            }
            "session/set_model" => {
                let model_id = params["modelId"].as_str().unwrap_or("");
                if model_id == "invalid/model" {
                    if let Some(id) = id {
                        send_json(
                            &out,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": "Unknown model invalid/model" }
                            }),
                        );
                    }
                    continue;
                }
                state.lock().unwrap().model = model_id.to_string();
                if let Some(id) = id {
                    send_json(&out, &json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
            }
            "session/set_mode" => {
                let mode_id = params["modeId"].as_str().unwrap_or("");
                if mode_id == "invalid-mode" {
                    if let Some(id) = id {
                        send_json(
                            &out,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": -32602, "message": "Unsupported mode invalid-mode" }
                            }),
                        );
                    }
                    continue;
                }
                state.lock().unwrap().mode = mode_id.to_string();
                if let Some(id) = id {
                    send_json(&out, &json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
            }
            "session/resume" => {
                let sid = params["sessionId"]
                    .as_str()
                    .unwrap_or("ses_fake_opencode_1");
                let cwd = params["cwd"].as_str().unwrap_or("").to_string();
                // Simulate fresh process reset to defaults so configure_session must re-apply.
                let cfg = {
                    let mut st = state.lock().unwrap();
                    st.model = "opencode/deepseek-v4.1-flash-free".into();
                    st.effort = "default".into();
                    st.mode = "build".into();
                    st.cwd = cwd;
                    build_config_options(&st)
                };
                if let Some(id) = id {
                    send_json(
                        &out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": sid,
                                "configOptions": cfg
                            }
                        }),
                    );
                }
            }
            "session/fork" => {
                if let Some(id) = id {
                    let cfg = build_config_options(&state.lock().unwrap());
                    send_json(
                        &out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": "ses_fake_opencode_fork_2",
                                "configOptions": cfg
                            }
                        }),
                    );
                }
            }
            "session/list" => {
                let cursor = params.get("cursor").and_then(Value::as_str);
                let result = if cursor.is_none() {
                    json!({
                        "sessions": [{
                            "sessionId": "ses_hist_1",
                            "cwd": history_cwd,
                            "title": "重构登录鉴权中间件",
                            "updatedAt": "2026-12-07T12:25:22.503Z"
                        }],
                        "nextCursor": "page-2"
                    })
                } else {
                    json!({
                        "sessions": [{
                            "sessionId": "ses_hist_2",
                            "cwd": "D:\\other-workspace",
                            "title": "其他目录会话",
                            "updatedAt": "2026-12-06T09:00:00.000Z"
                        }]
                    })
                };
                if let Some(id) = id {
                    send_json(
                        &out,
                        &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                    );
                }
            }
            "session/load" => {
                let sid = params["sessionId"].as_str().unwrap_or("ses_hist_1");
                send_json(
                    &out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "user_message_chunk",
                                "content": { "type": "text", "text": "帮我检查鉴权代码" }
                            }
                        }
                    }),
                );
                send_json(
                    &out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_thought_chunk",
                                "content": { "type": "text", "text": "检查中..." }
                            }
                        }
                    }),
                );
                send_json(
                    &out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": "已完成鉴权中间件检查。" }
                            }
                        }
                    }),
                );
                let cfg = json!([
                    {
                        "id": "model",
                        "category": "model",
                        "currentValue": "opencode/flint-40b-free",
                        "options": [{ "value": "opencode/flint-40b-free", "name": "OpenCode API / Flint 40B Free" }]
                    }
                ]);
                if let Some(id) = id {
                    send_json(
                        &out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": sid,
                                "configOptions": cfg
                            }
                        }),
                    );
                }
            }
            "session/cancel" => {
                state.lock().unwrap().cancel_requested = true;
            }
            "session/prompt" => {
                let sid = params["sessionId"].as_str().unwrap_or("").to_string();
                let prompt_text = params["prompt"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|b| b.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let out_clone = Arc::clone(&out);
                let state_clone = Arc::clone(&state);
                let req_id = id.clone();

                // Spawn worker so stdin loop stays responsive to `session/cancel` and
                // permission responses while the prompt is in flight.
                std::thread::spawn(move || {
                    if prompt_text == "WP66_CONTEXT" {
                        std::thread::sleep(Duration::from_secs(8));
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0", "method": "session/update",
                                "params": { "sessionId": sid, "update": {
                                    "sessionUpdate": "usage_update", "used": 120, "size": 1000
                                }}
                            }),
                        );
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0", "id": req_id,
                                "result": { "stopReason": "end_turn", "usage": {
                                    "inputTokens": 120, "outputTokens": 9
                                }}
                            }),
                        );
                        return;
                    }
                    if prompt_text.contains("SLOW_CANCEL") {
                        state_clone.lock().unwrap().cancel_requested = false;
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": { "type": "text", "text": "streaming-start..." }
                                    }
                                }
                            }),
                        );
                        let start = std::time::Instant::now();
                        while start.elapsed() < Duration::from_secs(5) {
                            if state_clone.lock().unwrap().cancel_requested {
                                if let Some(id) = req_id {
                                    send_json(
                                        &out_clone,
                                        &json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "stopReason": "cancelled" }
                                        }),
                                    );
                                }
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        if let Some(id) = req_id {
                            send_json(
                                &out_clone,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "stopReason": "end_turn" }
                                }),
                            );
                        }
                        return;
                    }

                    if prompt_text.contains("NEED_QUESTION") {
                        let supports_form = state_clone.lock().unwrap().supports_elicitation_form;
                        if !supports_form {
                            if let Some(id) = req_id {
                                send_json(
                                    &out_clone,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "error": {
                                            "code": -32000,
                                            "message": "The question couldn't be shown to the user in this client"
                                        }
                                    }),
                                );
                            }
                            return;
                        }

                        {
                            let mut st = state_clone.lock().unwrap();
                            st.pending_elicit_id = Some(json!("oc-elicit-1"));
                            st.pending_elicit_result = None;
                        }
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": "oc-elicit-1",
                                "method": "elicitation/create",
                                "params": {
                                    "sessionId": sid,
                                    "mode": "form",
                                    "toolCallId": "tc-question-1",
                                    "message": "请回答以下 3 个问题以继续",
                                    "requestedSchema": {
                                        "type": "object",
                                        "properties": {
                                            "q0": {
                                                "type": "string",
                                                "title": "部署目标",
                                                "description": "本次变更部署到哪个环境？",
                                                "oneOf": [
                                                    { "const": "Staging", "title": "(Recommended) Staging", "description": "预发布环境" },
                                                    { "const": "Production", "title": "Production", "description": "生产环境" }
                                                ]
                                            },
                                            "q0_custom": {
                                                "type": "string",
                                                "title": "自定义部署目标"
                                            },
                                            "q1": {
                                                "type": "array",
                                                "title": "验证范围",
                                                "description": "需要执行哪些验证项？",
                                                "items": {
                                                    "anyOf": [
                                                        { "const": "unit", "title": "单元测试" },
                                                        { "const": "integration", "title": "集成测试" },
                                                        { "const": "lint", "title": "静态检查" }
                                                    ]
                                                }
                                            },
                                            "q1_custom": {
                                                "type": "string",
                                                "title": "自定义验证项"
                                            },
                                            "q2": {
                                                "type": "string",
                                                "title": "合入策略",
                                                "description": "测试通过后是否立即合入？",
                                                "oneOf": [
                                                    { "const": "wait", "title": "等待人工确认" },
                                                    { "const": "merge", "title": "立即合入" }
                                                ]
                                            }
                                        },
                                        "required": ["q2"]
                                    }
                                }
                            }),
                        );

                        let wait_start = std::time::Instant::now();
                        let mut elicit_reply = Value::Null;
                        while wait_start.elapsed() < Duration::from_secs(5) {
                            if let Some(res) =
                                state_clone.lock().unwrap().pending_elicit_result.take()
                            {
                                elicit_reply = res;
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(15));
                        }

                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "agent_message_chunk",
                                        "content": {
                                            "type": "text",
                                            "text": format!("QUESTION_REPLY={}", serde_json::to_string(&elicit_reply).unwrap())
                                        }
                                    }
                                }
                            }),
                        );
                        if let Some(id) = req_id {
                            send_json(
                                &out_clone,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "stopReason": "end_turn" }
                                }),
                            );
                        }
                        return;
                    }

                    if prompt_text.contains("TRIGGER_COMPACTION") {
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "compaction_start",
                                        "reason": "overflow",
                                        "tokensBefore": 140000
                                    }
                                }
                            }),
                        );
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "compaction_end",
                                        "result": {
                                            "tokensBefore": 140000,
                                            "tokensAfter": 28000,
                                            "summary": "Kept active refactor context"
                                        }
                                    }
                                }
                            }),
                        );
                    }

                    // Thought stream
                    send_json(
                        &out_clone,
                        &json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": sid,
                                "update": {
                                    "sessionUpdate": "agent_thought_chunk",
                                    "content": { "type": "text", "text": "planning edit..." }
                                }
                            }
                        }),
                    );

                    // Tool call + permission request when prompt asks for approval
                    let mut perm_outcome = "none".to_string();
                    if prompt_text.contains("NEED_PERMISSION") {
                        let cwd_path = PathBuf::from(&state_clone.lock().unwrap().cwd);
                        let edited_file = cwd_path.join("hello.txt");
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "tool_call",
                                        "toolCallId": "tc-edit-1",
                                        "title": "Edit hello.txt",
                                        "kind": "edit",
                                        "status": "pending",
                                        "rawInput": { "path": "hello.txt" }
                                    }
                                }
                            }),
                        );
                        {
                            let mut st = state_clone.lock().unwrap();
                            st.pending_perm_id = Some(json!(9001));
                            st.pending_perm_outcome = None;
                        }
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": 9001,
                                "method": "session/request_permission",
                                "params": {
                                    "sessionId": sid,
                                    "toolCall": {
                                        "toolCallId": "tc-edit-1",
                                        "title": "Edit hello.txt",
                                        "kind": "edit",
                                        "rawInput": { "path": "hello.txt" }
                                    },
                                    "options": [
                                        { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                                        { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                                    ]
                                }
                            }),
                        );

                        let wait_start = std::time::Instant::now();
                        while wait_start.elapsed() < Duration::from_secs(5) {
                            if let Some(outcome) =
                                state_clone.lock().unwrap().pending_perm_outcome.take()
                            {
                                perm_outcome = outcome;
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(15));
                        }

                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "method": "session/update",
                                "params": {
                                    "sessionId": sid,
                                    "update": {
                                        "sessionUpdate": "tool_call_update",
                                        "toolCallId": "tc-edit-1",
                                        "status": if perm_outcome == "allow_once" { "completed" } else { "failed" },
                                        "content": [{
                                            "type": "diff",
                                            "path": edited_file.to_string_lossy(),
                                            "oldText": "old\n",
                                            "newText": "new\n"
                                        }]
                                    }
                                }
                            }),
                        );
                    }

                    let summary = {
                        let st = state_clone.lock().unwrap();
                        format!(
                            "model={};effort={};mode={};perm={perm_outcome}",
                            st.model, st.effort, st.mode
                        )
                    };

                    send_json(
                        &out_clone,
                        &json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": sid,
                                "update": {
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": { "type": "text", "text": summary }
                                }
                            }
                        }),
                    );
                    send_json(
                        &out_clone,
                        &json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": sid,
                                "update": {
                                    "sessionUpdate": "session_info_update",
                                    "title": "OpenCode 集成测试会话"
                                }
                            }
                        }),
                    );
                    if let Some(id) = req_id {
                        send_json(
                            &out_clone,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": { "stopReason": "end_turn" }
                            }),
                        );
                    }
                });
            }
            "session/close" => {
                if let Some(id) = id {
                    send_json(&out, &json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
            }
            _ => {
                if let Some(id) = id {
                    send_json(&out, &json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
            }
        }
    }
}

async fn drain_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut stop: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "timeout waiting for event; collected {out:?}"
        );
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("timeout waiting for event")
            .expect("sink closed");
        let done = stop(&msg.event);
        out.push(msg);
        if done {
            return out;
        }
    }
}

fn collect_text(msgs: &[SinkMessage]) -> String {
    msgs.iter()
        .filter_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn main() {
    if std::env::var_os(FAKE_ENV).is_some() {
        run_fake_cli();
        return;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();

    rt.block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let workspace_dir = dir.path().join("测试 工作区");
        std::fs::create_dir_all(&workspace_dir).unwrap();
        let exe = std::env::current_exe().unwrap();

        // 1. Probe error classification: NotLoggedIn and Error.
        let unauth_provider = opencode_provider_with_config(
            OpenCodeConfig::new().with_executable(&exe).with_env(vec![
                (FAKE_ENV.into(), "1".into()),
                (FAKE_MODE_ENV.into(), "not_logged_in".into()),
            ]),
            AcpPoolConfig::default(),
        );
        let unauth_info = unauth_provider.probe().await;
        assert_eq!(unauth_info.status, ProviderStatus::NotLoggedIn);
        assert_eq!(unauth_info.version.as_deref(), Some("2.4.5"));
        assert!(
            unauth_info
                .status_detail
                .as_deref()
                .unwrap_or("")
                .contains("opencode auth login")
        );

        let err_provider = opencode_provider_with_config(
            OpenCodeConfig::new().with_executable(&exe).with_env(vec![
                (FAKE_ENV.into(), "1".into()),
                (FAKE_MODE_ENV.into(), "error".into()),
            ]),
            AcpPoolConfig::default(),
        );
        let err_info = err_provider.probe().await;
        assert_eq!(err_info.status, ProviderStatus::Error);

        // 2. Ready probe + list_models.
        let database_dir = dir.path().join("opencode");
        std::fs::create_dir_all(&database_dir).unwrap();
        let database = rusqlite::Connection::open(database_dir.join("opencode.db")).unwrap();
        database.execute_batch("PRAGMA journal_mode = WAL;
            CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);").unwrap();
        let provider = opencode_provider_with_config(
            OpenCodeConfig::new().with_executable(&exe).with_env(vec![
                (FAKE_ENV.into(), "1".into()),
                (FAKE_MODE_ENV.into(), "ready".into()),
                ("XDG_DATA_HOME".into(), dir.path().to_string_lossy().into_owned()),
                (
                    FAKE_HISTORY_CWD_ENV.into(),
                    workspace_dir.to_string_lossy().into_owned(),
                ),
            ]),
            AcpPoolConfig {
                process_mode: ProcessMode::Shared,
                idle_timeout: Duration::from_secs(10),
                request_timeout: Duration::from_secs(10),
                shutdown_grace: Duration::from_secs(2),
                process_log_dir: Some(dir.path().join("proc-logs")),
            },
        );

        let ready_info = provider.probe().await;
        assert_eq!(ready_info.status, ProviderStatus::Ready);
        assert_eq!(ready_info.version.as_deref(), Some("2.4.5"));
        assert!(ready_info.capabilities.load_session);
        assert!(ready_info.capabilities.set_model);
        assert!(ready_info.capabilities.set_mode);
        assert!(ready_info.capabilities.images);
        assert!(ready_info.capabilities.slash_commands);
        assert!(ready_info.capabilities.plan);
        assert!(!ready_info.capabilities.usage);

        let initial_models = provider.list_models().await.unwrap();
        assert_eq!(initial_models.len(), 3);
        assert_eq!(initial_models[1].id, "opencode/deepseek-v4.1-flash-free");
        assert_eq!(
            initial_models[1].efforts,
            vec![Effort::Low, Effort::High, Effort::Max]
        );

        // 2b. Cold-start `list_commands` returns OpenCode built-in defaults before any live session starts.
        let cold_cmds = provider.list_commands(Some(&workspace_dir)).await.unwrap();
        let cold_names: Vec<&str> = cold_cmds.iter().map(|c| c.name.as_str()).collect();
        for expected in [
            "init",
            "review",
            "compact",
            "goal",
            "automation",
            "opencode",
            "report",
            "browser",
        ] {
            assert!(
                cold_names.contains(&expected),
                "cold OpenCode list_commands missing `{expected}`: {cold_names:?}"
            );
        }

        // 3. Start session with model/effort/mode -> live configOptions enrich model cache & commands.
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let make_spec1 = || SessionSpec {
            task_id: "opencode-task-1".into(),
            cwd: workspace_dir.clone(),
            additional_dirs: Vec::new(),
            model: Some("opencode/big-pickle".into()),
            mode: Some("plan".into()),
            effort: Some(Effort::Low),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("raw-1.jsonl"),
        };
        let session = provider
            .start(make_spec1(), EventSink::new("opencode-task-1".into(), tx1))
            .await
            .unwrap();
        assert_eq!(session.provider_session_id(), "ses_fake_opencode_1");

        let startup = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::SessionStarted { .. })
        })
        .await;
        assert!(startup.iter().any(|m| matches!(
            &m.event,
            TaskEvent::SessionStarted {
                current_model: Some(model),
                current_mode: Some(mode),
                modes,
                ..
            } if model == "opencode/big-pickle" && mode == "plan" && modes.len() == 2
        )));

        // Live configOptions should have enriched cached display names.
        let enriched_models = provider.list_models().await.unwrap();
        assert_eq!(
            enriched_models
                .iter()
                .find(|m| m.id == "opencode/big-pickle")
                .unwrap()
                .display_name,
            "OpenCode API / Big Pickle"
        );

        // `available_commands_update` may arrive before `SessionStarted`
        // (already captured in `startup`) or shortly afterward.
        if !startup
            .iter()
            .any(|m| matches!(m.event, TaskEvent::CommandsAvailable { .. }))
        {
            let _cmd_ev = drain_until(&mut rx1, Duration::from_secs(3), |ev| {
                matches!(ev, TaskEvent::CommandsAvailable { .. })
            })
            .await;
        }
        let cached_cmds = provider.list_commands(Some(&workspace_dir)).await.unwrap();
        let cached_names: Vec<&str> = cached_cmds.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(cached_names, vec!["compact", "review", "custom-skill"]);

        // 3b. OpenCode 2.5.1 `elicitation/create` 3-question roundtrip (single+_custom, multi+_custom, strict single)
        //     plus dismissed cancel roundtrip keeping the session alive.
        session
            .prompt(
                "turn-question-accept".into(),
                vec![ContentBlock::Text {
                    text: "NEED_QUESTION accept".into(),
                }],
            )
            .await
            .unwrap();
        let until_q = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::QuestionRequested { .. })
        })
        .await;
        let (q_req_id, q_items) = until_q
            .iter()
            .find_map(|m| match &m.event {
                TaskEvent::QuestionRequested {
                    request_id,
                    item_id,
                    title,
                    mode,
                    questions,
                } => {
                    assert_eq!(item_id.as_deref(), Some("tc-question-1"));
                    assert_eq!(title.as_deref(), Some("请回答以下 3 个问题以继续"));
                    assert_eq!(*mode, QuestionReplyMode::BlockingRpc);
                    Some((request_id.clone(), questions.clone()))
                }
                _ => None,
            })
            .expect("expected QuestionRequested from OpenCode elicitation/create");

        assert_eq!(
            q_items.len(),
            3,
            "companion *_custom fields must merge into their parent questions: {q_items:?}"
        );
        assert_eq!(q_items[0].id, "q0");
        assert_eq!(q_items[0].header.as_deref(), Some("部署目标"));
        assert_eq!(q_items[0].prompt, "本次变更部署到哪个环境？");
        assert!(!q_items[0].multi_select && q_items[0].allow_other);
        assert!(q_items[0].options[0].recommended);

        assert_eq!(q_items[1].id, "q1");
        assert!(q_items[1].multi_select && q_items[1].allow_other);

        assert_eq!(q_items[2].id, "q2");
        assert!(!q_items[2].multi_select && !q_items[2].allow_other);

        session
            .respond_question(
                &q_req_id,
                vec![
                    QuestionAnswer {
                        question_id: "q0".into(),
                        selected_option_ids: vec![],
                        selected_labels: vec![],
                        custom_text: Some("canary-shanghai".into()),
                    },
                    QuestionAnswer {
                        question_id: "q1".into(),
                        selected_option_ids: vec!["unit".into(), "lint".into()],
                        selected_labels: vec![],
                        custom_text: Some("bench".into()),
                    },
                    QuestionAnswer {
                        question_id: "q2".into(),
                        selected_option_ids: vec!["wait".into()],
                        selected_labels: vec!["等待人工确认".into()],
                        custom_text: None,
                    },
                ],
                false,
            )
            .await
            .unwrap();

        let q_done = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        let q_text = collect_text(&q_done);
        let q_reply: Value = serde_json::from_str(
            q_text
                .strip_prefix("QUESTION_REPLY=")
                .expect("QUESTION_REPLY prefix"),
        )
        .unwrap();
        assert_eq!(q_reply["action"], "accept");
        assert!(q_reply["content"].get("q0").is_none());
        assert_eq!(q_reply["content"]["q0_custom"], "canary-shanghai");
        assert_eq!(q_reply["content"]["q1"], json!(["unit", "lint"]));
        assert_eq!(q_reply["content"]["q1_custom"], "bench");
        assert_eq!(q_reply["content"]["q2"], "wait");

        // Dismissed questionnaire replies `{ "action": "cancel" }` and preserves live session.
        session
            .prompt(
                "turn-question-cancel".into(),
                vec![ContentBlock::Text {
                    text: "NEED_QUESTION cancel".into(),
                }],
            )
            .await
            .unwrap();
        let until_q_cancel = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::QuestionRequested { .. })
        })
        .await;
        let q_cancel_id = until_q_cancel
            .iter()
            .find_map(|m| match &m.event {
                TaskEvent::QuestionRequested { request_id, .. } => Some(request_id.clone()),
                _ => None,
            })
            .unwrap();
        session
            .respond_question(&q_cancel_id, vec![], true)
            .await
            .unwrap();
        let q_cancel_done = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert_eq!(
            collect_text(&q_cancel_done),
            r#"QUESTION_REPLY={"action":"cancel"}"#
        );

        // 4. Prompt with thought stream, tool call, permission approval, file diff, and title suggestion.
        session
            .prompt(
                "turn-1".into(),
                vec![ContentBlock::Text {
                    text: "NEED_PERMISSION update hello.txt".into(),
                }],
            )
            .await
            .unwrap();

        let until_perm = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::PermissionRequested { .. })
        })
        .await;
        assert!(
            until_perm
                .iter()
                .any(|m| matches!(m.event, TaskEvent::ReasoningDelta { .. }))
        );
        let (req_id, allow_opt) = until_perm
            .iter()
            .find_map(|m| match &m.event {
                TaskEvent::PermissionRequested {
                    request_id,
                    options,
                    ..
                } => {
                    let allow = options
                        .iter()
                        .find(|o| o.kind == PermissionKind::AllowOnce)?;
                    Some((request_id.clone(), allow.id.clone()))
                }
                _ => None,
            })
            .expect("expected PermissionRequested with AllowOnce");

        session
            .respond_permission(&req_id, &allow_opt)
            .await
            .unwrap();

        let turn1_rest = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert!(turn1_rest.iter().any(|m| matches!(
            &m.event,
            TaskEvent::ToolCallUpdated {
                status: ToolStatus::Completed,
                ..
            }
        )));
        assert!(turn1_rest.iter().any(|m| matches!(
            &m.event,
            TaskEvent::FileChanged {
                path,
                change: FileChangeKind::Modified,
                ..
            } if path == "hello.txt"
        )));
        assert!(turn1_rest.iter().any(|m| matches!(
            &m.event,
            TaskEvent::TitleSuggested { title } if title == "OpenCode 集成测试会话"
        )));
        assert_eq!(
            collect_text(&turn1_rest),
            "model=opencode/big-pickle;effort=low;mode=plan;perm=allow_once"
        );

        // 5. Runtime switches: set_model, set_mode, set_effort (Max -> "max", Medium -> "high", None -> "default").
        session.set_model("opencode/flint-40b-free").await.unwrap();
        session.set_mode("build").await.unwrap();
        session.set_effort(Some(Effort::Max)).await.unwrap();
        session
            .prompt(
                "turn-2".into(),
                vec![ContentBlock::Text {
                    text: "check state".into(),
                }],
            )
            .await
            .unwrap();
        let turn2 = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert_eq!(
            collect_text(&turn2),
            "model=opencode/flint-40b-free;effort=max;mode=build;perm=none"
        );

        session.set_effort(Some(Effort::Medium)).await.unwrap();
        session
            .prompt(
                "turn-3".into(),
                vec![ContentBlock::Text {
                    text: "check medium fallback".into(),
                }],
            )
            .await
            .unwrap();
        let turn3 = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert!(turn3.iter().any(|m| matches!(&m.event,
            TaskEvent::Notice { level: NoticeLevel::Info, message }
                if message == "OpenCode · effort medium → high")));
        assert_eq!(
            collect_text(&turn3),
            "model=opencode/flint-40b-free;effort=high;mode=build;perm=none"
        );

        session.set_effort(None).await.unwrap();
        session
            .prompt(
                "turn-4".into(),
                vec![ContentBlock::Text {
                    text: "check default reset".into(),
                }],
            )
            .await
            .unwrap();
        let turn4 = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert_eq!(
            collect_text(&turn4),
            "model=opencode/flint-40b-free;effort=default;mode=build;perm=none"
        );

        // 6. Cancel mid-stream -> StopReason::Cancelled.
        session
            .prompt(
                "turn-cancel".into(),
                vec![ContentBlock::Text {
                    text: "SLOW_CANCEL".into(),
                }],
            )
            .await
            .unwrap();
        let _first = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::MessageDelta { .. })
        })
        .await;
        session.cancel().await.unwrap();
        let cancel_done = drain_until(&mut rx1, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert!(cancel_done.iter().any(|m| matches!(
            &m.event,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::Cancelled,
                ..
            }
        )));

        // A WAL row written during the prompt is visible before ACP's final usage arrives.
        session.prompt("turn-context".into(), vec![ContentBlock::Text {
            text: "WP66_CONTEXT".into(),
        }]).await.unwrap();
        let created = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        database.execute(
            "INSERT INTO message VALUES ('msg-live', ?1, ?2, ?3)",
            rusqlite::params![session.provider_session_id(), created,
                r#"{"role":"assistant","time":{"completed":123},"tokens":{"input":50,"output":6,"reasoning":2,"cache":{"read":30,"write":10}}}"#],
        ).unwrap();
        let events = drain_until(&mut rx1, Duration::from_secs(14), |ev| matches!(ev, TaskEvent::TurnCompleted { .. })).await;
        let mut context = events.iter().filter_map(|msg| match &msg.event {
            TaskEvent::ContextUpdated { used_tokens, context_window, .. } => Some((*used_tokens, *context_window)),
            _ => None,
        });
        assert_eq!(context.next(), Some((90, 0)));
        assert_eq!(context.next(), Some((120, 1000)));
        assert_eq!(context.next(), None);
        assert!(matches!(&events.last().unwrap().event,
            TaskEvent::TurnCompleted { usage: Some(usage), .. } if usage.input == 120 && usage.output == 9));

        // 7. Native fork_session.
        let forked_id = provider
            .fork_session(&make_spec1(), "ses_fake_opencode_1")
            .await
            .unwrap();
        assert_eq!(forked_id.as_deref(), Some("ses_fake_opencode_fork_2"));

        // 8. Graceful degradation to Warning Notice when configure_session fails an invalid model.
        let (tx_bad, mut rx_bad) = mpsc::unbounded_channel();
        let bad_spec = SessionSpec {
            task_id: "opencode-bad-model".into(),
            cwd: workspace_dir.clone(),
            additional_dirs: Vec::new(),
            model: Some("invalid/model".into()),
            mode: Some("build".into()),
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("raw-bad.jsonl"),
        };
        let bad_session = provider
            .start(
                bad_spec,
                EventSink::new("opencode-bad-model".into(), tx_bad),
            )
            .await
            .unwrap();
        let bad_startup = drain_until(&mut rx_bad, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::Notice { .. })
        })
        .await;
        assert!(bad_startup.iter().any(|m| matches!(
            &m.event,
            TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message
            } if message.contains("invalid/model")
        )));
        // Live runtime rejections for model, mode, and effort must also return Err and emit
        // recognizable Warning notices.
        assert!(bad_session.set_model("invalid/model").await.is_err());
        assert!(bad_session.set_mode("invalid-mode").await.is_err());
        assert!(bad_session.set_effort(Some(Effort::Max)).await.is_err());
        let mut saw_live_model_warn = false;
        let mut saw_live_mode_warn = false;
        let mut saw_live_effort_warn = false;
        while let Ok(msg) = rx_bad.try_recv() {
            if let TaskEvent::Notice {
                level: NoticeLevel::Warning,
                message,
            } = msg.event
            {
                if message.contains("设置 OpenCode 模型 `invalid/model` 失败") {
                    saw_live_model_warn = true;
                }
                if message.contains("设置 OpenCode 模式 `invalid-mode` 失败") {
                    saw_live_mode_warn = true;
                }
                if message.contains("设置 OpenCode 思考强度 `max` 失败") {
                    saw_live_effort_warn = true;
                }
            }
        }
        assert!(saw_live_model_warn);
        assert!(saw_live_mode_warn);
        assert!(saw_live_effort_warn);
        bad_session.shutdown().await.unwrap();

        // 9. Cross-process resume re-applies persisted model/effort/mode.
        session.shutdown().await.unwrap();
        provider.shutdown_pool().await;

        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let resume_spec = SessionSpec {
            task_id: "opencode-task-1".into(),
            cwd: workspace_dir.clone(),
            additional_dirs: Vec::new(),
            model: Some("opencode/flint-40b-free".into()),
            mode: Some("plan".into()),
            effort: Some(Effort::XHigh),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("raw-resume.jsonl"),
        };
        let resumed = provider
            .resume(
                resume_spec,
                "ses_fake_opencode_1",
                EventSink::new("opencode-task-1".into(), tx2),
            )
            .await
            .unwrap();
        assert_eq!(resumed.provider_session_id(), "ses_fake_opencode_1");
        resumed
            .prompt(
                "turn-resumed".into(),
                vec![ContentBlock::Text {
                    text: "after resume".into(),
                }],
            )
            .await
            .unwrap();
        let turn_resumed = drain_until(&mut rx2, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert!(turn_resumed.iter().any(|m| matches!(&m.event,
            TaskEvent::Notice { level: NoticeLevel::Info, message }
                if message == "OpenCode · effort xhigh → max")));
        assert_eq!(
            collect_text(&turn_resumed),
            "model=opencode/flint-40b-free;effort=max;mode=plan;perm=none"
        );
        resumed.shutdown().await.unwrap();

        // 10. External session discovery (with pagination & Windows 8.3 short-path-safe compare)
        //     and history replay via `session/load`.
        assert!(provider.supports_external_sessions());
        let all_external = provider.list_external_sessions(None).await.unwrap();
        assert_eq!(all_external.len(), 2);
        assert_eq!(all_external[0].provider, "opencode");
        assert_eq!(all_external[0].source.as_deref(), Some("opencode"));
        assert_eq!(all_external[0].provider_session_id, "ses_hist_1");
        assert_eq!(all_external[0].title, "重构登录鉴权中间件");
        assert_eq!(all_external[0].updated_at, Some(1_796_646_322_503));
        assert_eq!(
            normalize_path_for_compare(Path::new(all_external[0].cwd.as_deref().unwrap())),
            normalize_path_for_compare(&workspace_dir)
        );

        let filtered = provider
            .list_external_sessions(Some(&workspace_dir))
            .await
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].provider_session_id, "ses_hist_1");

        let history = provider
            .load_external_history("ses_hist_1", &workspace_dir)
            .await
            .unwrap();
        assert_eq!(history.model.as_deref(), Some("opencode/flint-40b-free"));
        assert!(history.events.iter().any(|(_, ev)| matches!(
            ev,
            TaskEvent::MessageDelta { text, .. } if text.contains("已完成鉴权中间件检查")
        )));
        assert!(history.events.iter().any(|(_, ev)| matches!(
            ev,
            TaskEvent::ReasoningDelta { text, .. } if text.contains("检查中")
        )));

        provider.shutdown_pool().await;

        // 11. WP-112: Custom project agents (`id: "agent"`), dynamic per-model efforts on
        //     `set_model` with structured WP-106 degradation notices, and compaction notices.
        let wp112_provider = opencode_provider_with_config(
            OpenCodeConfig::new().with_executable(&exe).with_env(vec![
                (FAKE_ENV.into(), "1".into()),
                (FAKE_MODE_ENV.into(), "ready".into()),
                (FAKE_WP112_ENV.into(), "1".into()),
            ]),
            AcpPoolConfig {
                process_mode: ProcessMode::Shared,
                idle_timeout: Duration::from_secs(10),
                request_timeout: Duration::from_secs(10),
                shutdown_grace: Duration::from_secs(2),
                process_log_dir: Some(dir.path().join("proc-logs-wp112")),
            },
        );
        let _ = wp112_provider.list_models().await.unwrap();

        let (tx_w, mut rx_w) = mpsc::unbounded_channel();
        let wp112_spec = SessionSpec {
            task_id: "opencode-wp112".into(),
            cwd: workspace_dir.clone(),
            additional_dirs: Vec::new(),
            model: Some("opencode/big-pickle".into()),
            mode: Some("security-reviewer".into()),
            effort: Some(Effort::Max),
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("raw-wp112.jsonl"),
        };
        let wp112_session = wp112_provider
            .start(
                wp112_spec,
                EventSink::new("opencode-wp112".into(), tx_w),
            )
            .await
            .unwrap();

        let wp112_startup = drain_until(&mut rx_w, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::SessionStarted { .. })
        })
        .await;
        // All 4 modes (including custom `security-reviewer` and `docs-writer`) must pass through verbatim.
        assert!(wp112_startup.iter().any(|m| matches!(
            &m.event,
            TaskEvent::SessionStarted {
                current_mode: Some(mode),
                modes,
                ..
            } if mode == "security-reviewer"
                && modes.len() == 4
                && modes.iter().any(|item| item.id == "security-reviewer")
                && modes.iter().any(|item| item.id == "docs-writer")
        )));
        let cached_modes = wp112_provider.flavor().cached_modes().unwrap();
        assert_eq!(cached_modes.len(), 4);
        assert!(cached_modes.iter().any(|m| m.id == "security-reviewer"));

        // Runtime switch to another custom agent mode via `id: "agent"` configOption.
        wp112_session.set_mode("docs-writer").await.unwrap();

        // Switch model from `big-pickle` (effort=max) -> `openai/gpt-5.3-codex` (variant=[low, medium, high, xhigh], clamps max -> xhigh).
        wp112_session
            .set_model("openai/gpt-5.3-codex")
            .await
            .unwrap();
        let after_codex_models = wp112_provider.list_models().await.unwrap();
        assert_eq!(
            after_codex_models
                .iter()
                .find(|m| m.id == "openai/gpt-5.3-codex")
                .unwrap()
                .efforts,
            vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh]
        );
        assert_eq!(
            after_codex_models
                .iter()
                .find(|m| m.id == "opencode/big-pickle")
                .unwrap()
                .efforts,
            vec![Effort::Low, Effort::High, Effort::Max]
        );

        // Switch model from `openai/gpt-5.3-codex` (effort=xhigh) -> `local/fast-chat` (no effort option -> drops to [] & emits degradation notice).
        wp112_session.set_model("local/fast-chat").await.unwrap();
        let after_fast_models = wp112_provider.list_models().await.unwrap();
        assert!(
            after_fast_models
                .iter()
                .find(|m| m.id == "local/fast-chat")
                .unwrap()
                .efforts
                .is_empty()
        );

        // Prompt triggering compaction updates -> verify structured degradation notices + compaction notices + custom mode!
        wp112_session
            .prompt(
                "turn-wp112-compact".into(),
                vec![ContentBlock::Text {
                    text: "TRIGGER_COMPACTION".into(),
                }],
            )
            .await
            .unwrap();
        let wp112_events = drain_until(&mut rx_w, Duration::from_secs(5), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        assert!(wp112_events.iter().any(|m| matches!(
            &m.event,
            TaskEvent::Notice { level: NoticeLevel::Info, message }
                if message == "OpenCode · effort max → xhigh"
        )));
        assert!(wp112_events.iter().any(|m| matches!(
            &m.event,
            TaskEvent::Notice { level: NoticeLevel::Info, message }
                if message == "OpenCode · effort xhigh → default"
        )));
        assert!(wp112_events.iter().any(|m| matches!(
            &m.event,
            TaskEvent::Notice { level: NoticeLevel::Info, message }
                if message.contains("OpenCode 上下文超限") && message.contains("140000")
        )));
        assert!(wp112_events.iter().any(|m| matches!(
            &m.event,
            TaskEvent::Notice { level: NoticeLevel::Info, message }
                if message.contains("140000")
                    && message.contains("28000")
                    && message.contains("Kept active refactor context")
        )));
        assert_eq!(
            collect_text(&wp112_events),
            "model=local/fast-chat;effort=default;mode=docs-writer;perm=none"
        );

        wp112_session.shutdown().await.unwrap();
        wp112_provider.shutdown_pool().await;
    });
}
