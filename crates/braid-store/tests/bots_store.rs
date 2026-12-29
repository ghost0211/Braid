//! Comprehensive integration tests for migration 0009 and transactional `Store::bots()` (WP-155).

use std::collections::HashSet;
use std::sync::Arc;

use braid_protocol::{
    ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BOT_MAX_GOAL_BYTES, BOT_PLAN_SCHEMA_VERSION,
    BotAuditAction, BotAvatar, BotExecutionOutcome, BotLimits, BotPendingKind, BotPlan,
    BotPlanConfirmItem, BotPlanItem, BotReasonCode, BotResult, BotResultItem, BotRunAcceptInput,
    BotRunMode, BotRunStatus, BotSaveInput, BotStepKind, BotStepStatus, BotStopOutcome, BotTarget,
    BotUsageCompleteness, BotUsageSummary, BotVerificationStatus, Comparison, ComparisonEntry,
    ComparisonStatus, DiffStats, Effort, ScheduleNotifyMode, ScheduleRepeatKind, ScheduledTask,
    StopReason, Task, TaskEvent, TaskParent, TaskParentKind, TaskStatus, TokenUsage, Workspace,
    WorktreeInfo,
};
use braid_store::{
    AppendBotAuditInput, BotAuditQuery, ConfirmPlanInput, CreateBotRunInput, FinalizeRunInput,
    MS_PER_UTC_DAY, ManualBotClock, MarkRunInterruptedInput, MarkRunReconcilingInput,
    MarkStepRunningInput, PreallocatedStepIds, RecordPlanDraftInput, SetStepWaitingInput,
    SettleStepInput, StepLaunchClaim, StepWaitingState, Store, StoreError,
    UpdateMemoryRevisionInput, utc_day_from_ms,
};
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;
use tokio::{sync::Barrier, task::JoinSet};

// 2026-12-29 12:00:00.000 UTC
const DAY_1_NOON: i64 = 20_816 * MS_PER_UTC_DAY + 12 * 3_600_000;
// 2026-12-29 23:55:00.000 UTC
const DAY_1_LATE: i64 = 20_816 * MS_PER_UTC_DAY + 23 * 3_600_000 + 55 * 60_000;
// 2026-12-30 00:05:00.000 UTC
const DAY_2_EARLY: i64 = 20_817 * MS_PER_UTC_DAY + 5 * 60_000;

fn sample_workspace(id: &str, path: &str, is_git: bool, ssh_host_id: Option<&str>) -> Workspace {
    Workspace {
        id: id.into(),
        name: format!("项目 {id}"),
        path: path.into(),
        ssh_host_id: ssh_host_id.map(str::to_owned),
        is_git,
        default_provider: Some("agy".into()),
        pinned: false,
        archived: false,
        created_at: DAY_1_NOON - 10_000,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: Vec::new(),
    }
}

fn sample_task(id: &str, workspace_id: &str, status: TaskStatus) -> Task {
    Task {
        id: id.into(),
        workspace_id: workspace_id.into(),
        title: format!("任务 {id}"),
        provider: "agy".into(),
        model: Some("gemini-4-neon".into()),
        mode: Some("default".into()),
        effort: Some(Effort::High),
        approval_policy: ApprovalPolicy::Ask,
        status,
        unread: false,
        cwd: "D:/工作 区/Braid".into(),
        worktree: Some(WorktreeInfo {
            path: "D:/worktrees/Braid/wt-1".into(),
            branch: "braid/wt-1".into(),
            base_branch: "main".into(),
            base_commit: "6d4c219a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e".into(),
        }),
        provider_session_id: Some("sess-1".into()),
        diff_stats: DiffStats {
            files: 1,
            additions: 10,
            deletions: 2,
        },
        pinned: false,
        archived: false,
        created_at: DAY_1_NOON,
        updated_at: DAY_1_NOON,
        last_event_seq: 0,
        parent: None,
    }
}

fn coordinator_target() -> BotTarget {
    BotTarget {
        key: "coordinator".into(),
        label: Some("协调 Agent".into()),
        provider: "agy".into(),
        model: Some("gemini-4-neon".into()),
        effort: Some(Effort::High),
    }
}

fn reviewer_target() -> BotTarget {
    BotTarget {
        key: "reviewer".into(),
        label: Some("任务卡核对".into()),
        provider: "codex".into(),
        model: Some("gpt-5.3-codex".into()),
        effort: Some(Effort::High),
    }
}

fn tester_target() -> BotTarget {
    BotTarget {
        key: "tester".into(),
        label: Some("测试核对".into()),
        provider: "mock".into(),
        model: Some("mock-fast".into()),
        effort: Some(Effort::Medium),
    }
}

fn sample_bot_input(workspace_id: &str) -> BotSaveInput {
    BotSaveInput {
        id: None,
        expected_revision: None,
        name: "交接检查员".into(),
        avatar: BotAvatar::ClipboardCheck,
        purpose: "核对工作包交接证据与测试覆盖".into(),
        rules: "1. 不改 STATUS.md\n2. 未运行脚本标注未验证".into(),
        workspace_id: workspace_id.into(),
        coordinator: coordinator_target(),
        workers: vec![reviewer_target(), tester_target()],
        limits: BotLimits::default(),
        enabled: true,
        archived: false,
    }
}

fn sample_plan_draft() -> BotPlan {
    BotPlan {
        version: BOT_PLAN_SCHEMA_VERSION,
        items: vec![
            BotPlanItem {
                id: "01JPLN00000000000000000001".into(),
                title: "核对任务卡".into(),
                target_key: "reviewer".into(),
                prompt: "逐条列出缺失的验收证据。".into(),
                resolved_target: reviewer_target(),
            },
            BotPlanItem {
                id: "01JPLN00000000000000000002".into(),
                title: "核对测试".into(),
                target_key: "tester".into(),
                prompt: "检查测试覆盖与边界场景。".into(),
                resolved_target: tester_target(),
            },
        ],
        confirmed_digest: None,
        confirmed_at: None,
    }
}

fn sample_confirm_items() -> Vec<BotPlanConfirmItem> {
    vec![
        BotPlanConfirmItem {
            id: "01JPLN00000000000000000001".into(),
            title: "核对任务卡（修订）".into(),
            target_key: "reviewer".into(),
            prompt: "逐条列出缺失的验收证据并确认 STATUS.md 未改动。".into(),
        },
        BotPlanConfirmItem {
            id: "01JPLN00000000000000000002".into(),
            title: "核对测试".into(),
            target_key: "tester".into(),
            prompt: "检查测试覆盖与回归输出。".into(),
        },
    ]
}

fn build_v8_database(path: &std::path::Path) -> Connection {
    let conn = Connection::open(path).expect("open v8 sqlite");
    let migrations = [
        (1u32, include_str!("../migrations/0001_init.sql")),
        (2, include_str!("../migrations/0002_task_indexes.sql")),
        (3, include_str!("../migrations/0003_search_fts.sql")),
        (4, include_str!("../migrations/0004_ssh_workspaces.sql")),
        (
            5,
            include_str!("../migrations/0005_workspace_pinned_archived.sql"),
        ),
        (6, include_str!("../migrations/0006_scheduled_tasks.sql")),
        (7, include_str!("../migrations/0007_task_parent.sql")),
        (8, include_str!("../migrations/0008_comparisons.sql")),
    ];
    for (version, sql) in migrations {
        conn.execute_batch(sql).expect("apply v1..v8 migration");
        conn.pragma_update(None, "user_version", version)
            .expect("set user_version");
    }
    conn.pragma_update(None, "foreign_keys", true)
        .expect("enable foreign_keys");
    conn
}

async fn setup_store_with_workspace() -> (TempDir, Store, Workspace) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::open_in(dir.path()).await.expect("open store");
    let ws = sample_workspace("ws-braid", "D:/我的 项目/Braid", true, None);
    store.workspaces().insert(&ws).await.expect("insert ws");
    (dir, store, ws)
}

