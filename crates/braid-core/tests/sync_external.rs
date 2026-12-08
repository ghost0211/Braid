//! End-to-end integration tests for `SessionManager::sync_external_history`.
//!
//! The real provider shape under test is Antigravity's `session/load`: it replays
//! every local turn as text and silently drops image blocks. These tests use a real
//! SQLite store and a replaying fake provider so the alignment, persistence, and
//! session invalidation paths run together.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use braid_core::BraidCore;
use braid_core::error::Result;
use braid_core::provider::{EventSink, ExternalHistory, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ContentBlock, ImportExternalSessionInput, ModelInfo, ProviderCapabilities, ProviderId,
    ProviderInfo, ProviderStatus, ProviderUsage, StopReason, Task, TaskEvent, TaskStatus, TurnId,
};
use braid_store::Store;
use parking_lot::Mutex;

const PNG_BASE64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

/// Fake provider that replays whatever history the test installed.
#[derive(Default)]
struct ReplayProvider {
    external_events: Mutex<Vec<(Option<TurnId>, TaskEvent)>>,
    sinks: Mutex<HashMap<String, EventSink>>,
    shutdowns: Arc<AtomicUsize>,
}

struct ReplaySession {
    session_id: String,
    sink: Option<EventSink>,
    shutdowns: Arc<AtomicUsize>,
}

#[async_trait]
impl Provider for ReplayProvider {
    fn id(&self) -> ProviderId {
        "codex".into()
    }

