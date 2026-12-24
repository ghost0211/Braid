//! Manual real-machine smoke test against the locally installed `claude` CLI.
//!
//! Marked `#[ignore]` so `cargo test --workspace` remains 100% offline.
//! Runs read-only / zero-token checks (`probe`, `list_models`, `list_commands`,
//! and `--no-session-persistence` live control requests) without consuming API tokens
//! or touching `~/.claude` credentials directly.
//!
//! Run manually with:
//! `cargo test -p braid-provider-claude --test real_claude_smoke -- --ignored --nocapture`

use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec};
use braid_protocol::{ApprovalPolicy, Effort, ProviderStatus, TaskEvent};
use braid_provider_claude::ClaudeProvider;
use tokio::sync::mpsc;

#[tokio::test]
#[ignore = "requires locally installed claude CLI"]
async fn real_claude_probe_models_commands_and_zero_token_control_handshake() {
    let provider = ClaudeProvider::new();

    // 1. Probe local Claude Code CLI (`claude --version`, `claude auth status`, zero-token initialize).
    let info = provider.probe().await;
    println!(
        "probe => status={:?}, version={:?}, executable={:?}, detail={:?}",
        info.status, info.version, info.executable, info.status_detail
    );
    assert_eq!(info.id, "claude");
    assert_eq!(info.display_name, "Claude Code");
    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "detail: {:?}",
        info.status_detail
    );
    assert!(info.version.is_some());
    assert!(info.executable.is_some());

    // 2. List available models (supports both official Claude & DeepSeek third-party gateway).
    let models = provider.list_models().await.expect("list_models");
    println!("models count => {}", models.len());
    for m in &models {
        println!(
            "  model: id={}, display_name={}, default={}, efforts={:?}",
            m.id, m.display_name, m.is_default, m.efforts
        );
    }
    assert!(!models.is_empty());

    // 3. List slash commands in workspace root.
    let cwd = std::env::current_dir().unwrap();
    let commands = provider
        .list_commands(Some(&cwd))
        .await
        .expect("list_commands");
    println!("commands count => {}", commands.len());
    for c in commands.iter().take(10) {
        println!("  cmd: /{} — {}", c.name, c.description);
    }

    // 4. Start a real `--no-session-persistence` session and exercise zero-token
    //    control requests (`set_model`, `set_mode`, `set_effort`, `shutdown`).
    let temp = tempfile::tempdir().unwrap();
    let raw_log = temp.path().join("raw.jsonl");
    let spec = SessionSpec {
        task_id: "real-claude-smoke".into(),
        cwd: temp.path().to_path_buf(),
        additional_dirs: Vec::new(),
        model: None,
        mode: Some("default".into()),
        effort: Some(Effort::Medium),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec!["--no-session-persistence".into()],
        env: Vec::new(),
        raw_log_path: raw_log.clone(),
    };

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec, EventSink::new("real-claude-smoke".into(), tx))
        .await
        .expect("real claude start");

    let started = tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .expect("SessionStarted timeout")
        .expect("SessionStarted event");
    assert!(matches!(started.event, TaskEvent::SessionStarted { .. }));

    session
        .set_model("sonnet")
        .await
        .expect("real claude set_model");
    session
        .set_mode("plan")
        .await
        .expect("real claude set_mode");
    session
        .set_effort(Some(Effort::High))
        .await
        .expect("real claude set_effort");

    session.shutdown().await.expect("real claude shutdown");
    assert!(raw_log.is_file(), "raw wire log should be created");
}