#[tokio::test]
async fn migration_0008_to_0009_preserves_all_existing_tables_and_fts5() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("braid.db");
    let v8 = build_v8_database(&db_path);

    // Seed every v0008 table with realistic CJK / spaces / JSON / FTS5 data.
    v8.execute_batch(
        r#"
        INSERT INTO ssh_hosts (id, config_json)
        VALUES ('gpu-1', '{"id":"gpu-1","label":"GPU 主机","host":"10.0.0.8"}');

        INSERT INTO workspaces (id, name, path, is_git, default_provider, settings_json, created_at, ssh_host_id, pinned, archived)
        VALUES
            ('ws-local', 'Braid 本地项目', 'D:/工作 空间/Braid', 1, 'agy', '{"defaultModel":"gemini-4-neon"}', 1000, NULL, 1, 0),
            ('ws-remote', '远端项目', '/home/dev/braid', 1, 'codex', NULL, 2000, 'gpu-1', 0, 0);

        INSERT INTO tasks (
            id, workspace_id, title, provider, model, mode, effort, approval_policy,
            status, unread, cwd, worktree_json, provider_session_id, diff_json,
            pinned, archived, created_at, updated_at, last_event_seq, last_activity, parent_json
        ) VALUES
            ('task-1', 'ws-local', '既有主任务 alpha', 'agy', 'gemini-4-neon', 'default', 'high', 'ask',
             'idle', 0, 'D:/工作 空间/Braid', NULL, 'sess-1', '{"files":1,"additions":4,"deletions":1}',
             1, 0, 1100, 1500, 1, '已完成分析', NULL),
            ('task-2', 'ws-local', '派生对比任务 beta', 'codex', 'gpt-5.3-codex', NULL, 'medium', 'autoEdit',
             'idle', 1, 'D:/工作 空间/Braid', NULL, 'sess-2', '{"files":0,"additions":0,"deletions":0}',
             0, 0, 1200, 1600, 0, NULL, '{"taskId":"task-1","kind":"fork","turnId":"turn-1"}');

        INSERT INTO turns (id, task_id, idx, started_at, ended_at, stop_reason, baseline_tree, end_tree, usage_json)
        VALUES ('turn-1', 'task-1', 0, 1100, 1400, 'endTurn', 'tree-base', 'tree-end', '{"input":500,"output":120,"cached":100,"reasoning":20}');

        INSERT INTO events (task_id, seq, ts, turn_id, type, payload)
        VALUES ('task-1', 1, 1300, 'turn-1', 'messageDelta', '{"type":"messageDelta","itemId":"m-1","text":"关键检索词 migration_token_v8"}');

        INSERT INTO search_documents (task_id, entry, seq, text)
        VALUES ('task-1', 'msg:1', 1, '关键检索词 migration_token_v8');

        INSERT INTO settings (key, value)
        VALUES ('fontSize', '15'), ('locale', '"zh-CN"');

        INSERT INTO provider_configs (provider_id, config_json)
        VALUES ('agy', '{"processMode":"shared"}');

        INSERT INTO scheduled_tasks (
            id, title, prompt, workspace_id, provider, model, effort, approval_policy,
            repeat_kind, time_of_day, days_of_week_json, interval_minutes, run_at,
            timezone_offset_minutes, enabled, notify_mode, new_chat_each_run,
            last_task_id, last_run_at, last_run_status, next_run_at, created_at, updated_at
        ) VALUES (
            'sched-1', '每日巡检', '检查构建状态', 'ws-local', 'agy', 'gemini-4-neon', 'high', 'ask',
            'daily', '09:00', '[]', NULL, NULL,
            480, 1, 'important', 1,
            'task-1', 1400, 'succeeded', 99000, 1000, 1400
        );

        INSERT INTO scheduled_task_runs (id, schedule_id, task_id, triggered_by, status, error, started_at, finished_at)
        VALUES ('srun-1', 'sched-1', 'task-1', 'schedule', 'succeeded', NULL, 1100, 1400);

        INSERT INTO comparisons (id, workspace_id, title, prompt_preview, base_branch, use_worktree, status, winner_task_id, created_at, updated_at)
        VALUES ('cmp-1', 'ws-local', '方案对比', '比较两个实现', 'main', 1, 'adopted', 'task-1', 1200, 1600);

        INSERT INTO comparison_tasks (comparison_id, task_id, position, label)
        VALUES ('cmp-1', 'task-1', 0, 'agy'), ('cmp-1', 'task-2', 1, 'codex');
        "#,
    )
    .expect("seed v8 rows");
    drop(v8);

    // Upgrade twice to verify migration idempotency and zero corruption on reopen.
    for _ in 0..2 {
        let store = Store::open_in(dir.path()).await.expect("upgrade to v9");

        // Verify workspaces, tasks, parent, turns, events, FTS5 search, settings, schedules, comparisons.
        let ws_local = store.workspaces().get("ws-local").await.unwrap().unwrap();
        assert_eq!(ws_local.name, "Braid 本地项目");
        assert!(ws_local.pinned);
        assert_eq!(ws_local.default_model.as_deref(), Some("gemini-4-neon"));
        let ws_remote = store.workspaces().get("ws-remote").await.unwrap().unwrap();
        assert_eq!(ws_remote.ssh_host_id.as_deref(), Some("gpu-1"));

        let t1 = store.tasks().get("task-1").await.unwrap().unwrap();
        assert_eq!(t1.title, "既有主任务 alpha");
        assert_eq!(t1.last_event_seq, 1);
        let t2 = store.tasks().get("task-2").await.unwrap().unwrap();
        assert_eq!(
            t2.parent,
            Some(TaskParent {
                task_id: "task-1".into(),
                kind: TaskParentKind::Fork,
                turn_id: Some("turn-1".into()),
            })
        );

        let turns = store.turns().list_by_task("task-1").await.unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].usage.as_ref().unwrap().input, 500);

        let events = store.events().after("task-1", 0, 10).await.unwrap();
        assert_eq!(events.len(), 1);

        let hits = store
            .search("migration_token_v8", Some("ws-local"), Some(10))
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].task_id, "task-1");

        assert_eq!(store.settings().get().await.unwrap().font_size, 15);
        assert_eq!(
            store.provider_configs().get("agy").await.unwrap(),
            Some(json!({"processMode": "shared"}))
        );

        let sched = store.schedules().get("sched-1").await.unwrap().unwrap();
        assert_eq!(sched.title, "每日巡检");
        assert_eq!(
            store
                .schedules()
                .list_runs("sched-1", None)
                .await
                .unwrap()
                .len(),
            1
        );

        let cmp = store.comparisons().get("cmp-1").await.unwrap().unwrap();
        assert_eq!(cmp.status, ComparisonStatus::Adopted);
        assert_eq!(cmp.entries.len(), 2);

        // Verify schema version, pragmas, bot tables, indexes, and triggers directly via SQLite.
        let conn = Connection::open(&db_path).unwrap();
        let version: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(version, 9);
        let fk_violations: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(fk_violations, 0);

        for required_object in [
            "bots",
            "bot_runs",
            "bot_steps",
            "bot_audit",
            "idx_bots_workspace",
            "idx_bots_archived_updated",
            "idx_bot_runs_active_slot",
            "idx_bot_runs_bot_created",
            "idx_bot_runs_status_updated",
            "idx_bot_steps_task_id",
            "idx_bot_steps_run_plan_item",
            "idx_bot_steps_run_ordinal",
            "idx_bot_steps_bot_billing_day",
            "idx_bot_audit_bot_created",
            "idx_bot_audit_run_created",
            "bots_mark_workspace_missing",
            "bot_steps_mark_task_missing",
        ] {
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = ?1)",
                    [required_object],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(exists, "missing sqlite schema object {required_object}");
        }
    }

    // Confirm upgraded DB supports new schedule, comparison, and bot writes cleanly.
    let store = Store::open_in(dir.path()).await.unwrap();
    let bot = store
        .bots()
        .at(DAY_1_NOON)
        .save_bot(sample_bot_input("ws-local"))
        .await
        .unwrap();
    assert_eq!(bot.revision, 1);
    assert_eq!(bot.workspace_id, "ws-local");

    store
        .schedules()
        .insert(&ScheduledTask {
            id: "sched-2".into(),
            title: "升级后定时".into(),
            prompt: "ping".into(),
            workspace_id: Some("ws-local".into()),
            provider: Some("agy".into()),
            model: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            repeat_kind: ScheduleRepeatKind::Daily,
            time_of_day: "10:00".into(),
            days_of_week: vec![],
            interval_minutes: None,
            run_at: None,
            timezone_offset_minutes: 0,
            enabled: true,
            notify_mode: ScheduleNotifyMode::Important,
            new_chat_each_run: true,
            last_task_id: None,
            last_run_at: None,
            last_run_status: None,
            next_run_at: Some(200_000),
            created_at: DAY_1_NOON,
            updated_at: DAY_1_NOON,
        })
        .await
        .unwrap();
    store
        .comparisons()
        .insert(&Comparison {
            id: "cmp-2".into(),
            workspace_id: "ws-local".into(),
            title: "升级后对比".into(),
            prompt_preview: "ok".into(),
            base_branch: Some("main".into()),
            use_worktree: true,
            status: ComparisonStatus::Active,
            winner_task_id: None,
            entries: vec![ComparisonEntry {
                task_id: "task-1".into(),
                position: 0,
                label: "agy".into(),
            }],
            created_at: DAY_1_NOON,
            updated_at: DAY_1_NOON,
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn empty_db_reopen_failed_migration_and_mid_transaction_rollback_preserve_integrity() {
    // 1. Empty DB open -> write -> close -> reopen.
    let dir = tempfile::tempdir().unwrap();
    let bot_id = {
        let store = Store::open_in(dir.path()).await.unwrap();
        store
            .workspaces()
            .insert(&sample_workspace("ws-1", "D:/repo", true, None))
            .await
            .unwrap();
        let bot = store
            .bots()
            .at(DAY_1_NOON)
            .save_bot(sample_bot_input("ws-1"))
            .await
            .unwrap();
        bot.id
    };
    {
        let reopened = Store::open_in(dir.path()).await.unwrap();
        let loaded = reopened.bots().get_bot(&bot_id).await.unwrap().unwrap();
        assert_eq!(loaded.name, "交接检查员");
    }

    // 2. Mid-migration failure rolls back 0009 completely and leaves v8 intact.
    let mig_dir = tempfile::tempdir().unwrap();
    let mig_db = mig_dir.path().join("braid.db");
    {
        let v8 = build_v8_database(&mig_db);
        v8.execute_batch(
            "INSERT INTO workspaces (id, name, path, is_git, created_at)
             VALUES ('ws-v8', '原项目', 'D:/orig', 1, 100);
             CREATE TABLE bot_audit (bad_col INTEGER PRIMARY KEY);",
        )
        .unwrap();
        // Force a SQL failure mid-0009 (idx_bot_audit_bot_created references bot_id which does not exist on bad bot_audit).
    }
    let err = Store::open_in(mig_dir.path()).await.err().unwrap();
    assert!(matches!(err, StoreError::Sqlite(_)));
    let check = Connection::open(&mig_db).unwrap();
    let version: u32 = check
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap();
    assert_eq!(version, 8);
    let bots_table_exists: bool = check
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'bots')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        !bots_table_exists,
        "rolled-back migration must not leave bots table"
    );
    let ws_name: String = check
        .query_row("SELECT name FROM workspaces WHERE id = 'ws-v8'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(ws_name, "原项目");

    // 3. Mid-transaction rollback during confirm_plan_and_reserve_workers (worker #2 collides on task_id).
    let (_rb_dir, store, _ws) = setup_store_with_workspace().await;
    let bots = store.bots().at(DAY_1_NOON);
    let bot = bots.save_bot(sample_bot_input("ws-braid")).await.unwrap();
    let created = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-rollback".into(),
            mode: BotRunMode::Plan,
            goal: "测试中途事务回滚".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: Some("main".into()),
            coordinator_step_title: "交接检查员 · 规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: Some("task-coord-fixed".into()),
            coordinator_turn_id: None,
        })
        .await
        .unwrap();
    let draft_run = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: created.run.id.clone(),
            expected_revision: created.run.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();
    assert_eq!(draft_run.status, BotRunStatus::AwaitingPlan);
    let audit_before = bots
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .len();

    // Worker 1 has a fresh task_id, Worker 2 collides with coordinator's task_id -> must roll back BOTH.
    let confirm_err = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: draft_run.id.clone(),
            expected_revision: draft_run.revision,
            items: sample_confirm_items(),
            preallocated_ids: Some(vec![
                PreallocatedStepIds {
                    step_id: "step-w1-rb".into(),
                    task_id: "task-w1-rb".into(),
                    turn_id: "turn-w1-rb".into(),
                },
                PreallocatedStepIds {
                    step_id: "step-w2-rb".into(),
                    task_id: "task-coord-fixed".into(),
                    turn_id: "turn-w2-rb".into(),
                },
            ]),
        })
        .await
        .unwrap_err();
    assert_eq!(
        confirm_err.bot_reason(),
        Some(BotReasonCode::IdempotencyConflict)
    );

    // Verify full rollback: run stays awaitingPlan at same revision, zero workers, zero extra audits.
    let after = bots.get_run(&draft_run.id).await.unwrap().unwrap();
    assert_eq!(after.status, BotRunStatus::AwaitingPlan);
    assert_eq!(after.revision, draft_run.revision);
    assert!(after.plan.as_ref().unwrap().confirmed_digest.is_none());
    assert_eq!(after.steps.len(), 1);
    assert_eq!(bots.get_step("step-w1-rb").await.unwrap(), None);
    let audit_after = bots
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap()
        .len();
    assert_eq!(audit_after, audit_before);

    // 4. Mid-transaction rollback during create_or_reuse_run (colliding coordinator_task_id rolls back bot_runs).
    bots.request_run_cancel(&draft_run.id, BotReasonCode::UserCancelled)
        .await
        .unwrap();
    let create_rb_err = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-create-rb".into(),
            mode: BotRunMode::Answer,
            goal: "创建事务回滚测试".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: Some("run-create-rb".into()),
            coordinator_step_id: None,
            coordinator_task_id: Some("task-coord-fixed".into()),
            coordinator_turn_id: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        create_rb_err.bot_reason(),
        Some(BotReasonCode::IdempotencyConflict)
    );
    assert_eq!(bots.get_run("run-create-rb").await.unwrap(), None);
}

