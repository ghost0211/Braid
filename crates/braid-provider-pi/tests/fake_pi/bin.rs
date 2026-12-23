//! Offline fake `pi` CLI & `pi --mode rpc` test double modeling real `pi 1.8.0` wire behavior.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

struct FakeModel {
    provider: &'static str,
    id: &'static str,
    name: &'static str,
    reasoning: bool,
    context_window: u64,
    thinking_level_map: Option<Value>,
}

fn catalog() -> Vec<FakeModel> {
    vec![
        FakeModel {
            provider: "agy-router",
            id: "codex/gpt-6-luna",
            name: "GPT-6 Luna",
            reasoning: true,
            context_window: 200_000,
            thinking_level_map: Some(json!({
                "minimal": null,
                "xhigh": "xhigh",
                "max": "max"
            })),
        },
        FakeModel {
            provider: "anthropic",
            id: "claude-sonnet-4",
            name: "Claude Sonnet 4",
            reasoning: true,
            context_window: 200_000,
            thinking_level_map: None,
        },
        FakeModel {
            provider: "local",
            id: "llama-fast",
            name: "Llama Fast",
            reasoning: false,
            context_window: 32_768,
            thinking_level_map: None,
        },
    ]
}

fn model_to_json(m: &FakeModel) -> Value {
    let mut obj = json!({
        "id": m.id,
        "name": m.name,
        "provider": m.provider,
        "api": "openai-responses",
        "reasoning": m.reasoning,
        "input": ["text", "image"],
        "contextWindow": m.context_window,
        "maxTokens": 16384,
    });
    if let Some(map) = &m.thinking_level_map {
        obj["thinkingLevelMap"] = map.clone();
    }
    obj
}

fn default_catalog() -> Vec<Value> {
    catalog().iter().map(model_to_json).collect()
}

fn encoded_model_id(model: &Value) -> String {
    let provider = model
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let id = model.get("id").and_then(Value::as_str).unwrap_or("").trim();
    if provider.is_empty() {
        id.to_string()
    } else {
        format!("{provider}/{id}")
    }
}

fn load_models_json_file(env_key: &str) -> Option<Vec<Value>> {
    let path = std::env::var(env_key).ok()?;
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Vec<Value>>(&raw).ok()
}

fn scoped_model_ids_env() -> Option<Vec<String>> {
    let raw = std::env::var("FAKE_PI_SCOPED_MODELS").ok()?;
    let ids: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    (!ids.is_empty()).then_some(ids)
}

struct ServerState {
    started_at: Instant,
    no_session: bool,
    tools_arg: Option<String>,
    session_id: Mutex<String>,
    session_file: Mutex<Option<String>>,
    active_model_id: Mutex<Option<String>>,
    thinking_level: Mutex<String>,
    is_streaming: AtomicBool,
    clone_counter: AtomicU64,
    tokens_input: AtomicU64,
    tokens_output: AtomicU64,
    tokens_cache_read: AtomicU64,
    last_context_tokens: AtomicU64,
    pending_ui_reqs: Mutex<HashMap<String, oneshot::Sender<Value>>>,
    abort_tx: Mutex<Option<oneshot::Sender<()>>>,
    out_tx: mpsc::UnboundedSender<(Value, bool)>,
}

impl ServerState {
    fn send(&self, msg: Value) {
        let _ = self.out_tx.send((msg, false));
    }

    fn send_crlf(&self, msg: Value) {
        let _ = self.out_tx.send((msg, true));
    }

    fn current_catalog(&self) -> Vec<Value> {
        if std::env::var("FAKE_PI_AUTH").as_deref() == Ok("empty") {
            return Vec::new();
        }
        if let Ok(delay_raw) = std::env::var("FAKE_PI_DELAYED_AFTER_MS")
            && let Ok(delay_ms) = delay_raw.parse::<u64>()
            && self.started_at.elapsed() >= Duration::from_millis(delay_ms)
            && let Some(delayed) = load_models_json_file("FAKE_PI_DELAYED_MODELS_FILE")
        {
            return delayed;
        }
        load_models_json_file("FAKE_PI_MODELS_FILE").unwrap_or_else(default_catalog)
    }

