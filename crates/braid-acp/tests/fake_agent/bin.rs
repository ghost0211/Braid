//! Scripted multi-session fake ACP v1 agent binary used by `braid-acp` tests.
//!
//! Reads newline-delimited JSON-RPC 2.0 frames from stdin and writes frames to stdout.
//! Supports concurrent sessions on one process, permission round-trips with both string
//! and integer inbound request IDs, cancellation, `session/resume` & `session/load`
//! history replay, unsupported client method probes (`fs/*`, `terminal/*`), forced
//! crash simulation, and spawning a sleeper grandchild process to test Windows Job
//! Object process-tree cleanup.

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

struct Config {
    no_resume: bool,
    no_load: bool,
    spawn_grandchild: bool,
    minimal: bool,
    auth_required: bool,
    require_posix_cwd: bool,
    tag: String,
}

impl Config {
    fn from_args() -> Self {
        let args: Vec<String> = std::env::args().collect();
        let mut no_resume = false;
        let mut no_load = false;
        let mut spawn_grandchild = false;
        let mut minimal = false;
        let mut auth_required = false;
        let mut require_posix_cwd = false;
        let mut tag = "default".to_string();
        let mut i = 1;
        while i < args.len() {
            match args[i].as_str() {
                "--sleeper-grandchild" => {
                    // Subprocess mode used to simulate a long-lived MCP child process.
                    thread::sleep(Duration::from_secs(120));
                    std::process::exit(0);
                }
                "--no-resume" => no_resume = true,
                "--no-load" => no_load = true,
                "--spawn-grandchild" => spawn_grandchild = true,
                "--minimal" => minimal = true,
                "--auth-required" => auth_required = true,
                "--require-posix-cwd" => require_posix_cwd = true,
                "--tag" => {
                    if let Some(val) = args.get(i + 1) {
                        tag = val.clone();
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        Self {
            no_resume,
            no_load,
            spawn_grandchild,
            minimal,
            auth_required,
            require_posix_cwd,
            tag,
        }
    }
}

struct FakeSession {
    cwd: String,
    model: String,
    thought_level: String,
    mode: String,
    cancel_flag: Arc<AtomicBool>,
}

struct AgentState {
    pid: u32,
    init_count: AtomicU64,
    next_session_seq: AtomicU64,
    client_supports_elicitation_form: AtomicBool,
    sessions: Mutex<HashMap<String, FakeSession>>,
    pending_client_replies: Mutex<HashMap<String, std::sync::mpsc::Sender<Value>>>,
    stdout_lock: Mutex<()>,
    grandchild_pid: Mutex<Option<u32>>,
    config: Config,
}

impl AgentState {
    fn send_json(&self, msg: &Value) {
        let _guard = self.stdout_lock.lock().unwrap();
        let mut out = io::stdout().lock();
        let line = serde_json::to_string(msg).unwrap();
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }

    fn send_update(&self, session_id: &str, update: Value) {
        self.send_json(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": update
            }
        }));
    }

    fn call_client(&self, id: Value, method: &str, params: Value) -> Option<Value> {
        let id_key = serde_json::to_string(&id).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        self.pending_client_replies
            .lock()
            .unwrap()
            .insert(id_key.clone(), tx);

        self.send_json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }));

        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(resp) => Some(resp),
            Err(_) => {
                self.pending_client_replies.lock().unwrap().remove(&id_key);
                None
            }
        }
    }

    fn make_config_options(&self, model: &str, thought_level: &str, mode: &str) -> Value {
        json!([
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [
                    {"value": "fake-fast", "name": "Fake Fast"},
                    {"value": "fake-smart", "name": "Fake Smart"}
                ]
            },
            {
                "id": "thought_level",
                "name": "Thinking Level",
                "category": "thought_level",
                "type": "select",
                "currentValue": thought_level,
                "options": [
                    {"value": "low", "name": "Low"},
                    {"value": "high", "name": "High"}
                ]
            },
            {
                "id": "mode",
                "name": "Mode",
                "category": "mode",
                "type": "select",
                "currentValue": mode,
                "options": [
                    {"value": "default", "name": "Default"},
                    {"value": "accept-edits", "name": "Accept edits"},
                    {"value": "plan", "name": "Plan"}
                ]
            }
        ])
    }
}

