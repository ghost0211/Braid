use std::{
    process::Command,
    sync::Arc,
    time::{Duration, Instant},
};

use braid_protocol::{
    ApprovalPolicy, DiffStats, Effort, StopReason, Task, TaskEvent, TaskFilter, TaskPatch,
    TaskStatus, Theme, TokenUsage, Workspace, WorkspacePatch, WorktreeInfo,
};
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;
use tokio::{sync::Barrier, task::JoinSet};

use super::*;

async fn open_temp() -> Result<(TempDir, Store)> {
    let directory = tempfile::tempdir()?;
    let store = Store::open_in(directory.path()).await?;
    Ok((directory, store))
}

pub(crate) fn workspace(id: &str) -> Workspace {
    Workspace {
        id: id.into(),
        name: format!("项目 {id}"),
        path: format!("D:/我的 工作区/{id}"),
        ssh_host_id: None,
        is_git: true,
        default_provider: Some("agy".into()),
        pinned: false,
        archived: false,
        created_at: 10,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: Vec::new(),
    }
}

pub(crate) fn task(id: &str, workspace_id: &str) -> Task {
    Task {
        id: id.into(),
        workspace_id: workspace_id.into(),
        title: format!("Fix {id} 任务 100%"),
        provider: "agy".into(),
        model: Some("model".into()),
        mode: Some("mode".into()),
        effort: Some(Effort::XHigh),
        approval_policy: ApprovalPolicy::Ask,
        status: TaskStatus::Idle,
        unread: true,
        cwd: "D:/测试 项目".into(),
        worktree: Some(WorktreeInfo {
            path: "D:/测试 项目".into(),
            branch: "braid/task".into(),
            base_branch: "main".into(),
            base_commit: "base".into(),
        }),
        provider_session_id: Some("session".into()),
        diff_stats: DiffStats {
            files: 1,
            additions: 2,
            deletions: 3,
        },
        pinned: false,
        archived: false,
        created_at: 20,
        updated_at: 21,
        last_event_seq: 0,
        parent: None,
    }
}

fn delta(ts: i64) -> EventInput {
    (
        None,
        TaskEvent::MessageDelta {
            item_id: "item".into(),
            text: format!("事件 {ts}"),
        },
        ts,
    )
}

