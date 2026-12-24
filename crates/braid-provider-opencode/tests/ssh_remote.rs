//! Offline fake-SSH integration tests for remote OpenCode (`ssh:<host>:opencode`).
//!
//! Exercises `Ssh::test()` (`opencode_version`), `probe` (Ready / NotLoggedIn /
//! NotInstalled), `list_models` / `list_models_fresh`, `start` + `prompt` with
//! remote POSIX cwd & env export, `polls_prompt_context == false`, and `update_cli`
//! without contacting any external host or reading credential files.

use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use braid_acp::{AcpFlavor, AcpPoolConfig, ProcessMode};
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ProviderStatus, SshHostConfig, StopReason, TaskEvent,
};
use braid_provider_opencode::{OpenCodeConfig, opencode_provider_with_config};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const TEST_SH_ENV: &str = "BRAID_OPENCODE_SSH_SH";
const TEST_HOME_ENV: &str = "BRAID_OPENCODE_SSH_HOME";
const MODE_ENV: &str = "BRAID_OPENCODE_SSH_MODE";

fn main() {
    let exe = env::current_exe().expect("current_exe");
    match exe.file_stem().and_then(|s| s.to_str()) {
        Some("fake_ssh") => std::process::exit(run_fake_ssh()),
        Some("fake_opencode") => run_fake_opencode(),
        _ => run_tests(&exe),
    }
}

fn run_fake_ssh() -> i32 {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(remote_cmd) = args.last() else {
        eprintln!("fake_ssh: missing remote command");
        return 255;
    };
    let shell = env::var(TEST_SH_ENV).unwrap_or_else(|_| "/bin/sh".into());
    let home = env::var(TEST_HOME_ENV).unwrap_or_else(|_| "/tmp".into());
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

fn run_fake_opencode() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mode = env::var(MODE_ENV).unwrap_or_else(|_| "ready".into());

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
            _ => {
                println!("opencode/big-pickle");
                println!("opencode/deepseek-v4.1-flash-free");
            }
        },
        Some("upgrade") => {
            println!("Updated opencode from 2.4.5 to 2.5.0");
        }
        Some("acp") => run_fake_acp(),
        _ => {
            eprintln!("fake_opencode: unexpected args {args:?}");
            std::process::exit(1);
        }
    }
}

fn send_json(value: &Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{}", serde_json::to_string(value).unwrap()).unwrap();
    out.flush().unwrap();
}

fn run_fake_acp() {
    let stdin = io::stdin();
    let mut cwd = String::new();
    let mut model = "opencode/big-pickle".to_string();
    let mut effort = "default".to_string();
    let mut mode = "build".to_string();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(val) => val,
            Err(_) => continue,
        };
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            continue;
        };
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        match method {
            "initialize" => {
                if let Some(id) = id {
                    send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": 1,
                            "agentInfo": { "name": "opencode", "version": "2.4.5" },
                            "agentCapabilities": {
                                "loadSession": true,
                                "promptCapabilities": { "image": true }
                            }
                        }
                    }));
                }
            }
            "session/new" => {
                cwd = params
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if let Some(id) = id {
                    send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "sessionId": "ses_remote_oc_1",
                            "configOptions": [
                                {
                                    "id": "model",
                                    "name": "Model",
                                    "category": "model",
                                    "type": "select",
                                    "currentValue": model,
                                    "options": [
                                        { "value": "opencode/big-pickle", "name": "Big Pickle" },
                                        { "value": "opencode/deepseek-v4.1-flash-free", "name": "DeepSeek Flash" }
                                    ]
                                },
                                {
                                    "id": "effort",
                                    "name": "Effort",
                                    "category": "thought_level",
                                    "type": "select",
                                    "currentValue": effort,
                                    "options": [
                                        { "value": "default", "name": "Default" },
                                        { "value": "high", "name": "High" }
                                    ]
                                },
                                {
                                    "id": "mode",
                                    "name": "Mode",
                                    "category": "mode",
                                    "type": "select",
                                    "currentValue": mode,
                                    "options": [
                                        { "value": "build", "name": "Build" },
                                        { "value": "plan", "name": "Plan" }
                                    ]
                                }
                            ]
                        }
                    }));
                }
            }
            "session/set_config_option" => {
                let cfg_id = params.get("configId").and_then(Value::as_str).unwrap_or("");
                let val = params.get("value").and_then(Value::as_str).unwrap_or("");
                match cfg_id {
                    "model" => model = val.to_owned(),
                    "effort" => effort = val.to_owned(),
                    "mode" => mode = val.to_owned(),
                    _ => {}
                }
                if let Some(id) = id {
                    send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "configOptions": [] }
                    }));
                }
            }
            "session/prompt" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("ses_remote_oc_1");
                let env_tag = env::var("OPENCODE_REMOTE_TAG").unwrap_or_else(|_| "unset".into());
                send_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": sid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {
                                "type": "text",
                                "text": format!("remote-ok cwd={cwd} model={model} effort={effort} mode={mode} tag={env_tag}")
                            }
                        }
                    }
                }));
                if let Some(id) = id {
                    send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "stopReason": "end_turn" }
                    }));
                }
            }
            "session/close" => {
                if let Some(id) = id {
                    send_json(&json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
            }
            _ => {
                if let Some(id) = id {
                    send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": format!("unsupported {method}") }
                    }));
                }
            }
        }
    }
}