    fn current_model(&self) -> Option<Value> {
        let models = self.current_catalog();
        if models.is_empty() {
            return None;
        }
        if let Some(active_id) = self.active_model_id.lock().clone()
            && let Some(found) = models.iter().find(|m| encoded_model_id(m) == active_id)
        {
            return Some(found.clone());
        }
        models.into_iter().next()
    }

    async fn send_ui_dialog(&self, id: &str, payload: Value) -> Option<Value> {
        let (tx, rx) = oneshot::channel();
        self.pending_ui_reqs.lock().insert(id.to_string(), tx);
        self.send(payload);
        tokio::time::timeout(Duration::from_secs(10), rx)
            .await
            .ok()
            .and_then(|res| res.ok())
    }
}

fn record_invocation(args: &[String]) {
    let Ok(log_path) = std::env::var("FAKE_PI_ARGS_LOG") else {
        return;
    };
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "{}", json!({ "args": args, "cwd": cwd }));
    }
}

fn maybe_spawn_sleeper() {
    if std::env::var("FAKE_PI_SPAWN_SLEEPER").as_deref() != Ok("1") {
        return;
    }
    let Ok(pid_file) = std::env::var("FAKE_PI_SLEEPER_PID_FILE") else {
        return;
    };

    #[cfg(windows)]
    let child = std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 120"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();

    #[cfg(not(windows))]
    let child = std::process::Command::new("sleep")
        .arg("120")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();

    if let Ok(c) = child {
        let _ = std::fs::write(pid_file, c.id().to_string());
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

    let shell = std::env::var_os("BRAID_PI_TEST_SH")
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

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build fake_pi tokio runtime")
        .block_on(async_main());
}

async fn async_main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    record_invocation(&args);

    if args.first().map(String::as_str) == Some("--version") {
        let ver = std::env::var("FAKE_PI_VERSION").unwrap_or_else(|_| "1.8.0".to_string());
        println!("{ver}");
        return;
    }

    if args.first().map(String::as_str) == Some("--help") {
        println!("Usage: pi [options]");
        println!("  --mode <mode>     Output mode: text, json, or rpc");
        println!("  --session <path>  Open a session");
        if std::env::var("FAKE_PI_SUPPORTS_FORK").as_deref() == Ok("1") {
            println!("  --fork <path|id>  Fork a session into the current directory");
        }
        return;
    }

    if args.first().map(String::as_str) == Some("update") {
        if std::env::var("FAKE_PI_UPDATE_FAIL").as_deref() == Ok("1") {
            eprintln!("simulated remote pi update failure");
            std::process::exit(7);
        }
        println!("pi updated: {}", args.join(" "));
        return;
    }

    let mut is_rpc = false;
    let mut no_session = false;
    let mut session_arg: Option<String> = None;
    let mut fork_arg: Option<String> = None;
    let mut tools_arg: Option<String> = None;

    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "--mode" => {
                if args.get(idx + 1).map(String::as_str) == Some("rpc") {
                    is_rpc = true;
                }
                idx += 2;
            }
            "--no-session" => {
                no_session = true;
                idx += 1;
            }
            "--session" => {
                session_arg = args.get(idx + 1).cloned();
                idx += 2;
            }
            "--fork" => {
                fork_arg = args.get(idx + 1).cloned();
                idx += 2;
            }
            "--tools" => {
                tools_arg = args.get(idx + 1).cloned();
                idx += 2;
            }
            _ => idx += 1,
        }
    }

    if !is_rpc {
        eprintln!("fake_pi: expected --mode rpc, got {args:?}");
        std::process::exit(2);
    }

    maybe_spawn_sleeper();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<(Value, bool)>();
    tokio::task::spawn_blocking(move || {
        let mut stdout = std::io::stdout().lock();
        while let Some((msg, crlf)) = out_rx.blocking_recv() {
            if let Ok(line) = serde_json::to_string(&msg) {
                let ending = if crlf { "\r\n" } else { "\n" };
                if stdout.write_all(line.as_bytes()).is_err()
                    || stdout.write_all(ending.as_bytes()).is_err()
                    || stdout.flush().is_err()
                {
                    break;
                }
            }
        }
    });

    let initial_session_file = if no_session {
        None
    } else if let Some(fork_src) = fork_arg {
        if std::env::var("FAKE_PI_REJECT_FORK").as_deref() == Ok("1") {
            eprintln!("error: unknown option '--fork'");
            std::process::exit(1);
        }
        let base_dir = std::env::var("FAKE_PI_SESSIONS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir().join("fake-pi-sessions"));
        let _ = std::fs::create_dir_all(&base_dir);
        let file = base_dir.join(format!("forked-{}.jsonl", std::process::id()));
        let _ = std::fs::write(
            &file,
            format!("{{\"type\":\"session\",\"forkedFrom\":\"{fork_src}\"}}\n"),
        );
        Some(file.to_string_lossy().into_owned())
    } else if let Some(existing) = session_arg {
        Some(existing)
    } else {
        let base_dir = std::env::var("FAKE_PI_SESSIONS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir().join("fake-pi-sessions"));
        let _ = std::fs::create_dir_all(&base_dir);
        let file = base_dir.join(format!("session-{}.jsonl", std::process::id()));
        let _ = std::fs::write(&file, "{\"type\":\"session\",\"version\":3}\n");
        Some(file.to_string_lossy().into_owned())
    };

    let initial_model_id = std::env::var("FAKE_PI_INITIAL_MODEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| scoped_model_ids_env().and_then(|ids| ids.into_iter().next()));

    let state = Arc::new(ServerState {
        started_at: Instant::now(),
        no_session,
        tools_arg,
        session_id: Mutex::new(format!("sess-{}", std::process::id())),
        session_file: Mutex::new(initial_session_file),
        active_model_id: Mutex::new(initial_model_id),
        thinking_level: Mutex::new("medium".to_string()),
        is_streaming: AtomicBool::new(false),
        clone_counter: AtomicU64::new(1),
        tokens_input: AtomicU64::new(0),
        tokens_output: AtomicU64::new(0),
        tokens_cache_read: AtomicU64::new(0),
        last_context_tokens: AtomicU64::new(0),
        pending_ui_reqs: Mutex::new(HashMap::new()),
        abort_tx: Mutex::new(None),
        out_tx,
    });

    // Mirror real Pi 1.8.0 startup: emit async extension_ui_request frames BEFORE any command response!
    state.send(json!({
        "type": "extension_ui_request",
        "id": "startup-status-1",
        "method": "setStatus",
        "statusKey": "git",
        "statusText": "branch: wp/65-provider-pi"
    }));
    state.send_crlf(json!({
        "type": "extension_ui_request",
        "id": "startup-widget-1",
        "method": "setWidget",
        "widgetKey": "banner",
        "widgetLines": ["Pi 1.8.0 fake extension ready"]
    }));

    let (in_tx, mut in_rx) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines().map_while(Result::ok) {
            if in_tx.send(line).is_err() {
                break;
            }
        }
    });

    while let Some(line) = in_rx.recv().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            state.send(json!({
                "type": "response",
                "command": "parse",
                "success": false,
                "error": "Failed to parse command"
            }));
            continue;
        };

        let Some(cmd_type) = msg.get("type").and_then(Value::as_str) else {
            continue;
        };
        let id = msg
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        match cmd_type {
            "extension_ui_response" => {
                if let Some(req_id) = id
                    && let Some(tx) = state.pending_ui_reqs.lock().remove(&req_id)
                {
                    let _ = tx.send(msg);
                }
            }
            "get_state" => {
                let model = state.current_model();
                let mut data = json!({
                    "model": model,
                    "thinkingLevel": state.thinking_level.lock().clone(),
                    "isStreaming": state.is_streaming.load(Ordering::Acquire),
                    "isCompacting": false,
                    "sessionId": state.session_id.lock().clone(),
                    "messageCount": 0,
                    "pendingMessageCount": 0,
                });
                if let Some(sf) = state.session_file.lock().clone() {
                    data["sessionFile"] = Value::String(sf);
                }
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "get_state",
                    "success": true,
                    "data": data,
                }));
            }
            "get_available_models" => {
                // Inject another out-of-order extension_ui_request right before responding!
                state.send(json!({
                    "type": "extension_ui_request",
                    "id": "pre-models-status",
                    "method": "setStatus",
                    "statusKey": "models",
                    "statusText": "loaded"
                }));

                let models = state.current_catalog();
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "get_available_models",
                    "success": true,
                    "data": { "models": models },
                }));
            }
            "cycle_model" => {
                if std::env::var("FAKE_PI_UNSUPPORTED_CYCLE").as_deref() == Ok("1") {
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "cycle_model",
                        "success": false,
                        "error": "Unsupported command: cycle_model",
                    }));
                    continue;
                }

                let all_models = state.current_catalog();
                let (pool, is_scoped): (Vec<Value>, bool) = match scoped_model_ids_env() {
                    Some(scope_ids) => {
                        let scoped: Vec<Value> = scope_ids
                            .iter()
                            .filter_map(|target| {
                                all_models
                                    .iter()
                                    .find(|m| encoded_model_id(m) == *target)
                                    .cloned()
                            })
                            .collect();
                        (scoped, true)
                    }
                    None => (all_models, false),
                };

                if pool.len() <= 1 {
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "cycle_model",
                        "success": true,
                        "data": null,
                    }));
                } else {
                    let current_id = state.current_model().map(|m| encoded_model_id(&m));
                    let next_idx = current_id
                        .as_deref()
                        .and_then(|cur| pool.iter().position(|m| encoded_model_id(m) == cur))
                        .map(|idx| (idx + 1) % pool.len())
                        .unwrap_or(0);
                    let next_model = pool[next_idx].clone();
                    *state.active_model_id.lock() = Some(encoded_model_id(&next_model));
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "cycle_model",
                        "success": true,
                        "data": {
                            "model": next_model,
                            "thinkingLevel": state.thinking_level.lock().clone(),
                            "isScoped": is_scoped,
                        },
                    }));
                }
            }
            "get_commands" => {
                let cwd_name = std::env::current_dir()
                    .ok()
                    .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
                    .unwrap_or_else(|| "root".to_string());
                let mut commands = vec![
                    json!({
                        "name": "ext-handled",
                        "description": format!("Extension command in {cwd_name}"),
                        "source": "extension",
                        "inputHint": "<target>"
                    }),
                    json!({
                        "name": "fix-tests",
                        "description": "Fix failing tests",
                        "source": "prompt",
                        "hint": "[filter]"
                    }),
                    json!({
                        "name": "skill:rust",
                        "description": "Rust coding skill",
                        "source": "skill"
                    }),
                ];
                if let Ok(extra_path) = std::env::var("FAKE_PI_EXTRA_COMMANDS_FILE")
                    && let Ok(raw) = std::fs::read_to_string(extra_path)
                    && let Ok(extra_cmds) = serde_json::from_str::<Vec<Value>>(&raw)
                {
                    commands.extend(extra_cmds);
                }
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "get_commands",
                    "success": true,
                    "data": {
                        "commands": commands
                    }
                }));
            }
            "set_model" => {
                let provider = msg.get("provider").and_then(Value::as_str).unwrap_or("");
                let model_id = msg.get("modelId").and_then(Value::as_str).unwrap_or("");
                let list = state.current_catalog();
                if let Some(found) = list.iter().find(|m| {
                    m.get("provider").and_then(Value::as_str) == Some(provider)
                        && m.get("id").and_then(Value::as_str) == Some(model_id)
                }) {
                    *state.active_model_id.lock() = Some(encoded_model_id(found));
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "set_model",
                        "success": true,
                        "data": found,
                    }));
                } else {
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "set_model",
                        "success": false,
                        "error": format!("Model not found: provider={provider}, modelId={model_id}"),
                    }));
                }
            }
            "set_thinking_level" => {
                let level = msg
                    .get("level")
                    .and_then(Value::as_str)
                    .unwrap_or("medium")
                    .to_string();
                *state.thinking_level.lock() = level.clone();
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "set_thinking_level",
                    "success": true,
                }));
                state.send(json!({
                    "type": "thinking_level_changed",
                    "level": level,
                }));
            }
            "clone" => {
                if std::env::var("FAKE_PI_CANCEL_CLONE").as_deref() == Ok("1") {
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "clone",
                        "success": true,
                        "data": { "cancelled": true },
                    }));
                } else {
                    let n = state.clone_counter.fetch_add(1, Ordering::Relaxed);
                    let mut sf_guard = state.session_file.lock();
                    if let Some(orig) = sf_guard.clone() {
                        let cloned = format!("{orig}.clone-{n}.jsonl");
                        let _ = std::fs::write(&cloned, "{\"type\":\"session\",\"version\":3}\n");
                        *sf_guard = Some(cloned);
                    }
                    *state.session_id.lock() = format!("sess-clone-{n}");
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "clone",
                        "success": true,
                        "data": { "cancelled": false },
                    }));
                }
            }
            "get_session_stats" => {
                let context_window = state
                    .current_model()
                    .and_then(|m| m.get("contextWindow").and_then(Value::as_u64))
                    .unwrap_or(200_000);
                let inp = state.tokens_input.load(Ordering::Acquire);
                let out = state.tokens_output.load(Ordering::Acquire);
                let cache_r = state.tokens_cache_read.load(Ordering::Acquire);
                let ctx_used = state.last_context_tokens.load(Ordering::Acquire);
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "get_session_stats",
                    "success": true,
                    "data": {
                        "sessionFile": state.session_file.lock().clone(),
                        "sessionId": state.session_id.lock().clone(),
                        "tokens": {
                            "input": inp,
                            "output": out,
                            "cacheRead": cache_r,
                            "cacheWrite": 0,
                            "total": inp + out + cache_r,
                        },
                        "contextUsage": {
                            "tokens": ctx_used,
                            "contextWindow": context_window,
                            "percent": (ctx_used as f64 / context_window as f64) * 100.0,
                        }
                    }
                }));
            }
            "compact" => {
                let custom = msg
                    .get("customInstructions")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if custom.contains("[fail]") {
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "compact",
                        "success": false,
                        "error": "Nothing to compact",
                    }));
                } else {
                    state.last_context_tokens.store(120, Ordering::Release);
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "compact",
                        "success": true,
                        "data": {
                            "tokensBefore": 440,
                            "customInstructions": custom,
                        }
                    }));
                }
            }
            "steer" => {
                let text = msg["message"].as_str().unwrap_or_default();
                let (success, data) = match text {
                    "只改前端" => (true, json!({"disposition": "queued"})),
                    "handled-steer" => (true, json!({"disposition": "handled"})),
                    "unknown-disposition" => (true, json!({"disposition": "ignored"})),
                    _ => (false, json!(null)),
                };
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "steer",
                    "success": success,
                    "data": data,
                    "error": if success { Value::Null } else { json!("rejected steer") }
                }));
            }
            "clear_queue" => {
                if std::env::var("FAKE_PI_SLOW_CLEAR_QUEUE").as_deref() == Ok("1") {
                    let st = Arc::clone(&state);
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        st.send(json!({
                            "id": id,
                            "type": "response",
                            "command": "clear_queue",
                            "success": true,
                            "data": { "steering": [], "followUp": [] },
                        }));
                    });
                } else {
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "clear_queue",
                        "success": true,
                        "data": { "steering": [], "followUp": [] },
                    }));
                }
            }
            "abort" => {
                if let Some(tx) = state.abort_tx.lock().take() {
                    let _ = tx.send(());
                }
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "abort",
                    "success": true,
                }));
            }
            "prompt" => {
                let message = msg
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let image_count = msg
                    .get("images")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0);

                if message.trim_start().starts_with("/ext-handled") {
                    state.send(json!({
                        "type": "extension_ui_request",
                        "id": "ext-notify-1",
                        "method": "notify",
                        "message": "Handled directly by extension",
                        "notifyType": "info"
                    }));
                    state.send(json!({
                        "id": id,
                        "type": "response",
                        "command": "prompt",
                        "success": true,
                        "data": { "disposition": "handled" },
                    }));
                    continue;
                }

                state.is_streaming.store(true, Ordering::Release);
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": "prompt",
                    "success": true,
                    "data": { "disposition": "started" },
                }));

                let st = Arc::clone(&state);
                tokio::spawn(async move {
                    run_fake_turn(st, message, image_count).await;
                });
            }
            other => {
                state.send(json!({
                    "id": id,
                    "type": "response",
                    "command": other,
                    "success": false,
                    "error": format!("Unsupported fake_pi command: {other}"),
                }));
            }
        }
    }

    let _ = state.no_session;
}

