//! Tauri IPC command handlers for Braid Bots (contract v1.67 / frozen 13 commands).
//!
//! SSH routing read locks are acquired only around short configuration/validation/intake calls
//! (`bot_save`, `bot_run_start`, `bot_plan_confirm`) and released immediately before background
//! model execution runs.

use std::sync::Arc;

use braid_core::error::Result;
use braid_protocol::{
    BotId, BotMemory, BotMemorySaveInput, BotPlanConfirmInput, BotProfile, BotRun,
    BotRunAcceptInput, BotRunCursor, BotRunId, BotRunPage, BotRunReconcileInput, BotRunStartInput,
    BotSaveInput, BotStopReport, BotSummary,
};
use tauri::State;

use crate::state::AppState;

/// Lists lightweight Bot summaries (never includes `MEMORY.md` body).
///
/// Matches `tauriApi.botList(includeArchived)` → `invoke("bot_list", { includeArchived })`.
#[tauri::command]
pub(super) async fn bot_list(
    state: State<'_, Arc<AppState>>,
    include_archived: Option<bool>,
) -> Result<Vec<BotSummary>> {
    state
        .core()
        .bot_list(include_archived.unwrap_or(false))
        .await
}

/// Loads one Bot profile by ID (never includes `MEMORY.md` body).
///
/// Matches `tauriApi.botGet(botId)` → `invoke("bot_get", { botId })`.
#[tauri::command]
pub(super) async fn bot_get(state: State<'_, Arc<AppState>>, bot_id: BotId) -> Result<BotProfile> {
    state.core().bot_get(&bot_id).await
}

/// Creates, edits, disables, archives, or restores a Bot profile.
///
/// Matches `tauriApi.botSave(input)` → `invoke("bot_save", { input })`.
#[tauri::command]
pub(super) async fn bot_save(
    state: State<'_, Arc<AppState>>,
    input: BotSaveInput,
) -> Result<BotProfile> {
    let _route = state.lock_ssh_routing().await;
    state.core().bot_save(input).await
}

/// Reads `<data_dir>/bots/<botId>/MEMORY.md`.
///
/// Matches `tauriApi.botMemoryGet(botId)` → `invoke("bot_memory_get", { botId })`.
#[tauri::command]
pub(super) async fn bot_memory_get(
    state: State<'_, Arc<AppState>>,
    bot_id: BotId,
) -> Result<BotMemory> {
    state.core().bot_memory_get(&bot_id).await
}

/// Atomically saves or clears `<data_dir>/bots/<botId>/MEMORY.md`.
///
/// Matches `tauriApi.botMemorySave(input)` → `invoke("bot_memory_save", { input })`.
#[tauri::command]
pub(super) async fn bot_memory_save(
    state: State<'_, Arc<AppState>>,
    input: BotMemorySaveInput,
) -> Result<BotMemory> {
    state.core().bot_memory_save(input).await
}

/// Starts (or idempotently replays) a Bot Run and dispatches its coordinator in the background.
///
/// Matches `tauriApi.botRunStart(input)` → `invoke("bot_run_start", { input })`.
/// `_route` is released immediately once Run intake returns (never held across model execution).
#[tauri::command]
pub(super) async fn bot_run_start(
    state: State<'_, Arc<AppState>>,
    input: BotRunStartInput,
) -> Result<BotRun> {
    let _route = state.lock_ssh_routing().await;
    state.core().bot_run_start(input).await
}

/// Paginates a Bot's runs ordered `(createdAt DESC, id DESC)`.
///
/// Matches `tauriApi.botRunList(botId, cursor, limit)` → `invoke("bot_run_list", { botId, cursor, limit })`.
#[tauri::command]
pub(super) async fn bot_run_list(
    state: State<'_, Arc<AppState>>,
    bot_id: BotId,
    cursor: Option<BotRunCursor>,
    limit: Option<u32>,
) -> Result<BotRunPage> {
    state.core().bot_run_list(&bot_id, cursor, limit).await
}

