//! Offline integration tests for project-free ("scratch") sessions backed by `__scratch__`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use braid_core::error::BraidError;
use braid_core::workspace::SCRATCH_WORKSPACE_ID;
use braid_core::{BraidCore, CoreEvent};
use braid_protocol::{ApprovalPolicy, ContentBlock, CreateTaskInput, TaskEvent, TaskStatus};
use braid_provider_mock::MockProvider;
use braid_store::Store;
use tokio::sync::broadcast;
use tokio::time::timeout;

fn text_prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: text.to_owned(),
    }]
}

async fn wait_for_idle(rx: &mut broadcast::Receiver<CoreEvent>, task_id: &str) {
    timeout(Duration::from_secs(15), async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task))
                    if task.id == task_id && task.status == TaskStatus::Idle =>
                {
                    return;
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("CoreEvent channel closed before task {task_id} became idle");
                }
            }
        }
    })
    .await
    .expect("timed out waiting for scratch task to reach Idle");
}

#[tokio::test]
async fn scratch_session_lifecycle_works_without_any_user_workspace() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("braid 数据目录");
    let store = Store::open_in(&data_dir).await.expect("open store");
    let core = BraidCore::with_git(store.clone(), None);
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    // No workspaces exist initially.
    assert!(core.workspace_list().await.expect("list").is_empty());

    // Create a project-free session with empty workspace_id and use_worktree = true.
    let mut rx = core.subscribe();
    let task = core
        .task_create(CreateTaskInput {
            workspace_id: String::new(),
            provider: "mock".to_owned(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: true,
            base_branch: None,
            title: Some("自由聊天".to_owned()),
            initial_prompt: text_prompt("/mock basic-chat 你好"),
        })
        .await
        .expect("create scratch task");

    assert_eq!(task.workspace_id, SCRATCH_WORKSPACE_ID);
    assert!(
        task.worktree.is_none(),
        "scratch task must force use_worktree = false"
    );
    let cwd = PathBuf::from(&task.cwd);
    assert!(cwd.is_dir(), "scratch directory must be created on disk");
    assert_eq!(
        cwd.file_name().and_then(|s| s.to_str()),
        Some("scratch"),
        "scratch cwd should reside under <dataDir>/scratch"
    );

    // Wait for first turn to complete and verify persisted events.
    if task.status != TaskStatus::Idle {
        wait_for_idle(&mut rx, &task.id).await;
    }
    let events = core
        .task_events(&task.id, 0, 200)
        .await
        .expect("task_events");
    assert!(
        events
            .iter()
            .any(|env| matches!(env.event, TaskEvent::MessageDelta { .. })),
        "expected agent reply in scratch task"
    );
    assert!(
        events
            .iter()
            .any(|env| matches!(env.event, TaskEvent::TurnCompleted { .. })),
        "expected turn completion in scratch task"
    );

    // Internal __scratch__ workspace must be hidden from workspace_list and protected from deletion.
    assert!(
        core.workspace_list().await.expect("list").is_empty(),
        "workspace_list must filter out __scratch__"
    );
    let stored_scratch = store
        .workspaces()
        .get(SCRATCH_WORKSPACE_ID)
        .await
        .expect("get scratch row")
        .expect("scratch row persisted");
    assert!(!stored_scratch.is_git);

    let remove_err = core
        .workspace_remove(SCRATCH_WORKSPACE_ID)
        .await
        .expect_err("workspace_remove must reject __scratch__");
    assert_eq!(remove_err.code, BraidError::CONFLICT);

    assert!(
        core.workspace_search_files(SCRATCH_WORKSPACE_ID, "", 20)
            .await
            .expect("search_files on scratch")
            .is_empty()
    );

    // Creating a second scratch task with explicit "__scratch__" reuses the hidden workspace idempotently.
    let second = core
        .task_create(CreateTaskInput {
            workspace_id: SCRATCH_WORKSPACE_ID.to_owned(),
            provider: "mock".to_owned(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            title: None,
            initial_prompt: Vec::new(),
        })
        .await
        .expect("create second scratch task");
    assert_eq!(second.workspace_id, SCRATCH_WORKSPACE_ID);
    assert_eq!(second.cwd, task.cwd);

    // Registering a normal user workspace still hides __scratch__.
    let project_dir = dir.path().join("my-project");
    std::fs::create_dir_all(&project_dir).expect("create project dir");
    let user_ws = core
        .workspace_add(&project_dir.to_string_lossy())
        .await
        .expect("add user workspace");
    let listed = core.workspace_list().await.expect("list after add");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, user_ws.id);

    // Simulate restart against the same SQLite database and resume the scratch session.
    core.shutdown().await;
    drop(core);

    let reopened_store = Store::open_in(&data_dir).await.expect("reopen store");
    let core2 = BraidCore::with_git(reopened_store, None);
    core2.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let mut rx2 = core2.subscribe();
    let _turn_id = core2
        .task_prompt(&task.id, text_prompt("/mock basic-chat 继续聊"))
        .await
        .expect("resume and prompt scratch task");
    wait_for_idle(&mut rx2, &task.id).await;

    let all_events = core2
        .task_events(&task.id, 0, 500)
        .await
        .expect("events after resume");
    let turn_count = all_events
        .iter()
        .filter(|env| matches!(env.event, TaskEvent::TurnCompleted { .. }))
        .count();
    assert!(turn_count >= 2, "expected resumed second turn to complete");

    // Deleting both scratch tasks succeeds cleanly.
    core2
        .task_delete(&task.id)
        .await
        .expect("delete first scratch task");
    core2
        .task_delete(&second.id)
        .await
        .expect("delete second scratch task");
    assert!(core2.task_list(None).await.expect("task_list").is_empty());

    core2.shutdown().await;
}
