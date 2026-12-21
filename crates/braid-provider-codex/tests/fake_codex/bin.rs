//! Multi-thread fake `codex` CLI & `codex app-server` test double for offline tests.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

#[derive(Clone, Debug)]
struct ThreadRecord {
    cwd: String,
    model: String,
    mode: String,
    approval_policy: String,
    effort: String,
    goal: Option<String>,
    turn_count: u64,
    cumulative_input: i64,
    cumulative_output: i64,
}

struct ServerState {
    next_thread_num: AtomicI64,
    next_turn_num: AtomicI64,
    next_server_req_id: AtomicI64,
    threads: Mutex<HashMap<String, ThreadRecord>>,
    persisted_forks: Mutex<HashMap<String, String>>,
    pending_server_reqs: Mutex<HashMap<i64, oneshot::Sender<Value>>>,
    cancel_tokens: Mutex<HashMap<String, oneshot::Sender<()>>>,
    out_tx: mpsc::UnboundedSender<Value>,
}

impl ServerState {
    fn send(&self, msg: Value) {
        let _ = self.out_tx.send(msg);
    }

    async fn send_server_request(&self, method: &str, params: Value) -> Option<Value> {
        let id = self.next_server_req_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending_server_reqs.lock().insert(id, tx);
        // Deliberately omit `"jsonrpc": "2.0"` to mirror real `codex-cli 0.173.0` wire frames.
        self.send(json!({
            "id": id,
            "method": method,
            "params": params,
        }));
        rx.await.ok()
    }
}