/// Loads one full Bot Run by ID.
///
/// Matches `tauriApi.botRunGet(runId)` → `invoke("bot_run_get", { runId })`.
#[tauri::command]
pub(super) async fn bot_run_get(
    state: State<'_, Arc<AppState>>,
    run_id: BotRunId,
) -> Result<BotRun> {
    state.core().bot_run_get(&run_id).await
}

/// Confirms an `awaitingPlan` Run, reserves all workers atomically, and dispatches in the background.
///
/// Matches `tauriApi.botPlanConfirm(input)` → `invoke("bot_plan_confirm", { input })`.
/// `_route` is released immediately once worker reservation returns (never held across model execution).
#[tauri::command]
pub(super) async fn bot_plan_confirm(
    state: State<'_, Arc<AppState>>,
    input: BotPlanConfirmInput,
) -> Result<BotRun> {
    let _route = state.lock_ssh_routing().await;
    state.core().bot_plan_confirm(input).await
}

/// Cancels one Bot Run idempotently.
///
/// Matches `tauriApi.botRunCancel(runId)` → `invoke("bot_run_cancel", { runId })`.
#[tauri::command]
pub(super) async fn bot_run_cancel(
    state: State<'_, Arc<AppState>>,
    run_id: BotRunId,
) -> Result<BotRun> {
    state.core().bot_run_cancel(&run_id).await
}

/// Cancels all currently active Bot Runs without affecting ordinary non-Bot tasks.
///
/// Matches `tauriApi.botStopAll()` → `invoke("bot_stop_all")`.
#[tauri::command]
pub(super) async fn bot_stop_all(state: State<'_, Arc<AppState>>) -> Result<BotStopReport> {
    state.core().bot_stop_all().await
}

/// Explicitly accepts a `review` Bot Run while preserving execution evidence.
///
/// Matches `tauriApi.botRunAccept(input)` → `invoke("bot_run_accept", { input })`.
#[tauri::command]
pub(super) async fn bot_run_accept(
    state: State<'_, Arc<AppState>>,
    input: BotRunAcceptInput,
) -> Result<BotRun> {
    state.core().bot_run_accept(input).await
}

