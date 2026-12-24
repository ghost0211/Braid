//! Records 3 real `agy` ACP sessions in disposable temporary git repos and writes:
//! - `fixtures/raw/agy-{qa,file-edit,approval}.jsonl` (self-contained JSON-RPC wire logs)
//! - `fixtures/sessions/agy-{qa,file-edit,approval}.jsonl` (mapped Braid `FixtureStep` logs)
//!
//! Run with:
//! ```powershell
//! cargo run -p braid-provider-agy --example record
//! ```
//!
//! Uses `gemini-4-hydrogen` with `Effort::Low` and short prompts to keep quota usage minimal,
//! isolates `--gemini-dir` into a temp directory (preserving factory-default approval behavior
//! and keeping personal user skills/history untouched), and never logs out the user's account.

use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use braid_acp::{AcpPoolConfig, ProcessMode};
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, PermissionKind, ProviderStatus, TaskEvent,
};
use braid_provider_agy::{AgyConfig, agy_provider, agy_provider_with_config};
use braid_provider_mock::fixture::parse_fixture_line;
use serde_json::{Value, json};
use tokio::sync::mpsc;

const CHEAP_MODEL: &str = "gemini-4-hydrogen";
const TURN_TIMEOUT: Duration = Duration::from_secs(120);

fn workspace_fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
}

fn init_temp_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git command should execute");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    run(&["init", "-q"]);
    run(&["config", "user.name", "Braid Recorder"]);
    run(&["config", "user.email", "recorder@braid.local"]);
    run(&["add", "-A"]);
    run(&["commit", "-q", "-m", "initial commit"]);
}

struct RecordedEvent {
    delay_ms: u64,
    event: TaskEvent,
}

async fn run_turn_and_record(
    session: &dyn braid_core::provider::ProviderSession,
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    turn_id: &str,
    prompt: &str,
    auto_approve: Option<PermissionKind>,
) -> (Vec<RecordedEvent>, usize) {
    session
        .prompt(
            turn_id.to_string(),
            vec![ContentBlock::Text {
                text: prompt.to_string(),
            }],
        )
        .await
        .expect("prompt should succeed");

    let mut recorded = Vec::new();
    let mut permission_count = 0usize;
    let mut last_at = Instant::now();
    let deadline = tokio::time::Instant::now() + TURN_TIMEOUT;

    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            panic!("timed out waiting for TurnCompleted on turn `{turn_id}`");
        }
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("recv timeout")
            .expect("event sink closed prematurely");

        let now = Instant::now();
        let elapsed_ms = now.duration_since(last_at).as_millis() as u64;
        last_at = now;

        // Only capture turn-scoped events (SessionStarted and startup CommandsAvailable are
        // emitted on session start by MockProvider, not during fixture replay).
        if matches!(
            msg.event,
            TaskEvent::SessionStarted { .. } | TaskEvent::CommandsAvailable { .. }
        ) {
            continue;
        }

        let delay_ms = if recorded.is_empty() {
            0
        } else {
            elapsed_ms.clamp(15, 80)
        };

        if let TaskEvent::PermissionRequested {
            ref request_id,
            ref options,
            ..
        } = msg.event
        {
            permission_count += 1;
            let desired = auto_approve.clone().unwrap_or(PermissionKind::AllowOnce);
            let chosen = options
                .iter()
                .find(|opt| opt.kind == desired)
                .or_else(|| options.first())
                .expect("permission request must include at least one option");
            session
                .respond_permission(request_id, &chosen.id)
                .await
                .expect("respond_permission should succeed");
        }

        let is_done = matches!(msg.event, TaskEvent::TurnCompleted { .. });
        recorded.push(RecordedEvent {
            delay_ms,
            event: msg.event,
        });
        if is_done {
            break;
        }
    }

    (recorded, permission_count)
}

fn merge_raw_logs(process_log_dir: &Path, session_raw_path: &Path, dest: &Path) {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).expect("create raw fixture dir");
    }

    let mut proc_files: Vec<PathBuf> = fs::read_dir(process_log_dir)
        .expect("read process log dir")
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("jsonl"))
        .collect();
    proc_files.sort();

    let mut lines: Vec<String> = Vec::new();
    for proc_file in proc_files {
        let content = fs::read_to_string(&proc_file).expect("read process log");
        for line in content.lines().map(str::trim).filter(|l| !l.is_empty()) {
            let parsed: Value = serde_json::from_str(line).expect("valid process log JSON");
            // Include the initialize request/response pair so the raw fixture is self-contained.
            let is_init_req =
                parsed.pointer("/msg/method").and_then(Value::as_str) == Some("initialize");
            let is_init_res = parsed.pointer("/msg/result/agentCapabilities").is_some();
            if is_init_req || is_init_res {
                lines.push(line.to_string());
            }
        }
    }

    let session_content = fs::read_to_string(session_raw_path).expect("read session raw log");
    for line in session_content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
    {
        let _: Value = serde_json::from_str(line).expect("valid session raw log JSON");
        lines.push(line.to_string());
    }

    let mut writer = BufWriter::new(File::create(dest).expect("create raw fixture"));
    for line in &lines {
        writeln!(writer, "{line}").expect("write raw line");
    }
    writer.flush().expect("flush raw fixture");
    println!(
        "Wrote raw fixture {} ({} frames)",
        dest.display(),
        lines.len()
    );
}

