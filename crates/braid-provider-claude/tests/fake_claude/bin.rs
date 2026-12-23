//! Offline test double implementing Claude Code 2.1.341's CLI & bidirectional
//! `stream-json` JSONL protocol for `braid-provider-claude` integration tests.

use std::fs::OpenOptions;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

struct FakeState {
    session_id: String,
    is_fork: bool,
    model: String,
    mode: String,
    max_thinking_tokens: Option<u64>,
    turn_counter: u64,
}

fn emit(out: &Arc<Mutex<io::Stdout>>, value: &Value) {
    let mut guard = out.lock().unwrap();
    let line = serde_json::to_string(value).unwrap();
    let _ = writeln!(guard, "{line}");
    let _ = guard.flush();
}

fn log_argv_if_requested(args: &[String]) {
    if let Ok(path) = std::env::var("FAKE_CLAUDE_ARGV_LOG")
        && !path.trim().is_empty()
        && let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path)
    {
        let _ = writeln!(file, "{}", serde_json::to_string(args).unwrap());
    }
}

fn run_fake_ssh_shim() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(split) = args.iter().position(|arg| arg == "--") else {
        eprintln!("fake_ssh: missing '--' option terminator in {args:?}");
        return 255;
    };
    if !args[..split]
        .windows(2)
        .any(|pair| pair == ["-o", "BatchMode=yes"])
    {
        eprintln!("fake_ssh: expected -o BatchMode=yes");
        return 255;
    }
    if args.len() != split + 3 {
        eprintln!("fake_ssh: expected host and remote command after '--'");
        return 255;
    }
    let host = args[split + 1].as_str();
    if host == "unreachable-host" {
        eprintln!("Permission denied (publickey).");
        return 255;
    }

    let shell = std::env::var_os("BRAID_CLAUDE_TEST_SH")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/bin/sh"));

    let status = std::process::Command::new(shell)
        .env("MSYS2_ARG_CONV_EXCL", "*")
        .env("MSYS_NO_PATHCONV", "1")
        .arg("-c")
        .arg(&args[split + 2])
        .stdin(std::process::Stdio::inherit())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .status();

    match status {
        Ok(st) => st.code().unwrap_or(255),
        Err(err) => {
            eprintln!("fake_ssh: failed to spawn shell: {err}");
            255
        }
    }
}

