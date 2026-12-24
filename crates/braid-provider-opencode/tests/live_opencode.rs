//! Live integration smoke tests against a locally installed `opencode` CLI.
//!
//! All tests are marked `#[ignore]` so offline `cargo test` and CI never require
//! an installed `opencode` binary or network access.
//!
//! Run manually with:
//! ```powershell
//! cargo test -p braid-provider-opencode --test live_opencode -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! Safeguards:
//! - Runs only inside a disposable temporary directory.
//! - Uses a free OpenCode model (`opencode/deepseek-v4.1-flash-free` when available)
//!   with a minimal prompt.
//! - Explicitly deletes the temporary test session via ACP `session/delete` after
//!   verification and shuts down the pooled process cleanly.

use std::time::Duration;

use braid_acp::{AcpPoolConfig, ProcessMode};
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{ApprovalPolicy, ContentBlock, Effort, ProviderStatus, StopReason, TaskEvent};
use braid_provider_opencode::{OpenCodeConfig, opencode_provider, opencode_provider_with_config};
use serde_json::json;
use tokio::sync::mpsc;

const PREFERRED_FREE_MODEL: &str = "opencode/deepseek-v4.1-flash-free";
const TURN_TIMEOUT: Duration = Duration::from_secs(90);

async fn drain_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut stop: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            panic!(
                "timed out waiting for event; collected {} messages",
                out.len()
            );
        }
        match tokio::time::timeout(rem, rx.recv()).await {
            Ok(Some(msg)) => {
                let done = stop(&msg.event);
                out.push(msg);
                if done {
                    return out;
                }
            }
            Ok(None) => panic!("event channel closed prematurely"),
            Err(_) => panic!(
                "timed out waiting for event; collected {} messages",
                out.len()
            ),
        }
    }
}

fn collect_message_text(msgs: &[SinkMessage]) -> String {
    msgs.iter()
        .filter_map(|m| match &m.event {
            TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
#[ignore = "Requires locally installed opencode CLI"]
async fn live_probe_and_models() {
    let provider = opencode_provider();
    let info = provider.probe().await;
    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "expected opencode Ready, got {:?} ({:?})",
        info.status,
        info.status_detail
    );
    let version = info.version.as_deref().expect("version present");
    assert!(!version.is_empty(), "version must be non-empty");
    assert!(info.executable.is_some(), "executable path present");
    assert!(info.capabilities.load_session);
    assert!(info.capabilities.set_model);
    assert!(info.capabilities.set_mode);
    assert!(info.capabilities.images);
    assert!(info.capabilities.slash_commands);
    assert!(info.capabilities.plan);
    assert!(!info.capabilities.usage);

    let models = provider.list_models().await.expect("list_models");
    assert!(!models.is_empty(), "expected at least one OpenCode model");
    eprintln!(
        "[live_opencode] version={version}, executable={:?}, model_count={}, first={}",
        info.executable,
        models.len(),
        models[0].id
    );
}

#[tokio::test]
#[ignore = "Requires locally installed opencode CLI and network access"]
async fn live_qa_session_and_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    let provider = opencode_provider_with_config(
        OpenCodeConfig::new(),
        AcpPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            request_timeout: Duration::from_secs(60),
            shutdown_grace: Duration::from_secs(3),
            process_log_dir: Some(tmp.path().join("proc-raw")),
        },
    );

    let info = provider.probe().await;
    assert_eq!(
        info.status,
        ProviderStatus::Ready,
        "opencode must be Ready: {:?}",
        info.status_detail
    );
    let models = provider.list_models().await.expect("list_models");
    let chosen_model = models
        .iter()
        .find(|m| m.id == PREFERRED_FREE_MODEL)
        .or_else(|| models.iter().find(|m| m.id.ends_with("-free")))
        .unwrap_or(&models[0])
        .id
        .clone();

    let (tx, mut rx) = mpsc::unbounded_channel();
    let spec = SessionSpec {
        task_id: "live-opencode-smoke".into(),
        cwd: tmp.path().to_path_buf(),
        additional_dirs: Vec::new(),
        model: Some(chosen_model.clone()),
        mode: Some("build".into()),
        effort: Some(Effort::Low),
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: tmp.path().join("raw-smoke.jsonl"),
    };

    let session = provider
        .start(spec, EventSink::new("live-opencode-smoke".into(), tx))
        .await
        .expect("start opencode session");
    let sid = session.provider_session_id().to_string();
    eprintln!("[live_opencode] started session={sid}, model={chosen_model}");

    let startup = drain_until(&mut rx, Duration::from_secs(15), |e| {
        matches!(e, TaskEvent::SessionStarted { .. })
    })
    .await;
    assert!(startup.iter().any(|m| matches!(
        &m.event,
        TaskEvent::SessionStarted {
            provider_session_id,
            modes,
            ..
        } if provider_session_id == &sid && modes.iter().any(|mode| mode.id == "build")
    )));

    // Verify runtime effort & mode switching against real opencode acp.
    session
        .set_effort(Some(Effort::High))
        .await
        .expect("set_effort high");
    session.set_effort(None).await.expect("set_effort default");
    session.set_mode("plan").await.expect("set_mode plan");
    session.set_mode("build").await.expect("set_mode build");

    // Send a minimal single-turn Q&A prompt.
    session
        .prompt(
            "smoke-turn-1".into(),
            vec![ContentBlock::Text {
                text: "Do not use any tools. Reply with only OK.".into(),
            }],
        )
        .await
        .expect("prompt");

    let msgs = drain_until(&mut rx, TURN_TIMEOUT, |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    let reply = collect_message_text(&msgs);
    eprintln!("[live_opencode] reply={reply:?}");
    assert!(
        msgs.iter().any(|m| matches!(
            &m.event,
            TaskEvent::TurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            }
        )),
        "expected EndTurn completion"
    );
    assert!(
        !reply.trim().is_empty(),
        "expected non-empty reply from OpenCode"
    );

    // Verify external session listing works on real opencode acp.
    let external = provider
        .list_external_sessions(None)
        .await
        .expect("list_external_sessions");
    assert!(
        external.iter().any(|s| s.provider_session_id == sid),
        "newly created smoke session should appear in session/list before cleanup"
    );

    // Clean up temporary smoke test session via ACP `session/delete` before shutting down.
    if let Some(lease) = provider.pool().try_acquire_any_live("opencode").await {
        let delete_res = lease
            .connection()
            .request("session/delete", json!({ "sessionId": sid }))
            .await;
        eprintln!("[live_opencode] session/delete result={delete_res:?}");
        lease.release();
    }

    let _ = session.shutdown().await;
    provider.shutdown_pool().await;
}