/// Re-probes or manually confirms stop for a `reconciling` Bot Run (contract v1.67).
///
/// Matches `tauriApi.botRunReconcile(input)` → `invoke("bot_run_reconcile", { input })`.
#[tauri::command]
pub(super) async fn bot_run_reconcile(
    state: State<'_, Arc<AppState>>,
    input: BotRunReconcileInput,
) -> Result<BotRun> {
    state.core().bot_run_reconcile(input).await
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;
    use std::process::Command;
    use std::sync::Arc;
    use std::time::Duration;

    use braid_protocol::{
        ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BotAvatar, BotLimits, BotMemorySaveInput,
        BotPlan, BotPlanConfirmInput, BotPlanConfirmItem, BotPlanItem, BotReasonCode,
        BotReconcileAction, BotRunAcceptInput, BotRunMode, BotRunReconcileInput, BotRunStartInput,
        BotRunStatus, BotSaveInput, BotTarget, ContentBlock, DiffStats, NoticeLevel, Task,
        TaskEvent, TaskStatus,
    };
    use braid_store::{
        CreateBotRunInput, MarkRunReconcilingInput, MarkStepRunningInput, RecordPlanDraftInput,
        StepLaunchClaim, Store,
    };

    use crate::state::AppState;

    const FROZEN_TAURI_COMMANDS: &[&str] = &[
        "bot_list",
        "bot_get",
        "bot_save",
        "bot_memory_get",
        "bot_memory_save",
        "bot_run_start",
        "bot_run_list",
        "bot_run_get",
        "bot_plan_confirm",
        "bot_run_cancel",
        "bot_stop_all",
        "bot_run_accept",
        "bot_run_reconcile",
    ];

    fn init_git_repo(dir: &Path) -> String {
        fs::create_dir_all(dir).expect("create repo dir");
        for args in [
            vec!["init"],
            vec!["config", "user.name", "Braid Desktop Test"],
            vec!["config", "user.email", "desktop-test@braid.local"],
            vec!["config", "commit.gpgsign", "false"],
        ] {
            let out = Command::new("git")
                .current_dir(dir)
                .args(&args)
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        }
        fs::write(dir.join("README.md"), "# Desktop Bot Repo\n").unwrap();
        let add = Command::new("git")
            .current_dir(dir)
            .args(["add", "-A"])
            .output()
            .unwrap();
        assert!(add.status.success());
        let commit = Command::new("git")
            .current_dir(dir)
            .args(["commit", "-m", "init"])
            .output()
            .unwrap();
        assert!(commit.status.success());
        let head = Command::new("git")
            .current_dir(dir)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap();
        assert!(head.status.success());
        String::from_utf8_lossy(&head.stdout).trim().to_owned()
    }

    #[test]
    fn all_13_frozen_bot_commands_are_registered_and_match_tauri_ts() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mod_rs = fs::read_to_string(manifest_dir.join("src/commands/mod.rs")).unwrap();
        let bots_rs = fs::read_to_string(manifest_dir.join("src/commands/bots.rs")).unwrap();
        let tauri_ts = fs::read_to_string(manifest_dir.join("../src/lib/ipc/tauri.ts")).unwrap();

        assert_eq!(FROZEN_TAURI_COMMANDS.len(), 13);
        for cmd in FROZEN_TAURI_COMMANDS {
            assert!(
                mod_rs.contains(&format!("bots::{cmd}")),
                "commands/mod.rs must register bots::{cmd}"
            );
            assert!(
                bots_rs.contains(&format!("async fn {cmd}(")),
                "commands/bots.rs must define #[tauri::command] {cmd}"
            );
            assert!(
                tauri_ts.contains(&format!("invoke(\"{cmd}\"")),
                "tauri.ts must invoke {cmd}"
            );
        }

        // Verify exact parameter names aligning Rust snake_case <-> Tauri JS camelCase keys.
        let param_checks: &[(&str, &[&str])] = &[
            ("bot_list", &["include_archived"]),
            ("bot_get", &["bot_id"]),
            ("bot_save", &["input"]),
            ("bot_memory_get", &["bot_id"]),
            ("bot_memory_save", &["input"]),
            ("bot_run_start", &["input"]),
            ("bot_run_list", &["bot_id", "cursor", "limit"]),
            ("bot_run_get", &["run_id"]),
            ("bot_plan_confirm", &["input"]),
            ("bot_run_cancel", &["run_id"]),
            ("bot_stop_all", &[]),
            ("bot_run_accept", &["input"]),
            ("bot_run_reconcile", &["input"]),
        ];
        assert_eq!(param_checks.len(), 13);
        for (cmd, expected_params) in param_checks {
            let fn_marker = format!("async fn {cmd}(");
            let start = bots_rs.find(&fn_marker).expect("find fn");
            let sig_end = bots_rs[start..].find("-> Result").expect("find Result");
            let signature = &bots_rs[start..start + sig_end];
            for param in *expected_params {
                assert!(
                    signature.contains(&format!("{param}:")),
                    "command {cmd} signature must declare parameter '{param}'"
                );
            }
        }
    }

    #[tokio::test]
    async fn desktop_app_state_drives_all_13_bot_commands_recovery_and_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let repo_dir = dir.path().join("desktop repo 中文");
        let base_commit = init_git_repo(&repo_dir);

        let store = Store::open_in(&data_dir).await.unwrap();
        let state = Arc::new(AppState::initialize(store.clone()).await.unwrap());

        // Ensure `mock` provider is enabled (AppState registers mock in debug/test builds).
        state.core().set_provider_enabled("mock", true);

        let ws = state
            .core()
            .workspace_add(repo_dir.to_str().unwrap())
            .await
            .unwrap();
        assert!(ws.is_git);

        // 1. bot_save (create) + bot_list + bot_get
        let created = {
            let _route = state.lock_ssh_routing().await;
            state
                .core()
                .bot_save(BotSaveInput {
                    id: None,
                    expected_revision: None,
                    name: "桌面交接检查员".into(),
                    avatar: BotAvatar::ClipboardCheck,
                    purpose: "核对桌面命令与恢复流程".into(),
                    rules: "只读核查".into(),
                    workspace_id: ws.id.clone(),
                    coordinator: BotTarget {
                        key: "coordinator".into(),
                        label: Some("协调".into()),
                        provider: "mock".into(),
                        model: None,
                        effort: None,
                    },
                    workers: vec![BotTarget {
                        key: "worker-a".into(),
                        label: Some("执行 A".into()),
                        provider: "mock".into(),
                        model: None,
                        effort: None,
                    }],
                    limits: BotLimits::default(),
                    enabled: true,
                    archived: false,
                })
                .await
                .unwrap()
        };
        assert_eq!(created.revision, 1);

        let list = state.core().bot_list(false).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, created.id);
        let fetched = state.core().bot_get(&created.id).await.unwrap();
        assert_eq!(fetched.name, "桌面交接检查员");

        // 2. bot_memory_get + bot_memory_save
        let empty_mem = state.core().bot_memory_get(&created.id).await.unwrap();
        assert_eq!(empty_mem.revision, BOT_EMPTY_MEMORY_REVISION);
        let saved_mem = state
            .core()
            .bot_memory_save(BotMemorySaveInput {
                bot_id: created.id.clone(),
                markdown: "保留 STATUS.md 给合并者\n".into(),
                expected_revision: empty_mem.revision,
            })
            .await
            .unwrap();
        assert_ne!(saved_mem.revision, BOT_EMPTY_MEMORY_REVISION);

        // 3. bot_run_start (Answer mode via real MockProvider) + bot_run_get + bot_run_list + bot_run_accept
        let started = {
            let _route = state.lock_ssh_routing().await;
            state
                .core()
                .bot_run_start(BotRunStartInput {
                    bot_id: created.id.clone(),
                    request_id: "desktop-req-answer-1".into(),
                    mode: BotRunMode::Answer,
                    goal: "请给出简洁核查结论".into(),
                    expected_profile_revision: created.revision,
                    expected_memory_revision: saved_mem.revision.clone(),
                })
                .await
                .unwrap()
        };
        assert_eq!(started.base_commit, base_commit);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let completed = loop {
            let latest = state.core().bot_run_get(&started.id).await.unwrap();
            if latest.status.has_released_slot() {
                break latest;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "Answer run timed out in status {:?}",
                latest.status
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        };
        assert_eq!(completed.status, BotRunStatus::Review);
        assert!(completed.accepted_at.is_none());

        let page = state
            .core()
            .bot_run_list(&created.id, None, Some(10))
            .await
            .unwrap();
        assert_eq!(page.items.len(), 1);

        let accepted = state
            .core()
            .bot_run_accept(BotRunAcceptInput {
                run_id: completed.id.clone(),
                expected_revision: completed.revision,
            })
            .await
            .unwrap();
        assert_eq!(accepted.status, BotRunStatus::Accepted);
        assert!(accepted.accepted_at.is_some());

        // 4. Seed an awaitingPlan Run, verify bot_plan_confirm rejection on unknown ID,
        //    then verify AppState::initialize preserves awaitingPlan after restart and bot_stop_all cancels it.
        let seeded = store
            .bots()
            .create_or_reuse_run(CreateBotRunInput {
                bot_id: created.id.clone(),
                request_id: "desktop-req-plan-seed".into(),
                mode: BotRunMode::Plan,
                goal: "验证重启保留待确认计划".into(),
                expected_profile_revision: created.revision,
                expected_memory_revision: saved_mem.revision.clone(),
                base_commit: base_commit.clone(),
                base_branch: Some("main".into()),
                coordinator_step_title: "[Bot] 桌面交接检查员 · 任务规划".into(),
                run_id: None,
                coordinator_step_id: None,
                coordinator_task_id: None,
                coordinator_turn_id: None,
            })
            .await
            .unwrap()
            .run;
        let awaiting = store
            .bots()
            .record_plan_draft(RecordPlanDraftInput {
                run_id: seeded.id.clone(),
                expected_revision: seeded.revision,
                plan: BotPlan {
                    version: 1,
                    items: vec![BotPlanItem {
                        id: "plan-item-1".into(),
                        title: "核对交付".into(),
                        target_key: "worker-a".into(),
                        prompt: "逐条检查证据".into(),
                        resolved_target: created.workers[0].clone(),
                    }],
                    confirmed_digest: None,
                    confirmed_at: None,
                },
            })
            .await
            .unwrap();
        assert_eq!(awaiting.status, BotRunStatus::AwaitingPlan);

        // Reject fabricated item ID cleanly through bot_plan_confirm.
        let confirm_err = {
            let _route = state.lock_ssh_routing().await;
            state
                .core()
                .bot_plan_confirm(BotPlanConfirmInput {
                    run_id: awaiting.id.clone(),
                    expected_revision: awaiting.revision,
                    items: vec![BotPlanConfirmItem {
                        id: "fabricated-id".into(),
                        title: "伪造项".into(),
                        target_key: "worker-a".into(),
                        prompt: "不应放行".into(),
                    }],
                })
                .await
                .unwrap_err()
        };
        assert_eq!(confirm_err.code, "conflict");
        assert!(confirm_err.message.contains("[planUnknownItemId]"));

        // Graceful shutdown + restart via AppState::initialize (runs recover_interrupted_tasks -> recover_bots_on_startup).
        state.run_shutdown().await;
        assert_eq!(state.core().bots().active_background_task_count().await, 0);

        let rebooted = Arc::new(AppState::initialize(store.clone()).await.unwrap());
        rebooted.core().set_provider_enabled("mock", true);
        let after_reboot = rebooted.core().bot_run_get(&awaiting.id).await.unwrap();
        assert_eq!(
            after_reboot.status,
            BotRunStatus::AwaitingPlan,
            "valid awaitingPlan run must survive desktop restart"
        );

        // bot_stop_all stops the awaitingPlan run cleanly; bot_run_cancel is idempotent afterwards.
        let stop_report = rebooted.core().bot_stop_all().await.unwrap();
        assert_eq!(stop_report.requested_count, 1);
        assert_eq!(stop_report.unverified_count, 0);
        assert_eq!(stop_report.items[0].run_id, awaiting.id);

        let cancelled = rebooted.core().bot_run_cancel(&awaiting.id).await.unwrap();
        assert_eq!(cancelled.status, BotRunStatus::Cancelled);

        // 5. Command #13: `bot_run_reconcile` (Reprobe keeps unverified reconciling; ConfirmStopped
        //    releases slot so a subsequent `bot_run_start` succeeds cleanly).
        let non_reconcile_err = rebooted
            .core()
            .bot_run_reconcile(BotRunReconcileInput {
                run_id: cancelled.id.clone(),
                expected_revision: cancelled.revision,
                action: BotReconcileAction::ConfirmStopped,
            })
            .await
            .unwrap_err();
        assert_eq!(non_reconcile_err.code, "conflict");
        assert!(
            non_reconcile_err
                .message
                .contains("[invalidStateTransition]")
        );

        let rec_seeded = store
            .bots()
            .create_or_reuse_run(CreateBotRunInput {
                bot_id: created.id.clone(),
                request_id: "desktop-req-reconcile-1".into(),
                mode: BotRunMode::Answer,
                goal: "验证桌面端 bot_run_reconcile 解除待核实占槽".into(),
                expected_profile_revision: created.revision,
                expected_memory_revision: saved_mem.revision.clone(),
                base_commit: base_commit.clone(),
                base_branch: Some("main".into()),
                coordinator_step_title: "[Bot] 桌面交接检查员 · 待核实".into(),
                run_id: None,
                coordinator_step_id: None,
                coordinator_task_id: None,
                coordinator_turn_id: None,
            })
            .await
            .unwrap()
            .run;
        let rec_step = &rec_seeded.steps[0];
        assert!(matches!(
            store.bots().claim_step_launch(&rec_step.id).await.unwrap(),
            StepLaunchClaim::Claimed(_)
        ));
        store
            .bots()
            .mark_step_running(MarkStepRunningInput {
                step_id: rec_step.id.clone(),
                worktree_path: None,
                worktree_branch: None,
            })
            .await
            .unwrap();
        let rec_task_id = rec_step.task_id.clone().unwrap();
        let rec_turn_id = rec_step.turn_id.clone().unwrap();
        store
            .tasks()
            .insert(&Task {
                id: rec_task_id.clone(),
                workspace_id: ws.id.clone(),
                title: "[Bot] 待核实任务".into(),
                provider: "mock".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                status: TaskStatus::Running,
                unread: false,
                cwd: repo_dir.to_string_lossy().into_owned(),
                worktree: None,
                provider_session_id: Some("mock-unverified".into()),
                diff_stats: DiffStats {
                    files: 0,
                    additions: 0,
                    deletions: 0,
                },
                pinned: false,
                archived: false,
                created_at: 1000,
                updated_at: 1000,
                last_event_seq: 0,
                parent: None,
            })
            .await
            .unwrap();
        store
            .turns()
            .insert(&rec_task_id, &rec_turn_id, 1000)
            .await
            .unwrap();
        store
            .events()
            .append(
                &rec_task_id,
                vec![
                    (
                        Some(rec_turn_id.clone()),
                        TaskEvent::TurnStarted {
                            turn_id: rec_turn_id.clone(),
                            content: vec![ContentBlock::Text {
                                text: "unverified step".into(),
                            }],
                        },
                        1000,
                    ),
                    (
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Warning,
                            message: "SSH connection lost".into(),
                        },
                        1010,
                    ),
                ],
            )
            .await
            .unwrap();
        let reconciling_run = store
            .bots()
            .mark_run_reconciling(MarkRunReconcilingInput {
                run_id: rec_seeded.id.clone(),
                expected_revision: Some(rec_seeded.revision),
                step_ids: vec![rec_step.id.clone()],
                reason_code: BotReasonCode::StopUnverified,
                error: Some("无法确认停止状态".into()),
            })
            .await
            .unwrap();
        assert_eq!(reconciling_run.status, BotRunStatus::Reconciling);

        // Wrong revision rejected cleanly with [revisionMismatch].
        let rev_err = rebooted
            .core()
            .bot_run_reconcile(BotRunReconcileInput {
                run_id: reconciling_run.id.clone(),
                expected_revision: reconciling_run.revision + 99,
                action: BotReconcileAction::Reprobe,
            })
            .await
            .unwrap_err();
        assert_eq!(rev_err.code, "conflict");
        assert!(rev_err.message.contains("[revisionMismatch]"));

        // Reprobe while task is still Running without TurnCompleted keeps Reconciling and bumps revision.
        let reprobed = rebooted
            .core()
            .bot_run_reconcile(BotRunReconcileInput {
                run_id: reconciling_run.id.clone(),
                expected_revision: reconciling_run.revision,
                action: BotReconcileAction::Reprobe,
            })
            .await
            .unwrap();
        assert_eq!(reprobed.status, BotRunStatus::Reconciling);
        assert_eq!(reprobed.revision, reconciling_run.revision + 1);

        // ConfirmStopped releases the slot -> Interrupted, then a fresh bot_run_start succeeds!
        let confirmed = rebooted
            .core()
            .bot_run_reconcile(BotRunReconcileInput {
                run_id: reprobed.id.clone(),
                expected_revision: reprobed.revision,
                action: BotReconcileAction::ConfirmStopped,
            })
            .await
            .unwrap();
        assert_eq!(confirmed.status, BotRunStatus::Interrupted);
        assert!(confirmed.status.has_released_slot());

        let after_reconcile_run = {
            let _route = rebooted.lock_ssh_routing().await;
            rebooted
                .core()
                .bot_run_start(BotRunStartInput {
                    bot_id: created.id.clone(),
                    request_id: "desktop-req-after-reconcile".into(),
                    mode: BotRunMode::Answer,
                    goal: "核实解除占槽后的新委托".into(),
                    expected_profile_revision: created.revision,
                    expected_memory_revision: saved_mem.revision.clone(),
                })
                .await
                .unwrap()
        };
        let after_reconcile_done = loop {
            let latest = rebooted
                .core()
                .bot_run_get(&after_reconcile_run.id)
                .await
                .unwrap();
            if latest.status.has_released_slot() {
                break latest;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        };
        assert_eq!(after_reconcile_done.status, BotRunStatus::Review);

        rebooted.run_shutdown().await;
    }
}