fn main() {
    if std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .is_some_and(|stem| stem.eq_ignore_ascii_case("fake_ssh"))
    {
        std::process::exit(run_fake_ssh_shim());
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    log_argv_if_requested(&args);

    if std::env::var("FAKE_CLAUDE_REQUIRE_NO_CLAUDECODE")
        .ok()
        .as_deref()
        == Some("1")
        && std::env::var_os("CLAUDECODE").is_some()
    {
        eprintln!("CLAUDECODE environment variable was not stripped!");
        std::process::exit(91);
    }

    if args.first().map(String::as_str) == Some("--version") {
        let ver = std::env::var("FAKE_CLAUDE_VERSION").unwrap_or_else(|_| "2.1.341".to_string());
        println!("{ver} (Claude Code)");
        return;
    }

    if args.first().map(String::as_str) == Some("--help") {
        if let Ok(help_flags) = std::env::var("FAKE_CLAUDE_HELP_FLAGS") {
            println!("Usage: claude [options]\nOptions:\n  --output-format <format>");
            for flag in help_flags
                .split(',')
                .map(str::trim)
                .filter(|f| !f.is_empty())
            {
                println!("  {flag}");
            }
        }
        return;
    }

    if args.len() >= 2 && args[0] == "auth" && args[1] == "status" {
        let auth_mode =
            std::env::var("FAKE_CLAUDE_AUTH_MODE").unwrap_or_else(|_| "official".to_string());
        match auth_mode.as_str() {
            "official" => {
                println!(
                    "{}",
                    json!({
                        "loggedIn": true,
                        "authMethod": "oauth_token",
                        "apiProvider": "firstParty"
                    })
                );
                std::process::exit(0);
            }
            "api_key" => {
                println!(
                    "{}",
                    json!({
                        "loggedIn": true,
                        "authMethod": "api_key",
                        "apiProvider": "firstParty",
                        "apiKeySource": "ANTHROPIC_API_KEY"
                    })
                );
                std::process::exit(0);
            }
            _ => {
                println!(
                    "{}",
                    json!({
                        "loggedIn": false,
                        "authMethod": "none",
                        "apiProvider": "firstParty"
                    })
                );
                std::process::exit(1);
            }
        }
    }

    if args.first().map(String::as_str) == Some("update") {
        println!("Claude Code updated to 2.1.342");
        return;
    }

    // Parse relevant CLI launch flags.
    let mut cli_session_id: Option<String> = None;
    let mut cli_resume: Option<String> = None;
    let mut cli_fork = false;
    let mut cli_model: Option<String> = None;
    let mut cli_mode = "default".to_string();

    if let Ok(rejected) = std::env::var("FAKE_CLAUDE_REJECT_FLAGS") {
        for flag in rejected.split(',').map(str::trim).filter(|f| !f.is_empty()) {
            if args.iter().any(|a| a == flag) {
                eprintln!("error: unknown option '{flag}'");
                std::process::exit(1);
            }
        }
    }

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--session-id" => {
                if let Some(v) = args.get(i + 1) {
                    cli_session_id = Some(v.clone());
                    i += 1;
                }
            }
            "--resume" => {
                if let Some(v) = args.get(i + 1) {
                    cli_resume = Some(v.clone());
                    i += 1;
                }
            }
            "--fork-session" => {
                cli_fork = true;
            }
            "--model" => {
                if let Some(v) = args.get(i + 1) {
                    cli_model = Some(v.clone());
                    i += 1;
                }
            }
            "--permission-mode" => {
                if let Some(v) = args.get(i + 1) {
                    cli_mode = v.clone();
                    i += 1;
                }
            }
            _ => {}
        }
        i += 1;
    }

    let auth_mode =
        std::env::var("FAKE_CLAUDE_AUTH_MODE").unwrap_or_else(|_| "official".to_string());
    let default_model = if auth_mode == "deepseek" {
        std::env::var("ANTHROPIC_MODEL").unwrap_or_else(|_| "deepseek-chat".to_string())
    } else {
        "claude-sonnet-4-5".to_string()
    };

    let session_id = match (cli_resume, cli_fork, cli_session_id) {
        (Some(src), true, _) => format!("forked-{src}"),
        (Some(src), false, _) => src,
        (None, _, Some(sid)) => sid,
        (None, _, None) => "fake-session-default".to_string(),
    };

    let mut state = FakeState {
        session_id,
        is_fork: cli_fork,
        model: cli_model.unwrap_or_else(|| default_model.clone()),
        mode: cli_mode,
        max_thinking_tokens: None,
        turn_counter: 0,
    };

    let stdout = Arc::new(Mutex::new(io::stdout()));
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();

    while let Some(Ok(line)) = lines.next() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        match frame.get("type").and_then(Value::as_str) {
            Some("control_request") => {
                handle_control_request(&frame, &mut state, &auth_mode, &stdout);
            }
            Some("user") => {
                let text = extract_user_text(&frame);
                handle_user_turn(&text, &mut state, &mut lines, &stdout);
            }
            _ => {}
        }
    }
}