async fn run_fake_turn(state: Arc<ServerState>, message: String, image_count: usize) {
    let (abort_tx, mut abort_rx) = oneshot::channel();
    *state.abort_tx.lock() = Some(abort_tx);

    state.send(json!({"type": "agent_start"}));
    state.send(json!({"type": "turn_start"}));
    state.send(json!({"type": "message_start", "message": {"role": "assistant", "content": [], "stopReason": "pending"}}));

    if message.contains("[cancel-test]") {
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "working..."}
        }));
        let _ = tokio::time::timeout(Duration::from_secs(10), &mut abort_rx).await;
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_end", "messages": [], "willRetry": false}));
        state.send(json!({"type": "agent_settled", "aborted": true}));
        return;
    }

    if message.contains("[silent-drop-cancel-test]") {
        // Simulates a buggy extension or already-idle Pi process that stops streaming on abort
        // without ever emitting `agent_settled`.
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": "hanging..."}
        }));
        let _ = tokio::time::timeout(Duration::from_secs(10), &mut abort_rx).await;
        state.is_streaming.store(false, Ordering::Release);
        return;
    }

    if message.contains("[confirm-test]") {
        let reply = state
            .send_ui_dialog(
                "dialog-confirm-1",
                json!({
                    "type": "extension_ui_request",
                    "id": "dialog-confirm-1",
                    "method": "confirm",
                    "extensionName": "deploy-guard",
                    "title": "Run deployment?",
                    "message": "Confirm deployment to staging"
                }),
            )
            .await;
        let confirmed = reply
            .as_ref()
            .and_then(|v| v.get("confirmed"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": format!("confirmed={confirmed}")}
        }));
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_end", "contentIndex": 0, "content": format!("confirmed={confirmed}")}
        }));
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_settled", "aborted": false}));
        return;
    }

    if message.contains("[select-test]") {
        let reply = state
            .send_ui_dialog(
                "dialog-select-1",
                json!({
                    "type": "extension_ui_request",
                    "id": "dialog-select-1",
                    "method": "select",
                    "title": "Pick action",
                    "options": ["Allow", "Block"]
                }),
            )
            .await;
        let value = reply
            .as_ref()
            .and_then(|v| v.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("cancelled");
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": format!("selected={value}")}
        }));
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_end", "contentIndex": 0, "content": format!("selected={value}")}
        }));
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_settled", "aborted": false}));
        return;
    }

    if message.contains("[input-test]") {
        let reply = state
            .send_ui_dialog(
                "dialog-input-1",
                json!({
                    "type": "extension_ui_request",
                    "id": "dialog-input-1",
                    "method": "input",
                    "title": "Enter API token",
                    "placeholder": "sk-..."
                }),
            )
            .await;
        let text = if let Some(val) = reply
            .as_ref()
            .and_then(|v| v.get("value"))
            .and_then(Value::as_str)
        {
            format!("input_value={val}")
        } else {
            let cancelled = reply
                .as_ref()
                .and_then(|v| v.get("cancelled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            format!("input_cancelled={cancelled}")
        };
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": text}
        }));
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_end", "contentIndex": 0, "content": text}
        }));
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_settled", "aborted": false}));
        return;
    }

    if message.contains("[editor-test]") {
        let reply = state
            .send_ui_dialog(
                "dialog-editor-1",
                json!({
                    "type": "extension_ui_request",
                    "id": "dialog-editor-1",
                    "method": "editor",
                    "title": "Edit release notes",
                    "prefill": "draft"
                }),
            )
            .await;
        let text = if let Some(val) = reply
            .as_ref()
            .and_then(|v| v.get("value"))
            .and_then(Value::as_str)
        {
            format!("editor_value={val}")
        } else {
            let cancelled = reply
                .as_ref()
                .and_then(|v| v.get("cancelled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            format!("editor_cancelled={cancelled}")
        };
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "contentIndex": 0, "delta": text}
        }));
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_end", "contentIndex": 0, "content": text}
        }));
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_settled", "aborted": false}));
        return;
    }

    if message.contains("[retry-compaction-test]") {
        state.send(json!({
            "type": "auto_retry_start",
            "attempt": 2,
            "maxAttempts": 3,
            "delayMs": 3000,
            "errorMessage": "429 rate limited"
        }));
        state.send(json!({
            "type": "auto_retry_end",
            "success": true,
            "attempt": 2
        }));
        state.send(json!({
            "type": "compaction_start",
            "reason": "overflow",
            "tokensBefore": 180_000
        }));
        state.send(json!({
            "type": "compaction_end",
            "aborted": false,
            "result": {
                "tokensBefore": 180_000,
                "tokensAfter": 42_000,
                "summary": "Retained key architecture decisions"
            }
        }));
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {
                "type": "text_delta",
                "contentIndex": 0,
                "delta": "recovered-after-retry"
            }
        }));
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {
                "type": "text_end",
                "contentIndex": 0,
                "content": "recovered-after-retry"
            }
        }));
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_settled", "aborted": false}));
        return;
    }

    if message.contains("[select-loop-cancel-test]") {
        // Simulate a Pi multi-select questionnaire extension that fires repeated `select`
        // dialogs in a tight loop; while `cancel_requested` is active on the client, every
        // follow-up `select` must immediately receive `cancelled: true` without emitting
        // additional QuestionRequested events.
        let mut all_cancelled = true;
        for round in 1..=4 {
            let req_id = format!("dialog-loop-{round}");
            let reply = state
                .send_ui_dialog(
                    &req_id,
                    json!({
                        "type": "extension_ui_request",
                        "id": req_id,
                        "method": "select",
                        "title": format!("Loop Select #{round}"),
                        "options": ["□ Option A", "□ Option B", "✓ Confirm"]
                    }),
                )
                .await;
            let was_cancelled = reply
                .as_ref()
                .and_then(|v| v.get("cancelled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !was_cancelled {
                all_cancelled = false;
                break;
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(3), &mut abort_rx).await;
        state.send(json!({
            "type": "message_update",
            "assistantMessageEvent": {
                "type": "text_delta",
                "contentIndex": 0,
                "delta": format!("loop_all_cancelled={all_cancelled}")
            }
        }));
        state.is_streaming.store(false, Ordering::Release);
        state.send(json!({"type": "agent_settled", "aborted": true}));
        return;
    }

    // Standard rich streaming turn: thinking -> bash tool w/ partialResult -> text w/ U+2028 -> usage -> agent_settled.
    state.send(json!({
        "type": "message_update",
        "assistantMessageEvent": {"type": "thinking_start", "contentIndex": 0}
    }));
    state.send(json!({
        "type": "message_update",
        "assistantMessageEvent": {"type": "thinking_delta", "contentIndex": 0, "delta": "Analyzing request..."}
    }));
    state.send(json!({
        "type": "message_update",
        "assistantMessageEvent": {"type": "thinking_end", "contentIndex": 0, "content": "Analyzing request..."}
    }));

    state.send(json!({
        "type": "message_update",
        "assistantMessageEvent": {"type": "toolcall_start", "contentIndex": 1, "id": "tc-bash-1", "toolName": "bash"}
    }));
    state.send(json!({
        "type": "message_update",
        "assistantMessageEvent": {
            "type": "toolcall_end",
            "contentIndex": 1,
            "toolCall": {"type": "toolCall", "id": "tc-bash-1", "name": "bash", "arguments": {"command": "echo hi"}}
        }
    }));
    state.send(json!({
        "type": "tool_execution_start",
        "toolCallId": "tc-bash-1",
        "toolName": "bash",
        "args": {"command": "echo hi"}
    }));
    state.send(json!({
        "type": "tool_execution_update",
        "toolCallId": "tc-bash-1",
        "toolName": "bash",
        "partialResult": {"content": [{"type": "text", "text": "chunk-1\n"}]}
    }));
    state.send(json!({
        "type": "tool_execution_end",
        "toolCallId": "tc-bash-1",
        "toolName": "bash",
        "isError": false,
        "result": {"content": [{"type": "text", "text": "chunk-1\nchunk-2\n"}], "details": {"exitCode": 0}}
    }));

    let model_id_str = state
        .current_model()
        .map(|m| encoded_model_id(&m))
        .unwrap_or_default();
    let thinking = state.thinking_level.lock().clone();
    let tools = state
        .tools_arg
        .clone()
        .unwrap_or_else(|| "default".to_string());
    let reply_text = format!(
        "model={model_id_str}|thinking={thinking}|tools={tools}|images={image_count}|msg={message}\u{2028}ok",
    );

    state.send(json!({
        "type": "message_update",
        "usage": {"input": 300, "output": 40, "cacheRead": 100, "cacheWrite": 0, "totalTokens": 440},
        "assistantMessageEvent": {"type": "text_delta", "contentIndex": 2, "delta": reply_text}
    }));
    state.send(json!({
        "type": "message_update",
        "assistantMessageEvent": {"type": "text_end", "contentIndex": 2, "content": reply_text}
    }));
    state.send(json!({
        "type": "message_end",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": reply_text}],
            "stopReason": "stop",
            "usage": {"input": 300, "output": 40, "cacheRead": 100, "cacheWrite": 0, "totalTokens": 440}
        }
    }));

    state.tokens_input.fetch_add(300, Ordering::AcqRel);
    state.tokens_output.fetch_add(40, Ordering::AcqRel);
    state.tokens_cache_read.fetch_add(100, Ordering::AcqRel);
    state.last_context_tokens.store(440, Ordering::Release);

    state.send(json!({"type": "turn_end", "message": {"role": "assistant"}, "toolResults": []}));
    state.send(json!({"type": "agent_end", "messages": [], "willRetry": false}));
    state.is_streaming.store(false, Ordering::Release);
    state.send(json!({"type": "agent_settled", "aborted": false}));
}
