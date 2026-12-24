//! Manual real-machine smoke test against the locally installed `pi` CLI.
//!
//! Marked `#[ignore]` so `cargo test --workspace` remains 100% offline.
//! Uses an isolated temp `--session-dir` so `~/.pi/agent/sessions` is never polluted.
//!
//! Run manually with:
//! `cargo test -p braid-provider-pi --test real_pi_smoke -- --ignored --nocapture`

use std::path::Path;
use std::time::Duration;

use braid_core::provider::{EventSink, Provider, SessionSpec};
use braid_protocol::{ApprovalPolicy, ContentBlock, Effort, ProviderStatus, StopReason, TaskEvent};
use braid_provider_pi::PiProvider;
use tokio::sync::mpsc;

#[tokio::test]
#[ignore = "requires locally installed pi CLI"]
async fn real_pi_probe_models_commands_and_session_lifecycle() {
    let provider = PiProvider::new();

    // 1. Probe local Pi CLI (`pi --version` + `pi --mode rpc --no-session`).
    let info = provider.probe().await;
    println!(
        "probe => status={:?}, version={:?}, executable={:?}",
        info.status, info.version, info.executable
    );
    assert_eq!(info.id, "pi");
    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "detail: {:?}",
        info.status_detail
    );
    assert!(info.version.is_some());
    assert!(info.executable.is_some());

    // 2. List available models (including any with embedded `/` in model ID).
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

    // 4. Start a real Pi session in an isolated temp `--session-dir` so `~/.pi/agent/sessions`
    //    stays clean, test `set_model` (preferring an embedded-slash model if available),
    //    `set_effort`, a lightweight prompt, `clone` fork, and `--session` resume.
    let temp = tempfile::tempdir().unwrap();
    let session_dir = temp.path().join("sessions");
    std::fs::create_dir_all(&session_dir).unwrap();
    let raw_log = temp.path().join("raw.jsonl");

    let slash_model = models
        .iter()
        .find(|m| m.id.matches('/').count() >= 2)
        .or_else(|| models.iter().find(|m| m.is_default))
        .unwrap();
    println!("selected test model => {}", slash_model.id);

    let spec = SessionSpec {
        task_id: "real-pi-smoke".into(),
        cwd: temp.path().to_path_buf(),
        additional_dirs: Vec::new(),
        model: Some(slash_model.id.clone()),
        mode: Some("read-only".into()),
        effort: slash_model.efforts.first().cloned(),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![
            "--session-dir".into(),
            session_dir.to_string_lossy().into_owned(),
        ],
        env: Vec::new(),
        raw_log_path: raw_log.clone(),
    };

    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = provider
        .start(spec, EventSink::new("real-pi-smoke".into(), tx))
        .await
        .expect("real pi start");
    let session_file = session.provider_session_id().to_string();
    println!("started session => session_file={session_file}");
    assert!(!session_file.is_empty());

    let started = tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .expect("SessionStarted timeout")
        .expect("SessionStarted event");
    assert!(matches!(started.event, TaskEvent::SessionStarted { .. }));

    // Verify live set_model & set_effort on real Pi 1.8.0.
    session
        .set_model(&slash_model.id)
        .await
        .expect("real pi set_model");
    if let Some(eff) = slash_model.efforts.first().cloned() {
        session
            .set_effort(Some(eff))
            .await
            .expect("real pi set_effort");
    } else {
        session
            .set_effort(Some(Effort::Low))
            .await
            .expect("real pi set_effort fallback");
    }

    // Send one tiny lightweight prompt and wait for TurnCompleted.
    session
        .prompt(
            "smoke-turn-1".into(),
            vec![ContentBlock::Text {
                text: "Reply with exactly: PONG".into(),
            }],
        )
        .await
        .expect("real pi prompt");

    let mut reply_text = String::new();
    let completed: StopReason;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let msg = tokio::time::timeout(rem, rx.recv())
            .await
            .expect("turn completion timeout")
            .expect("sink closed");
        match msg.event {
            TaskEvent::MessageDelta { text, .. } => reply_text.push_str(&text),
            TaskEvent::ContextUpdated {
                used_tokens,
                context_window,
                ..
            } => {
                println!("context => {used_tokens}/{context_window}");
            }
            TaskEvent::TurnCompleted {
                stop_reason,
                usage,
                duration_ms,
                ..
            } => {
                println!(
                    "turn completed => stop_reason={stop_reason:?}, duration_ms={duration_ms}, usage={usage:?}"
                );
                completed = stop_reason;
                break;
            }
            TaskEvent::Error { message, .. } => {
                println!("turn error => {message}");
            }
            _ => {}
        }
    }
    println!("assistant reply => {:?}", reply_text.trim());
    assert_eq!(completed, StopReason::EndTurn);
    assert!(!reply_text.trim().is_empty());
    assert!(
        Path::new(&session_file).is_file(),
        "session file should exist on disk after first turn: {session_file}"
    );

    session.shutdown().await.expect("real pi shutdown");
    assert!(Path::new(&raw_log).is_file(), "raw log should be written");

    // 5. Verify native `clone` fork & `--session` resume against the persisted session file.
    let fork_spec = SessionSpec {
        task_id: "real-pi-fork".into(),
        cwd: temp.path().to_path_buf(),
        additional_dirs: Vec::new(),
        model: None,
        mode: Some("read-only".into()),
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![
            "--session-dir".into(),
            session_dir.to_string_lossy().into_owned(),
        ],
        env: Vec::new(),
        raw_log_path: temp.path().join("fork-raw.jsonl"),
    };
    let forked_file = provider
        .fork_session(&fork_spec, &session_file)
        .await
        .expect("real pi fork_session")
        .expect("clone should yield a new sessionFile");
    println!("forked session => {forked_file}");
    assert_ne!(forked_file, session_file);
    assert!(Path::new(&forked_file).is_file());

    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let resumed = provider
        .resume(
            fork_spec,
            &forked_file,
            EventSink::new("real-pi-fork".into(), tx2),
        )
        .await
        .expect("real pi resume");
    assert_eq!(resumed.provider_session_id(), forked_file);
    let resumed_started = tokio::time::timeout(Duration::from_secs(10), rx2.recv())
        .await
        .expect("resumed SessionStarted timeout")
        .expect("resumed SessionStarted event");
    assert!(matches!(
        resumed_started.event,
        TaskEvent::SessionStarted { .. }
    ));
    resumed.shutdown().await.expect("resumed pi shutdown");
}