fn handle_control_request(
    frame: &Value,
    state: &mut FakeState,
    auth_mode: &str,
    stdout: &Arc<Mutex<io::Stdout>>,
) {
    let request_id = frame
        .get("request_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let subtype = frame
        .pointer("/request/subtype")
        .and_then(Value::as_str)
        .unwrap_or("");

    match subtype {
        "initialize" => {
            let model_tag = std::env::var("FAKE_CLAUDE_MODELS_TAG").unwrap_or_default();
            let models = if auth_mode == "deepseek" {
                let active = std::env::var("ANTHROPIC_MODEL")
                    .unwrap_or_else(|_| "deepseek-chat".to_string());
                json!([
                    {
                        "value": "default",
                        "resolvedModel": active,
                        "displayName": "Default (recommended)",
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high", "max"]
                    },
                    {
                        "value": active,
                        "resolvedModel": active,
                        "displayName": active,
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high", "max"]
                    }
                ])
            } else if !model_tag.is_empty() {
                json!([
                    {
                        "value": "default",
                        "resolvedModel": format!("claude-sonnet-{model_tag}"),
                        "displayName": "Default (recommended)",
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"]
                    },
                    {
                        "value": format!("claude-custom-{model_tag}"),
                        "resolvedModel": format!("claude-custom-{model_tag}"),
                        "displayName": format!("Claude Custom {model_tag}"),
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high"]
                    }
                ])
            } else {
                json!([
                    {
                        "value": "default",
                        "resolvedModel": "claude-sonnet-4-5",
                        "displayName": "Default (recommended)",
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"]
                    },
                    {
                        "value": "sonnet",
                        "resolvedModel": "claude-sonnet-4-5",
                        "displayName": "Sonnet",
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high", "max"]
                    },
                    {
                        "value": "opus",
                        "resolvedModel": "claude-opus-4-5",
                        "displayName": "Opus",
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"]
                    },
                    {
                        "value": "haiku",
                        "resolvedModel": "claude-haiku-4-5",
                        "displayName": "Haiku",
                        "supportsEffort": true,
                        "supportedEffortLevels": ["low", "medium", "high"]
                    }
                ])
            };

            let account = match auth_mode {
                "official" => json!({
                    "tokenSource": "oauth_token",
                    "apiProvider": "firstParty"
                }),
                "api_key" => json!({
                    "tokenSource": "none",
                    "apiKeySource": "ANTHROPIC_API_KEY",
                    "apiProvider": "firstParty"
                }),
                "deepseek" => json!({
                    "tokenSource": "ANTHROPIC_AUTH_TOKEN",
                    "apiProvider": "firstParty"
                }),
                _ => json!({
                    "tokenSource": "none",
                    "apiProvider": "firstParty"
                }),
            };

            emit(
                stdout,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": request_id,
                        "response": {
                            "session_id": state.session_id,
                            "claude_code_version": "2.1.341",
                            "current_permission_mode": state.mode,
                            "commands": [
                                {
                                    "name": "code-review",
                                    "description": "Long review prompt\nline 2",
                                    "menuDescription": "Review the current diff",
                                    "argumentHint": "[--fix]",
                                    "builtin": true
                                },
                                {
                                    "name": "compact",
                                    "description": "Compact session context",
                                    "argumentHint": "",
                                    "builtin": true
                                }
                            ],
                            "models": models,
                            "account": account
                        }
                    }
                }),
            );
        }
        "set_model" => {
            match std::env::var("FAKE_CLAUDE_MODEL_ERROR").as_deref() {
                Ok("reject") => {
                    emit(
                        stdout,
                        &json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "error",
                                "request_id": request_id,
                                "error": "model rejected"
                            }
                        }),
                    );
                    return;
                }
                Ok("timeout") => return,
                _ => {}
            }
            let next = std::env::var("FAKE_CLAUDE_RESOLVED_MODEL")
                .ok()
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    frame
                        .pointer("/request/model")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                })
                .unwrap_or_else(|| "claude-sonnet-4-5".to_string());
            state.model = next.clone();
            emit(
                stdout,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": request_id,
                        "response": { "model": next }
                    }
                }),
            );
        }
        "set_permission_mode" => {
            match std::env::var("FAKE_CLAUDE_MODE_ERROR").as_deref() {
                Ok("reject") => {
                    emit(
                        stdout,
                        &json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "error",
                                "request_id": request_id,
                                "error": "mode rejected"
                            }
                        }),
                    );
                    return;
                }
                Ok("timeout") => return,
                _ => {}
            }
            let next = frame
                .pointer("/request/mode")
                .and_then(Value::as_str)
                .unwrap_or("default")
                .to_string();
            state.mode = next.clone();
            emit(
                stdout,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": request_id,
                        "response": { "mode": next }
                    }
                }),
            );
            emit(
                stdout,
                &json!({
                    "type": "system",
                    "subtype": "status",
                    "status": null,
                    "permissionMode": state.mode,
                    "session_id": state.session_id
                }),
            );
        }
        "set_max_thinking_tokens" => {
            match std::env::var("FAKE_CLAUDE_EFFORT_ERROR").as_deref() {
                Ok("reject") => {
                    emit(
                        stdout,
                        &json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "error",
                                "request_id": request_id,
                                "error": "budget rejected"
                            }
                        }),
                    );
                    return;
                }
                Ok("timeout") => return,
                _ => {}
            }
            state.max_thinking_tokens = frame
                .pointer("/request/max_thinking_tokens")
                .and_then(Value::as_u64);
            emit(
                stdout,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": request_id
                    }
                }),
            );
        }
        "interrupt" => {
            emit(
                stdout,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": request_id,
                        "response": { "still_queued": [] }
                    }
                }),
            );
        }
        other => {
            emit(
                stdout,
                &json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "error",
                        "request_id": request_id,
                        "error": format!("Unsupported control request subtype: {other}"),
                        "error_code": "unsupported_request"
                    }
                }),
            );
        }
    }
}