    fn display_name(&self) -> &str {
        "Codex"
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: "Codex".into(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0".into()),
            executable: None,
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: false,
                set_mode: false,
                images: true,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(Vec::new())
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    fn supports_external_sessions(&self) -> bool {
        true
    }

    async fn load_external_history(
        &self,
        _provider_session_id: &str,
        _cwd: &Path,
    ) -> Result<ExternalHistory> {
        Ok(ExternalHistory {
            events: self.external_events.lock().clone(),
            ..Default::default()
        })
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        self.sinks.lock().insert(spec.task_id.clone(), sink.clone());
        Ok(Box::new(ReplaySession {
            session_id: format!("sess-{}", spec.task_id),
            sink: Some(sink),
            shutdowns: Arc::clone(&self.shutdowns),
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.sinks.lock().insert(spec.task_id.clone(), sink.clone());
        Ok(Box::new(ReplaySession {
            session_id: provider_session_id.to_owned(),
            sink: Some(sink),
            shutdowns: Arc::clone(&self.shutdowns),
        }))
    }
}

#[async_trait]
impl ProviderSession for ReplaySession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        if let Some(sink) = &self.sink {
            sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted { turn_id, content },
            );
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        Ok(())
    }

    async fn set_model(&self, _model: &str) -> Result<()> {
        Ok(())
    }

    async fn set_mode(&self, _mode: &str) -> Result<()> {
        Ok(())
    }

    async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        self.shutdowns.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

async fn setup_core() -> (tempfile::TempDir, BraidCore, Arc<ReplayProvider>, String) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::open_in(&dir.path().join("data"))
        .await
        .expect("open store");
    let core = BraidCore::new(store).await;
    let provider = Arc::new(ReplayProvider::default());
    core.register_provider(provider.clone());
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).expect("create repo");
    let workspace = core
        .workspace_add(repo.to_str().expect("utf-8 repo path"))
        .await
        .expect("add workspace");
    (dir, core, provider, workspace.id)
}

fn text_block(text: &str) -> ContentBlock {
    ContentBlock::Text {
        text: text.to_owned(),
    }
}

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![text_block(text)]
}

fn image_block() -> ContentBlock {
    ContentBlock::Image {
        mime_type: "image/png".into(),
        data_base64: PNG_BASE64.into(),
    }
}

fn turn_events(
    turn_id: &str,
    content: Vec<ContentBlock>,
    reply: &str,
) -> Vec<(Option<TurnId>, TaskEvent)> {
    vec![
        (
            Some(turn_id.to_owned()),
            TaskEvent::TurnStarted {
                turn_id: turn_id.to_owned(),
                content,
            },
        ),
        (
            Some(turn_id.to_owned()),
            TaskEvent::MessageDelta {
                item_id: format!("{turn_id}-message"),
                text: reply.to_owned(),
            },
        ),
        (
            Some(turn_id.to_owned()),
            TaskEvent::TurnCompleted {
                turn_id: turn_id.to_owned(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 1,
            },
        ),
    ]
}

fn turns_contain_image(content: &[ContentBlock]) -> bool {
    content.iter().any(|block| {
        matches!(
            block,
            ContentBlock::Image {
                mime_type,
                data_base64,
            } if mime_type == "image/png" && data_base64 == PNG_BASE64
        )
    })
}

async fn imported_task(core: &BraidCore, workspace_id: &str) -> Task {
    core.task_import_external_session(ImportExternalSessionInput {
        provider: "codex".into(),
        provider_session_id: "native-session".into(),
        workspace_id: Some(workspace_id.to_owned()),
        cwd: Some(std::env::temp_dir().to_string_lossy().into_owned()),
        title: Some("导入的长会话".into()),
        auto_add_workspace: false,
    })
    .await
    .expect("import external session")
}

#[tokio::test]
async fn sync_keeps_local_images_when_the_source_replay_drops_them() {
    let (_dir, core, provider, workspace_id) = setup_core().await;
    let first_content = vec![text_block("看一下这个报错"), image_block()];
    *provider.external_events.lock() = turn_events("native-1", first_content, "这是权限问题");

    let task = imported_task(&core, &workspace_id).await;
    assert_eq!(task.status, TaskStatus::Disconnected);

    // The user continues the imported conversation inside Braid.
    let second_prompt = text_prompt("怎么修");
    let second_turn = core
        .task_prompt(&task.id, second_prompt.clone())
        .await
        .expect("prompt imported task");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while provider.sinks.lock().get(&task.id).is_none() {
        assert!(
            std::time::Instant::now() < deadline,
            "live session sink should appear after the background resume"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let sink = provider
        .sinks
        .lock()
        .get(&task.id)
        .cloned()
        .expect("live session sink");
    sink.emit(
        Some(second_turn.clone()),
        TaskEvent::MessageDelta {
            item_id: format!("{second_turn}-message"),
            text: "改配置".into(),
        },
    );
    sink.emit(
        Some(second_turn.clone()),
        TaskEvent::TurnCompleted {
            turn_id: second_turn,
            stop_reason: StopReason::EndTurn,
            usage: None,
            duration_ms: 1,
        },
    );
    core.event_bus().flush().await;

    let idle = core.task_get(&task.id).await.unwrap();
    assert_eq!(idle.status, TaskStatus::Idle);
    let events_before = core.task_events(&task.id, 0, 1000).await.unwrap();
    let turns_before = core
        .store()
        .turns()
        .list_by_task(&task.id)
        .await
        .unwrap()
        .len();
    assert_eq!(turns_before, 2);

    // session/load replays both local turns without the image, then a new turn.
    *provider.external_events.lock() =
        turn_events("replay-1", text_prompt("看一下这个报错"), "这是权限问题")
            .into_iter()
            .chain(turn_events("replay-2", second_prompt, "改配置"))
            .chain(turn_events(
                "replay-3",
                text_prompt("源端新增的问题"),
                "源端新增的回答",
            ))
            .collect();

    let synced = core.task_sync_external(&task.id).await.unwrap();
    assert_eq!(synced.status, TaskStatus::Disconnected);
    assert_eq!(synced.last_event_seq, idle.last_event_seq + 3);
    assert_eq!(
        provider.shutdowns.load(Ordering::SeqCst),
        1,
        "the stale hot session must be closed after sync"
    );

    let events_after = core.task_events(&task.id, 0, 1000).await.unwrap();
    assert_eq!(events_after.len(), events_before.len() + 3);
    assert_eq!(
        core.store()
            .turns()
            .list_by_task(&task.id)
            .await
            .unwrap()
            .len(),
        3
    );

    // The originally imported image block is untouched by the text-only replay.
    let first_start = events_after
        .iter()
        .find_map(|envelope| match &envelope.event {
            TaskEvent::TurnStarted { turn_id, content } if turn_id == "native-1" => Some(content),
            _ => None,
        })
        .expect("imported first turn still present");
    assert!(turns_contain_image(first_start));

    let new_turn = events_after
        .iter()
        .find_map(|envelope| match &envelope.event {
            TaskEvent::TurnStarted { turn_id, content } if turn_id == "replay-3" => Some(content),
            _ => None,
        })
        .expect("new source turn appended");
    assert!(matches!(
        new_turn.as_slice(),
        [ContentBlock::Text { text }] if text == "源端新增的问题"
    ));

    // Repeated syncs are idempotent: no duplicate events, turns, or extra shutdowns.
    let again = core.task_sync_external(&task.id).await.unwrap();
    assert_eq!(again.last_event_seq, synced.last_event_seq);
    assert_eq!(
        core.task_events(&task.id, 0, 1000).await.unwrap().len(),
        events_after.len()
    );
    assert_eq!(
        core.store()
            .turns()
            .list_by_task(&task.id)
            .await
            .unwrap()
            .len(),
        3
    );
    assert_eq!(provider.shutdowns.load(Ordering::SeqCst), 1);

    core.shutdown().await;
}

#[tokio::test]
async fn sync_still_rejects_a_forked_source_history() {
    let (_dir, core, provider, workspace_id) = setup_core().await;
    *provider.external_events.lock() = turn_events("native-1", text_prompt("原始问题"), "原始回答");
    let task = imported_task(&core, &workspace_id).await;

    *provider.external_events.lock() =
        turn_events("replay-1", text_prompt("原始问题被改写"), "原始回答")
            .into_iter()
            .chain(turn_events("replay-2", text_prompt("源端新增"), "源端回答"))
            .collect();

    let error = core.task_sync_external(&task.id).await.unwrap_err();
    assert_eq!(error.code, braid_core::error::BraidError::CONFLICT);
    assert!(error.message.contains("无法安全对齐"));
    assert_eq!(
        core.store()
            .turns()
            .list_by_task(&task.id)
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(provider.shutdowns.load(Ordering::SeqCst), 0);

    core.shutdown().await;
}