fn canonical_path(path: &Path) -> PathBuf {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical
        .to_str()
        .and_then(|value| value.strip_prefix(r"\\?\"))
        .map(PathBuf::from)
        .unwrap_or(canonical)
}

fn posix_path(path: &Path) -> String {
    let path = canonical_path(path);
    let raw = path.to_str().expect("UTF-8 test path");
    if cfg!(windows) {
        let (drive, rest) = raw
            .split_once(':')
            .expect("Windows temp path has a drive letter");
        format!("/{}{}", drive.to_ascii_lowercase(), rest.replace('\\', "/"))
    } else {
        raw.to_string()
    }
}

fn posix_shell() -> PathBuf {
    if cfg!(windows) {
        let path = env::var_os("PATH").unwrap_or_default();
        env::split_paths(&path)
            .filter(|dir| dir.join("git.exe").is_file())
            .filter_map(|dir| {
                dir.parent()
                    .map(|parent| parent.join("bin").join("bash.exe"))
            })
            .chain(
                env::var_os("ProgramFiles")
                    .map(|dir| PathBuf::from(dir).join("Git").join("bin").join("bash.exe")),
            )
            .find(|candidate| candidate.is_file())
            .expect("Windows SSH integration test requires Git Bash")
    } else {
        PathBuf::from("/bin/sh")
    }
}

async fn drain_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut predicate: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(remaining, rx.recv())
            .await
            .expect("timed out waiting for remote OpenCode event")
            .expect("event sink closed");
        let matched = predicate(&msg.event);
        events.push(msg);
        if matched {
            return events;
        }
    }
}