fn run_fake_ssh() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(remote_cmd) = args.last() else {
        eprintln!("fake_ssh: missing remote command");
        return 255;
    };
    let shell = std::env::var("BRAID_ACP_FAKE_SSH_SH").unwrap_or_else(|_| "/bin/sh".into());
    let home = std::env::var("BRAID_ACP_FAKE_SSH_HOME").unwrap_or_else(|_| "/tmp".into());
    let mut cmd = Command::new(shell);
    cmd.args(["-c", remote_cmd])
        .env("HOME", home)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    match cmd.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(err) => {
            eprintln!("fake_ssh: failed to spawn shell: {err}");
            255
        }
    }
}

fn main() {
    if std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_os_string()))
        .is_some_and(|stem| stem == "fake_ssh")
    {
        std::process::exit(run_fake_ssh());
    }

    let config = Config::from_args();
    let pid = std::process::id();

    let grandchild_pid = if config.spawn_grandchild {
        let exe = std::env::current_exe().expect("current_exe");
        let mut child = Command::new(exe)
            .arg("--sleeper-grandchild")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleeper grandchild");
        let gpid = child.id();
        thread::spawn(move || {
            let _ = child.wait();
        });
        eprintln!("FAKE_AGENT_GRANDCHILD_PID={gpid}");
        Some(gpid)
    } else {
        None
    };

    let state = Arc::new(AgentState {
        pid,
        init_count: AtomicU64::new(0),
        next_session_seq: AtomicU64::new(1),
        client_supports_elicitation_form: AtomicBool::new(false),
        sessions: Mutex::new(HashMap::new()),
        pending_client_replies: Mutex::new(HashMap::new()),
        stdout_lock: Mutex::new(()),
        grandchild_pid: Mutex::new(grandchild_pid),
        config,
    });

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let has_id = msg.get("id").is_some_and(|v| !v.is_null());
        let method = msg.get("method").and_then(Value::as_str);

        // Response from client to one of our agent->client requests.
        if has_id && method.is_none() {
            let id_key = serde_json::to_string(&msg["id"]).unwrap();
            if let Some(tx) = state.pending_client_replies.lock().unwrap().remove(&id_key) {
                let _ = tx.send(msg);
            }
            continue;
        }

        let Some(method_str) = method else {
            continue;
        };
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method_str {
            "initialize" if state.config.auth_required => {
                if let Some(id) = id {
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {"code": -32000, "message": "Authentication required"}
                    }));
                }
            }
            "initialize" => {
                let count = state.init_count.fetch_add(1, Ordering::SeqCst) + 1;
                let supports_form = params
                    .pointer("/clientCapabilities/elicitation/form")
                    .is_some_and(|v| !v.is_null());
                state
                    .client_supports_elicitation_form
                    .store(supports_form, Ordering::SeqCst);
                let mut session_caps = serde_json::Map::new();
                session_caps.insert("close".into(), json!({}));
                if state.config.tag != "no-list" {
                    session_caps.insert("list".into(), json!({}));
                }
                if !state.config.no_resume {
                    session_caps.insert("resume".into(), json!({}));
                }
                if !state.config.no_load {
                    session_caps.insert("load".into(), json!({}));
                }
                let caps_val = Value::Object(session_caps);
                let load_supported = !state.config.no_load;
                let gpid = *state.grandchild_pid.lock().unwrap();
                if let Some(id) = id {
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": 1,
                            "agentCapabilities": {
                                "loadSession": load_supported,
                                "load_session": load_supported,
                                "promptCapabilities": {
                                    "image": true,
                                    "audio": false,
                                    "embeddedContext": true
                                },
                                "sessionCapabilities": caps_val,
                                "session_capabilities": caps_val
                            },
                            "agentInfo": {
                                "name": "Fake ACP Agent",
                                "version": "0.1.0",
                                "title": format!("tag={};pid={};grandchild={}", state.config.tag, state.pid, gpid.map(|p| p.to_string()).unwrap_or_default())
                            },
                            "authMethods": [],
                            "_meta": {
                                "pid": state.pid,
                                "steering": {"supported":state.config.tag == "steering"},
                                "initCount": count,
                                "grandchildPid": gpid,
                                "tag": state.config.tag,
                                "clientElicitationForm": supports_form
                            }
                        }
                    }));
                }
            }
            "session/new" => {
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                if state.config.require_posix_cwd && !cwd.starts_with('/') {
                    if let Some(id) = id {
                        state.send_json(&json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": {
                                "code": -32602,
                                "message": format!("Expected POSIX absolute cwd, got: {cwd}")
                            }
                        }));
                    }
                    continue;
                }
                let seq = state.next_session_seq.fetch_add(1, Ordering::SeqCst);
                let session_id = format!("fake-sess-{}-{seq}", state.pid);
                state.sessions.lock().unwrap().insert(
                    session_id.clone(),
                    FakeSession {
                        cwd,
                        model: "fake-fast".into(),
                        thought_level: "high".into(),
                        mode: "default".into(),
                        cancel_flag: Arc::new(AtomicBool::new(false)),
                    },
                );
                if let Some(id) = id {
                    if state.config.minimal {
                        state.send_json(&json!({
                            "jsonrpc": "2.0", "id": id, "result": {"sessionId": session_id}
                        }));
                        state.send_update(&session_id, json!({
                            "sessionUpdate": "available_commands_update",
                            "availableCommands": [{"name": "plan", "description": "Enter plan mode"}]
                        }));
                        continue;
                    }
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "sessionId": session_id,
                            "models": {
                                "currentModelId": "fake-fast",
                                "availableModels": [
                                    {"modelId": "fake-fast", "name": "Fake Fast"},
                                    {"modelId": "fake-smart", "name": "Fake Smart"}
                                ]
                            },
                            "modes": {
                                "currentModeId": "default",
                                "availableModes": [
                                    {"id": "default", "name": "Default", "description": "Ask before commands"},
                                    {"id": "accept-edits", "name": "Accept edits", "description": "Auto approve edits"},
                                    {"id": "plan", "name": "Plan", "description": "Plan first"}
                                ]
                            },
                            "configOptions": state.make_config_options("fake-fast", "high", "default"),
                            "_meta": { "pid": state.pid }
                        }
                    }));
                }
            }
            "session/fork" => {
                let Some(id) = id else { continue };
                let source_id = params["sessionId"].as_str().unwrap_or("");
                let mut sessions = state.sessions.lock().unwrap();
                let Some(source) = sessions.get(source_id).filter(|source| {
                    params["cwd"] == source.cwd && params["mcpServers"].is_array()
                }) else {
                    state.send_json(&json!({"jsonrpc": "2.0", "id": id, "error": {
                        "code": -32602, "message": "Expected source session and its cwd"
                    }}));
                    continue;
                };
                let fork = FakeSession {
                    cwd: source.cwd.clone(),
                    model: source.model.clone(),
                    thought_level: source.thought_level.clone(),
                    mode: source.mode.clone(),
                    cancel_flag: Arc::new(AtomicBool::new(false)),
                };
                let seq = state.next_session_seq.fetch_add(1, Ordering::SeqCst);
                let session_id = format!("fork-{source_id}-{seq}");
                sessions.insert(session_id.clone(), fork);
                state.send_json(&json!({
                    "jsonrpc": "2.0", "id": id, "result": { "sessionId": session_id }
                }));
            }
            "session/list" => {
                if state.config.tag == "list-missing" {
                    if let Some(id) = id {
                        state.send_json(&json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": "Method not found: session/list" }
                        }));
                    }
                    continue;
                }
                state.send_json(&json!({
                  "jsonrpc":"2.0","id":id,"result":{"sessions":[
                    {"sessionId":"kimi-1","title":"历史","cwd":"/projects/中文 project","updatedAt":"2026-01-02T00:00:00Z"},
                    {"sessionId":"kimi-win","title":"Win 项目","cwd":"C:\\Projects\\中文 App","updatedAt":"2026-01-03T00:00:00Z"},
                    {"sessionId":"kimi-2","title":"Other","cwd":"/other"}
                  ]}
                }));
            }
            "mcode/session/btw" if state.config.tag != "old" => {
                let question = params["question"].as_str().unwrap_or("");
                if question == "trigger-no-reply" {
                    if let Some(id) = id {
                        state.send_json(&json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32602, "message": "no settled reply yet" }
                        }));
                    }
                    continue;
                }
                let known = params["sessionId"]
                    .as_str()
                    .is_some_and(|sid| state.sessions.lock().unwrap().contains_key(sid));
                let answer = if known {
                    params["question"].clone()
                } else {
                    Value::Null
                };
                state.send_json(&json!({"jsonrpc":"2.0","id":id,"result":{"answer":answer}}));
            }
            "session/resume" => {
                let Some(id) = id else { continue };
                if state.config.no_resume {
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": "Method not found: session/resume" }
                    }));
                    continue;
                }
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                // Simulate cross-process restore resetting model & mode to defaults.
                state.sessions.lock().unwrap().insert(
                    session_id.clone(),
                    FakeSession {
                        cwd,
                        model: "fake-fast".into(),
                        thought_level: "high".into(),
                        mode: "default".into(),
                        cancel_flag: Arc::new(AtomicBool::new(false)),
                    },
                );
                state.send_update(
                    &session_id,
                    json!({"sessionUpdate": "session_info_update", "title": "Resumed Session"}),
                );
                state.send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "sessionId": session_id,
                        "models": {
                            "currentModelId": "fake-fast",
                            "availableModels": [
                                {"modelId": "fake-fast", "name": "Fake Fast"},
                                {"modelId": "fake-smart", "name": "Fake Smart"}
                            ]
                        },
                        "modes": {
                            "currentModeId": "default",
                            "availableModes": [
                                {"id": "default", "name": "Default"},
                                {"id": "accept-edits", "name": "Accept edits"}
                            ]
                        },
                        "configOptions": state.make_config_options("fake-fast", "high", "default")
                    }
                }));
            }
            "session/load" => {
                let Some(id) = id else { continue };
                if state.config.no_load {
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": "Method not found: session/load" }
                    }));
                    continue;
                }
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                state.sessions.lock().unwrap().insert(
                    session_id.clone(),
                    FakeSession {
                        cwd,
                        model: "fake-fast".into(),
                        thought_level: "high".into(),
                        mode: "default".into(),
                        cancel_flag: Arc::new(AtomicBool::new(false)),
                    },
                );
                // Replay historical chunks that client MUST suppress during `session/load`.
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "user_message_chunk",
                        "content": {"type": "text", "text": "OLD_HISTORY_USER"}
                    }),
                );
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "OLD_HISTORY_ASSISTANT"}
                    }),
                );
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "session_info_update",
                        "title": "Loaded Session"
                    }),
                );
                state.send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "sessionId": session_id,
                        "models": {
                            "currentModelId": "fake-fast",
                            "availableModels": [
                                {"modelId": "fake-fast", "name": "Fake Fast"},
                                {"modelId": "fake-smart", "name": "Fake Smart"}
                            ]
                        },
                        "modes": {
                            "currentModeId": "default",
                            "availableModes": [
                                {"id": "default", "name": "Default"},
                                {"id": "accept-edits", "name": "Accept edits"}
                            ]
                        },
                        "configOptions": state.make_config_options("fake-fast", "high", "default")
                    }
                }));
            }
            "session/set_model" if !state.config.minimal => {
                let session_id = params["sessionId"].as_str().unwrap_or("").to_string();
                let model_id = params["modelId"].as_str().unwrap_or("").to_string();
                let updated = {
                    let mut sessions = state.sessions.lock().unwrap();
                    if let Some(s) = sessions.get_mut(&session_id) {
                        s.model = model_id;
                        Some((s.model.clone(), s.thought_level.clone(), s.mode.clone()))
                    } else {
                        None
                    }
                };
                if let Some((m, tl, md)) = updated {
                    state.send_update(
                        &session_id,
                        json!({
                            "sessionUpdate": "config_option_update",
                            "configOptions": state.make_config_options(&m, &tl, &md)
                        }),
                    );
                }
                if let Some(id) = id {
                    state.send_json(&json!({"jsonrpc": "2.0", "id": id, "result": {}}));
                }
            }
            "session/set_mode" if !state.config.minimal => {
                let session_id = params["sessionId"].as_str().unwrap_or("").to_string();
                let mode_id = params["modeId"].as_str().unwrap_or("").to_string();
                let updated = {
                    let mut sessions = state.sessions.lock().unwrap();
                    if let Some(s) = sessions.get_mut(&session_id) {
                        s.mode = mode_id.clone();
                        Some((s.model.clone(), s.thought_level.clone(), s.mode.clone()))
                    } else {
                        None
                    }
                };
                if let Some((m, tl, md)) = updated {
                    state.send_update(
                        &session_id,
                        json!({"sessionUpdate": "current_mode_update", "currentModeId": mode_id}),
                    );
                    state.send_update(
                        &session_id,
                        json!({
                            "sessionUpdate": "config_option_update",
                            "configOptions": state.make_config_options(&m, &tl, &md)
                        }),
                    );
                }
                if let Some(id) = id {
                    state.send_json(&json!({"jsonrpc": "2.0", "id": id, "result": {}}));
                }
            }
            "session/set_config_option" => {
                let session_id = params["sessionId"].as_str().unwrap_or("").to_string();
                let config_id = params["configId"].as_str().unwrap_or("");
                let value = params["value"].as_str().unwrap_or("").to_string();
                let updated = {
                    let mut sessions = state.sessions.lock().unwrap();
                    if let Some(s) = sessions.get_mut(&session_id) {
                        match config_id {
                            "model" => s.model = value,
                            "thought_level" => s.thought_level = value,
                            "mode" => s.mode = value,
                            _ => {}
                        }
                        Some((s.model.clone(), s.thought_level.clone(), s.mode.clone()))
                    } else {
                        None
                    }
                };
                let opts = match updated {
                    Some((m, tl, md)) => state.make_config_options(&m, &tl, &md),
                    None => json!([]),
                };
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "config_option_update",
                        "configOptions": opts
                    }),
                );
                if let Some(id) = id {
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "configOptions": opts }
                    }));
                }
            }
            "_session/steering" => {
                let sid = params["sessionId"].as_str().unwrap_or_default();
                let result = if state.sessions.lock().unwrap().contains_key(sid)
                    && params["prompt"] == json!([{"type":"text", "text":"只改前端"}])
                {
                    json!({"outcome":"injected"})
                } else {
                    json!({"outcome":"promptRequired","reason":"noRunningTurn"})
                };
                state.send_json(&json!({"jsonrpc":"2.0","id":id,"result":result}));
            }
            "session/cancel" => {
                if let Some(session_id) = params.get("sessionId").and_then(Value::as_str)
                    && let Some(s) = state.sessions.lock().unwrap().get(session_id)
                {
                    s.cancel_flag.store(true, Ordering::SeqCst);
                }
            }
            "session/close" => {
                if let Some(session_id) = params.get("sessionId").and_then(Value::as_str) {
                    state.sessions.lock().unwrap().remove(session_id);
                }
                if let Some(id) = id {
                    state.send_json(&json!({"jsonrpc": "2.0", "id": id, "result": {}}));
                }
            }
            "session/prompt" => {
                let Some(id) = id else { continue };
                let session_id = params["sessionId"].as_str().unwrap_or("").to_string();
                let prompt_text = params["prompt"]
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|b| b.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("basic")
                    .to_string();

                let state_clone = Arc::clone(&state);
                thread::spawn(move || {
                    handle_prompt(state_clone, id, session_id, prompt_text);
                });
            }
            "test/hang" => {
                // Intentionally do not respond so client timeout logic can be tested.
            }
            other => {
                if let Some(id) = id {
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": format!("Method not found: {other}") }
                    }));
                }
            }
        }
    }
}

