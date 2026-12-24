use braid_acp::{
    PresetAcpConfig, PresetAcpProvider, PresetAcpSpec, kimi, minimax, preset_acp_provider,
};
use braid_core::{
    error::BraidError,
    provider::{EventSink, Provider, SessionSpec},
};
use braid_protocol::{ApprovalPolicy, TaskEvent};
use std::path::Path;
use tokio::sync::mpsc;

fn fake(preset: &'static PresetAcpSpec, tag: &str) -> PresetAcpProvider {
    fake_with_args(preset, tag, &[])
}

fn fake_with_args(preset: &'static PresetAcpSpec, tag: &str, extra: &[&str]) -> PresetAcpProvider {
    let mut args = vec!["--tag".into(), tag.into()];
    args.extend(extra.iter().map(|arg| (*arg).to_string()));
    preset_acp_provider(
        PresetAcpConfig::new(preset)
            .with_executable(env!("CARGO_BIN_EXE_fake_agent"))
            .with_extra_args(args),
    )
}

fn spec(cwd: &Path) -> SessionSpec {
    SessionSpec {
        task_id: "t".into(),
        cwd: cwd.into(),
        additional_dirs: Vec::new(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: cwd.join("test.jsonl"),
    }
}

#[tokio::test]
async fn kimi_filters_replays_and_resumes_original_session() {
    let p = fake(&kimi::PRESET, "current");
    let all = p.list_external_sessions(None).await.unwrap();
    assert_eq!(all.len(), 3);

    let list = p
        .list_external_sessions(Some(Path::new("/projects/中文 project")))
        .await
        .unwrap();
    assert_eq!(list.len(), 1);
    let item = &list[0];
    assert_eq!(item.provider, "kimi");
    assert_eq!(item.provider_session_id, "kimi-1");
    assert_eq!(item.updated_at, Some(1_767_312_000_000));

    let win = p
        .list_external_sessions(Some(Path::new("c:/projects/中文 app/")))
        .await
        .unwrap();
    assert_eq!(win.len(), 1);
    assert_eq!(win[0].provider_session_id, "kimi-win");

    let cwd = tempfile::tempdir().unwrap();
    let history = p.load_external_history("kimi-1", cwd.path()).await.unwrap();
    assert!(history.events.iter().any(|(_, event)| matches!(
        event,
        TaskEvent::MessageDelta { text, .. } if text == "OLD_HISTORY_ASSISTANT"
    )));

    let (tx, _rx) = mpsc::unbounded_channel();
    let session = p
        .resume(spec(cwd.path()), "kimi-1", EventSink::new("t".into(), tx))
        .await
        .unwrap();
    assert_eq!(session.provider_session_id(), "kimi-1");
    assert_eq!(
        session.side_question("test").await.unwrap_err().code,
        BraidError::NOT_IMPLEMENTED
    );
    session.shutdown().await.unwrap();
}

#[tokio::test]
async fn kimi_skips_history_without_list_or_load_capability() {
    assert!(
        fake(&kimi::PRESET, "no-list")
            .list_external_sessions(None)
            .await
            .unwrap()
            .is_empty()
    );

    assert!(
        fake(&kimi::PRESET, "list-missing")
            .list_external_sessions(None)
            .await
            .unwrap()
            .is_empty()
    );

    let no_load = fake_with_args(&kimi::PRESET, "current", &["--no-load"]);
    assert!(
        no_load
            .list_external_sessions(None)
            .await
            .unwrap()
            .is_empty()
    );
    let cwd = tempfile::tempdir().unwrap();
    assert_eq!(
        no_load
            .load_external_history("kimi-1", cwd.path())
            .await
            .unwrap_err()
            .code,
        BraidError::NOT_IMPLEMENTED
    );
}

#[tokio::test]
async fn minimax_side_answers_stay_outside_the_turn_and_do_not_fallback() {
    let cwd = tempfile::tempdir().unwrap();
    for tag in ["current", "old"] {
        let p = fake(&minimax::PRESET, tag);
        assert!(!p.supports_external_sessions());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = p
            .start(spec(cwd.path()), EventSink::new("t".into(), tx))
            .await
            .unwrap();
        while rx.try_recv().is_ok() {}
        let answer = session.side_question("为什么？").await;
        if tag == "old" {
            assert_eq!(answer.unwrap_err().code, BraidError::NOT_IMPLEMENTED);
        } else {
            assert_eq!(answer.unwrap(), "为什么？");
            assert_eq!(
                session.side_question(" ").await.unwrap_err().code,
                BraidError::CONFLICT
            );
            let no_reply = session.side_question("trigger-no-reply").await.unwrap_err();
            assert_eq!(no_reply.code, BraidError::INTERNAL);
            assert!(no_reply.message.contains("no settled reply"));
        }
        assert!(
            rx.try_recv().is_err(),
            "side_question must never emit main-turn events (tag={tag})"
        );
        session.shutdown().await.unwrap();
        assert_eq!(
            session.side_question("after close").await.unwrap_err().code,
            BraidError::PROVIDER_UNAVAILABLE
        );
    }
}