fn run_tests(current_exe: &Path) {
    let temp = tempfile::tempdir().unwrap();
    let root = canonical_path(temp.path());
    let tools = root.join("tools");
    fs::create_dir_all(&tools).unwrap();
    let fake_ssh = tools.join(format!("fake_ssh{}", env::consts::EXE_SUFFIX));
    let fake_oc = tools.join(format!("fake_opencode{}", env::consts::EXE_SUFFIX));
    fs::copy(current_exe, &fake_ssh).unwrap();
    fs::copy(current_exe, &fake_oc).unwrap();

    let shell = posix_shell();
    // SAFETY: single-threaded before launching tokio runtime in this harness=false test binary.
    unsafe {
        env::set_var(TEST_SH_ENV, &shell);
        env::set_var(TEST_HOME_ENV, posix_path(&root));
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .build()
        .unwrap();

    rt.block_on(async {
        let host = SshHostConfig {
            id: "ubuntu-oc".into(),
            name: "Ubuntu Dev".into(),
            host: "offline-ubuntu-oc".into(),
            port: Some(2222),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some(posix_path(&root)),
            agy_command: None,
            codex_command: None,
            opencode_command: Some(posix_path(&fake_oc)),
            pi_command: None,
            enabled: true,
            claude_command: None,
        };

        let ssh = Ssh::with_executable(host.clone(), fake_ssh.clone()).unwrap();

        // 1. Ssh::test() detects remote opencode --version.
        let test_res = ssh.test().await;
        assert!(test_res.reachable, "test_res={test_res:?}");
        assert_eq!(
            test_res.opencode_version.as_deref(),
            Some("opencode v2.4.5")
        );

        // 2. Remote OpenCodeProvider probe, identity, models, and local-DB opt-out.
        let provider = opencode_provider_with_config(
            OpenCodeConfig::new()
                .with_ssh(ssh.clone())
                .with_env(vec![("OPENCODE_REMOTE_TAG".into(), "ubuntu-ok".into())]),
            AcpPoolConfig {
                process_mode: ProcessMode::Shared,
                ..AcpPoolConfig::default()
            },
        );
        assert_eq!(provider.id(), "ssh:ubuntu-oc:opencode");
        assert_eq!(provider.display_name(), "OpenCode · Ubuntu Dev");
        assert!(!provider.supports_external_sessions());
        assert!(!provider.flavor().polls_prompt_context());
        assert!(
            provider
                .flavor()
                .read_prompt_context("ses_remote_oc_1", 0)
                .await
                .is_none()
        );

        let info = provider.probe().await;
        assert_eq!(info.id, "ssh:ubuntu-oc:opencode");
        assert_eq!(info.display_name, "OpenCode · Ubuntu Dev");
        assert_eq!(info.status, ProviderStatus::Ready, "info={info:?}");
        assert_eq!(info.version.as_deref(), Some("2.4.5"));

        let models = provider.list_models().await.unwrap();
        assert_eq!(models.len(), 2);
        assert!(
            models
                .iter()
                .any(|m| m.id == "opencode/deepseek-v4.1-flash-free")
        );
        let fresh = provider.list_models_fresh().await.unwrap();
        assert_eq!(fresh.len(), 2);

        // 3. start() + prompt() with remote POSIX cwd and exported env var.
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(
                SessionSpec {
                    task_id: "remote-oc-task".into(),
                    cwd: PathBuf::from("/home/dev/demo-repo"),
                    additional_dirs: Vec::new(),
                    model: Some("opencode/deepseek-v4.1-flash-free".into()),
                    mode: Some("plan".into()),
                    effort: Some(Effort::High),
                    approval_policy: ApprovalPolicy::Ask,
                    extra_args: vec![],
                    env: vec![],
                    raw_log_path: root.join("raw-remote-oc.jsonl"),
                },
                EventSink::new("remote-oc-task".into(), tx),
            )
            .await
            .unwrap();

        session
            .prompt(
                "turn-1".into(),
                vec![ContentBlock::Text {
                    text: "ping remote opencode".into(),
                }],
            )
            .await
            .unwrap();

        let events = drain_until(&mut rx, Duration::from_secs(10), |ev| {
            matches!(ev, TaskEvent::TurnCompleted { .. })
        })
        .await;
        let text: String = events
            .iter()
            .filter_map(|m| match &m.event {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert!(
            text.contains("cwd=/home/dev/demo-repo")
                && text.contains("model=opencode/deepseek-v4.1-flash-free")
                && text.contains("effort=high")
                && text.contains("mode=plan")
                && text.contains("tag=ubuntu-ok"),
            "unexpected remote reply: {text}"
        );
        assert!(events.iter().any(|m| matches!(
            m.event,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            }
        )));
        session.shutdown().await.unwrap();
        provider.shutdown_pool().await;

        // 4. update_cli() runs remote `opencode upgrade`.
        let update_out = provider.update_cli().await.unwrap();
        assert!(
            update_out
                .as_deref()
                .is_some_and(|text| text.contains("Updated opencode from 2.4.5 to 2.5.0")),
            "update_out={update_out:?}"
        );

        // 5. NotLoggedIn and NotInstalled remote probe paths.
        let unauth_provider = opencode_provider_with_config(
            OpenCodeConfig::new()
                .with_ssh(ssh)
                .with_env(vec![(MODE_ENV.into(), "not_logged_in".into())]),
            AcpPoolConfig::default(),
        );
        let unauth = unauth_provider.probe().await;
        assert_eq!(unauth.status, ProviderStatus::NotLoggedIn);
        assert!(
            unauth
                .status_detail
                .as_deref()
                .is_some_and(|d| d.contains("远端") && d.contains("`opencode auth login`")),
            "unauth detail={:?}",
            unauth.status_detail
        );

        let missing_host = SshHostConfig {
            opencode_command: Some("braid-wp85-missing-remote-opencode".into()),
            ..host
        };
        let missing_ssh = Ssh::with_executable(missing_host, fake_ssh).unwrap();
        let missing_provider = opencode_provider_with_config(
            OpenCodeConfig::new().with_ssh(missing_ssh),
            AcpPoolConfig::default(),
        );
        let missing = missing_provider.probe().await;
        assert_eq!(missing.status, ProviderStatus::NotInstalled);
        assert!(
            missing
                .status_detail
                .as_deref()
                .is_some_and(|d| d.contains("远端")),
            "missing detail={:?}",
            missing.status_detail
        );
    });
}