fn write_session_fixture(events: &[RecordedEvent], dest: &Path) {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).expect("create session fixture dir");
    }

    let mut lines: Vec<String> = Vec::new();
    for item in events {
        let step_json = json!({
            "delayMs": item.delay_ms,
            "event": item.event,
        });
        let line = serde_json::to_string(&step_json).expect("serialize FixtureStep event");
        // Verify strict compatibility with braid-provider-mock's parser.
        parse_fixture_line(&line).expect("generated event line must satisfy mock fixture schema");
        lines.push(line);

        if let TaskEvent::PermissionRequested { request_id, .. } = &item.event {
            let await_line = serde_json::to_string(&json!({
                "await": "permission",
                "requestId": request_id,
            }))
            .expect("serialize await permission step");
            parse_fixture_line(&await_line)
                .expect("generated await line must satisfy mock fixture schema");
            lines.push(await_line);
        }
    }

    let mut writer = BufWriter::new(File::create(dest).expect("create session fixture"));
    for line in &lines {
        writeln!(writer, "{line}").expect("write session line");
    }
    writer.flush().expect("flush session fixture");
    println!(
        "Wrote session fixture {} ({} steps)",
        dest.display(),
        lines.len()
    );
}

async fn record_scenario(
    name: &str,
    policy: ApprovalPolicy,
    setup_files: &[(&str, &str)],
    prompt: &str,
    expect_permission: bool,
) {
    println!("\n=== Recording scenario: {name} ===");
    let tmp = tempfile::tempdir().expect("create temp workspace");
    let repo_dir = tmp.path().join("repo");
    let gemini_dir = tmp.path().join("gemini-isolated");
    let agy_log_dir = tmp.path().join("agy-logs");
    let proc_log_dir = tmp.path().join("proc-raw");
    let raw_log_path = tmp.path().join("task-raw").join(format!("{name}.jsonl"));

    fs::create_dir_all(&repo_dir).expect("create repo dir");
    fs::create_dir_all(&gemini_dir).expect("create isolated gemini dir");

    for (rel, body) in setup_files {
        let full = repo_dir.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&full, body).expect("write fixture repo file");
    }
    init_temp_git_repo(&repo_dir);

    let config = AgyConfig::new()
        .with_log_dir(&agy_log_dir)
        .with_extra_args(vec![
            "--gemini-dir".to_string(),
            gemini_dir.to_string_lossy().into_owned(),
            "--include-default-customizations=false".to_string(),
        ]);
    let pool_config = AcpPoolConfig {
        process_mode: ProcessMode::PerTask,
        idle_timeout: Duration::from_secs(5),
        request_timeout: Duration::from_secs(60),
        shutdown_grace: Duration::from_secs(3),
        process_log_dir: Some(proc_log_dir.clone()),
    };
    let provider = agy_provider_with_config(config, pool_config);

    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: format!("record-{name}"),
        cwd: repo_dir.clone(),
        additional_dirs: Vec::new(),
        model: Some(CHEAP_MODEL.to_string()),
        mode: None,
        effort: Some(Effort::Low),
        approval_policy: policy,
        extra_args: vec![],
        env: vec![],
        raw_log_path: raw_log_path.clone(),
    };

    let session = provider
        .start(spec, EventSink::new(format!("record-{name}"), tx))
        .await
        .expect("start agy session");

    let (events, perms) = run_turn_and_record(
        session.as_ref(),
        &mut rx,
        &format!("turn-{name}-1"),
        prompt,
        Some(PermissionKind::AllowOnce),
    )
    .await;

    if expect_permission {
        assert!(
            perms >= 1,
            "scenario `{name}` expected at least 1 PermissionRequested, got 0"
        );
    }

    session.shutdown().await.expect("shutdown session");
    provider.shutdown_pool().await;

    let fixtures = workspace_fixtures_dir();
    merge_raw_logs(
        &proc_log_dir,
        &raw_log_path,
        &fixtures.join("raw").join(format!("agy-{name}.jsonl")),
    );
    write_session_fixture(
        &events,
        &fixtures.join("sessions").join(format!("agy-{name}.jsonl")),
    );
}

#[tokio::main]
async fn main() {
    let probe = agy_provider().probe().await;
    println!(
        "Probe result: status={:?}, version={:?}",
        probe.status, probe.version
    );
    assert_eq!(
        probe.status,
        ProviderStatus::Ready,
        "agy must be Ready before recording fixtures: {:?}",
        probe.status_detail
    );

    // Scenario 1: Pure Q&A
    record_scenario(
        "qa",
        ApprovalPolicy::Ask,
        &[("README.md", "# Demo\n")],
        "Do not use any tools. Compute 13 * 7 + 9 briefly and give the final number.",
        false,
    )
    .await;

    // Scenario 2: Read & Edit file
    record_scenario(
        "file-edit",
        ApprovalPolicy::AutoEdit,
        &[(
            "src/math.js",
            "export function add(a, b) {\n  return a + b;\n}\n",
        )],
        "Read src/math.js and add an exported function multiply(a, b) returning a * b. Do not run any shell commands.",
        false,
    )
    .await;

    // Scenario 3: Command execution triggering approval (Allow)
    record_scenario(
        "approval",
        ApprovalPolicy::Ask,
        &[("README.md", "# Approval Demo\n")],
        "Run the command `node -e \"console.log('AGY_APPROVAL_OK')\"` and report the exact stdout.",
        true,
    )
    .await;

    println!("\nAll 3 agy fixtures recorded successfully.");
}
