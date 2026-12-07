use std::time::Instant;

use braid_protocol::{ContentBlock, TaskEvent, TaskPatch};
use rusqlite::{Connection, params};

use crate::{
    Result, Store, db,
    tests::{task, workspace},
};

fn delta(item: impl Into<String>, text: impl Into<String>) -> TaskEvent {
    TaskEvent::MessageDelta {
        item_id: item.into(),
        text: text.into(),
    }
}

async fn create_task(store: &Store, id: &str, workspace_id: &str) -> Result<()> {
    store.workspaces().insert(&workspace(workspace_id)).await?;
    store.tasks().insert(&task(id, workspace_id)).await?;
    Ok(())
}

#[tokio::test]
async fn indexes_titles_prompts_and_streamed_messages_and_cascades_deletion() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open_in(dir.path()).await?;
    create_task(&store, "SQLite 中文任务", "primary").await?;
    create_task(&store, "SQLite 外部任务", "other").await?;
    let task_id = "SQLite 中文任务";
    let turn = "sample-turn".to_string();
    store
        .events()
        .append(
            task_id,
            vec![
                (
                    Some(turn.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn.clone(),
                        content: vec![
                            ContentBlock::Text {
                                text: "请检查 SQLite 迁移".into(),
                            },
                            ContentBlock::FileRef {
                                path: "ignored-path.rs".into(),
                                range: None,
                            },
                        ],
                    },
                    1,
                ),
                (Some(turn.clone()), delta("first", "Trigram : \"cross"), 2),
            ],
        )
        .await?;
    store
        .events()
        .append(
            task_id,
            vec![(Some(turn), delta("first", "boundary\" 支持中文。"), 3)],
        )
        .await?;
    let hits = store.search("sqlite", Some("primary"), None).await?;
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].seq, None);
    assert_eq!(hits[1].seq, Some(1));
    assert_eq!(store.search("SQLite", None, Some(1)).await?.len(), 1);
    assert!(store.search("SQLite", None, Some(0)).await?.is_empty());
    let message = &store.search("\"crossboundary\"", None, None).await?[0];
    assert_eq!(message.seq, Some(2));
    assert!(message.snippet.contains("crossboundary"));
    assert_eq!(store.search("中文", Some("primary"), None).await?.len(), 2);
    assert_eq!(store.search("支持中文", None, None).await?.len(), 1);
    assert!(store.search("ignored-path", None, None).await?.is_empty());
    assert!(store.search("text: OR * \"", None, None).await?.is_empty());
    assert_eq!(
        store
            .tasks()
            .get_with_activity(task_id)
            .await?
            .unwrap()
            .last_activity
            .as_deref(),
        Some("Trigram : \"crossboundary\" 支持中文。"),
    );

    store
        .tasks()
        .update(
            task_id,
            TaskPatch {
                title: Some("重命名任务".into()),
                pinned: None,
                archived: None,
                unread: None,
                approval_policy: None,
            },
        )
        .await?;
    assert_eq!(
        store.search("SQLite", Some("primary"), None).await?.len(),
        1
    );
    assert_eq!(store.search("重命名任务", None, None).await?[0].seq, None);
    store.tasks().delete(task_id).await?;
    assert!(store.search("crossboundary", None, None).await?.is_empty());
    assert!(store.search("重命名任务", None, None).await?.is_empty());
    assert_eq!(store.search("SQLite", None, None).await?.len(), 1);
    Ok(())
}

#[tokio::test]
async fn backfills_version_two_history_and_reopens_without_duplicate_hits() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("braid.db");
    let db = db::open_version_one(&db_path)?;
    db.execute_batch(include_str!("../../migrations/0002_task_indexes.sql"))?;
    db.pragma_update(None, "user_version", 2)?;
    db.execute_batch(
        "INSERT INTO workspaces (id, name, path, is_git, created_at)
         VALUES ('old', 'old', 'C:/old', 0, 1);
         INSERT INTO tasks (id, workspace_id, title, provider, approval_policy, status, unread,
           cwd, diff_json, pinned, archived, created_at, updated_at, last_event_seq)
         VALUES ('history', 'old', '旧项目任务', 'mock', 'ask', 'idle', 0,
           'C:/old', '{\"files\":0,\"additions\":0,\"deletions\":0}', 0, 0, 1, 1, 2);",
    )?;
    for (seq, text) in [(1, "历史回"), (2, "填测试")] {
        db.execute(
            "INSERT INTO events (task_id, seq, ts, type, payload) VALUES ('history', ?1, 1, 'messageDelta', ?2)",
            params![seq, serde_json::to_string(&delta("old-message", text))?],
        )?;
    }
    drop(db);

    for _ in 0..2 {
        let store = Store::open_in(dir.path()).await?;
        let hits = store.search("历史回填", Some("old"), None).await?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].seq, Some(1));
        let snapshot = store.tasks().get_with_activity("history").await?.unwrap();
        assert_eq!(snapshot.last_activity.as_deref(), Some("历史回填测试"));
        assert_eq!(snapshot.task.last_event_seq, 2);
    }
    Ok(())
}

#[tokio::test]
async fn searches_ten_thousand_messages_under_100_ms() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open_in(dir.path()).await?;
    create_task(&store, "benchmark", "workspace").await?;
    let messages = (0..10_000)
        .map(|index| {
            let text = format!("索引性能测试 conversation message {index:04} with SQLite FTS5.");
            (None, delta(format!("msg-{index}"), text), index)
        })
        .collect();
    store.events().append("benchmark", messages).await?;

    for query in ["message 9999", "conversation message"] {
        let started = Instant::now();
        let hits = store.search(query, Some("workspace"), Some(20)).await?;
        let elapsed = started.elapsed();
        println!(
            "{query}: {:.3} ms, {} hits",
            elapsed.as_secs_f64() * 1000.0,
            hits.len()
        );
        assert!(elapsed.as_millis() < 100, "search took {elapsed:?}");
        if query == "message 9999" {
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].seq, Some(10_000));
        } else {
            assert_eq!(hits.len(), 20);
        }
    }
    let conn = Connection::open(dir.path().join("braid.db"))?;
    let indexed: u32 = conn.query_row(
        "SELECT count(*) FROM search_documents WHERE seq IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(indexed, 10_000);
    Ok(())
}