#[tokio::main]
pub async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--version") {
        let ver = std::env::var("FAKE_CODEX_VERSION").unwrap_or_else(|_| "0.173.0".to_string());
        println!("codex-cli {ver}");
        return;
    }

    if args.first().map(String::as_str) != Some("app-server") {
        eprintln!("fake_codex: unexpected arguments: {args:?}");
        std::process::exit(2);
    }

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    tokio::task::spawn_blocking(move || {
        let mut stdout = std::io::stdout().lock();
        while let Some(msg) = out_rx.blocking_recv() {
            if let Ok(line) = serde_json::to_string(&msg) {
                if writeln!(stdout, "{line}").is_err() {
                    break;
                }
                let _ = stdout.flush();
            }
        }
    });

    let state = Arc::new(ServerState {
        next_thread_num: AtomicI64::new(1),
        next_turn_num: AtomicI64::new(1),
        // Start at 0 just like real codex app-server!
        next_server_req_id: AtomicI64::new(0),
        threads: Mutex::new(HashMap::new()),
        persisted_forks: Mutex::new(HashMap::new()),
        pending_server_reqs: Mutex::new(HashMap::new()),
        cancel_tokens: Mutex::new(HashMap::new()),
        out_tx,
    });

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
            continue;
        };

        // Client response to a server->client approval request.
        if msg.get("method").is_none()
            && let Some(id) = msg.get("id").and_then(Value::as_i64)
        {
            if let Some(tx) = state.pending_server_reqs.lock().remove(&id) {
                let result = msg.get("result").cloned().unwrap_or(Value::Null);
                let _ = tx.send(result);
            }
            continue;
        }

        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            continue;
        };
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialized" => {}
            "initialize" => {
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "userAgent": "fake-codex/0.173.0",
                            "codexHome": "C:\\fake\\.codex",
                            "platformFamily": "windows",
                            "platformOs": "windows",
                        }
                    }));
                }
            }
            "account/read" => {
                let auth_mode =
                    std::env::var("FAKE_CODEX_AUTH").unwrap_or_else(|_| "chatgpt".to_string());
                let result = match auth_mode.as_str() {
                    "unauthenticated" => json!({
                        "account": null,
                        "requiresOpenaiAuth": true,
                    }),
                    "custom" => json!({
                        "account": null,
                        "requiresOpenaiAuth": false,
                    }),
                    _ => json!({
                        "account": {
                            "type": "chatgpt",
                            "email": "dev@example.com",
                            "planType": "plus"
                        },
                        "requiresOpenaiAuth": true,
                    }),
                };
                if let Some(req_id) = id {
                    state.send(json!({ "id": req_id, "result": result }));
                }
            }
            "model/list" => {
                if let Some(req_id) = id {
                    let custom_models = std::env::var("FAKE_CODEX_MODELS_FILE")
                        .ok()
                        .and_then(|path| std::fs::read_to_string(path).ok())
                        .and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok());
                    let data = custom_models.unwrap_or_else(|| {
                        vec![
                            json!({
                                "id": "codex/gpt-6-luna",
                                "model": "codex/gpt-6-luna",
                                "displayName": "GPT-6-Luna",
                                "hidden": false,
                                "supportedReasoningEfforts": [
                                    {"reasoningEffort": "none", "description": "Off"},
                                    {"reasoningEffort": "low", "description": "Low"},
                                    {"reasoningEffort": "medium", "description": "Medium"},
                                    {"reasoningEffort": "high", "description": "High"},
                                    {"reasoningEffort": "ultra", "description": "Ultra"}
                                ],
                                "defaultReasoningEffort": "low",
                                "isDefault": true
                            }),
                            json!({
                                "id": "codex/gpt-6.2-sol",
                                "model": "codex/gpt-6.2-sol",
                                "displayName": "GPT-6.2-Sol",
                                "hidden": false,
                                "supportedReasoningEfforts": [
                                    {"reasoningEffort": "low", "description": "Low"},
                                    {"reasoningEffort": "xhigh", "description": "XHigh"},
                                    {"reasoningEffort": "max", "description": "Max"}
                                ],
                                "defaultReasoningEffort": "medium",
                                "isDefault": false
                            }),
                            json!({
                                "id": "codex/hidden-internal",
                                "model": "codex/hidden-internal",
                                "displayName": "Hidden",
                                "hidden": true,
                                "supportedReasoningEfforts": [],
                                "isDefault": false
                            }),
                        ]
                    });
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "data": data,
                            "nextCursor": null
                        }
                    }));
                }
            }
            "account/rateLimits/read" => {
                let auth_mode =
                    std::env::var("FAKE_CODEX_AUTH").unwrap_or_else(|_| "chatgpt".to_string());
                if let Some(req_id) = id {
                    if auth_mode == "custom" || auth_mode == "unauthenticated" {
                        state.send(json!({
                            "id": req_id,
                            "error": {
                                "code": -32600,
                                "message": "codex account authentication required to read rate limits"
                            }
                        }));
                    } else {
                        state.send(json!({
                            "id": req_id,
                            "result": {
                                "rateLimits": {
                                    "limitId": "codex",
                                    "primary": {
                                        "usedPercent": 24,
                                        "windowDurationMins": 300,
                                        "resetsAt": 1796400000
                                    },
                                    "secondary": {
                                        "usedPercent": 61,
                                        "windowDurationMins": 10080,
                                        "resetsAt": 1796900000
                                    },
                                    "credits": {
                                        "hasCredits": true,
                                        "unlimited": false,
                                        "balance": "$18.40"
                                    }
                                }
                            }
                        }));
                    }
                }
            }
            "skills/list" => {
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "data": [{
                                "cwd": ".",
                                "skills": [
                                    {
                                        "name": "review-pr",
                                        "description": "Review pull requests thoroughly.",
                                        "enabled": true,
                                        "path": "C:\\fake\\SKILL.md",
                                        "scope": "user",
                                        "interface": {
                                            "defaultPrompt": "[pr-number]"
                                        }
                                    },
                                    {
                                        "name": "disabled-skill",
                                        "description": "Should be skipped.",
                                        "enabled": false,
                                        "path": "C:\\fake\\DISABLED.md",
                                        "scope": "repo"
                                    }
                                ]
                            }]
                        }
                    }));
                }
            }
            "mcpServerStatus/list" => {
                if let Some(req_id) = id {
                    let mode = std::env::var("FAKE_CODEX_MCP_MODE").unwrap_or_default();
                    if mode == "unsupported" {
                        state.send(json!({
                            "id": req_id,
                            "error": {
                                "code": -32601,
                                "message": "Method not found: mcpServerStatus/list"
                            }
                        }));
                    } else if mode == "empty" {
                        state.send(json!({
                            "id": req_id,
                            "result": {
                                "data": [],
                                "nextCursor": null
                            }
                        }));
                    } else {
                        let cursor = params.get("cursor").and_then(Value::as_str);
                        if cursor == Some("page-2") {
                            state.send(json!({
                                "id": req_id,
                                "result": {
                                    "data": [
                                        {
                                            "name": "playwright",
                                            "authStatus": "unsupported",
                                            "runtimeStatus": "disabled",
                                            "tools": {},
                                            "resources": [],
                                            "resourceTemplates": []
                                        },
                                        {
                                            "name": "github",
                                            "authStatus": "notLoggedIn",
                                            "runtimeStatus": "authenticationRequired",
                                            "tools": {},
                                            "resources": [],
                                            "resourceTemplates": []
                                        }
                                    ],
                                    "nextCursor": null
                                }
                            }));
                        } else {
                            state.send(json!({
                                "id": req_id,
                                "result": {
                                    "data": [
                                        {
                                            "name": "context7",
                                            "authStatus": "unsupported",
                                            "runtimeStatus": "connected",
                                            "tools": {
                                                "resolve-library-id": { "name": "resolve-library-id", "inputSchema": {} },
                                                "query-docs": { "name": "query-docs", "inputSchema": {} },
                                                "list-libraries": { "name": "list-libraries", "inputSchema": {} }
                                            },
                                            "resources": [],
                                            "resourceTemplates": []
                                        },
                                        {
                                            "name": "postgres-readonly",
                                            "authStatus": "unsupported",
                                            "runtimeStatus": "failed",
                                            "tools": {},
                                            "toolsError": "Connection refused on 127.0.0.1:5432",
                                            "resources": [],
                                            "resourceTemplates": []
                                        }
                                    ],
                                    "nextCursor": "page-2"
                                }
                            }));
                        }
                    }
                }
            }
            "thread/start" => {
                let n = state.next_thread_num.fetch_add(1, Ordering::Relaxed);
                let tid = format!("thr-fake-{}-{n}", std::process::id());
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("codex/gpt-6-luna")
                    .to_string();
                let approval_policy = params
                    .get("approvalPolicy")
                    .and_then(Value::as_str)
                    .unwrap_or("untrusted")
                    .to_string();
                state.threads.lock().insert(
                    tid.clone(),
                    ThreadRecord {
                        cwd: cwd.clone(),
                        model: model.clone(),
                        mode: "default".into(),
                        approval_policy: approval_policy.clone(),
                        effort: "low".into(),
                        goal: None,
                        turn_count: 0,
                        cumulative_input: 0,
                        cumulative_output: 0,
                    },
                );
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "thread": {
                                "id": tid,
                                "cwd": cwd,
                                "model": model,
                                "reasoningEffort": "low",
                            },
                            "model": model,
                            "modelProvider": "openai",
                            "reasoningEffort": "low",
                            "approvalPolicy": approval_policy,
                            "cwd": cwd,
                        }
                    }));
                }
            }
            "thread/read" if params["includeTurns"] == true => {
                state.send(json!({
                    "id": id,
                    "result": { "thread": {
                        "id": params["threadId"], "cwd": ".",
                        "turns": [
                            { "id": "native-first", "status": "completed", "items": [] },
                            { "id": "native-second", "status": "completed", "items": [] },
                        ]
                    }}
                }));
            }
            "thread/revert" => {
                if params["beforeTurnId"] == "native-second"
                    && state
                        .threads
                        .lock()
                        .contains_key(params["threadId"].as_str().unwrap_or(""))
                {
                    state.send(json!({ "id": id, "result": {} }));
                } else {
                    state.send(json!({ "id": id, "error": {
                        "code": -32602, "message": "Expected second native turn of a loaded thread"
                    }}));
                }
            }
            "thread/fork" => {
                let mode = std::env::var("FAKE_CODEX_DISABLE_THREAD_FORK").unwrap_or_default();
                if mode == "1" {
                    if let Some(req_id) = id {
                        state.send(json!({
                            "id": req_id,
                            "error": {
                                "code": -32601,
                                "message": "Method not found: thread/fork"
                            }
                        }));
                    }
                    continue;
                }
                if mode == "unsupported" {
                    if let Some(req_id) = id {
                        state.send(json!({
                            "id": req_id,
                            "error": {
                                "code": -32600,
                                "message": "thread/fork is unsupported on this CLI build"
                            }
                        }));
                    }
                    continue;
                }
                let source_tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if source_tid.is_empty() {
                    if let Some(req_id) = id {
                        state.send(json!({
                            "id": req_id,
                            "error": { "code": -32602, "message": "missing threadId" }
                        }));
                    }
                    continue;
                }
                let n = state.next_thread_num.fetch_add(1, Ordering::Relaxed);
                let forked_tid = format!("thr-fork-{}-{n}", std::process::id());
                let source_rec = state.threads.lock().get(&source_tid).cloned();
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .or_else(|| source_rec.as_ref().map(|r| r.cwd.clone()))
                    .unwrap_or_else(|| ".".to_string());
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .or_else(|| source_rec.as_ref().map(|r| r.model.clone()))
                    .unwrap_or_else(|| "codex/gpt-6-luna".to_string());
                let approval_policy = params
                    .get("approvalPolicy")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .or_else(|| source_rec.as_ref().map(|r| r.approval_policy.clone()))
                    .unwrap_or_else(|| "untrusted".to_string());
                let effort = source_rec
                    .as_ref()
                    .map(|r| r.effort.clone())
                    .unwrap_or_else(|| "low".to_string());
                state.threads.lock().insert(
                    forked_tid.clone(),
                    ThreadRecord {
                        cwd: cwd.clone(),
                        model: model.clone(),
                        mode: source_rec
                            .as_ref()
                            .map(|r| r.mode.clone())
                            .unwrap_or_else(|| "default".into()),
                        approval_policy: approval_policy.clone(),
                        effort: effort.clone(),
                        goal: source_rec.as_ref().and_then(|r| r.goal.clone()),
                        turn_count: source_rec.as_ref().map(|r| r.turn_count).unwrap_or(0),
                        cumulative_input: source_rec
                            .as_ref()
                            .map(|r| r.cumulative_input)
                            .unwrap_or(0),
                        cumulative_output: source_rec
                            .as_ref()
                            .map(|r| r.cumulative_output)
                            .unwrap_or(0),
                    },
                );
                state
                    .persisted_forks
                    .lock()
                    .insert(forked_tid.clone(), source_tid.clone());
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "thread": {
                                "id": forked_tid,
                                "forkedFromId": source_tid,
                                "cwd": cwd,
                                "model": model,
                                "reasoningEffort": effort,
                            },
                            "model": model,
                            "modelProvider": "openai",
                            "reasoningEffort": effort,
                            "approvalPolicy": approval_policy,
                            "cwd": cwd,
                        }
                    }));
                }
            }
            "thread/resume" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("thr-resumed")
                    .to_string();
                let cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or(".")
                    .to_string();
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("codex/gpt-6-luna")
                    .to_string();
                let approval_policy = params
                    .get("approvalPolicy")
                    .and_then(Value::as_str)
                    .unwrap_or("untrusted")
                    .to_string();
                state
                    .threads
                    .lock()
                    .entry(tid.clone())
                    .and_modify(|r| {
                        r.cwd = cwd.clone();
                        r.model = model.clone();
                        r.approval_policy = approval_policy.clone();
                    })
                    .or_insert(ThreadRecord {
                        cwd: cwd.clone(),
                        model: model.clone(),
                        mode: "default".into(),
                        approval_policy: approval_policy.clone(),
                        effort: "low".into(),
                        goal: None,
                        turn_count: 0,
                        cumulative_input: 0,
                        cumulative_output: 0,
                    });
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "thread": {
                                "id": tid,
                                "cwd": cwd,
                                "model": model,
                                "reasoningEffort": "low",
                            },
                            "model": model,
                            "modelProvider": "openai",
                            "reasoningEffort": "low",
                            "approvalPolicy": approval_policy,
                            "cwd": cwd,
                        }
                    }));
                }
            }
            "thread/settings/update" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut updated_model = None;
                let mut updated_mode = None;
                if let Some(rec) = state.threads.lock().get_mut(&tid) {
                    if let Some(m) = params.get("model").and_then(Value::as_str) {
                        rec.model = m.to_string();
                        updated_model = Some(m.to_string());
                    }
                    if let Some(effort_val) = params.get("effort") {
                        if let Some(e) = effort_val.as_str() {
                            rec.effort = e.to_string();
                        } else if effort_val.is_null() {
                            rec.effort = "default".to_string();
                        }
                    }
                    if let Some(p) = params.get("approvalPolicy").and_then(Value::as_str) {
                        rec.approval_policy = p.to_string();
                    }
                    if let Some(cm) = params
                        .pointer("/collaborationMode/mode")
                        .and_then(Value::as_str)
                    {
                        rec.mode = cm.to_string();
                        updated_mode = Some(cm.to_string());
                    }
                }
                if let Some(req_id) = id {
                    state.send(json!({ "id": req_id, "result": {} }));
                }
                if updated_model.is_some() || updated_mode.is_some() {
                    state.send(json!({
                        "method": "thread/settings/updated",
                        "params": {
                            "threadId": tid,
                            "threadSettings": {
                                "model": updated_model,
                                "collaborationMode": updated_mode.map(|m| json!({"mode": m})),
                            }
                        }
                    }));
                }
            }
            "thread/unsubscribe" => {
                if let Some(tid) = params.get("threadId").and_then(Value::as_str) {
                    state.threads.lock().remove(tid);
                }
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": { "status": "unsubscribed" }
                    }));
                }
            }
            "turn/interrupt" => {
                if let Some(tid) = params.get("threadId").and_then(Value::as_str)
                    && let Some(tx) = state.cancel_tokens.lock().remove(tid)
                {
                    let _ = tx.send(());
                }
                if let Some(req_id) = id {
                    state.send(json!({ "id": req_id, "result": {} }));
                }
            }
            "thread/compact/start" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(req_id) = id {
                    state.send(json!({ "id": req_id, "result": {} }));
                }
                let compact_mode =
                    std::env::var("FAKE_CODEX_COMPACT_MODE").unwrap_or_else(|_| "async".into());
                if compact_mode != "sync" {
                    let turn_num = state.next_turn_num.fetch_add(1, Ordering::Relaxed);
                    let codex_turn_id = format!("codex-compact-{turn_num}");
                    let state_clone = Arc::clone(&state);
                    tokio::spawn(async move {
                        state_clone.send(json!({
                            "method": "turn/started",
                            "params": {
                                "threadId": tid,
                                "turn": { "id": codex_turn_id, "status": "inProgress", "items": [] }
                            }
                        }));
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        state_clone.send(json!({
                            "method": "item/completed",
                            "params": {
                                "threadId": tid,
                                "turnId": codex_turn_id,
                                "item": { "type": "contextCompaction", "id": format!("cmp-{codex_turn_id}") }
                            }
                        }));
                        state_clone.send(json!({
                            "method": "thread/compacted",
                            "params": { "threadId": tid, "turnId": codex_turn_id }
                        }));
                        state_clone.send(json!({
                            "method": "turn/completed",
                            "params": {
                                "threadId": tid,
                                "turn": { "id": codex_turn_id, "status": "completed", "items": [], "durationMs": 25 }
                            }
                        }));
                    });
                }
            }
            "review/start" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let delivery = params
                    .get("delivery")
                    .and_then(Value::as_str)
                    .unwrap_or("inline")
                    .to_string();
                let target = params.get("target").cloned().unwrap_or(Value::Null);
                let turn_num = state.next_turn_num.fetch_add(1, Ordering::Relaxed);
                let codex_turn_id = format!("codex-review-{turn_num}");
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "reviewThreadId": tid,
                            "turn": { "id": codex_turn_id, "status": "inProgress", "items": [] }
                        }
                    }));
                }
                let state_clone = Arc::clone(&state);
                tokio::spawn(async move {
                    state_clone.send(json!({
                        "method": "turn/started",
                        "params": {
                            "threadId": tid,
                            "turn": { "id": codex_turn_id, "status": "inProgress", "items": [] }
                        }
                    }));
                    state_clone.send(json!({
                        "method": "item/completed",
                        "params": {
                            "threadId": tid,
                            "turnId": codex_turn_id,
                            "item": { "type": "enteredReviewMode", "id": format!("rev-in-{codex_turn_id}"), "review": "inline" }
                        }
                    }));
                    let msg_id = format!("msg-{codex_turn_id}");
                    let body = format!(
                        "review delivery={delivery} target={}",
                        serde_json::to_string(&target).unwrap_or_default()
                    );
                    state_clone.send(json!({
                        "method": "item/agentMessage/delta",
                        "params": { "threadId": tid, "turnId": codex_turn_id, "itemId": msg_id, "delta": body }
                    }));
                    state_clone.send(json!({
                        "method": "item/completed",
                        "params": {
                            "threadId": tid,
                            "turnId": codex_turn_id,
                            "item": { "type": "agentMessage", "id": msg_id, "text": body }
                        }
                    }));
                    state_clone.send(json!({
                        "method": "item/completed",
                        "params": {
                            "threadId": tid,
                            "turnId": codex_turn_id,
                            "item": { "type": "exitedReviewMode", "id": format!("rev-out-{codex_turn_id}") }
                        }
                    }));
                    state_clone.send(json!({
                        "method": "turn/completed",
                        "params": {
                            "threadId": tid,
                            "turn": { "id": codex_turn_id, "status": "completed", "items": [], "durationMs": 30 }
                        }
                    }));
                });
            }
            "thread/goal/set" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let origin = params.get("origin").and_then(Value::as_str).unwrap_or("");
                let status = params.get("status").and_then(Value::as_str).unwrap_or("");
                let objective = params
                    .get("objective")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if origin != "user" || status != "active" || objective.is_none() {
                    if let Some(req_id) = id {
                        state.send(json!({
                            "id": req_id,
                            "error": { "code": -32602, "message": "invalid thread/goal/set params" }
                        }));
                    }
                } else {
                    if let Some(rec) = state.threads.lock().get_mut(&tid) {
                        rec.goal = objective;
                    }
                    if let Some(req_id) = id {
                        state.send(json!({ "id": req_id, "result": {} }));
                    }
                }
            }
            "thread/goal/clear" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let origin = params.get("origin").and_then(Value::as_str).unwrap_or("");
                if origin != "user" {
                    if let Some(req_id) = id {
                        state.send(json!({
                            "id": req_id,
                            "error": { "code": -32602, "message": "invalid thread/goal/clear params" }
                        }));
                    }
                } else {
                    if let Some(rec) = state.threads.lock().get_mut(&tid) {
                        rec.goal = None;
                    }
                    if let Some(req_id) = id {
                        state.send(json!({ "id": req_id, "result": {} }));
                    }
                }
            }
            "turn/steer" => {
                let expected = format!(
                    "codex-turn-{}",
                    state.next_turn_num.load(Ordering::Relaxed) - 1
                );
                let tid = params["threadId"].as_str().unwrap_or_default();
                let text = params["input"][0]["text"].as_str().unwrap_or_default();
                if state.cancel_tokens.lock().contains_key(tid)
                    && params["expectedTurnId"] == expected
                {
                    if text == "只改前端" {
                        state.send(json!({"id":id,"result":{"turnId":expected}}));
                    } else if text == "mismatch-ack" {
                        state.send(json!({"id":id,"result":{"turnId":"codex-turn-wrong"}}));
                    } else {
                        state.send(json!({"id":id,"error":{"code":-32602,"message":"unexpected steering params"}}));
                    }
                } else {
                    state.send(json!({"id":id,"error":{"code":-32602,"message":"unexpected steering params"}}));
                }
            }
            "turn/start" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let turn_num = state.next_turn_num.fetch_add(1, Ordering::Relaxed);
                let codex_turn_id = format!("codex-turn-{turn_num}");
                let prompt_text = params
                    .pointer("/input/0/text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();

                let rec = {
                    let mut map = state.threads.lock();
                    let entry = map.entry(tid.clone()).or_insert_with(|| ThreadRecord {
                        cwd: ".".into(),
                        model: "codex/gpt-6-luna".into(),
                        mode: "default".into(),
                        approval_policy: "untrusted".into(),
                        effort: "low".into(),
                        goal: None,
                        turn_count: 0,
                        cumulative_input: 0,
                        cumulative_output: 0,
                    });
                    if let Some(m) = params.get("model").and_then(Value::as_str) {
                        entry.model = m.to_string();
                    }
                    if let Some(e) = params.get("effort").and_then(Value::as_str) {
                        entry.effort = e.to_string();
                    }
                    if let Some(ap) = params.get("approvalPolicy").and_then(Value::as_str) {
                        entry.approval_policy = ap.to_string();
                    }
                    if let Some(cm) = params
                        .pointer("/collaborationMode/mode")
                        .and_then(Value::as_str)
                    {
                        entry.mode = cm.to_string();
                    }
                    entry.turn_count += 1;
                    entry.clone()
                };

                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "result": {
                            "turn": {
                                "id": codex_turn_id,
                                "status": "inProgress",
                                "items": []
                            }
                        }
                    }));
                }

                let (cancel_tx, cancel_rx) = oneshot::channel();
                state.cancel_tokens.lock().insert(tid.clone(), cancel_tx);
                let state_clone = Arc::clone(&state);
                tokio::spawn(async move {
                    run_turn(state_clone, tid, codex_turn_id, prompt_text, rec, cancel_rx).await;
                });
            }
            _ => {
                if let Some(req_id) = id {
                    state.send(json!({
                        "id": req_id,
                        "error": { "code": -32601, "message": format!("Method not found: {method}") }
                    }));
                }
            }
        }
    }
}