fn handle_prompt(state: Arc<AgentState>, id: Value, session_id: String, prompt_text: String) {
    let (cwd, model, thought_level, mode, cancel_flag) = {
        let sessions = state.sessions.lock().unwrap();
        match sessions.get(&session_id) {
            Some(s) => {
                s.cancel_flag.store(false, Ordering::SeqCst);
                (
                    s.cwd.clone(),
                    s.model.clone(),
                    s.thought_level.clone(),
                    s.mode.clone(),
                    Arc::clone(&s.cancel_flag),
                )
            }
            None => {
                state.send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32001, "message": format!("Unknown session: {session_id}") }
                }));
                return;
            }
        }
    };

    if prompt_text == "crash_now" {
        state.send_update(
            &session_id,
            json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "about to crash"}}),
        );
        thread::sleep(Duration::from_millis(30));
        std::process::exit(42);
    }

    if prompt_text == "reject_media_question" {
        state.send_json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32602,
                "message": "Media attachments can't answer the agent's pending question; reply in text"
            }
        }));
        return;
    }

    if let Some(token) = prompt_text.strip_prefix("parallel:") {
        for idx in 1..=5 {
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": format!("[{token}:{idx}:pid={}:sid={session_id}:model={model}:mode={mode}]", state.pid)
                    }
                }),
            );
            thread::sleep(Duration::from_millis(25));
        }
        state.send_json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "stopReason": "end_turn",
                "usage": {
                    "inputTokens": 100,
                    "outputTokens": 50,
                    "cachedReadTokens": 10,
                    "thoughtTokens": 5,
                    "totalTokens": 150
                }
            }
        }));
        return;
    }

    match prompt_text.as_str() {
        "tool_edit" => {
            let norm_cwd = cwd.replace('\\', "/");
            let slash_path = if norm_cwd.as_bytes().get(1) == Some(&b':') {
                format!("/{norm_cwd}/src/calc.js")
            } else {
                format!("{norm_cwd}/src/calc.js")
            };
            let native_path = format!("{cwd}\\src\\calc.js");
            let external_artifact = "/C:/Users/fake/.gemini/antigravity-cli/brain/fake/plan.md";

            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_edit_1",
                    "name": "edit_file",
                    "args": {"Path": native_path},
                    "status": "in_progress",
                    "kind": "edit",
                    "title": "File src/calc.js",
                    "locations": [{"path": native_path}],
                    "rawInput": {"Path": native_path}
                }),
            );
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_edit_1",
                    "name": "edit_file",
                    "status": "completed",
                    "kind": "edit",
                    "title": format!("File {slash_path}"),
                    "locations": [{"path": slash_path}],
                    "content": [
                        {
                            "type": "diff",
                            "path": slash_path,
                            "oldText": "export const x = 1;\n",
                            "newText": "export const x = 2;\n"
                        },
                        {
                            "type": "diff",
                            "path": external_artifact,
                            "newText": "# External artifact\n"
                        }
                    ]
                }),
            );
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "plan",
                    "entries": [
                        {"content": "Edit src/calc.js", "status": "completed", "priority": "high"},
                        {"content": "Verify build", "status": "in_progress"}
                    ]
                }),
            );
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "Edited src/calc.js."}
                }),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {"inputTokens": 200, "outputTokens": 40, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 240}
                }
            }));
        }
        "approval_str" | "approval_int" => {
            let wire_req_id = if prompt_text == "approval_str" {
                json!("1")
            } else {
                // Intentionally collide with outbound request id=1 to prove isolated ID spaces.
                json!(1)
            };
            let call_id = format!("call_exec_{prompt_text}");
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": call_id,
                    "name": "run_command",
                    "status": "in_progress",
                    "kind": "execute",
                    "title": "echo ok",
                    "rawInput": {"CommandLine": "echo ok"}
                }),
            );
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": call_id,
                    "name": "run_command",
                    "status": "pending",
                    "kind": "execute",
                    "title": "echo ok"
                }),
            );

            let reply = state.call_client(
                wire_req_id,
                "session/request_permission",
                json!({
                    "sessionId": session_id,
                    "toolCall": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": call_id,
                        "name": "run_command",
                        "status": "pending",
                        "kind": "execute",
                        "title": "echo ok",
                        "rawInput": {"CommandLine": "echo ok"}
                    },
                    "options": [
                        {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                        {"optionId": "deny", "name": "Deny", "kind": "reject_once"}
                    ]
                }),
            );

            let outcome = reply
                .as_ref()
                .and_then(|r| r.pointer("/result/outcome/outcome"))
                .and_then(Value::as_str)
                .unwrap_or("cancelled");
            let option_id = reply
                .as_ref()
                .and_then(|r| r.pointer("/result/outcome/optionId"))
                .and_then(Value::as_str);

            if outcome == "cancelled" {
                state.send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "stopReason": "cancelled" }
                }));
                return;
            }

            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": call_id,
                    "status": "in_progress",
                    "kind": "execute"
                }),
            );

            if option_id == Some("allow") {
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": call_id,
                        "status": "completed",
                        "kind": "execute",
                        "rawOutput": {"output": "ALLOWED_OUTPUT\n", "exit_code": 0},
                        "content": [{"type": "content", "content": {"type": "text", "text": "ALLOWED_OUTPUT\n"}}]
                    }),
                );
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Command allowed."}
                    }),
                );
            } else {
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": call_id,
                        "status": "failed",
                        "kind": "execute",
                        "rawOutput": "user denied permission",
                        "content": [{"type": "content", "content": {"type": "text", "text": "user denied permission"}}]
                    }),
                );
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Command denied."}
                    }),
                );
            }

            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {"inputTokens": 300, "outputTokens": 60, "cachedReadTokens": 50, "thoughtTokens": 10, "totalTokens": 360}
                }
            }));
        }
        "unsupported_client_calls" => {
            let fs_reply = state.call_client(
                json!("fs-1"),
                "fs/read_text_file",
                json!({"sessionId": session_id, "path": "/tmp/a.txt"}),
            );
            let term_reply = state.call_client(
                json!(99),
                "terminal/create",
                json!({"sessionId": session_id, "command": "echo hi"}),
            );
            let fs_code = fs_reply
                .as_ref()
                .and_then(|r| r.pointer("/error/code"))
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let term_code = term_reply
                .as_ref()
                .and_then(|r| r.pointer("/error/code"))
                .and_then(Value::as_i64)
                .unwrap_or(0);

            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": format!("fs={fs_code},terminal={term_code}")}
                }),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            }));
        }
        "cancel_stream" => {
            state.send_update(
                &session_id,
                json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "planning long list"}}),
            );
            for idx in 1..=100 {
                if cancel_flag.load(Ordering::SeqCst) {
                    state.send_update(
                        &session_id,
                        json!({"sessionUpdate": "usage_update", "used": 120, "size": 10000}),
                    );
                    state.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "stopReason": "cancelled",
                            "usage": {"inputTokens": 90, "outputTokens": 30, "cachedReadTokens": 0, "thoughtTokens": 15, "totalTokens": 120}
                        }
                    }));
                    return;
                }
                state.send_update(
                    &session_id,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": format!("chunk-{idx} ")}
                    }),
                );
                thread::sleep(Duration::from_millis(35));
            }
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            }));
        }
        "extra_update_steps" => {
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_steps_1",
                    "name": "update_steps",
                    "status": "in_progress",
                    "kind": "other",
                    "title": "Run update_steps",
                    "rawInput": {
                        "steps": [
                            {"title": "Step A", "status": "completed"},
                            {"title": "Step B", "status": "in_progress"}
                        ]
                    }
                }),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            }));
        }
        "elicitation_form" => {
            if !state
                .client_supports_elicitation_form
                .load(Ordering::SeqCst)
            {
                state.send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": -32000,
                        "message": "The question couldn't be shown to the user in this client"
                    }
                }));
                return;
            }
            let reply = state.call_client(
                json!("elicit-1"),
                "elicitation/create",
                json!({
                    "sessionId": session_id,
                    "mode": "form",
                    "toolCallId": "tc_elicit_1",
                    "message": "请确认发布配置",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {
                            "env": {
                                "type": "string",
                                "title": "环境",
                                "description": "目标部署环境？",
                                "oneOf": [
                                    {"const": "staging", "title": "(Recommended) Staging"},
                                    {"const": "prod", "title": "Production"}
                                ]
                            },
                            "env_custom": {
                                "type": "string",
                                "title": "自定义环境"
                            },
                            "checks": {
                                "type": "array",
                                "title": "检查项",
                                "description": "选择需要执行的检查",
                                "items": {
                                    "anyOf": [
                                        {"const": "lint", "title": "代码检查"},
                                        {"const": "test", "title": "单元测试"}
                                    ]
                                }
                            },
                            "checks_custom": {
                                "type": "string"
                            },
                            "retries": {
                                "type": "integer",
                                "title": "重试次数",
                                "description": "失败重试次数"
                            },
                            "dry_run": {
                                "type": "boolean",
                                "title": "仅演练",
                                "description": "是否仅演练？"
                            }
                        }
                    }
                }),
            );
            // Send standard `elicitation/complete` notification to verify client ignores it silently.
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "method": "elicitation/complete",
                "params": { "sessionId": session_id, "elicitationId": "elicit-1" }
            }));

            let result_val = reply
                .as_ref()
                .and_then(|r| r.get("result"))
                .cloned()
                .unwrap_or(Value::Null);
            let action = result_val
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("none");

            if action == "cancel" && cancel_flag.load(Ordering::SeqCst) {
                state.send_json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "stopReason": "cancelled" }
                }));
                return;
            }

            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": format!("ELICIT_RESULT={}", serde_json::to_string(&result_val).unwrap())
                    }
                }),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            }));
        }
        "elicitation_url" => {
            let reply = state.call_client(
                json!(88),
                "elicitation/create",
                json!({
                    "sessionId": session_id,
                    "mode": "url",
                    "message": "Please authorize in browser",
                    "url": "https://example.com/auth",
                    "elicitationId": "url-88"
                }),
            );
            let result_val = reply
                .as_ref()
                .and_then(|r| r.get("result"))
                .cloned()
                .unwrap_or(Value::Null);
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": format!("URL_ELICIT_RESULT={}", serde_json::to_string(&result_val).unwrap())
                    }
                }),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            }));
        }
        "ask_question_fallback" => {
            let raw_input = json!({
                "title": "通用自定义 ACP 提问",
                "questions": [
                    {
                        "id": "branch",
                        "header": "分支",
                        "question": "基于哪个分支创建？",
                        "options": ["(Recommended) main", "develop"],
                        "is_multi_select": false
                    }
                ]
            });
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call_ask_fallback_1",
                    "name": "AskUserQuestion",
                    "status": "in_progress",
                    "kind": "other",
                    "title": "Ask user question",
                    "rawInput": raw_input
                }),
            );
            state.send_update(
                &session_id,
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call_ask_fallback_1",
                    "name": "AskUserQuestion",
                    "status": "pending",
                    "rawInput": raw_input
                }),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
            }));
        }
        _ => {
            // Standard conversation turn ("basic" or any arbitrary prompt text).
            let cmds = json!({
                "sessionUpdate": "available_commands_update",
                "availableCommands": [
                    {"name": "plan", "description": "Enter plan mode"},
                    {"name": "compact", "description": "Compact history"}
                ]
            });
            // Send twice identically to exercise AcpMapper deduplication.
            state.send_update(&session_id, cmds.clone());
            state.send_update(&session_id, cmds);
            state.send_update(
                &session_id,
                json!({"sessionUpdate": "usage_update", "used": 0, "size": 1048576}),
            );
            state.send_update(
                &session_id,
                json!({"sessionUpdate": "session_info_update", "title": "Basic Fake Turn"}),
            );
            state.send_update(
                &session_id,
                json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "thinking"}}),
            );
            let extra_reply = if let Ok(var_name) = std::env::var("BRAID_ACP_ECHO_ENV") {
                let val = std::env::var(&var_name).unwrap_or_else(|_| "unset".into());
                format!(",cwd={cwd},env={val}")
            } else {
                String::new()
            };
            state.send_update(
                &session_id,
                json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": format!("reply(model={model},mode={mode},thought={thought_level},pid={}{extra_reply})", state.pid)}}),
            );
            state.send_update(
                &session_id,
                json!({"sessionUpdate": "usage_update", "used": 180, "size": 1048576}),
            );
            state.send_json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {
                        "inputTokens": 120,
                        "outputTokens": 60,
                        "cachedReadTokens": 20,
                        "cachedWriteTokens": 0,
                        "thoughtTokens": 12,
                        "totalTokens": 180
                    }
                }
            }));
        }
    }
}