#[tokio::test]
async fn workspace_crud_and_settings() -> Result<()> {
    let (_directory, store) = open_temp().await?;
    let repo = store.workspaces();
    assert!(repo.list().await?.is_empty());
    assert_eq!(repo.get("missing").await?, None);
    assert!(!repo.delete("missing").await?);

    let first = workspace("workspace-1");
    let mut second = workspace("workspace-2");
    second.created_at = first.created_at - 1;
    second.default_provider = None;
    second.is_git = false;
    repo.insert(&first).await?;
    repo.insert(&second).await?;
    assert_eq!(repo.get(&first.id).await?, Some(first.clone()));
    assert_eq!(repo.list().await?, [second.clone(), first.clone()]);

    let updated = repo
        .update(
            &first.id,
            WorkspacePatch {
                name: Some("已重命名项目".into()),
                default_provider: Some(Some("codex".into())),
                pinned: Some(true),
                archived: Some(false),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(updated.name, "已重命名项目");
    assert_eq!(updated.default_provider.as_deref(), Some("codex"));
    assert!(updated.pinned);
    assert!(!updated.archived);
    // Pinned workspaces sort before unpinned ones regardless of creation time.
    assert_eq!(repo.list().await?, [updated.clone(), second.clone()]);

    let cleared = repo
        .update(
            &first.id,
            WorkspacePatch {
                name: None,
                default_provider: Some(None),
                pinned: None,
                archived: Some(true),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(cleared.name, "已重命名项目");
    assert_eq!(cleared.default_provider, None);
    assert!(cleared.pinned);
    assert!(cleared.archived);
    assert!(matches!(
        repo.update("missing", WorkspacePatch::default()).await,
        Err(StoreError::NotFound {
            entity: "workspace",
            ..
        })
    ));

    let duplicate = Workspace {
        id: "duplicate-path".into(),
        ..first.clone()
    };
    assert!(matches!(
        repo.insert(&duplicate).await,
        Err(StoreError::Sqlite(_))
    ));

    assert_eq!(repo.get_settings(&first.id).await?, None);
    let settings = json!({"defaultBranch": "开发", "custom": [true, null]});
    repo.update_settings(&first.id, &settings).await?;
    assert_eq!(repo.get_settings(&first.id).await?, Some(settings));
    assert!(matches!(
        repo.update_settings("missing", &json!(null)).await,
        Err(StoreError::NotFound {
            entity: "workspace",
            ..
        })
    ));
    assert!(repo.delete(&first.id).await?);
    assert_eq!(repo.get(&first.id).await?, None);
    Ok(())
}

#[tokio::test]
async fn workspace_defaults_round_trip_and_preserve_unknown_settings_json_keys() -> Result<()> {
    let (_directory, store) = open_temp().await?;
    let repo = store.workspaces();

    // Insert workspace with pre-populated project defaults.
    let mut ws = workspace("ws-defaults");
    ws.default_model = Some("gemini-4-neon".into());
    ws.default_effort = Some(Effort::High);
    ws.default_approval_policy = Some(ApprovalPolicy::AutoEdit);
    ws.default_use_worktree = Some(true);
    ws.additional_paths = vec!["D:/shared/docs".into(), "D:/shared/公共 脚本".into()];
    repo.insert(&ws).await?;

    let loaded = repo.get(&ws.id).await?.expect("workspace inserted");
    assert_eq!(loaded, ws);

    // Omitting additional_paths in update keeps existing additional_paths intact.
    let keep_paths = repo
        .update(
            &ws.id,
            WorkspacePatch {
                name: Some("带附加目录".into()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(keep_paths.additional_paths, ws.additional_paths);

    // Replacing and clearing additional_paths updates settings_json cleanly.
    let replaced_paths = repo
        .update(
            &ws.id,
            WorkspacePatch {
                additional_paths: Some(vec!["D:/shared/only-one".into()]),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(replaced_paths.additional_paths, vec!["D:/shared/only-one"]);
    let cleared_paths = repo
        .update(
            &ws.id,
            WorkspacePatch {
                additional_paths: Some(Vec::new()),
                ..Default::default()
            },
        )
        .await?;
    assert!(cleared_paths.additional_paths.is_empty());

    // Merge unknown custom JSON keys into settings_json and verify update preserves them.
    repo.update_settings(
        &ws.id,
        &json!({
            "defaultModel": "gemini-4-neon",
            "defaultEffort": "high",
            "defaultApprovalPolicy": "autoEdit",
            "defaultUseWorktree": true,
            "customBranchPrefix": "team/",
            "nested": { "flag": 42 }
        }),
    )
    .await?;

    // Partial update: change model & worktree, omit effort & approval_policy.
    let patched = repo
        .update(
            &ws.id,
            WorkspacePatch {
                default_model: Some(Some("gpt-5.3-codex".into())),
                default_use_worktree: Some(Some(false)),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(patched.default_model.as_deref(), Some("gpt-5.3-codex"));
    assert_eq!(patched.default_effort, Some(Effort::High));
    assert_eq!(
        patched.default_approval_policy,
        Some(ApprovalPolicy::AutoEdit)
    );
    assert_eq!(patched.default_use_worktree, Some(false));

    let raw_settings = repo
        .get_settings(&ws.id)
        .await?
        .expect("settings_json present");
    assert_eq!(raw_settings["customBranchPrefix"], "team/");
    assert_eq!(raw_settings["nested"]["flag"], 42);
    assert_eq!(raw_settings["defaultModel"], "gpt-5.3-codex");
    assert_eq!(raw_settings["defaultUseWorktree"], false);

    // Clear all 4 defaults via Some(None) while verifying unknown keys stay intact.
    let cleared = repo
        .update(
            &ws.id,
            WorkspacePatch {
                default_model: Some(None),
                default_effort: Some(None),
                default_approval_policy: Some(None),
                default_use_worktree: Some(None),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(cleared.default_model, None);
    assert_eq!(cleared.default_effort, None);
    assert_eq!(cleared.default_approval_policy, None);
    assert_eq!(cleared.default_use_worktree, None);

    let after_clear = repo
        .get_settings(&ws.id)
        .await?
        .expect("unknown keys keep settings_json non-null");
    assert_eq!(
        after_clear,
        json!({
            "customBranchPrefix": "team/",
            "nested": { "flag": 42 }
        })
    );

    // Clearing all 4 defaults when no unknown keys exist resets settings_json to NULL.
    let plain = workspace("ws-plain");
    repo.insert(&plain).await?;
    assert_eq!(repo.get_settings(&plain.id).await?, None);
    repo.update(
        &plain.id,
        WorkspacePatch {
            default_model: Some(Some("mock-fast".into())),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(
        repo.get_settings(&plain.id).await?,
        Some(json!({ "defaultModel": "mock-fast" }))
    );
    repo.update(
        &plain.id,
        WorkspacePatch {
            default_model: Some(None),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(repo.get_settings(&plain.id).await?, None);

    // Tolerate corrupt or non-object settings_json without failing reads.
    store
        .db
        .run(|db| {
            db.execute(
                "UPDATE workspaces SET settings_json = 'not-json' WHERE id = 'ws-plain'",
                [],
            )?;
            Ok(())
        })
        .await?;
    let tolerant = repo.get("ws-plain").await?.expect("row still loads");
    assert_eq!(tolerant.default_model, None);
    Ok(())
}

#[tokio::test]
async fn task_crud_filters_and_runtime_patch() -> Result<()> {
    let (_directory, store) = open_temp().await?;
    for id in ["work-a", "work-b"] {
        store.workspaces().insert(&workspace(id)).await?;
    }
    let repo = store.tasks();
    assert!(repo.list(None).await?.is_empty());
    let target = task("Alpha", "work-a");
    let pinned = Task {
        pinned: true,
        ..task("Beta", "work-a")
    };
    let archived = Task {
        provider: "codex".into(),
        archived: true,
        status: TaskStatus::Failed,
        effort: None,
        worktree: None,
        ..task("alpha-beta", "work-b")
    };
    for task in [&target, &pinned, &archived] {
        repo.insert(task).await?;
        assert_eq!(repo.get(&task.id).await?.as_ref(), Some(task));
    }
    assert_eq!(repo.list(None).await?[0], pinned);
    assert_eq!(repo.get("missing").await?, None);
    let mut filter = TaskFilter {
        workspace_id: Some("work-a".into()),
        provider: Some("agy".into()),
        status: Some(TaskStatus::Idle),
        archived: Some(false),
        query: Some("alpha 任务 100%".into()),
    };
    assert_eq!(
        repo.list(Some(filter.clone())).await?,
        std::slice::from_ref(&target)
    );
    filter.query = Some("_".into());
    assert!(repo.list(Some(filter)).await?.is_empty());
    let orphan = task("orphan", "missing");
    assert!(matches!(
        repo.insert(&orphan).await,
        Err(StoreError::Sqlite(_))
    ));
    let invalid = Task {
        last_event_seq: 7,
        ..task("invalid", "work-a")
    };
    assert!(matches!(
        repo.insert(&invalid).await,
        Err(StoreError::InvalidInitialSequence)
    ));

    let empty_patch = TaskPatch {
        title: None,
        pinned: None,
        archived: None,
        unread: None,
        approval_policy: None,
    };
    assert_eq!(repo.update(&target.id, empty_patch.clone()).await?, target);
    let updated = repo
        .update(
            &target.id,
            TaskPatch {
                title: Some("修复".into()),
                pinned: Some(true),
                archived: Some(true),
                unread: Some(false),
                approval_policy: None,
            },
        )
        .await?;
    assert_eq!(updated.title, "修复");
    assert!(updated.pinned && updated.archived && !updated.unread);
    assert!(updated.updated_at >= target.updated_at);

    store.events().append(&target.id, vec![delta(44)]).await?;
    let diff = DiffStats {
        files: 4,
        additions: 5,
        deletions: 6,
    };
    let updated = repo
        .update_runtime(
            &target.id,
            TaskRuntimePatch {
                status: Some(TaskStatus::Running),
                model: Some(Some("new model".into())),
                mode: Some(None),
                effort: Some(Some(Effort::XHigh)),
                provider_session_id: Some(Some("new session".into())),
                diff_stats: Some(diff.clone()),
                unread: Some(true),
            },
        )
        .await?;
    assert_eq!(updated.status, TaskStatus::Running);
    assert_eq!(updated.diff_stats, diff);
    assert_eq!(updated.model.as_deref(), Some("new model"));
    assert_eq!(updated.mode, None);
    assert_eq!(updated.effort, Some(Effort::XHigh));
    assert_eq!(updated.provider_session_id.as_deref(), Some("new session"));
    assert!(updated.pinned && updated.archived && updated.unread);
    assert_eq!(updated.last_event_seq, 1);
    assert_eq!(repo.get(&target.id).await?, Some(updated));
    let cleared_effort = repo
        .update_runtime(
            &target.id,
            TaskRuntimePatch {
                effort: Some(None),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(cleared_effort.effort, None);
    assert_eq!(repo.get(&target.id).await?.unwrap().effort, None);
    assert!(matches!(
        repo.update("missing", empty_patch).await,
        Err(StoreError::NotFound { entity: "task", .. })
    ));
    assert!(!repo.delete("missing").await?);
    assert!(repo.delete(&target.id).await?);
    assert_eq!(repo.get(&target.id).await?, None);
    Ok(())
}

#[tokio::test]
async fn turns_finish_and_task_delete_cascades() -> Result<()> {
    let (_directory, store) = open_temp().await?;
    store.workspaces().insert(&workspace("project")).await?;
    store.tasks().insert(&task("task", "project")).await?;
    store.tasks().insert(&task("other", "project")).await?;
    let turns = store.turns();
    assert!(matches!(
        turns.insert("missing", "orphan", 5).await,
        Err(StoreError::Sqlite(_))
    ));
    assert!(matches!(
        store.workspaces().delete("project").await,
        Err(StoreError::Sqlite(_))
    ));
    let first = turns.insert("task", "first", 100).await?;
    let second = turns.insert("task", "second", 200).await?;
    let other = turns.insert("other", "other-turn", 100).await?;
    assert_eq!((first.idx, second.idx, other.idx), (0, 1, 0));
    assert_eq!(first.ended_at, None);
    assert_eq!(first.started_at, 100);
    let usage = TokenUsage {
        input: 5,
        output: 8,
        cached: Some(2),
        reasoning: None,
    };
    turns.set_trees("first", Some("baseline"), None).await?;
    turns
        .finish("first", 150, StopReason::EndTurn, Some(usage.clone()))
        .await?;
    turns.set_trees("first", None, Some("final")).await?;
    let listed = turns.list_by_task("task").await?;
    assert_eq!(
        listed,
        [
            Turn {
                ended_at: Some(150),
                stop_reason: Some(StopReason::EndTurn),
                usage: Some(usage),
                baseline_tree: Some("baseline".into()),
                end_tree: Some("final".into()),
                ..first
            },
            second
        ]
    );
    assert!(matches!(
        turns.finish("missing", 150, StopReason::Error, None).await,
        Err(StoreError::NotFound { entity: "turn", .. })
    ));
    assert!(matches!(
        turns.set_trees("missing", None, None).await,
        Err(StoreError::NotFound { entity: "turn", .. })
    ));
    let mut event = delta(100);
    event.0 = Some("first".into());
    store.events().append("task", vec![event]).await?;
    let other_events = store.events().append("other", vec![delta(100)]).await?;

    assert!(store.tasks().delete("task").await?);
    assert!(turns.list_by_task("task").await?.is_empty());
    assert!(store.events().after("task", 0, 10).await?.is_empty());
    assert_eq!(turns.list_by_task("other").await?, [other]);
    assert_eq!(store.events().after("other", 0, 10).await?, other_events);
    Ok(())
}

#[tokio::test]
async fn append_paginates_and_failed_batch_rolls_back() -> Result<()> {
    let (_directory, store) = open_temp().await?;
    store.workspaces().insert(&workspace("project")).await?;
    store.tasks().insert(&task("task", "project")).await?;
    assert!(store.events().append("task", vec![]).await?.is_empty());
    assert!(matches!(
        store.events().append("missing", vec![delta(1)]).await,
        Err(StoreError::NotFound { entity: "task", .. })
    ));
    store
        .db
        .run(|db| {
            db.execute_batch(
                "CREATE TEMP TRIGGER reject_second_event BEFORE INSERT ON events
            WHEN NEW.ts = 99 BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
            )?;
            Ok(())
        })
        .await?;
    assert!(matches!(
        store
            .events()
            .append("task", vec![delta(1), delta(99)])
            .await,
        Err(StoreError::Sqlite(_))
    ));
    assert!(store.events().after("task", 0, 10).await?.is_empty());
    assert_eq!(store.tasks().get("task").await?.unwrap().last_event_seq, 0);

    let mut third = delta(3);
    third.0 = Some("turn".into());
    let events = store
        .events()
        .append("task", vec![delta(1), delta(2), third])
        .await?;
    assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2, 3]);
    assert_eq!(events[2].turn_id.as_deref(), Some("turn"));
    assert_eq!(store.events().after("task", 0, 2).await?, events[..2]);
    assert_eq!(store.events().after("task", 2, 2).await?, events[2..]);
    assert!(store.events().after("task", 0, 0).await?.is_empty());
    assert!(store.events().after("task", u64::MAX, 10).await?.is_empty());
    assert_eq!(store.tasks().get("task").await?.unwrap().last_event_seq, 3);
    Ok(())
}

#[tokio::test]
async fn settings_merge_old_values_and_provider_json_is_free_form() -> Result<()> {
    let (_directory, store) = open_temp().await?;
    let defaults = store.settings().get().await?;
    assert_eq!(defaults.font_size, 13);
    assert_eq!(defaults.idle_reclaim_minutes, 30);
    assert!(!defaults.onboarded);

    store.db.run(|db| {
        db.execute_batch(r#"INSERT INTO settings VALUES ('fontSize', '20'), ('futureKey', '{"keep":true}');"#)?;
        Ok(())
    }).await?;
    let merged = store.settings().get().await?;
    assert_eq!(merged.font_size, 20);
    let saved = braid_protocol::Settings {
        theme: Theme::Light,
        onboarded: true,
        external_editor: Some("code".into()),
        ..merged
    };
    store.settings().set(&saved).await?;
    assert_eq!(store.settings().get().await?, saved);
    let future: String = store
        .db
        .run(|db| {
            Ok(db.query_row(
                "SELECT value FROM settings WHERE key = 'futureKey'",
                [],
                |r| r.get(0),
            )?)
        })
        .await?;
    assert_eq!(future, r#"{"keep":true}"#);

    let configs = store.provider_configs();
    assert_eq!(configs.get("agy").await?, None);
    let config = json!({"processMode": "perTask", "extra": {"values": [1, "中文", null]}});
    configs.set("agy", &config).await?;
    configs.set("codex", &json!(["free", false])).await?;
    assert_eq!(configs.get("agy").await?, Some(config));
    configs.set("agy", &Value::Null).await?;
    assert_eq!(configs.get("agy").await?, Some(Value::Null));
    assert_eq!(configs.get("codex").await?, Some(json!(["free", false])));
    Ok(())
}

#[tokio::test]
async fn migrates_version_one_and_reopens_with_pragmas() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let database = directory.path().join("braid.db");
    let old = db::open_version_one(&database)?;
    old.execute_batch(
        "INSERT INTO workspaces (id, name, path, is_git, created_at)
        VALUES ('old', '旧项目', 'D:/旧 项目', 0, 1);
        INSERT INTO settings VALUES ('idleReclaimMinutes', '45');",
    )?;
    drop(old);

    for _ in 0..2 {
        let store = Store::open_in(directory.path()).await?;
        let migrated = store.workspaces().get("old").await?.unwrap();
        assert_eq!(migrated.name, "旧项目");
        assert!(!migrated.pinned);
        assert!(!migrated.archived);
        assert_eq!(store.settings().get().await?.idle_reclaim_minutes, 45);
        store
            .db
            .run(|db| {
                assert_eq!(
                    db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))?,
                    9
                );
                assert_eq!(
                    db.pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))?,
                    "wal"
                );
                assert_eq!(
                    db.pragma_query_value(None, "foreign_keys", |r| r.get::<_, u32>(0))?,
                    1
                );
                assert_eq!(
                    db.pragma_query_value(None, "busy_timeout", |r| r.get::<_, u32>(0))?,
                    30_000
                );
                let indexes: u32 = db.query_row(
                    "SELECT count(*) FROM sqlite_schema
                WHERE name IN ('tasks_by_workspace', 'tasks_by_recency')",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(indexes, 2);
                Ok(())
            })
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn migration_0007_preserves_existing_tasks_and_round_trips_parent() -> Result<()> {
    use braid_protocol::{TaskParent, TaskParentKind};

    let directory = tempfile::tempdir()?;
    let old = db::open_version_six(&directory.path().join("braid.db"))?;
    old.execute_batch(
        "INSERT INTO workspaces (id, name, path, is_git, created_at)
         VALUES ('old', '旧项目', 'D:/旧 项目', 0, 1);
         INSERT INTO tasks (id, workspace_id, title, provider, approval_policy, status,
             unread, cwd, diff_json, pinned, archived, created_at, updated_at)
         VALUES ('source', 'old', '原任务', 'mock', 'ask', 'idle', 0, 'D:/旧 项目',
             '{\"files\":0,\"additions\":0,\"deletions\":0}', 0, 0, 1, 2);",
    )?;
    drop(old);

    let store = Store::open_in(directory.path()).await?;
    let source = store.tasks().get("source").await?.unwrap();
    assert_eq!(source.title, "原任务");
    assert_eq!(source.updated_at, 2);
    assert_eq!(source.parent, None);
    assert!(serde_json::to_value(&source)?.get("parent").is_none());
    for (id, kind) in [
        ("handoff", TaskParentKind::Handoff),
        ("fork", TaskParentKind::Fork),
    ] {
        let mut child = task(id, "old");
        child.parent = Some(TaskParent {
            task_id: source.id.clone(),
            kind,
            turn_id: Some("source-turn".into()),
        });
        store.tasks().insert(&child).await?;
        assert_eq!(store.tasks().get(id).await?, Some(child));
    }
    drop(store);

    let reopened = Store::open_in(directory.path()).await?;
    assert_eq!(reopened.tasks().get("source").await?, Some(source));
    assert_eq!(reopened.tasks().list(None).await?.len(), 3);
    reopened
        .db
        .run(|db| {
            assert_eq!(
                db.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))?,
                9
            );
            let count: u32 = db.query_row(
                "SELECT count(*) FROM pragma_table_info('tasks') WHERE name = 'parent_json'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(count, 1);
            Ok(())
        })
        .await
}

#[tokio::test]
async fn concurrent_opens_migrate_a_new_database_once() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let (first, second) = tokio::try_join!(
        Store::open_in(directory.path()),
        Store::open_in(directory.path()),
    )?;
    let project = workspace("project");
    first.workspaces().insert(&project).await?;
    assert_eq!(second.workspaces().get("project").await?, Some(project));
    Ok(())
}

#[tokio::test]
async fn failed_migration_rolls_back_schema_and_version() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let connection = db::open_version_one(&directory.path().join("braid.db"))?;
    connection.execute_batch("CREATE INDEX tasks_by_recency ON tasks (id)")?;
    assert!(matches!(
        Store::open_in(directory.path()).await,
        Err(StoreError::Sqlite(_))
    ));
    assert_eq!(
        connection.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))?,
        1
    );
    let workspace_index_exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'tasks_by_workspace')",
        [],
        |row| row.get(0),
    )?;
    assert!(!workspace_index_exists);
    Ok(())
}

#[tokio::test]
async fn rejects_newer_schema_without_migrating() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let database = directory.path().join("braid.db");
    let connection = Connection::open(&database)?;
    connection.pragma_update(None, "user_version", 99)?;
    assert!(matches!(
        Store::open_in(directory.path()).await,
        Err(StoreError::FutureSchema {
            current: 99,
            supported: 9
        })
    ));
    assert_eq!(
        connection.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))?,
        99
    );
    Ok(())
}

#[tokio::test]
async fn migrates_version_four_local_and_ssh_workspaces_idempotently() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let database = directory.path().join("braid.db");
    let v4 = db::open_version_four(&database)?;
    v4.execute_batch(
        "INSERT INTO workspaces (id, name, path, is_git, default_provider, created_at, ssh_host_id)
         VALUES ('local-1', '本地项目', 'D:/本地 项目', 1, 'agy', 100, NULL),
                ('remote-1', '远端项目', '/home/dev/repo', 1, NULL, 200, 'dev-gpu');",
    )?;
    drop(v4);

    for attempt in 0..2 {
        let store = Store::open_in(directory.path()).await?;
        let local = store.workspaces().get("local-1").await?.unwrap();
        let remote = store.workspaces().get("remote-1").await?.unwrap();
        assert_eq!(local.ssh_host_id, None);
        assert_eq!(remote.ssh_host_id.as_deref(), Some("dev-gpu"));
        if attempt == 0 {
            assert!(!local.pinned && !local.archived);
            assert!(!remote.pinned && !remote.archived);
            store
                .workspaces()
                .update(
                    "remote-1",
                    WorkspacePatch {
                        pinned: Some(true),
                        archived: Some(false),
                        ..Default::default()
                    },
                )
                .await?;
        } else {
            assert!(remote.pinned && !remote.archived);
            assert_eq!(store.workspaces().list().await?[0].id, "remote-1");
        }
        store
            .db
            .run(|db| {
                assert_eq!(
                    db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))?,
                    9
                );
                Ok(())
            })
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn opens_with_chinese_and_spaces_via_environment_override() -> Result<()> {
    // Run in a subprocess so changing the environment cannot affect other test threads.
    if let Some(expected) = std::env::var_os("BRAID_STORE_TEST_DATA_DIR") {
        let store = Store::open().await?;
        assert_eq!(store.paths().data_dir(), Path::new(&expected));
        store.workspaces().insert(&workspace("中文")).await?;
        return Ok(());
    }
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("应用 数据");
    let output = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "tests::opens_with_chinese_and_spaces_via_environment_override",
        ])
        .env("BRAID_DATA_DIR", &path)
        .env("BRAID_STORE_TEST_DATA_DIR", &path)
        .output()?;
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(path.join("braid.db").is_file());
    let reopened = Store::open_in(path).await?;
    assert_eq!(
        reopened.workspaces().get("中文").await?,
        Some(workspace("中文"))
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn appends_ten_thousand_events_concurrently() -> Result<()> {
    const TASKS: usize = 10;
    const BATCHES: i64 = 10;
    const BATCH_SIZE: i64 = 50;
    const PER_WRITER: i64 = BATCHES * BATCH_SIZE;
    const PER_TASK: u32 = (2 * PER_WRITER) as u32;

    let (_directory, first) = open_temp().await?;
    let second = Store::open_in(first.paths().data_dir()).await?;
    first.workspaces().insert(&workspace("project")).await?;
    let start = Arc::new(Barrier::new(TASKS * 2 + 1));
    let mut writers = JoinSet::new();
    for index in 0..TASKS {
        let id = format!("task-{index}");
        first.tasks().insert(&task(&id, "project")).await?;
        for (offset, store) in [(0, first.clone()), (PER_WRITER, second.clone())] {
            let id = id.clone();
            let start = start.clone();
            writers.spawn(async move {
                start.wait().await;
                for batch in 0..BATCHES {
                    let start = offset + batch * BATCH_SIZE;
                    let envelopes = store
                        .events()
                        .append(&id, (start..start + BATCH_SIZE).map(delta).collect())
                        .await?;
                    assert_eq!(envelopes.len(), BATCH_SIZE as usize);
                    assert!(
                        envelopes
                            .windows(2)
                            .all(|pair| pair[1].seq == pair[0].seq + 1)
                    );
                }
                Ok::<_, StoreError>(())
            });
        }
    }

    let began = Instant::now();
    start.wait().await;
    while let Some(writer) = writers.join_next().await {
        writer.expect("writer task panicked")?;
    }
    let elapsed = began.elapsed();
    eprintln!(
        "10 tasks x {PER_TASK} events (200 commits, two connections): {:.3} ms",
        elapsed.as_secs_f64() * 1000.0
    );
    let max_duration = if std::env::var_os("CI").is_some() {
        Duration::from_secs(30)
    } else {
        Duration::from_secs(3)
    };
    assert!(
        elapsed < max_duration,
        "append took {elapsed:?} (limit {max_duration:?})"
    );

    for index in 0..TASKS {
        let id = format!("task-{index}");
        let events = first.events().after(&id, 0, PER_TASK + 1).await?;
        assert_eq!(events.len(), PER_TASK as usize);
        assert!(
            events
                .iter()
                .enumerate()
                .all(|(i, event)| event.task_id == id && event.seq == i as u64 + 1)
        );
        let mut timestamps: Vec<_> = events.iter().map(|event| event.ts).collect();
        timestamps.sort_unstable();
        assert_eq!(timestamps, (0..i64::from(PER_TASK)).collect::<Vec<_>>());
        assert_eq!(
            first.tasks().get(&id).await?.unwrap().last_event_seq,
            u64::from(PER_TASK)
        );
    }
    Ok(())
}

#[tokio::test]
async fn migration_0009_upgrades_version_eight_cleanly() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let db_path = directory.path().join("braid.db");
    let v8 = db::open_version_eight(&db_path)?;
    v8.execute_batch(
        "INSERT INTO workspaces (id, name, path, is_git, created_at)
         VALUES ('ws-v8', '版本八项目', 'D:/v8 repo', 1, 500);",
    )?;
    drop(v8);

    let store = Store::open_in(directory.path()).await?;
    assert_eq!(
        store.workspaces().get("ws-v8").await?.unwrap().name,
        "版本八项目"
    );
    assert!(store.bots().list_bot_summaries(true).await?.is_empty());
    store
        .db
        .run(|conn| {
            let version: u32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
            assert_eq!(version, 9);
            Ok(())
        })
        .await
}