#[tokio::test]
async fn bot_crud_revision_guards_immutable_workspace_and_active_run_disable() {
    let (_dir, store, _ws) = setup_store_with_workspace().await;
    store
        .workspaces()
        .insert(&sample_workspace("ws-other", "D:/other", true, None))
        .await
        .unwrap();
    store
        .workspaces()
        .insert(&sample_workspace("ws-nogit", "D:/nogit", false, None))
        .await
        .unwrap();

    let bots = store.bots().at(DAY_1_NOON);

    // Reject non-git workspace, missing workspace, unexpected expected_revision, duplicate target key.
    assert_eq!(
        bots.save_bot(sample_bot_input("ws-nogit"))
            .await
            .unwrap_err()
            .bot_reason(),
        Some(BotReasonCode::WorkspaceNotGit)
    );
    assert!(matches!(
        bots.save_bot(sample_bot_input("ws-missing")).await,
        Err(StoreError::NotFound {
            entity: "workspace",
            ..
        })
    ));
    let mut bad_create = sample_bot_input("ws-braid");
    bad_create.expected_revision = Some(1);
    assert_eq!(
        bots.save_bot(bad_create).await.unwrap_err().bot_reason(),
        Some(BotReasonCode::RevisionMismatch)
    );
    let mut dup_key = sample_bot_input("ws-braid");
    dup_key.workers.push(reviewer_target());
    assert_eq!(
        bots.save_bot(dup_key).await.unwrap_err().bot_reason(),
        Some(BotReasonCode::DuplicateTargetKey)
    );

    // Create Bot.
    let bot = bots.save_bot(sample_bot_input("ws-braid")).await.unwrap();
    assert_eq!(bot.revision, 1);
    assert_eq!(bot.memory_revision, BOT_EMPTY_MEMORY_REVISION);

    // Stale expected_revision & workspace_id mutation rejected.
    let mut edit = sample_bot_input("ws-braid");
    edit.id = Some(bot.id.clone());
    edit.expected_revision = Some(99);
    assert_eq!(
        bots.save_bot(edit.clone()).await.unwrap_err().bot_reason(),
        Some(BotReasonCode::RevisionMismatch)
    );
    edit.expected_revision = Some(1);
    edit.workspace_id = "ws-other".into();
    assert_eq!(
        bots.save_bot(edit.clone()).await.unwrap_err().bot_reason(),
        Some(BotReasonCode::WorkspaceImmutable)
    );

    // Valid edit bumps revision to 2.
    edit.workspace_id = "ws-braid".into();
    edit.name = "交接检查员 Pro".into();
    let bot = bots.save_bot(edit.clone()).await.unwrap();
    assert_eq!(bot.revision, 2);
    assert_eq!(bot.name, "交接检查员 Pro");

    // Memory revision update preserves BotProfile.revision and audits conflict/save/clear.
    let conflict_err = bots
        .update_memory_revision(UpdateMemoryRevisionInput {
            bot_id: bot.id.clone(),
            expected_memory_revision: Some("stale-digest".into()),
            new_memory_revision: "aaa111".into(),
            is_cleared: false,
        })
        .await
        .unwrap_err();
    assert_eq!(
        conflict_err.bot_reason(),
        Some(BotReasonCode::MemoryConflict)
    );

    let bot = bots
        .update_memory_revision(UpdateMemoryRevisionInput {
            bot_id: bot.id.clone(),
            expected_memory_revision: Some(BOT_EMPTY_MEMORY_REVISION.into()),
            new_memory_revision: "mem-rev-1".into(),
            is_cleared: false,
        })
        .await
        .unwrap();
    assert_eq!(bot.revision, 2);
    assert_eq!(bot.memory_revision, "mem-rev-1");

    // Start plan run -> awaitingPlan -> verify active run rules (only disable allowed).
    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-disable-awaiting".into(),
            mode: BotRunMode::Plan,
            goal: "核对交接".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: Some("main".into()),
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let run = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();

    // Editing config, archiving, or editing memory while active is rejected.
    let mut mutate_while_active = edit.clone();
    mutate_while_active.expected_revision = Some(bot.revision);
    mutate_while_active.name = "改名".into();
    assert_eq!(
        bots.save_bot(mutate_while_active)
            .await
            .unwrap_err()
            .bot_reason(),
        Some(BotReasonCode::ActiveRunExists)
    );
    let mut archive_while_active = edit.clone();
    archive_while_active.expected_revision = Some(bot.revision);
    archive_while_active.archived = true;
    archive_while_active.enabled = false;
    assert_eq!(
        bots.save_bot(archive_while_active)
            .await
            .unwrap_err()
            .bot_reason(),
        Some(BotReasonCode::ActiveRunExists)
    );
    assert_eq!(
        bots.update_memory_revision(UpdateMemoryRevisionInput {
            bot_id: bot.id.clone(),
            expected_memory_revision: Some("mem-rev-1".into()),
            new_memory_revision: "mem-rev-2".into(),
            is_cleared: false,
        })
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::ActiveRunExists)
    );

    // Pure disable succeeds and cancels awaitingPlan run with BotDisabledCancelled.
    let mut disable_input = edit.clone();
    disable_input.expected_revision = Some(bot.revision);
    disable_input.enabled = false;
    let bot = bots.save_bot(disable_input).await.unwrap();
    assert!(!bot.enabled);
    assert_eq!(bot.revision, 3);
    let cancelled_run = bots.get_run(&run.id).await.unwrap().unwrap();
    assert_eq!(cancelled_run.status, BotRunStatus::Cancelled);
    assert_eq!(
        cancelled_run.reason_code,
        Some(BotReasonCode::BotDisabledCancelled)
    );

    // Re-enable -> confirm 2 workers -> launch W1, leave W2 reserved -> disable cancels only W2.
    let mut enable_input = edit.clone();
    enable_input.expected_revision = Some(bot.revision);
    enable_input.enabled = true;
    let bot = bots.save_bot(enable_input).await.unwrap();

    let run2 = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-disable-exec".into(),
            mode: BotRunMode::Plan,
            goal: "核对执行中停用".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let coord_id = run2.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&coord_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: coord_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: coord_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(3),
        usage: Some(TokenUsage {
            input: 400,
            output: 100,
            cached: Some(50),
            reasoning: None,
        }),
        summary: Some("计划就绪".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    let run2 = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run2.id.clone(),
            expected_revision: run2.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();
    let run2 = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: run2.id.clone(),
            expected_revision: run2.revision,
            items: sample_confirm_items(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    let w1_id = run2.steps[1].id.clone();
    let w2_id = run2.steps[2].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&w1_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: w1_id.clone(),
        worktree_path: Some("D:/wt/w1".into()),
        worktree_branch: Some("braid/bot-w1".into()),
    })
    .await
    .unwrap();

    // Before disabling: coordinator + W1 + W2 = 3 steps reserved/used today.
    assert_eq!(bots.daily_quota_usage(&bot.id).await.unwrap().steps_used, 3);

    let mut disable2 = edit.clone();
    disable2.expected_revision = Some(bot.revision);
    disable2.enabled = false;
    let bot = bots.save_bot(disable2).await.unwrap();
    assert!(!bot.enabled);

    // W2 (unstarted) was cancelled & released its quota reservation; W1 (running) continues cleanly!
    let w1_after = bots.get_step(&w1_id).await.unwrap().unwrap();
    let w2_after = bots.get_step(&w2_id).await.unwrap().unwrap();
    assert_eq!(w1_after.status, BotStepStatus::Running);
    assert_eq!(w2_after.status, BotStepStatus::Cancelled);
    assert_eq!(
        w2_after.reason_code,
        Some(BotReasonCode::BotDisabledCancelled)
    );
    assert_eq!(bots.daily_quota_usage(&bot.id).await.unwrap().steps_used, 2);

    // Finish W1 & finalize run -> now archive and restore Bot; verify lightweight BotSummary excludes memory/rules.
    bots.settle_and_finish_step(SettleStepInput {
        step_id: w1_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(5),
        usage: Some(TokenUsage {
            input: 600,
            output: 200,
            cached: None,
            reasoning: None,
        }),
        summary: Some("完成".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.finalize_run(FinalizeRunInput {
        run_id: run2.id.clone(),
        expected_revision: None,
        status: BotRunStatus::Partial,
        reason_code: Some(BotReasonCode::BotDisabledCancelled),
        error: None,
        raw_plan_output: None,
        result: None,
    })
    .await
    .unwrap();

    let mut archive_input = edit.clone();
    archive_input.expected_revision = Some(bot.revision);
    archive_input.archived = true;
    archive_input.enabled = false;
    let archived_bot = bots.save_bot(archive_input).await.unwrap();
    assert!(archived_bot.archived && !archived_bot.enabled);
    assert!(bots.list_bot_summaries(false).await.unwrap().is_empty());
    let all_summaries = bots.list_bot_summaries(true).await.unwrap();
    assert_eq!(all_summaries.len(), 1);
    let summary_json = serde_json::to_string(&all_summaries[0]).unwrap();
    assert!(!summary_json.contains("\"markdown\""));
    assert!(!summary_json.contains("\"rules\""));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_identical_and_conflicting_run_requests() {
    let (dir, store1, _ws) = setup_store_with_workspace().await;
    let store2 = Store::open_in(dir.path()).await.unwrap();
    let bot = store1
        .bots()
        .at(DAY_1_NOON)
        .save_bot(sample_bot_input("ws-braid"))
        .await
        .unwrap();

    // Race 8 identical requests + 4 conflicting-payload requests on the same (bot_id, request_id)
    // across two independent SQLite Store connections.
    let total = 12usize;
    let barrier = Arc::new(Barrier::new(total));
    let mut set = JoinSet::new();
    for idx in 0..total {
        let store = if idx % 2 == 0 {
            store1.clone()
        } else {
            store2.clone()
        };
        let barrier = barrier.clone();
        let bot = bot.clone();
        set.spawn(async move {
            let conflicting = idx >= 8;
            barrier.wait().await;
            let res = store
                .bots()
                .at(DAY_1_NOON)
                .create_or_reuse_run(CreateBotRunInput {
                    bot_id: bot.id,
                    request_id: "req-same-key".into(),
                    mode: BotRunMode::Answer,
                    goal: if conflicting {
                        format!("不同内容目标-{idx}")
                    } else {
                        "统一目标内容".into()
                    },
                    expected_profile_revision: bot.revision,
                    expected_memory_revision: bot.memory_revision,
                    base_commit: "6d4c219a".into(),
                    base_branch: Some("main".into()),
                    coordinator_step_title: "协调答复".into(),
                    run_id: None,
                    coordinator_step_id: None,
                    coordinator_task_id: None,
                    coordinator_turn_id: None,
                })
                .await;
            (conflicting, res)
        });
    }

    let mut fresh_ids = Vec::new();
    let mut replay_ids = Vec::new();
    let mut conflicts = 0usize;
    while let Some(joined) = set.join_next().await {
        let (_conflicting, res) = joined.unwrap();
        match res {
            Ok(outcome) if !outcome.replayed => fresh_ids.push(outcome.run.id),
            Ok(outcome) => replay_ids.push(outcome.run.id),
            Err(err) => {
                assert_eq!(err.bot_reason(), Some(BotReasonCode::IdempotencyConflict));
                conflicts += 1;
            }
        }
    }

    assert_eq!(fresh_ids.len(), 1, "strictly one fresh creation must win");
    let winner_id = &fresh_ids[0];
    assert!(
        replay_ids.iter().all(|id| id == winner_id),
        "all replays must return the exact winning run ID"
    );
    assert!(conflicts >= 4 || !replay_ids.is_empty());
    assert_eq!(fresh_ids.len() + replay_ids.len() + conflicts, total);

    // Strictly one Run and one Step exist in the database.
    let page = store1.bots().list_runs(&bot.id, None, None).await.unwrap();
    assert_eq!(page.items.len(), 1);
    let audits = store1
        .bots()
        .list_audit(BotAuditQuery {
            run_id: Some(winner_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    let started_count = audits
        .iter()
        .filter(|a| a.action == BotAuditAction::RunStarted)
        .count();
    let replay_count = audits
        .iter()
        .filter(|a| a.action == BotAuditAction::RunIdempotentReplay)
        .count();
    assert_eq!(started_count, 1);
    assert_eq!(replay_count, replay_ids.len());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_different_requests_compete_for_single_active_slot() {
    let (dir, store1, _ws) = setup_store_with_workspace().await;
    let store2 = Store::open_in(dir.path()).await.unwrap();
    let bot = store1
        .bots()
        .at(DAY_1_NOON)
        .save_bot(sample_bot_input("ws-braid"))
        .await
        .unwrap();

    let total = 8usize;
    let barrier = Arc::new(Barrier::new(total));
    let mut set = JoinSet::new();
    for idx in 0..total {
        let store = if idx % 2 == 0 {
            store1.clone()
        } else {
            store2.clone()
        };
        let barrier = barrier.clone();
        let bot = bot.clone();
        set.spawn(async move {
            barrier.wait().await;
            store
                .bots()
                .at(DAY_1_NOON)
                .create_or_reuse_run(CreateBotRunInput {
                    bot_id: bot.id,
                    request_id: format!("req-slot-{idx}"),
                    mode: BotRunMode::Answer,
                    goal: format!("争抢活动槽 #{idx}"),
                    expected_profile_revision: bot.revision,
                    expected_memory_revision: bot.memory_revision,
                    base_commit: "6d4c219a".into(),
                    base_branch: None,
                    coordinator_step_title: "协调答复".into(),
                    run_id: None,
                    coordinator_step_id: None,
                    coordinator_task_id: None,
                    coordinator_turn_id: None,
                })
                .await
        });
    }

    let mut winners = 0usize;
    let mut slot_conflicts = 0usize;
    while let Some(joined) = set.join_next().await {
        match joined.unwrap() {
            Ok(outcome) => {
                assert!(!outcome.replayed);
                winners += 1;
            }
            Err(err) => {
                assert_eq!(err.bot_reason(), Some(BotReasonCode::ActiveRunExists));
                slot_conflicts += 1;
            }
        }
    }
    assert_eq!(winners, 1);
    assert_eq!(slot_conflicts, total - 1);

    // Directly verify the SQLite partial unique index rejects a second raw slot-occupying row.
    let conn = Connection::open(dir.path().join("braid.db")).unwrap();
    for slot_status in [
        "planning",
        "awaitingPlan",
        "executing",
        "cancelling",
        "reconciling",
    ] {
        let raw_err = conn
            .execute(
                "INSERT INTO bot_runs (
                    id, bot_id, request_id, request_fingerprint, revision, mode, goal,
                    profile_revision, memory_revision, workspace_id, base_commit, status,
                    created_at, updated_at
                ) VALUES (
                    ?1, ?2, ?3, 'fp', 1, 'answer', 'raw', 1, ?4, 'ws-braid', 'abc', ?5, 1, 1
                )",
                rusqlite::params![
                    format!("raw-{slot_status}"),
                    bot.id,
                    format!("raw-req-{slot_status}"),
                    BOT_EMPTY_MEMORY_REVISION,
                    slot_status
                ],
            )
            .unwrap_err();
        assert!(
            raw_err.to_string().contains("UNIQUE") || raw_err.to_string().contains("constraint"),
            "partial unique index must reject status={slot_status}: {raw_err}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_double_confirm_same_and_different_items() {
    let (dir, store1, _ws) = setup_store_with_workspace().await;
    let store2 = Store::open_in(dir.path()).await.unwrap();
    let bots = store1.bots().at(DAY_1_NOON);
    let bot = bots.save_bot(sample_bot_input("ws-braid")).await.unwrap();
    let created = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-double-confirm".into(),
            mode: BotRunMode::Plan,
            goal: "并发双确认".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let awaiting = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: created.id.clone(),
            expected_revision: created.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();

    // 6 callers submit identical items; 2 callers submit a different subset (item 1 only).
    let total = 8usize;
    let barrier = Arc::new(Barrier::new(total));
    let mut set = JoinSet::new();
    for idx in 0..total {
        let store = if idx % 2 == 0 {
            store1.clone()
        } else {
            store2.clone()
        };
        let barrier = barrier.clone();
        let run_id = awaiting.id.clone();
        let rev = awaiting.revision;
        set.spawn(async move {
            let items = if idx < 6 {
                sample_confirm_items()
            } else {
                vec![sample_confirm_items().remove(0)]
            };
            barrier.wait().await;
            store
                .bots()
                .at(DAY_1_NOON + 1_000)
                .confirm_plan_and_reserve_workers(ConfirmPlanInput {
                    run_id,
                    expected_revision: rev,
                    items,
                    preallocated_ids: None,
                })
                .await
        });
    }

    let mut fresh = 0usize;
    let mut replayed = 0usize;
    let mut conflicts = 0usize;
    let mut reserved_step_ids: Option<Vec<String>> = None;
    while let Some(joined) = set.join_next().await {
        match joined.unwrap() {
            Ok(outcome) => {
                let ids: Vec<String> = outcome.run.steps.iter().map(|s| s.id.clone()).collect();
                if let Some(prev) = &reserved_step_ids {
                    assert_eq!(prev, &ids, "all replays must expose identical step IDs");
                } else {
                    reserved_step_ids = Some(ids);
                }
                if outcome.replayed {
                    replayed += 1;
                } else {
                    fresh += 1;
                }
            }
            Err(err) => {
                assert_eq!(err.bot_reason(), Some(BotReasonCode::IdempotencyConflict));
                conflicts += 1;
            }
        }
    }

    assert_eq!(fresh, 1, "strictly one confirmation may reserve workers");
    assert_eq!(fresh + replayed + conflicts, total);
    assert!(conflicts >= 2 || conflicts >= 6);

    let final_run = bots.get_run(&awaiting.id).await.unwrap().unwrap();
    let expected_workers = final_run.plan.as_ref().unwrap().items.len();
    assert_eq!(final_run.steps.len(), 1 + expected_workers);
    assert_eq!(
        final_run
            .steps
            .iter()
            .filter(|s| s.kind == BotStepKind::Worker)
            .count(),
        expected_workers
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_step_launch_claim_and_cancel_race() {
    let (dir, store1, _ws) = setup_store_with_workspace().await;
    let store2 = Store::open_in(dir.path()).await.unwrap();
    let bot = store1
        .bots()
        .at(DAY_1_NOON)
        .save_bot(sample_bot_input("ws-braid"))
        .await
        .unwrap();

    // Part A: 8 callers race claim_step_launch on one reserved step -> strictly 1 Claimed.
    let run = store1
        .bots()
        .at(DAY_1_NOON)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-claim-8".into(),
            mode: BotRunMode::Answer,
            goal: "并发抢占启动".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let step_id = run.steps[0].id.clone();

    let barrier = Arc::new(Barrier::new(8));
    let mut set = JoinSet::new();
    for idx in 0..8 {
        let store = if idx % 2 == 0 {
            store1.clone()
        } else {
            store2.clone()
        };
        let barrier = barrier.clone();
        let step_id = step_id.clone();
        set.spawn(async move {
            barrier.wait().await;
            store
                .bots()
                .at(DAY_1_NOON)
                .claim_step_launch(&step_id)
                .await
        });
    }
    let mut claimed = 0usize;
    let mut already = 0usize;
    while let Some(joined) = set.join_next().await {
        match joined.unwrap().unwrap() {
            StepLaunchClaim::Claimed(step) => {
                assert_eq!(step.status, BotStepStatus::Preparing);
                claimed += 1;
            }
            StepLaunchClaim::AlreadyClaimed { .. } => already += 1,
            other => panic!("unexpected claim result: {other:?}"),
        }
    }
    assert_eq!(claimed, 1);
    assert_eq!(already, 7);

    // Finish Run 1 so slot is free for Part B.
    store1
        .bots()
        .at(DAY_1_NOON)
        .finalize_run(FinalizeRunInput {
            run_id: run.id.clone(),
            expected_revision: None,
            status: BotRunStatus::Cancelled,
            reason_code: Some(BotReasonCode::UserCancelled),
            error: None,
            raw_plan_output: None,
            result: None,
        })
        .await
        .unwrap();

    // Part B: Race claim_step_launch vs request_run_cancel across 10 iterations.
    for iter in 0..10 {
        let run = store1
            .bots()
            .at(DAY_1_NOON + iter * 100)
            .create_or_reuse_run(CreateBotRunInput {
                bot_id: bot.id.clone(),
                request_id: format!("req-race-{iter}"),
                mode: BotRunMode::Answer,
                goal: format!("取消与启动竞争 #{iter}"),
                expected_profile_revision: bot.revision,
                expected_memory_revision: bot.memory_revision.clone(),
                base_commit: "6d4c219a".into(),
                base_branch: None,
                coordinator_step_title: "协调答复".into(),
                run_id: None,
                coordinator_step_id: None,
                coordinator_task_id: None,
                coordinator_turn_id: None,
            })
            .await
            .unwrap()
            .run;
        let step_id = run.steps[0].id.clone();
        let run_id = run.id.clone();

        let before_steps = store1
            .bots()
            .at(DAY_1_NOON)
            .daily_quota_usage(&bot.id)
            .await
            .unwrap()
            .steps_used;

        let barrier = Arc::new(Barrier::new(2));
        let b1 = barrier.clone();
        let b2 = barrier.clone();
        let s1 = store1.clone();
        let s2 = store2.clone();
        let step_id_clone = step_id.clone();
        let run_id_clone = run_id.clone();

        let (claim_res, cancel_res) = tokio::join!(
            tokio::spawn(async move {
                b1.wait().await;
                s1.bots()
                    .at(DAY_1_NOON + iter * 100 + 1)
                    .claim_step_launch(&step_id_clone)
                    .await
                    .unwrap()
            }),
            tokio::spawn(async move {
                b2.wait().await;
                s2.bots()
                    .at(DAY_1_NOON + iter * 100 + 1)
                    .request_run_cancel(&run_id_clone, BotReasonCode::UserCancelled)
                    .await
                    .unwrap()
            }),
        );

        let claim_outcome = claim_res.unwrap();
        let cancel_outcome = cancel_res.unwrap();
        let meta = store1
            .bots()
            .get_step_runtime_meta(&step_id)
            .await
            .unwrap()
            .unwrap();
        let after_steps = store1
            .bots()
            .at(DAY_1_NOON)
            .daily_quota_usage(&bot.id)
            .await
            .unwrap()
            .steps_used;

        match claim_outcome {
            StepLaunchClaim::Claimed(_) => {
                // Launch won: cancel MUST have observed it as a live stop target & MUST NOT release quota.
                assert!(meta.launch_claimed);
                assert_eq!(cancel_outcome.cancelled_unstarted_steps, 0);
                assert_eq!(cancel_outcome.stop_targets.len(), 1);
                assert_eq!(cancel_outcome.stop_targets[0].step_id, step_id);
                assert_eq!(cancel_outcome.run.status, BotRunStatus::Cancelling);
                assert_eq!(after_steps, before_steps, "launched step must retain quota");
                // Clean up so next iteration can occupy the slot.
                store1
                    .bots()
                    .at(DAY_1_NOON + iter * 100 + 2)
                    .settle_and_finish_step(SettleStepInput {
                        step_id: step_id.clone(),
                        status: BotStepStatus::Cancelled,
                        stop_reason: Some(StopReason::Cancelled),
                        reason_code: Some(BotReasonCode::UserCancelled),
                        after_seq: None,
                        usage: Some(TokenUsage {
                            input: 0,
                            output: 0,
                            cached: None,
                            reasoning: None,
                        }),
                        summary: None,
                        error: None,
                        diff_stats: None,
                        worktree_path: None,
                        worktree_branch: None,
                    })
                    .await
                    .unwrap();
                store1
                    .bots()
                    .at(DAY_1_NOON + iter * 100 + 2)
                    .finalize_run(FinalizeRunInput {
                        run_id: run_id.clone(),
                        expected_revision: None,
                        status: BotRunStatus::Cancelled,
                        reason_code: Some(BotReasonCode::UserCancelled),
                        error: None,
                        raw_plan_output: None,
                        result: None,
                    })
                    .await
                    .unwrap();
            }
            StepLaunchClaim::AlreadyClaimed { .. } | StepLaunchClaim::Blocked { .. } => {
                // Cancel won: step never launched, reservation released immediately, run cancelled.
                assert!(!meta.launch_claimed);
                assert_eq!(cancel_outcome.cancelled_unstarted_steps, 1);
                assert!(cancel_outcome.stop_targets.is_empty());
                assert_eq!(cancel_outcome.run.status, BotRunStatus::Cancelled);
                assert_eq!(
                    after_steps,
                    before_steps - 1,
                    "unstarted cancelled step must release quota"
                );
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_duplicate_step_settlement_counts_usage_once() {
    let (dir, store1, _ws) = setup_store_with_workspace().await;
    let store2 = Store::open_in(dir.path()).await.unwrap();
    let bots = store1.bots().at(DAY_1_NOON);
    let bot = bots.save_bot(sample_bot_input("ws-braid")).await.unwrap();
    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-settle-dup".into(),
            mode: BotRunMode::Answer,
            goal: "并发重复结算".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let step_id = run.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&step_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: step_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    let total = 8usize;
    let barrier = Arc::new(Barrier::new(total));
    let mut set = JoinSet::new();
    for idx in 0..total {
        let store = if idx % 2 == 0 {
            store1.clone()
        } else {
            store2.clone()
        };
        let barrier = barrier.clone();
        let step_id = step_id.clone();
        set.spawn(async move {
            barrier.wait().await;
            store
                .bots()
                .at(DAY_1_NOON + 500)
                .settle_and_finish_step(SettleStepInput {
                    step_id,
                    status: BotStepStatus::Completed,
                    stop_reason: Some(StopReason::EndTurn),
                    reason_code: None,
                    after_seq: Some(17),
                    usage: Some(TokenUsage {
                        input: 1200,
                        output: 300,
                        cached: Some(400),
                        reasoning: Some(50),
                    }),
                    summary: Some("检查完成".into()),
                    error: None,
                    diff_stats: None,
                    worktree_path: None,
                    worktree_branch: None,
                })
                .await
                .unwrap()
        });
    }

    let mut newly = 0usize;
    let mut duplicates = 0usize;
    while let Some(joined) = set.join_next().await {
        let outcome = joined.unwrap();
        assert_eq!(outcome.daily_usage.tokens_used, 1500);
        if outcome.newly_settled {
            newly += 1;
        } else {
            duplicates += 1;
        }
    }
    assert_eq!(newly, 1);
    assert_eq!(duplicates, total - 1);

    let daily = bots.daily_quota_usage(&bot.id).await.unwrap();
    assert_eq!(daily.steps_used, 1);
    assert_eq!(daily.tokens_used, 1500);
    assert_eq!(daily.token_completeness, BotUsageCompleteness::Complete);
    let step = bots.get_step(&step_id).await.unwrap().unwrap();
    assert_eq!(step.after_seq, 17);
    assert!(step.usage_known);
    let meta = bots.get_step_runtime_meta(&step_id).await.unwrap().unwrap();
    assert!(meta.usage_settled);
    assert_eq!(meta.settled_tokens, 1500);
}

#[tokio::test]
async fn utc_cross_day_reset_recalculation_and_unknown_usage_blocking() {
    let (_dir, store, _ws) = setup_store_with_workspace().await;
    let clock = Arc::new(ManualBotClock::new(DAY_1_LATE));
    let bots = store.bots().with_clock(clock.clone());

    let mut input = sample_bot_input("ws-braid");
    input.limits = BotLimits {
        max_workers: 2,
        max_parallel: 2,
        timeout_minutes: 30,
        daily_steps: 2,
        daily_tokens: Some(10_000),
    };
    let bot = bots.save_bot(input).await.unwrap();

    // Day 1 (2026-12-29 23:55 UTC): run coordinator and settle with UNKNOWN usage (usage: None).
    let run1 = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-day1-unknown".into(),
            mode: BotRunMode::Plan,
            goal: "跨日与未知用量测试".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let coord_id = run1.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&coord_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: coord_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    let settled = bots
        .settle_and_finish_step(SettleStepInput {
            step_id: coord_id,
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(4),
            usage: None,
            summary: Some("已生成计划".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    assert!(!settled.step.usage_known);
    assert_eq!(
        settled.daily_usage.token_completeness,
        BotUsageCompleteness::Unknown
    );
    assert_eq!(settled.daily_usage.utc_day, utc_day_from_ms(DAY_1_LATE));

    let run1 = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run1.id.clone(),
            expected_revision: run1.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();

    // Still on Day 1: confirming 1 worker fits step budget (1+1<=2) but MUST be blocked by TokenUsageIncomplete!
    let err = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: run1.id.clone(),
            expected_revision: run1.revision,
            items: vec![sample_confirm_items().remove(0)],
            preallocated_ids: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.bot_reason(), Some(BotReasonCode::TokenUsageIncomplete));

    // Advance clock 10 minutes across UTC midnight to Day 2 (2026-12-30 00:05 UTC).
    clock.set(DAY_2_EARLY);
    let day2_quota = bots.daily_quota_usage(&bot.id).await.unwrap();
    assert_eq!(day2_quota.utc_day, utc_day_from_ms(DAY_2_EARLY));
    assert_eq!(day2_quota.steps_used, 0);
    assert_eq!(day2_quota.tokens_used, 0);
    assert_eq!(
        day2_quota.token_completeness,
        BotUsageCompleteness::Complete
    );

    // Now confirming BOTH workers (2 steps <= daily_steps=2) succeeds on Day 2!
    let confirmed = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: run1.id.clone(),
            expected_revision: run1.revision,
            items: sample_confirm_items(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    let w1_id = confirmed.steps[1].id.clone();
    let w2_id = confirmed.steps[2].id.clone();
    assert_eq!(bots.daily_quota_usage(&bot.id).await.unwrap().steps_used, 2);

    // Launch & settle W1 on Day 2 with 11_000 tokens (>= 10_000 threshold).
    assert!(matches!(
        bots.claim_step_launch(&w1_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: w1_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: w1_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(6),
        usage: Some(TokenUsage {
            input: 8_000,
            output: 3_000,
            cached: Some(1_000),
            reasoning: None,
        }),
        summary: Some("W1 完成".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    // Still on Day 2: claiming W2 is blocked by DailyTokenLimitReached and releases its step reservation!
    let w2_claim = bots.claim_step_launch(&w2_id).await.unwrap();
    assert!(matches!(
        w2_claim,
        StepLaunchClaim::Blocked {
            reason: BotReasonCode::DailyTokenLimitReached,
            ..
        }
    ));
    let w2 = bots.get_step(&w2_id).await.unwrap().unwrap();
    assert_eq!(w2.status, BotStepStatus::Blocked);
    assert_eq!(bots.daily_quota_usage(&bot.id).await.unwrap().steps_used, 1);

    // Finalize Run 1 and test cross-day unstarted step recalculation (reserved Day 2 -> claimed Day 3).
    bots.finalize_run(FinalizeRunInput {
        run_id: run1.id.clone(),
        expected_revision: None,
        status: BotRunStatus::Partial,
        reason_code: Some(BotReasonCode::DailyTokenLimitReached),
        error: None,
        raw_plan_output: None,
        result: None,
    })
    .await
    .unwrap();

    // Raise token threshold & test Bot 2 for clean cross-day billing_day reassignment on claim_step_launch.
    let mut b2_input = sample_bot_input("ws-braid");
    b2_input.name = "跨日重算 Bot".into();
    b2_input.limits.daily_steps = 2;
    b2_input.limits.daily_tokens = None;
    let bot2 = bots.save_bot(b2_input).await.unwrap();

    // Reserve coordinator on Day 2 (`2026-12-30`).
    let r2 = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot2.id.clone(),
            request_id: "req-cross-recalc".into(),
            mode: BotRunMode::Answer,
            goal: "跨日重算预留".into(),
            expected_profile_revision: bot2.revision,
            expected_memory_revision: bot2.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let r2_step = r2.steps[0].id.clone();
    assert_eq!(
        r2.steps[0].billing_day.as_deref(),
        Some(utc_day_from_ms(DAY_2_EARLY).as_str())
    );
    assert_eq!(
        bots.daily_quota_usage(&bot2.id).await.unwrap().steps_used,
        1
    );

    // Advance clock to Day 3 (`2026-12-31`): step not yet launched shifts to Day 3 on claim!
    let day3 = DAY_2_EARLY + MS_PER_UTC_DAY;
    clock.set(day3);
    assert_eq!(
        bots.daily_quota_usage(&bot2.id).await.unwrap().steps_used,
        0
    );
    let claimed = bots.claim_step_launch(&r2_step).await.unwrap();
    let StepLaunchClaim::Claimed(claimed_step) = claimed else {
        panic!("expected cross-day claim to succeed");
    };
    assert_eq!(
        claimed_step.billing_day.as_deref(),
        Some(utc_day_from_ms(day3).as_str())
    );
    assert_eq!(
        bots.daily_quota_usage(&bot2.id).await.unwrap().steps_used,
        1
    );
    // Day 2's count dropped back to 0 because the unstarted step migrated to Day 3!
    assert_eq!(
        store
            .bots()
            .at(DAY_2_EARLY)
            .daily_quota_usage(&bot2.id)
            .await
            .unwrap()
            .steps_used,
        0
    );

    // Cross-day step exhaustion: if Day 3 has daily_steps=1 (already consumed by r2_step),
    // another unstarted step reserved on Day 2 and claimed on Day 3 is blocked by DailyStepLimitReached!
    let mut b3_input = sample_bot_input("ws-braid");
    b3_input.name = "跨日超限 Bot".into();
    b3_input.limits.daily_steps = 3;
    b3_input.limits.daily_tokens = None;
    let bot3 = store
        .bots()
        .at(DAY_2_EARLY)
        .save_bot(b3_input)
        .await
        .unwrap();
    let r3 = store
        .bots()
        .at(DAY_2_EARLY)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot3.id.clone(),
            request_id: "req-b3-day2".into(),
            mode: BotRunMode::Plan,
            goal: "跨日预算耗尽测试".into(),
            expected_profile_revision: bot3.revision,
            expected_memory_revision: bot3.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let r3 = store
        .bots()
        .at(DAY_2_EARLY)
        .record_plan_draft(RecordPlanDraftInput {
            run_id: r3.id.clone(),
            expected_revision: r3.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();
    let r3 = store
        .bots()
        .at(DAY_2_EARLY)
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: r3.id.clone(),
            expected_revision: r3.revision,
            items: sample_confirm_items(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    // Lower daily_steps isn't possible while active, so fill Day 3 with 1 step? Actually we have 3 steps reserved on Day 2:
    // claim coordinator + W1 on Day 3 (uses 2 of 3), then test a bot with daily_steps = 1 directly!
    let mut b4_input = sample_bot_input("ws-braid");
    b4_input.name = "跨日单步限额 Bot".into();
    b4_input.limits.max_workers = 2;
    b4_input.limits.max_parallel = 2;
    b4_input.limits.daily_steps = 2;
    b4_input.limits.daily_tokens = None;
    let bot4 = store
        .bots()
        .at(DAY_2_EARLY)
        .save_bot(b4_input)
        .await
        .unwrap();
    let r4_day2 = store
        .bots()
        .at(DAY_2_EARLY)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot4.id.clone(),
            request_id: "req-b4-day2".into(),
            mode: BotRunMode::Answer,
            goal: "Day 2 完成一步".into(),
            expected_profile_revision: bot4.revision,
            expected_memory_revision: bot4.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    // Claim both workers of r3 on Day 3 while Day 3 starts fresh: both succeed and move billing_day to Day 3!
    assert!(matches!(
        store
            .bots()
            .at(day3)
            .claim_step_launch(&r3.steps[1].id)
            .await
            .unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    assert!(matches!(
        store
            .bots()
            .at(day3)
            .claim_step_launch(&r3.steps[2].id)
            .await
            .unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    assert_eq!(
        store
            .bots()
            .at(day3)
            .daily_quota_usage(&bot3.id)
            .await
            .unwrap()
            .steps_used,
        2
    );
    // And for bot4 (daily_steps = 2), finalize r4_day2, lower daily_steps to 1, reserve a 2-step run on Day 2?
    // Even cleaner: reserve a plan on Day 2 (2 steps remaining on Day 2), advance to Day 3 after setting daily_steps = 1!
    store
        .bots()
        .at(DAY_2_EARLY)
        .finalize_run(FinalizeRunInput {
            run_id: r4_day2.id,
            expected_revision: None,
            status: BotRunStatus::Cancelled,
            reason_code: Some(BotReasonCode::UserCancelled),
            error: None,
            raw_plan_output: None,
            result: None,
        })
        .await
        .unwrap();
    // Day 3: bot4 has daily_steps = 2. Fill 2 steps on Day 3 via two answer runs, leaving an unstarted Day-2-reserved step?
    // Wait: a Bot can only have 1 active run, so reserve 2 workers on Day 2 (after coordinator settled on Day 1) when daily_steps = 2:
    // Actually: Coordinator runs on Day 1 (day1 steps=1), confirm 2 workers on Day 2 (day2 steps=2),
    // launch W1 on Day 3 (day3 steps=1). If we instead use bot4 with daily_steps = 1:
    // 1. Day 2: run coordinator (1 step on Day 2) -> settle -> awaitingPlan.
    // 2. Day 3: confirm 1 worker (1 step on Day 3).
    // 3. Day 3: claim worker -> succeeds (same_day = true, steps_used = 1 <= 1).
    let mut b4_edit = sample_bot_input("ws-braid");
    b4_edit.id = Some(bot4.id.clone());
    b4_edit.expected_revision = Some(bot4.revision);
    b4_edit.name = "跨日单步限额 Bot".into();
    b4_edit.limits.daily_steps = 1;
    b4_edit.limits.daily_tokens = None;
    let bot4 = store
        .bots()
        .at(DAY_2_EARLY)
        .save_bot(b4_edit)
        .await
        .unwrap();
    // Day 3: run & settle 1 answer run -> Day 3 steps_used == 1 == daily_steps.
    let r4_day3 = store
        .bots()
        .at(day3)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot4.id.clone(),
            request_id: "req-b4-day3-fill".into(),
            mode: BotRunMode::Answer,
            goal: "填满 Day 3 限额".into(),
            expected_profile_revision: bot4.revision,
            expected_memory_revision: bot4.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    assert!(matches!(
        store
            .bots()
            .at(day3)
            .claim_step_launch(&r4_day3.steps[0].id)
            .await
            .unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    store
        .bots()
        .at(day3)
        .finalize_run(FinalizeRunInput {
            run_id: r4_day3.id,
            expected_revision: None,
            status: BotRunStatus::Review,
            reason_code: None,
            error: None,
            raw_plan_output: None,
            result: None,
        })
        .await
        .unwrap();
    // Trying to start a second run on Day 3 is blocked by DailyStepLimitReached!
    let day3_limit_err = store
        .bots()
        .at(day3)
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot4.id.clone(),
            request_id: "req-b4-day3-over".into(),
            mode: BotRunMode::Answer,
            goal: "超限测试".into(),
            expected_profile_revision: bot4.revision,
            expected_memory_revision: bot4.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap_err();
    assert_eq!(
        day3_limit_err.bot_reason(),
        Some(BotReasonCode::DailyStepLimitReached)
    );
    // Advance to Day 4 -> quota resets cleanly and the same bot can run again!
    let day4 = day3 + MS_PER_UTC_DAY;
    assert!(
        store
            .bots()
            .at(day4)
            .create_or_reuse_run(CreateBotRunInput {
                bot_id: bot4.id.clone(),
                request_id: "req-b4-day4-reset".into(),
                mode: BotRunMode::Answer,
                goal: "次日重置恢复".into(),
                expected_profile_revision: bot4.revision,
                expected_memory_revision: bot4.memory_revision.clone(),
                base_commit: "6d4c219a".into(),
                base_branch: None,
                coordinator_step_title: "协调答复".into(),
                run_id: None,
                coordinator_step_id: None,
                coordinator_task_id: None,
                coordinator_turn_id: None,
            })
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn stop_all_waiting_states_late_cancel_and_explicit_accept() {
    let (_dir, store, _ws) = setup_store_with_workspace().await;
    // Ordinary non-bot task must NEVER be modified by bot_stop_all.
    let ordinary = sample_task("ordinary-running-task", "ws-braid", TaskStatus::Running);
    store.tasks().insert(&ordinary).await.unwrap();

    let bots = store.bots().at(DAY_1_NOON);
    let bot = bots.save_bot(sample_bot_input("ws-braid")).await.unwrap();
    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-stop-all".into(),
            mode: BotRunMode::Plan,
            goal: "停止全部与等待审批".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let coord_id = run.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&coord_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: coord_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: coord_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(3),
        usage: Some(TokenUsage {
            input: 500,
            output: 100,
            cached: None,
            reasoning: None,
        }),
        summary: Some("ok".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    let run = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();
    let run = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            items: sample_confirm_items(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    let w1 = run.steps[1].clone();
    let w2 = run.steps[2].clone();

    // Launch W1 into WaitingApproval; leave W2 Reserved.
    assert!(matches!(
        bots.claim_step_launch(&w1.id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: w1.id.clone(),
        worktree_path: Some("D:/wt/w1".into()),
        worktree_branch: Some("braid/bot-w1".into()),
    })
    .await
    .unwrap();
    let waiting = bots
        .set_step_waiting(SetStepWaitingInput {
            step_id: w1.id.clone(),
            state: StepWaitingState::Approval,
            request_id: Some("perm-req-1".into()),
            after_seq: Some(9),
        })
        .await
        .unwrap();
    assert_eq!(waiting.status, BotStepStatus::WaitingApproval);
    assert_eq!(waiting.waiting_request_id.as_deref(), Some("perm-req-1"));
    assert_eq!(waiting.after_seq, 9);

    // Monotonic advance_step_seq never regresses.
    assert_eq!(bots.advance_step_seq(&w1.id, 4).await.unwrap(), 9);
    assert_eq!(bots.advance_step_seq(&w1.id, 12).await.unwrap(), 12);

    // BotSummary surfaces the Approval pending action with taskId/turnId/requestId for inbox dedup.
    let summaries = bots.list_bot_summaries(false).await.unwrap();
    assert_eq!(summaries[0].pending_kind, Some(BotPendingKind::Approval));
    assert_eq!(summaries[0].pending_count, 1);
    assert_eq!(
        summaries[0].pending_actions[0].request_id.as_deref(),
        Some("perm-req-1")
    );
    assert_eq!(summaries[0].pending_actions[0].task_id, w1.task_id);

    // request_stop_all cancels unstarted W2 immediately (releasing its reservation), targets launched W1,
    // and leaves the ordinary non-bot Task untouched!
    assert_eq!(bots.daily_quota_usage(&bot.id).await.unwrap().steps_used, 3);
    let stop_plan = bots.request_stop_all().await.unwrap();
    assert_eq!(stop_plan.runs.len(), 1);
    assert_eq!(
        stop_plan.runs[0].immediate_outcome,
        BotStopOutcome::CancelRequested
    );
    assert_eq!(stop_plan.runs[0].cancelled_unstarted_steps, 1);
    assert_eq!(stop_plan.runs[0].stop_targets.len(), 1);
    assert_eq!(stop_plan.runs[0].stop_targets[0].step_id, w1.id);
    assert_eq!(stop_plan.runs[0].stop_targets[0].task_id, w1.task_id);
    assert_eq!(stop_plan.runs[0].stop_targets[0].turn_id, w1.turn_id);
    assert_eq!(
        bots.get_step(&w2.id).await.unwrap().unwrap().status,
        BotStepStatus::Cancelled
    );
    assert_eq!(bots.daily_quota_usage(&bot.id).await.unwrap().steps_used, 2);
    assert_eq!(
        store
            .tasks()
            .get("ordinary-running-task")
            .await
            .unwrap()
            .unwrap()
            .status,
        TaskStatus::Running
    );

    // Complete stop & finalize Run 1 as cancelled; then test Review -> late cancel no-op -> accept_run.
    bots.settle_and_finish_step(SettleStepInput {
        step_id: w1.id.clone(),
        status: BotStepStatus::Cancelled,
        stop_reason: Some(StopReason::Cancelled),
        reason_code: Some(BotReasonCode::UserCancelled),
        after_seq: Some(13),
        usage: Some(TokenUsage {
            input: 100,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        summary: None,
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.finalize_run(FinalizeRunInput {
        run_id: run.id.clone(),
        expected_revision: None,
        status: BotRunStatus::Cancelled,
        reason_code: Some(BotReasonCode::UserCancelled),
        error: None,
        raw_plan_output: None,
        result: None,
    })
    .await
    .unwrap();

    // Start direct-answer Run 2 -> finalize as Review -> late cancel is no-op -> accept_run succeeds.
    let run2 = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-review-accept".into(),
            mode: BotRunMode::Answer,
            goal: "直接答复等待验收".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let review_run = bots
        .finalize_run(FinalizeRunInput {
            run_id: run2.id.clone(),
            expected_revision: Some(run2.revision),
            status: BotRunStatus::Review,
            reason_code: None,
            error: None,
            raw_plan_output: None,
            result: Some(BotResult {
                outcome: BotExecutionOutcome::Succeeded,
                headline: Some("完成待审阅".into()),
                items: vec![],
                usage: BotUsageSummary::default(),
                verification_status: BotVerificationStatus::Unverified,
                has_verification_evidence: false,
                verification_note: Some("未运行验收脚本".into()),
                diff_stats: DiffStats {
                    files: 0,
                    additions: 0,
                    deletions: 0,
                },
                generated_at: DAY_1_NOON + 5_000,
            }),
        })
        .await
        .unwrap();

    // Late cancel after Review MUST NOT overwrite the completed result.
    let late_cancel = bots
        .request_run_cancel(&review_run.id, BotReasonCode::UserCancelled)
        .await
        .unwrap();
    assert!(late_cancel.already_finished);
    assert_eq!(late_cancel.run.status, BotRunStatus::Review);

    // Wrong revision rejected on accept_run.
    assert_eq!(
        bots.accept_run(BotRunAcceptInput {
            run_id: review_run.id.clone(),
            expected_revision: review_run.revision + 99,
        })
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::RevisionMismatch)
    );

    // Non-review run rejected on accept_run.
    let cancelled_run = bots.get_run(&run.id).await.unwrap().unwrap();
    assert_eq!(
        bots.accept_run(BotRunAcceptInput {
            run_id: cancelled_run.id.clone(),
            expected_revision: cancelled_run.revision,
        })
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::InvalidStateTransition)
    );

    // Valid accept_run transitions Review -> Accepted, preserves Unverified evidence.
    let accepted = store
        .bots()
        .at(DAY_1_NOON + 9_000)
        .accept_run(BotRunAcceptInput {
            run_id: review_run.id.clone(),
            expected_revision: review_run.revision,
        })
        .await
        .unwrap();
    assert_eq!(accepted.status, BotRunStatus::Accepted);
    assert_eq!(accepted.accepted_at, Some(DAY_1_NOON + 9_000));
    assert_eq!(
        accepted.result.as_ref().unwrap().verification_status,
        BotVerificationStatus::Unverified
    );
    assert!(!accepted.result.as_ref().unwrap().has_verification_evidence);
}

#[tokio::test]
async fn same_millisecond_keyset_pagination_and_recovery_lifecycle() {
    let (_dir, store, _ws) = setup_store_with_workspace().await;
    let bot = store
        .bots()
        .at(DAY_1_NOON)
        .save_bot(sample_bot_input("ws-braid"))
        .await
        .unwrap();

    // Create 7 runs: 1 at T-1, 5 at exact same millisecond T, 1 at T+1.
    let specs = [
        (DAY_1_NOON - 1, "run-01-older"),
        (DAY_1_NOON, "run-02-same-a"),
        (DAY_1_NOON, "run-02-same-b"),
        (DAY_1_NOON, "run-02-same-c"),
        (DAY_1_NOON, "run-02-same-d"),
        (DAY_1_NOON, "run-02-same-e"),
        (DAY_1_NOON + 1, "run-03-newer"),
    ];
    for (idx, (ts, run_id)) in specs.iter().enumerate() {
        let bots = store.bots().at(*ts);
        let created = bots
            .create_or_reuse_run(CreateBotRunInput {
                bot_id: bot.id.clone(),
                request_id: format!("req-page-{idx}"),
                mode: BotRunMode::Answer,
                goal: format!("分页测试 #{idx}"),
                expected_profile_revision: bot.revision,
                expected_memory_revision: bot.memory_revision.clone(),
                base_commit: "6d4c219a".into(),
                base_branch: None,
                coordinator_step_title: "协调答复".into(),
                run_id: Some((*run_id).into()),
                coordinator_step_id: None,
                coordinator_task_id: None,
                coordinator_turn_id: None,
            })
            .await
            .unwrap()
            .run;
        bots.finalize_run(FinalizeRunInput {
            run_id: created.id,
            expected_revision: None,
            status: BotRunStatus::Failed,
            reason_code: Some(BotReasonCode::TurnError),
            error: Some("ok".into()),
            raw_plan_output: None,
            result: None,
        })
        .await
        .unwrap();
    }

    // Walk all pages with limit = 2 and verify exact (created_at DESC, id DESC) ordering.
    let mut collected = Vec::new();
    let mut cursor = None;
    loop {
        let page = store
            .bots()
            .list_runs(&bot.id, cursor.clone(), Some(2))
            .await
            .unwrap();
        collected.extend(page.items.into_iter().map(|i| i.id));
        if !page.has_more {
            assert!(page.next_cursor.is_none());
            break;
        }
        assert!(page.next_cursor.is_some());
        cursor = page.next_cursor;
    }
    assert_eq!(
        collected,
        vec![
            "run-03-newer",
            "run-02-same-e",
            "run-02-same-d",
            "run-02-same-c",
            "run-02-same-b",
            "run-02-same-a",
            "run-01-older",
        ]
    );
    let unique: HashSet<_> = collected.iter().collect();
    assert_eq!(unique.len(), 7);

    // Clamp checks: limit=0 clamps to 1.
    let p_zero = store
        .bots()
        .list_runs(&bot.id, None, Some(0))
        .await
        .unwrap();
    assert_eq!(p_zero.items.len(), 1);
    assert!(p_zero.has_more);

    // Recovery scan -> mark_run_reconciling (keeps slot held!) -> mark_run_interrupted (releases slot!).
    let bots = store.bots().at(DAY_1_NOON + 10_000);
    let active = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-recover".into(),
            mode: BotRunMode::Answer,
            goal: "崩溃恢复核对".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: Some("task-recover-0".into()),
            coordinator_turn_id: Some("turn-recover-0".into()),
        })
        .await
        .unwrap()
        .run;
    let step_id = active.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&step_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: step_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    assert_eq!(
        bots.get_step_by_task_id("task-recover-0")
            .await
            .unwrap()
            .unwrap()
            .id,
        step_id
    );

    let recoverable = bots.list_recoverable_runs().await.unwrap();
    assert_eq!(recoverable.len(), 1);
    assert_eq!(recoverable[0].id, active.id);

    let reconciling = bots
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: active.id.clone(),
            expected_revision: Some(active.revision),
            step_ids: vec![],
            reason_code: BotReasonCode::StopUnverified,
            error: Some("进程状态待核实".into()),
        })
        .await
        .unwrap();
    assert_eq!(reconciling.status, BotRunStatus::Reconciling);
    assert_eq!(reconciling.steps[0].status, BotStepStatus::Reconciling);

    // Slot is STILL occupied while Reconciling!
    assert_eq!(
        bots.create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-while-reconciling".into(),
            mode: BotRunMode::Answer,
            goal: "核对中不得新建".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::ActiveRunExists)
    );

    // Mark interrupted -> releases slot and clears recoverable list.
    let interrupted = bots
        .mark_run_interrupted(MarkRunInterruptedInput {
            run_id: reconciling.id.clone(),
            expected_revision: Some(reconciling.revision),
            reason_code: BotReasonCode::InterruptedOnRestart,
            error: Some("重启后证实已停".into()),
            result: None,
        })
        .await
        .unwrap();
    assert_eq!(interrupted.status, BotRunStatus::Interrupted);
    assert_eq!(interrupted.steps[0].status, BotStepStatus::Interrupted);
    assert_eq!(
        interrupted.result.as_ref().unwrap().outcome,
        BotExecutionOutcome::Interrupted
    );
    assert!(bots.list_recoverable_runs().await.unwrap().is_empty());
}

#[tokio::test]
async fn broken_links_preserve_history_on_task_and_workspace_delete() {
    let (_dir, store, ws) = setup_store_with_workspace().await;
    let bots = store.bots().at(DAY_1_NOON);
    let bot = bots.save_bot(sample_bot_input(&ws.id)).await.unwrap();

    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-broken-link".into(),
            mode: BotRunMode::Answer,
            goal: "断链历史保留测试".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: Some("main".into()),
            coordinator_step_title: "交接检查员 · 直接答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: Some("task-linked-0".into()),
            coordinator_turn_id: Some("turn-linked-0".into()),
        })
        .await
        .unwrap()
        .run;
    let step = run.steps[0].clone();

    // Insert the real linked Braid Task into `tasks` and finish the Step & Run with BotResult.
    store
        .tasks()
        .insert(&sample_task("task-linked-0", &ws.id, TaskStatus::Idle))
        .await
        .unwrap();
    store
        .events()
        .append(
            "task-linked-0",
            vec![(
                Some("turn-linked-0".into()),
                TaskEvent::MessageDelta {
                    item_id: "m1".into(),
                    text: "核对完毕".into(),
                },
                DAY_1_NOON,
            )],
        )
        .await
        .unwrap();

    assert!(matches!(
        bots.claim_step_launch(&step.id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: step.id.clone(),
        worktree_path: Some("D:/wt/coord".into()),
        worktree_branch: Some("braid/bot-coord".into()),
    })
    .await
    .unwrap();
    let settled = bots
        .settle_and_finish_step(SettleStepInput {
            step_id: step.id.clone(),
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(1),
            usage: Some(TokenUsage {
                input: 900,
                output: 210,
                cached: Some(100),
                reasoning: None,
            }),
            summary: Some("核对结果摘要保留".into()),
            error: None,
            diff_stats: Some(DiffStats {
                files: 1,
                additions: 3,
                deletions: 1,
            }),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap()
        .step;
    bots.finalize_run(FinalizeRunInput {
        run_id: run.id.clone(),
        expected_revision: Some(run.revision),
        status: BotRunStatus::Review,
        reason_code: None,
        error: None,
        raw_plan_output: None,
        result: Some(BotResult {
            outcome: BotExecutionOutcome::Succeeded,
            headline: Some("完成".into()),
            items: vec![BotResultItem {
                step_id: settled.id.clone(),
                kind: settled.kind,
                ordinal: settled.ordinal,
                title: settled.title.clone(),
                target: settled.target.clone(),
                status: settled.status,
                stop_reason: settled.stop_reason.clone(),
                reason_code: settled.reason_code,
                task_id: settled.task_id.clone(),
                task_missing: false,
                worktree_path: settled.worktree_path.clone(),
                diff_stats: settled.diff_stats.clone(),
                usage: settled.usage.clone(),
                usage_known: settled.usage_known,
                summary: settled.summary.clone(),
                error: settled.error.clone(),
                verification_status: BotVerificationStatus::Unverified,
                verification_note: None,
            }],
            usage: BotUsageSummary {
                input_tokens: 900,
                output_tokens: 210,
                total_tokens: 1110,
                completeness: BotUsageCompleteness::Complete,
                measured_steps: 1,
                unmeasured_steps: 0,
            },
            verification_status: BotVerificationStatus::Unverified,
            has_verification_evidence: false,
            verification_note: None,
            diff_stats: DiffStats {
                files: 1,
                additions: 3,
                deletions: 1,
            },
            generated_at: DAY_1_NOON + 1000,
        }),
    })
    .await
    .unwrap();

    // Delete the linked Task: bot_steps MUST survive with task_missing = true AND result item synced!
    assert!(store.tasks().delete("task-linked-0").await.unwrap());
    let run_after_task_del = bots.get_run(&run.id).await.unwrap().unwrap();
    assert_eq!(run_after_task_del.steps.len(), 1);
    assert_eq!(
        run_after_task_del.steps[0].task_id.as_deref(),
        Some("task-linked-0")
    );
    assert!(run_after_task_del.steps[0].task_missing);
    assert_eq!(
        run_after_task_del.steps[0].summary.as_deref(),
        Some("核对结果摘要保留")
    );
    assert!(run_after_task_del.result.as_ref().unwrap().items[0].task_missing);

    // Delete the Workspace: Bot & Run history MUST survive with workspace_missing = true!
    assert!(store.workspaces().delete(&ws.id).await.unwrap());
    let bot_after_ws_del = bots.get_bot(&bot.id).await.unwrap().unwrap();
    assert!(bot_after_ws_del.workspace_missing);
    assert_eq!(bot_after_ws_del.workspace_id, ws.id);
    assert_eq!(
        bot_after_ws_del.workspace_name.as_deref(),
        Some(ws.name.as_str())
    );

    // Recreating another workspace at the exact same path MUST NOT rebind the orphaned Bot!
    let ws_same_path = sample_workspace("ws-new-same-path", &ws.path, true, None);
    store.workspaces().insert(&ws_same_path).await.unwrap();
    assert!(
        bots.get_bot(&bot.id)
            .await
            .unwrap()
            .unwrap()
            .workspace_missing
    );

    // History reads still work; starting new runs or editing config is rejected; archiving succeeds.
    assert_eq!(
        bots.list_runs(&bot.id, None, None)
            .await
            .unwrap()
            .items
            .len(),
        1
    );
    assert_eq!(
        bots.create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-after-ws-del".into(),
            mode: BotRunMode::Answer,
            goal: "项目删除后不得发起".into(),
            expected_profile_revision: bot_after_ws_del.revision,
            expected_memory_revision: bot_after_ws_del.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::WorkspaceMissing)
    );

    let mut edit_err_input = sample_bot_input(&ws.id);
    edit_err_input.id = Some(bot.id.clone());
    edit_err_input.expected_revision = Some(bot_after_ws_del.revision);
    edit_err_input.name = "试图编辑".into();
    assert_eq!(
        bots.save_bot(edit_err_input)
            .await
            .unwrap_err()
            .bot_reason(),
        Some(BotReasonCode::WorkspaceMissing)
    );

    let mut archive_ok = sample_bot_input(&ws.id);
    archive_ok.id = Some(bot.id.clone());
    archive_ok.expected_revision = Some(bot_after_ws_del.revision);
    archive_ok.archived = true;
    archive_ok.enabled = false;
    let archived = bots.save_bot(archive_ok).await.unwrap();
    assert!(archived.archived && !archived.enabled && archived.workspace_missing);
}

#[tokio::test]
async fn audit_and_errors_never_contain_prompt_rules_or_memory_text() {
    let (dir, store, _ws) = setup_store_with_workspace().await;
    let bots = store.bots().at(DAY_1_NOON);

    const CANARY_PURPOSE: &str = "CANARY_PURPOSE_SECRET_4411";
    const CANARY_RULES: &str = "CANARY_RULES_SECRET_5522";
    const CANARY_GOAL: &str = "CANARY_GOAL_SECRET_6633";
    const CANARY_PROMPT: &str = "CANARY_PROMPT_SECRET_7744";
    const CANARY_MEMORY: &str = "CANARY_MEMORY_SECRET_8855";

    let mut save_input = sample_bot_input("ws-braid");
    save_input.purpose = format!("职责 {CANARY_PURPOSE}");
    save_input.rules = format!("规则 {CANARY_RULES}");
    save_input.limits.daily_steps = 1;
    let bot = bots.save_bot(save_input).await.unwrap();

    let mut captured_errors: Vec<String> = Vec::new();
    let mut record_err = |err: StoreError| {
        captured_errors.push(format!("{err} | {err:?}"));
    };

    // Trigger byte-limit error carrying canary goal text.
    let huge_goal = format!("{CANARY_GOAL}{}", "x".repeat(BOT_MAX_GOAL_BYTES + 10));
    record_err(
        bots.create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-huge".into(),
            mode: BotRunMode::Answer,
            goal: huge_goal,
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap_err(),
    );

    // Trigger memory conflict audit & error.
    record_err(
        bots.update_memory_revision(UpdateMemoryRevisionInput {
            bot_id: bot.id.clone(),
            expected_memory_revision: Some(CANARY_MEMORY.into()),
            new_memory_revision: "digest-2".into(),
            is_cleared: false,
        })
        .await
        .unwrap_err(),
    );

    // Start a real plan run with canary goal & canary plan prompt, trigger replay, conflict, budget block, and manual audit.
    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-canary".into(),
            mode: BotRunMode::Plan,
            goal: format!("请检查 {CANARY_GOAL}"),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    // Replay + idempotency conflict.
    let _ = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-canary".into(),
            mode: BotRunMode::Plan,
            goal: format!("请检查 {CANARY_GOAL}"),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap();
    record_err(
        bots.create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-canary".into(),
            mode: BotRunMode::Plan,
            goal: format!("冲突目标 {CANARY_GOAL}"),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap_err(),
    );

    let mut plan = sample_plan_draft();
    plan.items[0].prompt = format!("单项提示 {CANARY_PROMPT}");
    let run = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            plan,
        })
        .await
        .unwrap();

    // Daily step limit is 1 (already used by coordinator), so confirm hits BudgetBlocked.
    record_err(
        bots.confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            items: vec![BotPlanConfirmItem {
                id: "01JPLN00000000000000000001".into(),
                title: "核对任务卡".into(),
                target_key: "reviewer".into(),
                prompt: format!("单项提示 {CANARY_PROMPT}"),
            }],
            preallocated_ids: None,
        })
        .await
        .unwrap_err(),
    );

    bots.append_audit(AppendBotAuditInput {
        bot_id: bot.id.clone(),
        run_id: Some(run.id.clone()),
        step_id: Some(run.steps[0].id.clone()),
        action: BotAuditAction::RunReconciled,
        revision: Some(run.revision),
        reason_code: Some(BotReasonCode::ReconciliationPending),
    })
    .await
    .unwrap();

    // Inspect EVERY audit entry via both repository API and raw SQLite table columns.
    let audits = bots
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(audits.len() >= 6);
    let audits_json = serde_json::to_string(&audits).unwrap();

    let conn = Connection::open(dir.path().join("braid.db")).unwrap();
    let cols: Vec<String> = {
        let mut stmt = conn.prepare("PRAGMA table_info(bot_audit)").unwrap();
        stmt.query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    assert_eq!(
        cols,
        vec![
            "id",
            "bot_id",
            "run_id",
            "step_id",
            "action",
            "revision",
            "reason_code",
            "created_at"
        ]
    );

    let all_errors_blob = captured_errors.join("\n");
    for canary in [
        CANARY_PURPOSE,
        CANARY_RULES,
        CANARY_GOAL,
        CANARY_PROMPT,
        CANARY_MEMORY,
    ] {
        assert!(
            !audits_json.contains(canary),
            "audit JSON must never contain {canary}"
        );
        assert!(
            !all_errors_blob.contains(canary),
            "error messages must never contain {canary}"
        );
    }
}

#[tokio::test]
async fn wp163_block_unstarted_steps_late_cancel_and_reconcile_store_transactions() {
    let (_dir, store, _ws) = setup_store_with_workspace().await;
    let bots = store.bots().at(DAY_1_NOON);
    let mut bot_in = sample_bot_input("ws-braid");
    bot_in.limits.daily_steps = 50;
    let bot = bots.save_bot(bot_in).await.unwrap();

    // -------------------------------------------------------------------------
    // 1. BUG-06 Store Check (a): All steps already terminal in `Planning` ->
    //    `request_run_cancel` MUST NOT overwrite to `Cancelled`, returns `already_finished = true`.
    // -------------------------------------------------------------------------
    let ans_run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-wp163-late-planning".into(),
            mode: BotRunMode::Answer,
            goal: "已完成协调步但未 finalize 的取消保护".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调答复".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let coord_id = ans_run.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&coord_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: coord_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: coord_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(5),
        usage: Some(TokenUsage {
            input: 100,
            output: 50,
            cached: None,
            reasoning: None,
        }),
        summary: Some("协调已完成".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    let late_cancel = bots
        .request_run_cancel(&ans_run.id, BotReasonCode::UserCancelled)
        .await
        .unwrap();
    assert!(late_cancel.already_finished);
    assert_eq!(late_cancel.cancelled_unstarted_steps, 0);
    assert!(late_cancel.stop_targets.is_empty());
    assert_eq!(
        late_cancel.run.status,
        BotRunStatus::Planning,
        "late cancel when all steps already terminal must NOT overwrite status to Cancelled"
    );
    assert_eq!(late_cancel.run.steps[0].status, BotStepStatus::Completed);

    // Finalize Run 1 as Review to release slot for next tests.
    let reviewed = bots
        .finalize_run(FinalizeRunInput {
            run_id: ans_run.id.clone(),
            expected_revision: Some(late_cancel.run.revision),
            status: BotRunStatus::Review,
            reason_code: None,
            error: None,
            raw_plan_output: None,
            result: None,
        })
        .await
        .unwrap();
    assert_eq!(reviewed.status, BotRunStatus::Review);

    // -------------------------------------------------------------------------
    // 2. BUG-06 Store Check (b): W1 Completed + W2 Reserved -> `request_run_cancel`
    //    cancels W2 (releasing quota) and transitions Run to `Partial` preserving W1!
    // -------------------------------------------------------------------------
    let partial_run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-wp163-partial-cancel".into(),
            mode: BotRunMode::Plan,
            goal: "W1 已完成且 W2 未启动时取消应结为 Partial".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let c2_id = partial_run.steps[0].id.clone();
    assert!(matches!(
        bots.claim_step_launch(&c2_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: c2_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: c2_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(2),
        usage: Some(TokenUsage {
            input: 40,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        summary: Some("ok".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    let awaiting = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: partial_run.id.clone(),
            expected_revision: partial_run.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();
    let executing = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: awaiting.id.clone(),
            expected_revision: awaiting.revision,
            items: sample_confirm_items(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    let w1_id = executing.steps[1].id.clone();
    let w2_id = executing.steps[2].id.clone();
    let quota_before_partial_cancel = bots.daily_quota_usage(&bot.id).await.unwrap().steps_used;

    assert!(matches!(
        bots.claim_step_launch(&w1_id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots.mark_step_running(MarkStepRunningInput {
        step_id: w1_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: w1_id.clone(),
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(4),
        usage: Some(TokenUsage {
            input: 80,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        summary: Some("Worker 1 完整产出".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    // W2 is still `Reserved` (`launch_claimed == 0`). Cancel now!
    let partial_cancel = bots
        .request_run_cancel(&executing.id, BotReasonCode::UserCancelled)
        .await
        .unwrap();
    assert!(!partial_cancel.already_finished);
    assert_eq!(partial_cancel.cancelled_unstarted_steps, 1);
    assert!(partial_cancel.stop_targets.is_empty());
    assert_eq!(partial_cancel.run.status, BotRunStatus::Partial);
    assert_eq!(
        partial_cancel.run.result.as_ref().unwrap().outcome,
        BotExecutionOutcome::Partial
    );
    let w1_after = partial_cancel
        .run
        .steps
        .iter()
        .find(|s| s.id == w1_id)
        .unwrap();
    let w2_after = partial_cancel
        .run
        .steps
        .iter()
        .find(|s| s.id == w2_id)
        .unwrap();
    assert_eq!(w1_after.status, BotStepStatus::Completed);
    assert_eq!(w1_after.summary.as_deref(), Some("Worker 1 完整产出"));
    assert_eq!(w2_after.status, BotStepStatus::Cancelled);
    assert_eq!(
        bots.daily_quota_usage(&bot.id).await.unwrap().steps_used,
        quota_before_partial_cancel - 1,
        "unstarted cancelled W2 must release its daily step reservation"
    );

    // -------------------------------------------------------------------------
    // 3. BUG-03/05 (`block_unstarted_steps`) + BUG-04 (`touch_reconciling_reprobe`
    //    & `confirm_reconciling_run_stopped`) preserving completed steps & releasing quota.
    // -------------------------------------------------------------------------
    let rec_run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-wp163-reconcile".into(),
            mode: BotRunMode::Plan,
            goal: "验证 block_unstarted_steps 与 confirm_reconciling_run_stopped".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "6d4c219a".into(),
            base_branch: None,
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let c3_id = rec_run.steps[0].id.clone();
    bots.claim_step_launch(&c3_id).await.unwrap();
    bots.mark_step_running(MarkStepRunningInput {
        step_id: c3_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: c3_id,
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(1),
        usage: Some(TokenUsage {
            input: 10,
            output: 10,
            cached: None,
            reasoning: None,
        }),
        summary: Some("plan".into()),
        error: None,
        diff_stats: None,
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    let awaiting3 = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: rec_run.id.clone(),
            expected_revision: rec_run.revision,
            plan: BotPlan {
                version: 1,
                items: vec![
                    BotPlanItem {
                        id: "01JPLN16300000000000000001".into(),
                        title: "W1 已完成".into(),
                        target_key: "reviewer".into(),
                        prompt: "核对 1".into(),
                        resolved_target: reviewer_target(),
                    },
                    BotPlanItem {
                        id: "01JPLN16300000000000000002".into(),
                        title: "W2 待核实".into(),
                        target_key: "tester".into(),
                        prompt: "核对 2".into(),
                        resolved_target: tester_target(),
                    },
                    BotPlanItem {
                        id: "01JPLN16300000000000000003".into(),
                        title: "W3 未启动".into(),
                        target_key: "reviewer".into(),
                        prompt: "核对 3".into(),
                        resolved_target: reviewer_target(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let exec3 = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: awaiting3.id.clone(),
            expected_revision: awaiting3.revision,
            items: awaiting3
                .plan
                .as_ref()
                .unwrap()
                .items
                .iter()
                .map(|i| BotPlanConfirmItem {
                    id: i.id.clone(),
                    title: i.title.clone(),
                    target_key: i.target_key.clone(),
                    prompt: i.prompt.clone(),
                })
                .collect(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    let rw1 = exec3.steps[1].id.clone();
    let rw2 = exec3.steps[2].id.clone();
    let rw3 = exec3.steps[3].id.clone();
    let quota_with_3_workers = bots.daily_quota_usage(&bot.id).await.unwrap().steps_used;

    // W1 finishes Completed; W2 launches and enters Reconciling; W3 remains Reserved.
    bots.claim_step_launch(&rw1).await.unwrap();
    bots.mark_step_running(MarkStepRunningInput {
        step_id: rw1.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    bots.settle_and_finish_step(SettleStepInput {
        step_id: rw1.clone(),
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(3),
        usage: Some(TokenUsage {
            input: 200,
            output: 100,
            cached: None,
            reasoning: None,
        }),
        summary: Some("W1 保留证据".into()),
        error: None,
        diff_stats: Some(DiffStats {
            files: 2,
            additions: 15,
            deletions: 3,
        }),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    bots.claim_step_launch(&rw2).await.unwrap();
    bots.mark_step_running(MarkStepRunningInput {
        step_id: rw2.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    // block_unstarted_steps blocks ONLY W3 and releases W3's quota reservation.
    let blocked = bots
        .block_unstarted_steps(
            &exec3.id,
            BotReasonCode::ReconciliationPending,
            Some("W2 进入待核实，阻断未启动项"),
        )
        .await
        .unwrap();
    assert_eq!(blocked, 1);
    assert_eq!(
        bots.block_unstarted_steps(&exec3.id, BotReasonCode::ReconciliationPending, None)
            .await
            .unwrap(),
        0,
        "second block_unstarted_steps call must be idempotent"
    );
    assert_eq!(
        bots.get_step(&rw3).await.unwrap().unwrap().status,
        BotStepStatus::Blocked
    );
    assert_eq!(
        bots.get_step(&rw3).await.unwrap().unwrap().reason_code,
        Some(BotReasonCode::ReconciliationPending)
    );
    assert_eq!(
        bots.daily_quota_usage(&bot.id).await.unwrap().steps_used,
        quota_with_3_workers - 1
    );

    // Mark W2 + Run as Reconciling.
    let rec3 = bots
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: exec3.id.clone(),
            expected_revision: None,
            step_ids: vec![rw2.clone()],
            reason_code: BotReasonCode::StopUnverified,
            error: Some("远端停止未证实".into()),
        })
        .await
        .unwrap();
    assert_eq!(rec3.status, BotRunStatus::Reconciling);

    // Invalid revision rejected on touch_reconciling_reprobe & confirm_reconciling_run_stopped.
    assert_eq!(
        bots.touch_reconciling_reprobe(
            &rec3.id,
            rec3.revision + 5,
            BotReasonCode::StopUnverified,
            None,
        )
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::RevisionMismatch)
    );

    // Non-reconciling run rejected with InvalidStateTransition.
    assert_eq!(
        bots.confirm_reconciling_run_stopped(
            braid_protocol::BotRunReconcileInput {
                run_id: reviewed.id.clone(),
                expected_revision: reviewed.revision,
                action: braid_protocol::BotReconcileAction::ConfirmStopped,
            },
            None,
        )
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::InvalidStateTransition)
    );

    // Reprobe keeps Reconciling and bumps revision.
    let reprobed = bots
        .touch_reconciling_reprobe(
            &rec3.id,
            rec3.revision,
            BotReasonCode::StopUnverified,
            Some("再次探活仍无法证实已停"),
        )
        .await
        .unwrap();
    assert_eq!(reprobed.status, BotRunStatus::Reconciling);
    assert_eq!(reprobed.revision, rec3.revision + 1);

    // ConfirmStopped preserves W1 Completed + Diff, settles W2 Interrupted, keeps W3 Blocked,
    // resolves Run to Partial (Unverified), appends RunReconciled + RunInterrupted audits, and releases slot!
    let settled_partial = bots
        .confirm_reconciling_run_stopped(
            braid_protocol::BotRunReconcileInput {
                run_id: reprobed.id.clone(),
                expected_revision: reprobed.revision,
                action: braid_protocol::BotReconcileAction::ConfirmStopped,
            },
            Some("人工确认远端已停"),
        )
        .await
        .unwrap();
    assert_eq!(settled_partial.status, BotRunStatus::Partial);
    assert!(settled_partial.status.has_released_slot());
    let res = settled_partial.result.as_ref().unwrap();
    assert_eq!(res.outcome, BotExecutionOutcome::Partial);
    assert_eq!(res.verification_status, BotVerificationStatus::Unverified);
    assert!(!res.has_verification_evidence);
    assert_eq!(res.diff_stats.files, 2);
    assert_eq!(
        settled_partial
            .steps
            .iter()
            .find(|s| s.id == rw1)
            .unwrap()
            .status,
        BotStepStatus::Completed
    );
    assert_eq!(
        settled_partial
            .steps
            .iter()
            .find(|s| s.id == rw2)
            .unwrap()
            .status,
        BotStepStatus::Interrupted
    );
    assert_eq!(
        settled_partial
            .steps
            .iter()
            .find(|s| s.id == rw3)
            .unwrap()
            .status,
        BotStepStatus::Blocked
    );

    let audits = bots
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            run_id: Some(settled_partial.id.clone()),
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(
        audits
            .iter()
            .any(|a| a.action == BotAuditAction::RunReconciled)
    );
    assert!(
        audits
            .iter()
            .any(|a| a.action == BotAuditAction::RunInterrupted)
    );
    assert!(bots.list_recoverable_runs().await.unwrap().is_empty());
}

#[tokio::test]
async fn wp166_store_reconciling_plan_draft_and_completed_error_cleanup() {
    let dir = TempDir::new().unwrap();
    let store = Store::open_in(dir.path()).await.unwrap();
    store
        .workspaces()
        .insert(&sample_workspace("ws-wp166", "D:/repo/wp166", true, None))
        .await
        .unwrap();
    let bots = store.bots().at(DAY_1_NOON);
    let mut input = sample_bot_input("ws-wp166");
    input.name = "WP-166 Store Bot".into();
    let bot = bots.save_bot(input).await.unwrap();

    // 1. Pre-plan `Reconciling` run (even after a prior cancel attempt set `cancel_requested_at`)
    //    can record a validated plan draft into `AwaitingPlan`, clear stale error/reason/cancel
    //    fields, append BOTH `PlanParsed` and `RunReconciled`, and be confirmed cleanly.
    let plan_run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-wp166-plan-reconcile".into(),
            mode: BotRunMode::Plan,
            goal: "验证 Reconciling -> AwaitingPlan".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: bot.memory_revision.clone(),
            base_commit: "a1b2c3d4".into(),
            base_branch: Some("main".into()),
            coordinator_step_title: "协调规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let coord_id = plan_run.steps[0].id.clone();
    bots.claim_step_launch(&coord_id).await.unwrap();
    bots.mark_step_running(MarkStepRunningInput {
        step_id: coord_id.clone(),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();
    let rec = bots
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: plan_run.id.clone(),
            expected_revision: None,
            step_ids: vec![coord_id.clone()],
            reason_code: BotReasonCode::ReconciliationPending,
            error: Some("断连待核实".into()),
        })
        .await
        .unwrap();
    assert_eq!(rec.status, BotRunStatus::Reconciling);
    assert_eq!(rec.steps[0].error.as_deref(), Some("断连待核实"));

    // Simulate user cancel attempt during SSH disconnect (keeps Reconciling, sets cancel_requested_at).
    let rec_cancelled_intent = bots
        .request_run_cancel(&rec.id, BotReasonCode::UserCancelled)
        .await
        .unwrap()
        .run;
    assert_eq!(rec_cancelled_intent.status, BotRunStatus::Reconciling);

    // Settling coordinator Completed clears stale reconciling error & preserves `bot_runs.revision`!
    let rev_before_step_settle = rec_cancelled_intent.revision;
    let settled_coord = bots
        .settle_and_finish_step(SettleStepInput {
            step_id: coord_id.clone(),
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(5),
            usage: Some(TokenUsage {
                input: 80,
                output: 30,
                cached: None,
                reasoning: None,
            }),
            summary: Some("合法两项计划".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    assert_eq!(settled_coord.step.status, BotStepStatus::Completed);
    assert!(
        settled_coord.step.error.is_none(),
        "settling a reconciling step to Completed must clear stale reconciling error"
    );
    let run_after_step_settle = bots.get_run(&rec.id).await.unwrap().unwrap();
    assert_eq!(
        run_after_step_settle.revision, rev_before_step_settle,
        "settle_and_finish_step must not alter bot_runs.revision"
    );

    // Record plan draft directly from `Reconciling` -> `AwaitingPlan`.
    let awaiting = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: rec.id.clone(),
            expected_revision: rev_before_step_settle,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap();
    assert_eq!(awaiting.status, BotRunStatus::AwaitingPlan);
    assert_eq!(awaiting.revision, rev_before_step_settle + 1);
    assert!(awaiting.reason_code.is_none());
    assert!(awaiting.error.is_none());
    assert_eq!(awaiting.plan.as_ref().unwrap().items.len(), 2);
    assert_eq!(awaiting.steps.len(), 1, "zero workers before confirm");

    let audits = bots
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            run_id: Some(awaiting.id.clone()),
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(
        audits
            .iter()
            .any(|a| a.action == BotAuditAction::PlanParsed)
    );
    assert!(
        audits
            .iter()
            .any(|a| a.action == BotAuditAction::RunReconciled)
    );

    // Subsequent `confirm_plan_and_reserve_workers` succeeds cleanly (stale cancel_requested_at cleared!).
    let exec = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: awaiting.id.clone(),
            expected_revision: awaiting.revision,
            items: sample_confirm_items(),
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;
    assert_eq!(exec.status, BotRunStatus::Executing);
    assert_eq!(exec.steps.len(), 3);

    // 2. Once Workers exist and run enters `Reconciling`, `record_plan_draft` MUST be rejected,
    //    while settling W1 Completed before `confirm_reconciling_run_stopped` preserves W1's
    //    evidence and settles Run to `Partial` without revision conflicts!
    let w1 = exec.steps[1].id.clone();
    let w2 = exec.steps[2].id.clone();
    for wid in [&w1, &w2] {
        bots.claim_step_launch(wid).await.unwrap();
        bots.mark_step_running(MarkStepRunningInput {
            step_id: wid.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    }
    let rec_exec = bots
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: exec.id.clone(),
            expected_revision: None,
            step_ids: vec![w1.clone(), w2.clone()],
            reason_code: BotReasonCode::ReconciliationPending,
            error: Some("双 Worker 待核实".into()),
        })
        .await
        .unwrap();

    assert_eq!(
        bots.record_plan_draft(RecordPlanDraftInput {
            run_id: rec_exec.id.clone(),
            expected_revision: rec_exec.revision,
            plan: sample_plan_draft(),
        })
        .await
        .unwrap_err()
        .bot_reason(),
        Some(BotReasonCode::InvalidStateTransition)
    );

    // Settle W1 as Completed while W2 remains Reconciling -> revision stays identical ->
    // `confirm_reconciling_run_stopped` preserves W1 Completed + interrupts only W2 -> Partial!
    bots.settle_and_finish_step(SettleStepInput {
        step_id: w1.clone(),
        status: BotStepStatus::Completed,
        stop_reason: Some(StopReason::EndTurn),
        reason_code: None,
        after_seq: Some(8),
        usage: Some(TokenUsage {
            input: 150,
            output: 70,
            cached: None,
            reasoning: None,
        }),
        summary: Some("W1 补读完成产出".into()),
        error: None,
        diff_stats: Some(DiffStats {
            files: 1,
            additions: 12,
            deletions: 4,
        }),
        worktree_path: None,
        worktree_branch: None,
    })
    .await
    .unwrap();

    let confirmed = bots
        .confirm_reconciling_run_stopped(
            braid_protocol::BotRunReconcileInput {
                run_id: rec_exec.id.clone(),
                expected_revision: rec_exec.revision,
                action: braid_protocol::BotReconcileAction::ConfirmStopped,
            },
            Some("人工确认 W2 已停"),
        )
        .await
        .unwrap();
    assert_eq!(confirmed.status, BotRunStatus::Partial);
    let w1_final = confirmed.steps.iter().find(|s| s.id == w1).unwrap();
    let w2_final = confirmed.steps.iter().find(|s| s.id == w2).unwrap();
    assert_eq!(w1_final.status, BotStepStatus::Completed);
    assert_eq!(w1_final.summary.as_deref(), Some("W1 补读完成产出"));
    assert!(w1_final.error.is_none());
    assert_eq!(w2_final.status, BotStepStatus::Interrupted);
    let res = confirmed.result.as_ref().unwrap();
    assert_eq!(res.outcome, BotExecutionOutcome::Partial);
    assert_eq!(res.diff_stats.files, 1);
    assert_eq!(res.usage.input_tokens, 230); // coord 80 + W1 150
    assert_eq!(res.usage.output_tokens, 100); // coord 30 + W1 70
}
