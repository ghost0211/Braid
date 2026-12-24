//! Offline integration test for `AgyProvider::list_commands`:
//! 1. Cold start probes `available_commands_update` via temporary `session/new` + `session/close`
//!    and NEVER sends `session/prompt` (0 tokens consumed).
//! 2. Second `list_commands` hits the cache without spawning another `session/new`.
//! 3. Live session receiving an updated `available_commands_update` hot-refreshes the cache.

use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec};
use braid_protocol::{ApprovalPolicy, TaskEvent};
use braid_provider_agy::{AgyConfig, agy_provider_with_config};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const SERVER_ENV: &str = "BRAID_AGY_FAKE_CMD_SERVER";
const LOG_ENV: &str = "BRAID_AGY_FAKE_CMD_LOG";

fn run_fake_agy_command_server() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let log_path = std::env::var(LOG_ENV).expect("LOG_ENV set");
    let mut session_seq: usize = 0;

    let record = |line: &str| {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .unwrap();
        writeln!(f, "{line}").unwrap();
    };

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
        record(method);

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
                                "agentInfo": { "name": "fake-agy-cmd", "version": "1.5.24" }
                            }
                        }),
                    );
                }
            }
            "session/new" => {
                session_seq += 1;
                let sid = format!("agy-cmd-sess-{session_seq}");
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "sessionId": sid,
                                "configOptions": [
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
                // Simulate real agy: push `available_commands_update` shortly after `session/new`.
                std::thread::sleep(Duration::from_millis(40));
                let commands = if session_seq == 1 {
                    json!([
                        { "name": "plan", "description": "制定任务执行计划", "input": { "hint": "<目标>" } },
                        { "name": "compact", "description": "压缩会话上下文" },
                        { "name": "stitch::generate-design", "description": "生成 Stitch 页面设计" }
                    ])
                } else {
                    json!([
                        { "name": "plan", "description": "制定任务执行计划" },
                        { "name": "compact", "description": "压缩会话上下文" },
                        { "name": "boost", "description": "深度思考模式" },
                        { "name": "stitch::generate-design", "description": "生成 Stitch 页面设计" }
                    ])
                };
                send(
                    &mut out,
                    &json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "available_commands_update",
                                "availableCommands": commands
                            }
                        }
                    }),
                );
            }
            "session/close" | "session/set_config_option" | "session/set_mode" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                    );
                }
            }
            "session/prompt" => {
                // Probe must NEVER reach session/prompt.
                if let Some(id) = id {
                    send(
                        &mut out,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32000, "message": "unexpected session/prompt during command probe" }
                        }),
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

fn read_recorded_methods(path: &PathBuf) -> Vec<String> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(str::to_owned)
        .collect()
}

fn main() {
    if std::env::var_os(SERVER_ENV).is_some() {
        run_fake_agy_command_server();
        return;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let workspace_dir = dir.path().join("中文 项目 目录");
        fs::create_dir_all(&workspace_dir).unwrap();
        let method_log = dir.path().join("rpc-methods.log");

        let exe = std::env::current_exe().unwrap();
        let provider = agy_provider_with_config(
            AgyConfig::new()
                .with_executable(exe)
                .with_log_dir(dir.path().join("agy-logs"))
                .with_env(vec![
                    (SERVER_ENV.into(), "1".into()),
                    (LOG_ENV.into(), method_log.to_string_lossy().into_owned()),
                ]),
            Default::default(),
        );

        // 1. Cold probe collects full available_commands_update without sending session/prompt.
        let first = provider
            .list_commands(Some(&workspace_dir))
            .await
            .expect("cold list_commands");
        assert_eq!(first.len(), 3);
        assert_eq!(first[0].name, "plan");
        assert_eq!(first[0].input_hint.as_deref(), Some("<目标>"));
        assert_eq!(first[2].name, "stitch::generate-design");

        let methods_after_cold = read_recorded_methods(&method_log);
        assert_eq!(
            methods_after_cold
                .iter()
                .filter(|m| m.as_str() == "session/new")
                .count(),
            1,
            "cold probe should open exactly one temporary session"
        );
        assert_eq!(
            methods_after_cold
                .iter()
                .filter(|m| m.as_str() == "session/close")
                .count(),
            1,
            "cold probe must close temporary session"
        );
        assert!(
            !methods_after_cold.iter().any(|m| m == "session/prompt"),
            "cold probe must NEVER send session/prompt; methods={methods_after_cold:?}"
        );

        // 2. Second list_commands hits cache without issuing another session/new.
        let second = provider
            .list_commands(Some(&workspace_dir))
            .await
            .expect("cached list_commands");
        assert_eq!(second, first);
        let methods_after_cached = read_recorded_methods(&method_log);
        assert_eq!(
            methods_after_cached
                .iter()
                .filter(|m| m.as_str() == "session/new")
                .count(),
            1,
            "cached list_commands must not call session/new again"
        );

        // 3. Starting a live session whose `available_commands_update` includes `/boost`
        //    hot-updates the flavor cache (and reuses the already-warm pooled process!).
        let (tx, mut rx) = mpsc::unbounded_channel();
        let spec = SessionSpec {
            task_id: "agy-live-cmd-task".into(),
            cwd: workspace_dir.clone(),
            additional_dirs: Vec::new(),
            model: None,
            mode: Some("default".into()),
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: vec![],
            env: vec![],
            raw_log_path: dir.path().join("live-raw.jsonl"),
        };
        let session = provider
            .start(spec, EventSink::new("agy-live-cmd-task".into(), tx))
            .await
            .expect("start live session");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_hot_event = false;
        while tokio::time::Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            let ev = tokio::time::timeout(rem, rx.recv())
                .await
                .expect("timed out waiting for CommandsAvailable")
                .expect("sink open");
            if let TaskEvent::CommandsAvailable { commands } = ev.event
                && commands.iter().any(|c| c.name == "boost")
            {
                saw_hot_event = true;
                break;
            }
        }
        assert!(
            saw_hot_event,
            "live session must emit updated CommandsAvailable"
        );

        // Subsequent `list_commands` must immediately return the hot-updated list (4 items).
        let hot = provider
            .list_commands(Some(&workspace_dir))
            .await
            .expect("hot list_commands");
        assert_eq!(hot.len(), 4);
        assert!(hot.iter().any(|c| c.name == "boost"));

        let final_methods = read_recorded_methods(&method_log);
        assert_eq!(
            final_methods
                .iter()
                .filter(|m| m.as_str() == "initialize")
                .count(),
            1,
            "live session should reuse the already-warm pooled agy process"
        );
        assert!(
            !final_methods.iter().any(|m| m == "session/prompt"),
            "no session/prompt should have been sent"
        );

        session.shutdown().await.unwrap();
        provider.shutdown_pool().await;
    });
}