fn handle_user_turn<R: BufRead>(
    text: &str,
    state: &mut FakeState,
    lines: &mut io::Lines<R>,
    stdout: &Arc<Mutex<io::Stdout>>,
) {
    state.turn_counter += 1;
    let msg_id = format!("msg_fake_{}", state.turn_counter);

    let mut init_frame = json!({
        "type": "system",
        "subtype": "init",
        "session_id": state.session_id,
        "model": state.model,
        "permissionMode": state.mode,
        "slash_commands": ["code-review", "compact"]
    });
    if std::env::var("FAKE_CLAUDE_INIT_INVENTORY").ok().as_deref() == Some("1")
        && let Some(obj) = init_frame.as_object_mut()
    {
        obj.insert(
            "mcp_servers".into(),
            json!([
                {
                    "name": "filesystem",
                    "status": "connected",
                    "tool_count": 11
                },
                {
                    "name": "postgres",
                    "status": "failed",
                    "error": "connection refused"
                },
                {
                    "name": "github",
                    "status": "needs-auth"
                },
                {
                    "name": "playwright",
                    "status": "disconnected"
                }
            ]),
        );
        obj.insert(
            "skills".into(),
            json!([
                "tdd-guide",
                {
                    "name": "deploy-check",
                    "description": "Validate deployment readiness",
                    "source": "project",
                    "enabled": true,
                    "argumentHint": "[env]"
                }
            ]),
        );
        obj.insert(
            "slash_commands".into(),
            json!(["code-review", "compact", "release-notes"]),
        );
    }
    emit(stdout, &init_frame);

    if text.contains("trigger-error") {
        emit(
            stdout,
            &json!({
                "type": "result",
                "subtype": "error_during_execution",
                "is_error": true,
                "duration_ms": 15,
                "session_id": state.session_id,
                "errors": ["Upstream gateway 503"]
            }),
        );
        return;
    }

    if text.contains("slow-cancel") {
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "message_start",
                    "message": { "id": msg_id, "model": state.model }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "text" }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "text_delta", "text": "partial..." }
                }
            }),
        );

        // Wait for inbound `interrupt` control request on stdin.
        for next_line in lines.by_ref() {
            let Ok(l) = next_line else { break };
            let Ok(v) = serde_json::from_str::<Value>(l.trim()) else {
                continue;
            };
            if v.get("type").and_then(Value::as_str) == Some("control_request")
                && v.pointer("/request/subtype").and_then(Value::as_str) == Some("interrupt")
            {
                let req_id = v.get("request_id").and_then(Value::as_str).unwrap_or("");
                emit(
                    stdout,
                    &json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "success",
                            "request_id": req_id,
                            "response": { "still_queued": [] }
                        }
                    }),
                );
                emit(
                    stdout,
                    &json!({
                        "type": "result",
                        "subtype": "success",
                        "is_error": false,
                        "duration_ms": 30,
                        "stop_reason": "cancelled",
                        "session_id": state.session_id
                    }),
                );
                return;
            }
        }
        return;
    }

    if text.contains("ask-question") {
        let tool_id = format!("toolu_ask_{}", state.turn_counter);
        let q_req_id = format!("ask-req-{}", state.turn_counter);
        let original_questions = json!([
            {
                "question": "Which auth method should we implement?",
                "header": "Auth",
                "multiSelect": false,
                "options": [
                    { "label": "OAuth 2.0", "description": "Standard OAuth flow" },
                    { "label": "API Key", "description": "Header token" }
                ]
            },
            {
                "question": "Which checks should run?",
                "header": "Checks",
                "multiSelect": true,
                "options": [
                    { "label": "Unit tests", "description": "Fast checks" },
                    { "label": "Lint", "description": "Biome & Clippy" }
                ]
            }
        ]);

        emit(
            stdout,
            &json!({
                "type": "control_request",
                "request_id": q_req_id,
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "AskUserQuestion",
                    "tool_use_id": tool_id,
                    "input": { "questions": original_questions }
                }
            }),
        );

        let mut behavior = "deny".to_string();
        let mut updated_input = Value::Null;
        for next_line in lines.by_ref() {
            let Ok(l) = next_line else { break };
            let Ok(v) = serde_json::from_str::<Value>(l.trim()) else {
                continue;
            };
            if v.get("type").and_then(Value::as_str) == Some("control_response")
                && v.pointer("/response/request_id").and_then(Value::as_str)
                    == Some(q_req_id.as_str())
            {
                behavior = v
                    .pointer("/response/response/behavior")
                    .and_then(Value::as_str)
                    .unwrap_or("deny")
                    .to_string();
                updated_input = v
                    .pointer("/response/response/updatedInput")
                    .cloned()
                    .unwrap_or(Value::Null);
                break;
            }
        }

        let summary = format!("CLAUDE_ASK={behavior}|updated={updated_input}");
        emit(
            stdout,
            &json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": tool_id,
                        "content": summary,
                        "is_error": behavior != "allow"
                    }]
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "message_start",
                    "message": { "id": format!("{msg_id}_reply"), "model": state.model }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "text" }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "text_delta", "text": summary }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_stop", "index": 0 }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "result",
                "subtype": "success",
                "is_error": false,
                "duration_ms": 25,
                "stop_reason": "end_turn",
                "session_id": state.session_id
            }),
        );
        return;
    }

    if text.contains("need-approval") {
        let tool_id = format!("toolu_bash_{}", state.turn_counter);
        let perm_req_id = format!("perm-req-{}", state.turn_counter);

        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "message_start",
                    "message": { "id": msg_id, "model": state.model }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": { "type": "tool_use", "id": tool_id, "name": "Bash", "input": {} }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": { "type": "input_json_delta", "partial_json": "{\"command\":\"echo hello-approved\"}" }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_stop", "index": 0 }
            }),
        );

        // Request approval from Braid host.
        emit(
            stdout,
            &json!({
                "type": "control_request",
                "request_id": perm_req_id,
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Bash",
                    "tool_use_id": tool_id,
                    "input": { "command": "echo hello-approved" },
                    "decision_reason": "Needs shell approval"
                }
            }),
        );

        // Wait for Braid's `control_response`.
        let mut behavior = "deny".to_string();
        let mut echoed_cmd = String::new();
        let mut deny_msg = "denied".to_string();
        for next_line in lines.by_ref() {
            let Ok(l) = next_line else { break };
            let Ok(v) = serde_json::from_str::<Value>(l.trim()) else {
                continue;
            };
            if v.get("type").and_then(Value::as_str) == Some("control_response")
                && v.pointer("/response/request_id").and_then(Value::as_str)
                    == Some(perm_req_id.as_str())
            {
                behavior = v
                    .pointer("/response/response/behavior")
                    .and_then(Value::as_str)
                    .unwrap_or("deny")
                    .to_string();
                echoed_cmd = v
                    .pointer("/response/response/updatedInput/command")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                deny_msg = v
                    .pointer("/response/response/message")
                    .and_then(Value::as_str)
                    .unwrap_or("denied")
                    .to_string();
                break;
            }
        }

        let is_err = behavior != "allow";
        let tool_out = if !is_err {
            format!("ran:{echoed_cmd}")
        } else {
            deny_msg.clone()
        };
        emit(
            stdout,
            &json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": tool_id,
                        "content": tool_out,
                        "is_error": is_err
                    }]
                },
                "tool_use_result": { "exitCode": if is_err { 1 } else { 0 } }
            }),
        );

        let reply = if !is_err {
            format!("approved:{echoed_cmd}")
        } else {
            "denied-by-user".to_string()
        };
        emit_streamed_text_and_result(stdout, &format!("{msg_id}_after"), state, None, &reply);
        return;
    }

    if text.contains("plan-and-tool") {
        let read_id = format!("toolu_read_{}", state.turn_counter);
        let todo_id = format!("toolu_todo_{}", state.turn_counter);

        emit(
            stdout,
            &json!({
                "type": "assistant",
                "message": {
                    "id": msg_id,
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": read_id,
                            "name": "Read",
                            "input": { "file_path": "src/lib.rs", "offset": 1 }
                        },
                        {
                            "type": "tool_use",
                            "id": todo_id,
                            "name": "TodoWrite",
                            "input": {
                                "todos": [
                                    { "content": "读取源码", "status": "completed", "priority": "high" },
                                    { "content": "完成实现", "status": "in_progress" }
                                ]
                            }
                        }
                    ]
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [
                        { "type": "tool_result", "tool_use_id": read_id, "content": "fn main() {}", "is_error": false },
                        { "type": "tool_result", "tool_use_id": todo_id, "content": "Todos updated", "is_error": false }
                    ]
                }
            }),
        );
        emit_streamed_text_and_result(
            stdout,
            &format!("{msg_id}_done"),
            state,
            Some("分析完源码和计划"),
            "计划与工具执行完成。",
        );
        return;
    }

    if text.contains("emit-rate-limit") {
        emit(
            stdout,
            &json!({
                "type": "rate_limit_event",
                "rate_limit_info": {
                    "status": "allowed",
                    "rateLimitType": "five_hour",
                    "utilization": 0.42,
                    "resetsAt": 1_796_400_000
                },
                "session_id": state.session_id
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "rate_limit_event",
                "rate_limit_info": {
                    "status": "allowed_warning",
                    "rateLimitType": "seven_day",
                    "used_percent": 68.5,
                    "resets_at": 1_796_900_000
                },
                "session_id": state.session_id
            }),
        );
        emit_streamed_text_and_result(stdout, &msg_id, state, None, "已推送限额事件。");
        return;
    }

    if text.contains("echo-session") {
        let reply = format!(
            "sid={}|fork={}|model={}|mode={}|thinking={:?}",
            state.session_id, state.is_fork, state.model, state.mode, state.max_thinking_tokens
        );
        emit_streamed_text_and_result(stdout, &msg_id, state, None, &reply);
        return;
    }

    // Default rich streaming scenario with thinking_delta + text_delta + assistant summary frame.
    std::thread::sleep(Duration::from_millis(5));
    emit_streamed_text_and_result(
        stdout,
        &msg_id,
        state,
        Some("先理清思路。"),
        &format!("收到：{text}"),
    );
}