async fn run_turn(
    state: Arc<ServerState>,
    tid: String,
    codex_turn_id: String,
    prompt: String,
    rec: ThreadRecord,
    mut cancel_rx: oneshot::Receiver<()>,
) {
    let pid = std::process::id();
    state.send(json!({
        "method": "turn/started",
        "params": {
            "threadId": tid,
            "turn": { "id": codex_turn_id, "status": "inProgress", "items": [] }
        }
    }));

    if prompt.contains("crash") {
        std::process::exit(42);
    }

    if prompt.contains("ask-user-input") {
        let q_item_id = format!("ask-{codex_turn_id}");
        let resp = state
            .send_server_request(
                "item/tool/requestUserInput",
                json!({
                    "threadId": tid,
                    "turnId": codex_turn_id,
                    "itemId": q_item_id,
                    "isBlocking": true,
                    "questions": [
                        {
                            "id": "env",
                            "header": "环境",
                            "question": "选择目标部署环境",
                            "isOther": true,
                            "isSecret": false,
                            "options": [
                                { "label": "Staging (Recommended)", "description": "预发环境验证" },
                                { "label": "Production", "description": "直接上线" }
                            ]
                        },
                        {
                            "id": "token",
                            "header": "凭据",
                            "question": "输入临时部署口令",
                            "isOther": true,
                            "isSecret": true,
                            "options": null
                        }
                    ]
                }),
            )
            .await;

        let summary = resp
            .as_ref()
            .map(|v| v.to_string())
            .unwrap_or_else(|| "no-response".to_string());
        let msg_id = format!("msg-{codex_turn_id}");
        state.send(json!({
            "method": "item/started",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "startedAtMs": 1050,
                "item": { "type": "agentMessage", "id": msg_id, "text": "" }
            }
        }));
        state.send(json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": tid, "turnId": codex_turn_id, "itemId": msg_id, "delta": format!("USER_INPUT={summary}") }
        }));
        state.send(json!({
            "method": "item/completed",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1100,
                "item": { "type": "agentMessage", "id": msg_id, "text": format!("USER_INPUT={summary}") }
            }
        }));
        state.send(json!({
            "method": "turn/completed",
            "params": {
                "threadId": tid,
                "turn": {
                    "id": codex_turn_id,
                    "status": "completed",
                    "items": [],
                    "durationMs": 80
                }
            }
        }));
        state.cancel_tokens.lock().remove(&tid);
        return;
    }

    if prompt.contains("slow-cancel") {
        let item_id = format!("msg-{codex_turn_id}");
        state.send(json!({
            "method": "item/started",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "startedAtMs": 1000,
                "item": { "type": "agentMessage", "id": item_id, "text": "" }
            }
        }));
        state.send(json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": tid, "turnId": codex_turn_id, "itemId": item_id, "delta": "Starting long work..." }
        }));

        let cancelled = tokio::select! {
            _ = &mut cancel_rx => true,
            _ = tokio::time::sleep(Duration::from_secs(10)) => false,
        };
        state.send(json!({
            "method": "turn/completed",
            "params": {
                "threadId": tid,
                "turn": {
                    "id": codex_turn_id,
                    "status": if cancelled { "interrupted" } else { "completed" },
                    "items": [],
                    "durationMs": 120
                }
            }
        }));
        state.cancel_tokens.lock().remove(&tid);
        return;
    }

    if prompt == "stream-burst" {
        let item_id = format!("cmd-{codex_turn_id}");
        state.send(json!({
            "method": "item/started", "params": {
                "threadId": tid, "turnId": codex_turn_id,
                "item": { "type": "commandExecution", "id": item_id, "command": "many lines" }
            }
        }));
        for i in 0..80 {
            state.send(json!({
                "method": "item/commandExecution/outputDelta", "params": {
                    "threadId": tid, "turnId": codex_turn_id, "itemId": item_id,
                    "delta": format!("line {i}\n")
                }
            }));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        state.send(json!({
            "method": "item/commandExecution/outputDelta", "params": {
                "threadId": tid, "turnId": codex_turn_id, "itemId": item_id, "delta": "final line\n"
            }
        }));
        state.send(json!({
            "method": "item/completed", "params": {
                "threadId": tid, "turnId": codex_turn_id, "item": {
                    "type": "commandExecution", "id": item_id, "status": "completed", "exitCode": 0
                }
            }
        }));
    }

    if prompt.contains("approval") {
        let cmd_id = format!("cmd-{codex_turn_id}");
        state.send(json!({
            "method": "item/started",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "startedAtMs": 1000,
                "item": {
                    "type": "commandExecution",
                    "id": cmd_id,
                    "command": "node -e \"console.log('FAKE_OK')\"",
                    "cwd": rec.cwd,
                    "status": "inProgress",
                    "commandActions": [{"type": "unknown", "command": "node -e \"console.log('FAKE_OK')\""}]
                }
            }
        }));

        let decision = if rec.approval_policy == "never" {
            "accept".to_string()
        } else {
            let resp = state
                .send_server_request(
                    "item/commandExecution/requestApproval",
                    json!({
                        "threadId": tid,
                        "turnId": codex_turn_id,
                        "itemId": cmd_id,
                        "startedAtMs": 1005,
                        "command": "node -e \"console.log('FAKE_OK')\"",
                        "cwd": rec.cwd,
                        "commandActions": [{"type": "unknown", "command": "node -e \"console.log('FAKE_OK')\""}]
                    }),
                )
                .await;
            resp.and_then(|v| {
                v.get("decision")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| "decline".to_string())
        };

        if decision == "accept" || decision == "acceptForSession" {
            state.send(json!({
                "method": "item/commandExecution/outputDelta",
                "params": { "threadId": tid, "turnId": codex_turn_id, "itemId": cmd_id, "delta": "FAKE_OK\n" }
            }));
            state.send(json!({
                "method": "item/completed",
                "params": {
                    "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1100,
                    "item": {
                        "type": "commandExecution",
                        "id": cmd_id,
                        "command": "node -e \"console.log('FAKE_OK')\"",
                        "cwd": rec.cwd,
                        "status": "completed",
                        "exitCode": 0,
                        "aggregatedOutput": "FAKE_OK\n",
                        "commandActions": []
                    }
                }
            }));
        } else {
            state.send(json!({
                "method": "item/completed",
                "params": {
                    "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1100,
                    "item": {
                        "type": "commandExecution",
                        "id": cmd_id,
                        "command": "node -e \"console.log('FAKE_OK')\"",
                        "cwd": rec.cwd,
                        "status": "declined",
                        "exitCode": null,
                        "aggregatedOutput": "",
                        "commandActions": []
                    }
                }
            }));
        }

        let status = if decision == "cancel" {
            "interrupted"
        } else {
            "completed"
        };
        let msg_id = format!("msg-{codex_turn_id}");
        state.send(json!({
            "method": "item/completed",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1150,
                "item": {
                    "type": "agentMessage",
                    "id": msg_id,
                    "text": format!("approval_decision={decision} pid={pid}")
                }
            }
        }));
        state.send(json!({
            "method": "turn/completed",
            "params": {
                "threadId": tid,
                "turn": { "id": codex_turn_id, "status": status, "items": [], "durationMs": 150 }
            }
        }));
        state.cancel_tokens.lock().remove(&tid);
        return;
    }

    if prompt.contains("file-edit") {
        let fc_id = format!("fc-{codex_turn_id}");
        let file_path = if rec.cwd.starts_with('/') && !rec.cwd.starts_with("//") {
            format!("{}/src/math.js", rec.cwd)
        } else {
            format!("{}\\src\\math.js", rec.cwd)
        };
        let diff = "@@ -1,3 +1,6 @@\n export function add(a, b) { return a + b; }\n+export function multiply(a, b) { return a * b; }\n";
        state.send(json!({
            "method": "item/started",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "startedAtMs": 1000,
                "item": {
                    "type": "fileChange",
                    "id": fc_id,
                    "status": "inProgress",
                    "changes": [{"path": file_path, "kind": {"type": "update", "move_path": null}, "diff": diff}]
                }
            }
        }));
        state.send(json!({
            "method": "item/completed",
            "params": {
                "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1080,
                "item": {
                    "type": "fileChange",
                    "id": fc_id,
                    "status": "completed",
                    "changes": [{"path": file_path, "kind": {"type": "update", "move_path": null}, "diff": diff}]
                }
            }
        }));
    }

    if prompt.contains("plan") {
        state.send(json!({
            "method": "turn/plan/updated",
            "params": {
                "threadId": tid,
                "turnId": codex_turn_id,
                "plan": [
                    {"step": "Inspect workspace", "status": "completed"},
                    {"step": "Implement changes", "status": "inProgress"}
                ]
            }
        }));
    }

    // Standard reasoning + streaming agent message + token usage + rate limits.
    let r_id = format!("reason-{codex_turn_id}");
    state.send(json!({
        "method": "item/started",
        "params": {
            "threadId": tid, "turnId": codex_turn_id, "startedAtMs": 1000,
            "item": { "type": "reasoning", "id": r_id }
        }
    }));
    state.send(json!({
        "method": "item/reasoning/summaryTextDelta",
        "params": { "threadId": tid, "turnId": codex_turn_id, "itemId": r_id, "summaryIndex": 0, "delta": "Thinking briefly." }
    }));
    state.send(json!({
        "method": "item/completed",
        "params": {
            "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1040,
            "item": { "type": "reasoning", "id": r_id, "summary": ["Thinking briefly."] }
        }
    }));

    let msg_id = format!("msg-{codex_turn_id}");
    state.send(json!({
        "method": "item/started",
        "params": {
            "threadId": tid, "turnId": codex_turn_id, "startedAtMs": 1050,
            "item": { "type": "agentMessage", "id": msg_id, "text": "" }
        }
    }));
    tokio::time::sleep(Duration::from_millis(15)).await;
    let goal_suffix = rec
        .goal
        .as_deref()
        .map(|g| format!(" goal={g}"))
        .unwrap_or_default();
    let fork_suffix = state
        .persisted_forks
        .lock()
        .get(&tid)
        .map(|parent| format!(" forked_from={parent}"))
        .unwrap_or_default();
    let body = format!(
        "reply tid={tid} pid={pid} model={} mode={} effort={} policy={}{goal_suffix}{fork_suffix} prompt={prompt}",
        rec.model, rec.mode, rec.effort, rec.approval_policy
    );
    state.send(json!({
        "method": "item/agentMessage/delta",
        "params": { "threadId": tid, "turnId": codex_turn_id, "itemId": msg_id, "delta": body }
    }));
    state.send(json!({
        "method": "item/completed",
        "params": {
            "threadId": tid, "turnId": codex_turn_id, "completedAtMs": 1090,
            "item": { "type": "agentMessage", "id": msg_id, "text": body }
        }
    }));

    let (tot_in, tot_out) = {
        let mut map = state.threads.lock();
        let entry = map.get_mut(&tid).unwrap();
        entry.cumulative_input += 120;
        entry.cumulative_output += 35;
        (entry.cumulative_input, entry.cumulative_output)
    };
    state.send(json!({
        "method": "thread/tokenUsage/updated",
        "params": {
            "threadId": tid,
            "turnId": codex_turn_id,
            "tokenUsage": {
                "modelContextWindow": 475000,
                "total": {
                    "totalTokens": tot_in + tot_out,
                    "inputTokens": tot_in,
                    "cachedInputTokens": 20,
                    "outputTokens": tot_out,
                    "reasoningOutputTokens": 10
                },
                "last": {
                    "totalTokens": 155,
                    "inputTokens": 120,
                    "cachedInputTokens": 20,
                    "outputTokens": 35,
                    "reasoningOutputTokens": 10
                }
            }
        }
    }));

    let auth_mode = std::env::var("FAKE_CODEX_AUTH").unwrap_or_else(|_| "chatgpt".to_string());
    if auth_mode == "chatgpt" {
        state.send(json!({
            "method": "account/rateLimits/updated",
            "params": {
                "rateLimits": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 28, "windowDurationMins": 300, "resetsAt": 1796400000 },
                    "secondary": { "usedPercent": 62, "windowDurationMins": 10080, "resetsAt": 1796900000 }
                }
            }
        }));
    }

    state.send(json!({
        "method": "thread/name/updated",
        "params": { "threadId": tid, "threadName": "Fake Codex Task" }
    }));

    state.send(json!({
        "method": "turn/completed",
        "params": {
            "threadId": tid,
            "turn": { "id": codex_turn_id, "status": "completed", "items": [], "durationMs": 90 }
        }
    }));
    state.cancel_tokens.lock().remove(&tid);
}