fn emit_streamed_text_and_result(
    stdout: &Arc<Mutex<io::Stdout>>,
    msg_id: &str,
    state: &FakeState,
    thinking: Option<&str>,
    reply_text: &str,
) {
    emit(
        stdout,
        &json!({
            "type": "stream_event",
            "event": {
                "type": "message_start",
                "message": {
                    "id": msg_id,
                    "model": state.model,
                    "usage": {
                        "input_tokens": 100,
                        "cache_read_input_tokens": 500,
                        "cache_creation_input_tokens": 50,
                        "output_tokens": 1
                    }
                }
            }
        }),
    );

    let mut content_blocks = Vec::new();
    let mut idx = 0usize;

    if let Some(think) = thinking {
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_start",
                    "index": idx,
                    "content_block": { "type": "thinking" }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": idx,
                    "delta": { "type": "thinking_delta", "thinking": think }
                }
            }),
        );
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": { "type": "content_block_stop", "index": idx }
            }),
        );
        content_blocks.push(json!({ "type": "thinking", "thinking": think }));
        idx += 1;
    }

    emit(
        stdout,
        &json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_start",
                "index": idx,
                "content_block": { "type": "text" }
            }
        }),
    );
    let mid = reply_text
        .char_indices()
        .nth(reply_text.chars().count() / 2)
        .map(|(i, _)| i)
        .unwrap_or(reply_text.len());
    let (p1, p2) = reply_text.split_at(mid);
    if !p1.is_empty() {
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": idx,
                    "delta": { "type": "text_delta", "text": p1 }
                }
            }),
        );
    }
    if !p2.is_empty() {
        emit(
            stdout,
            &json!({
                "type": "stream_event",
                "event": {
                    "type": "content_block_delta",
                    "index": idx,
                    "delta": { "type": "text_delta", "text": p2 }
                }
            }),
        );
    }
    emit(
        stdout,
        &json!({
            "type": "stream_event",
            "event": { "type": "content_block_stop", "index": idx }
        }),
    );
    content_blocks.push(json!({ "type": "text", "text": reply_text }));

    emit(
        stdout,
        &json!({
            "type": "stream_event",
            "event": {
                "type": "message_delta",
                "delta": { "stop_reason": "end_turn" },
                "usage": { "output_tokens": 40 }
            }
        }),
    );
    emit(
        stdout,
        &json!({
            "type": "stream_event",
            "event": { "type": "message_stop" }
        }),
    );

    // Emit full assistant summary frame (adapter must deduplicate without ghosting!).
    emit(
        stdout,
        &json!({
            "type": "assistant",
            "message": {
                "id": msg_id,
                "role": "assistant",
                "model": state.model,
                "content": content_blocks,
                "stop_reason": "end_turn",
                "usage": {
                    "input_tokens": 100,
                    "cache_read_input_tokens": 500,
                    "cache_creation_input_tokens": 50,
                    "output_tokens": 40
                }
            }
        }),
    );

    emit(
        stdout,
        &json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "duration_ms": 120,
            "num_turns": 1,
            "result": reply_text,
            "session_id": state.session_id,
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 100,
                "cache_read_input_tokens": 500,
                "cache_creation_input_tokens": 50,
                "output_tokens": 40
            },
            "modelUsage": {
                &state.model: {
                    "inputTokens": 100,
                    "outputTokens": 40,
                    "cacheReadInputTokens": 500,
                    "cacheCreationInputTokens": 50,
                    "contextWindow": 200000
                }
            }
        }),
    );
}

fn extract_user_text(frame: &Value) -> String {
    if let Some(s) = frame.pointer("/message/content").and_then(Value::as_str) {
        return s.to_string();
    }
    if let Some(arr) = frame.pointer("/message/content").and_then(Value::as_array) {
        return arr
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
    }
    String::new()
}
