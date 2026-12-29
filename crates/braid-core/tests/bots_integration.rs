//! WP-161 End-to-End Integration, Upgrade/Rollback Drill, Security Matrix & Regression Suite.
//!
//! Covers release gates B1–B6 (`docs/06-bots-plan.md` §5) and `docs/07-bots-design.md` §7–§8
//! against real SQLite (`0009_bots.sql`), real `MEMORY.md` disk storage, real temporary Git
//! repositories/worktrees, real `BraidCore` / `BotRunner` / `BotStepExecutor`, and offline
//! scripted / `MockProvider` providers (zero reliance on logged-in external CLIs or network).

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::BraidCore;
use braid_core::bot_context::{BotMemoryStore, parse_coordinator_plan};
use braid_core::bot_runner::{BotRunnerConfig, BotRunnerFaultHook};
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::ssh::SSH_DISCONNECT_NOTICE;
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BotAuditAction, BotAvatar, BotExecutionOutcome,
    BotLimits, BotMemorySaveInput, BotPendingKind, BotPlanConfirmInput, BotPlanConfirmItem,
    BotReasonCode, BotRun, BotRunAcceptInput, BotRunMode, BotRunStartInput, BotRunStatus,
    BotSaveInput, BotStepKind, BotStepStatus, BotStopOutcome, BotTarget, BotVerificationStatus,
    CompareCandidateInput, ComparisonStatus, ContentBlock, CreateComparisonInput,
    CreateScheduleInput, CreateTaskInput, CreateWorkflowRunInput, DiffStats, Effort, ModelInfo,
    NoticeLevel, PermissionKind, PermissionOption, ProviderCapabilities, ProviderId, ProviderInfo,
    ProviderStatus, ProviderUsage, QuestionAnswer, QuestionItem, QuestionOption, QuestionReplyMode,
    ScheduleNotifyMode, ScheduleRepeatKind, SshHostConfig, StopReason, Task, TaskEvent, TaskStatus,
    TokenUsage, TurnId, WorkflowStageSpec, WorkflowStageStatus, WorkflowTemplateKind, Workspace,
};
use braid_provider_mock::MockProvider;
use braid_store::{
    BotAuditQuery, MS_PER_UTC_DAY, ManualBotClock, MarkStepRunningInput, SettleStepInput,
    StepLaunchClaim, Store, StoreError,
};
use parking_lot::Mutex;
use serde::Deserialize;
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinSet;
use tokio::time::timeout;

// 2026-12-29 12:00:00 UTC
const DAY_1_NOON: i64 = 20_816 * MS_PER_UTC_DAY + 12 * 3_600_000;
// 2026-12-30 00:05:00 UTC
const DAY_2_EARLY: i64 = 20_817 * MS_PER_UTC_DAY + 5 * 60_000;

// ---------------------------------------------------------------------------
// Shared Integration Fixture Loader (`fixtures/bots/integration/**`)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntegrationScenarioFixture {
    bot: ScenarioBotFixture,
    other_project_bot: ScenarioOtherProjectFixture,
    delegation1: ScenarioDelegation1Fixture,
    delegation2: ScenarioDelegation2Fixture,
    adversarial: ScenarioAdversarialFixture,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioBotFixture {
    name: String,
    purpose: String,
    rules: String,
    memory_markdown: String,
    memory_canary: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioOtherProjectFixture {
    name: String,
    purpose: String,
    rules: String,
    memory_canary: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioDelegation1Fixture {
    request_id: String,
    goal: String,
    coordinator_draft_plan: serde_json::Value,
    edited_item1_title: String,
    edited_item1_prompt: String,
    report_canary: String,
    expected_dispatched_workers: usize,
    expected_manual_copy_count: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioDelegation2Fixture {
    request_id: String,
    goal: String,
    switched_coordinator_provider: String,
    switched_coordinator_model: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioAdversarialFixture {
    secret_canary: String,
    malformed_plans: HashMap<String, String>,
    invalid_bot_ids: Vec<String>,
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .parent()
        .expect("workspace root")
        .to_path_buf()
}

fn load_scenario_fixture() -> IntegrationScenarioFixture {
    let path = repo_root().join("fixtures/bots/integration/handoff-inspector-scenario.json");
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read fixture {}: {e}", path.display()));
    serde_json::from_str(&raw).expect("parse handoff-inspector-scenario.json")
}

// ---------------------------------------------------------------------------
// Git & SQLite CLI Helpers (zero new Cargo dependencies)
// ---------------------------------------------------------------------------

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_git_repo(dir: &Path, marker: &str) -> String {
    fs::create_dir_all(dir).expect("create repo dir");
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Braid WP161 Test"]);
    run_git(dir, &["config", "user.email", "wp161@braid.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    run_git(dir, &["config", "commit.gpgsign", "false"]);
    fs::create_dir_all(dir.join("docs/handoff")).unwrap();
    fs::write(dir.join("README.md"), format!("# {marker}\n")).unwrap();
    fs::write(dir.join("docs/STATUS.md"), "# Status Baseline\n").unwrap();
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-m", "initial commit"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

fn list_git_worktree_paths(repo: &Path) -> Vec<PathBuf> {
    let out = run_git(repo, &["worktree", "list", "--porcelain"]);
    out.lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .map(PathBuf::from)
        .collect()
}

/// Runs a small SQLite helper script via `python3` (stdlib `sqlite3`) with `node` (`node:sqlite`)
/// fallback so upgrade/rollback drills execute real SQLite engine commands without adding
/// `rusqlite` to `braid-core/Cargo.toml`.
fn run_sqlite_python(script: &str, args: &[&str]) -> String {
    let out = Command::new("python3")
        .arg("-c")
        .arg(script)
        .args(args)
        .output()
        .expect("python3 must be available for SQLite v0008 upgrade/rollback verification");
    assert!(
        out.status.success(),
        "sqlite python helper failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn build_v0008_database_from_migrations(db_path: &Path, local_repo_path: &Path) {
    let migrations_dir = repo_root().join("crates/braid-store/migrations");
    let seed_sql_path = repo_root().join("fixtures/bots/integration/v0008-seed.sql");
    let script = r#"
import pathlib, sqlite3, sys

db_path, migrations_dir, seed_path, repo_path = sys.argv[1:5]
conn = sqlite3.connect(db_path)
conn.execute("PRAGMA foreign_keys = OFF;")
migration_files = [
    (1, "0001_init.sql"),
    (2, "0002_task_indexes.sql"),
    (3, "0003_search_fts.sql"),
    (4, "0004_ssh_workspaces.sql"),
    (5, "0005_workspace_pinned_archived.sql"),
    (6, "0006_scheduled_tasks.sql"),
    (7, "0007_task_parent.sql"),
    (8, "0008_comparisons.sql"),
]
for version, fname in migration_files:
    sql = (pathlib.Path(migrations_dir) / fname).read_text(encoding="utf-8")
    conn.executescript(sql)
    conn.execute(f"PRAGMA user_version = {version};")

conn.execute("PRAGMA foreign_keys = ON;")
conn.execute("PRAGMA journal_mode = WAL;")
seed_sql = pathlib.Path(seed_path).read_text(encoding="utf-8").replace("__LOCAL_REPO_PATH__", repo_path.replace("'", "''"))
conn.executescript(seed_sql)
# Keep WAL active with a final write so pre-upgrade consistent backup must checkpoint WAL.
conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('wp161WalCanary', '\"wal-committed\"');")
conn.commit()
conn.close()
print("v0008_ready")
"#;
    let out = run_sqlite_python(
        script,
        &[
            db_path.to_str().unwrap(),
            migrations_dir.to_str().unwrap(),
            seed_sql_path.to_str().unwrap(),
            local_repo_path.to_str().unwrap(),
        ],
    );
    assert_eq!(out, "v0008_ready");
}

fn sqlite_checkpoint_and_inspect(db_path: &Path) -> serde_json::Value {
    let script = r#"
import json, sqlite3, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path, timeout=10.0)
busy, log_frames, checkpointed = conn.execute("PRAGMA wal_checkpoint(TRUNCATE);").fetchone()
version = conn.execute("PRAGMA user_version;").fetchone()[0]
integrity = conn.execute("PRAGMA integrity_check;").fetchone()[0]
tables = sorted(r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall())
counts = {}
for t in ["workspaces", "tasks", "turns", "events", "scheduled_tasks", "comparisons", "settings"]:
    if t in tables:
        counts[t] = conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
fts_hits = conn.execute("SELECT COUNT(*) FROM search_messages WHERE search_messages MATCH 'wp161_v8_fts_canary_token'").fetchone()[0] if "search_messages" in tables else 0
wal_canary = conn.execute("SELECT value FROM settings WHERE key='wp161WalCanary'").fetchone()
conn.close()
print(json.dumps({
    "busy": busy,
    "logFrames": log_frames,
    "checkpointed": checkpointed,
    "userVersion": version,
    "integrity": integrity,
    "tables": tables,
    "counts": counts,
    "ftsHits": fts_hits,
    "walCanary": wal_canary[0] if wal_canary else None,
}))
"#;
    let out = run_sqlite_python(script, &[db_path.to_str().unwrap()]);
    serde_json::from_str(&out).expect("parse sqlite inspection json")
}

fn sqlite_set_user_version(db_path: &Path, version: u32) {
    let script = r#"
import sqlite3, sys
db_path, version = sys.argv[1], int(sys.argv[2])
conn = sqlite3.connect(db_path, timeout=10.0)
conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
conn.execute(f"PRAGMA user_version = {version};")
conn.commit()
conn.close()
"#;
    run_sqlite_python(script, &[db_path.to_str().unwrap(), &version.to_string()]);
}

/// Consistent offline backup of `braid.db` (after WAL truncate checkpoint) + optional `bots/` dir.
fn consistent_backup_data_dir(src_data_dir: &Path, dst_backup_dir: &Path) {
    fs::create_dir_all(dst_backup_dir).unwrap();
    let src_db = src_data_dir.join("braid.db");
    let info = sqlite_checkpoint_and_inspect(&src_db);
    assert_eq!(
        info["busy"].as_i64(),
        Some(0),
        "WAL checkpoint must complete with busy=0 before copying DB"
    );
    assert_eq!(info["integrity"].as_str(), Some("ok"));
    fs::copy(&src_db, dst_backup_dir.join("braid.db")).unwrap();

    let src_bots = src_data_dir.join("bots");
    if src_bots.exists() {
        copy_dir_recursive(&src_bots, &dst_backup_dir.join("bots"));
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).unwrap();
        }
    }
}

fn restore_consistent_backup(backup_dir: &Path, target_data_dir: &Path) {
    for suffix in ["braid.db-wal", "braid.db-shm"] {
        let p = target_data_dir.join(suffix);
        if p.exists() {
            fs::remove_file(p).unwrap();
        }
    }
    fs::copy(
        backup_dir.join("braid.db"),
        target_data_dir.join("braid.db"),
    )
    .unwrap();
    let target_bots = target_data_dir.join("bots");
    if target_bots.exists() {
        fs::remove_dir_all(&target_bots).unwrap();
    }
    let backup_bots = backup_dir.join("bots");
    if backup_bots.exists() {
        copy_dir_recursive(&backup_bots, &target_bots);
    }
}

// ---------------------------------------------------------------------------
// Programmable Scripted Offline Provider (zero external CLIs)
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum StepScript {
    Reply {
        text: String,
        usage: Option<TokenUsage>,
        write_file: Option<(String, String)>,
    },
    WaitQuestion {
        request_id: String,
        reply_after: String,
        usage: Option<TokenUsage>,
        write_file: Option<(String, String)>,
        emitted: Arc<Notify>,
    },
    WaitPermission {
        request_id: String,
        reply_after: String,
        usage: Option<TokenUsage>,
        emitted: Arc<Notify>,
    },
    HoldUntilReleased {
        started: Arc<Notify>,
        release: Arc<Semaphore>,
        reply: String,
        usage: Option<TokenUsage>,
        ignore_cancel: bool,
    },
}

struct ControlledProvider {
    id: ProviderId,
    display_name: String,
    queue: Mutex<VecDeque<StepScript>>,
    default_script: Mutex<Option<StepScript>>,
    launch_count: AtomicUsize,
    captured_prompts: Mutex<Vec<String>>,
    captured_cwds: Mutex<Vec<PathBuf>>,
}

impl ControlledProvider {
    fn new(id: &str, display_name: &str) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_owned(),
            display_name: display_name.to_owned(),
            queue: Mutex::new(VecDeque::new()),
            default_script: Mutex::new(None),
            launch_count: AtomicUsize::new(0),
            captured_prompts: Mutex::new(Vec::new()),
            captured_cwds: Mutex::new(Vec::new()),
        })
    }

    fn enqueue(&self, script: StepScript) {
        self.queue.lock().push_back(script);
    }

    fn launches(&self) -> usize {
        self.launch_count.load(Ordering::SeqCst)
    }

    fn captured_prompts(&self) -> Vec<String> {
        self.captured_prompts.lock().clone()
    }

    fn pop_script(&self) -> StepScript {
        if let Some(s) = self.queue.lock().pop_front() {
            return s;
        }
        self.default_script
            .lock()
            .clone()
            .unwrap_or(StepScript::Reply {
                text: "default ok".into(),
                usage: Some(TokenUsage {
                    input: 120,
                    output: 60,
                    cached: None,
                    reasoning: None,
                }),
                write_file: None,
            })
    }
}

struct ArcControlledProvider(Arc<ControlledProvider>);

struct ControlledSession {
    provider: Arc<ControlledProvider>,
    session_id: String,
    spec: SessionSpec,
    sink: EventSink,
    pending_perms: Mutex<HashMap<String, tokio::sync::oneshot::Sender<String>>>,
    pending_questions: Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
    active_cancel: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    ignore_cancel: AtomicBool,
}

#[async_trait]
impl Provider for ArcControlledProvider {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.0.display_name
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.0.id.clone(),
            display_name: self.0.display_name.clone(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0-wp161".into()),
            executable: Some(self.0.id.clone()),
            capabilities: ProviderCapabilities {
                load_session: false,
                set_model: true,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: true,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(vec![])
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let session_id = format!("sess-{}-{}", self.0.id, spec.task_id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: session_id.clone(),
                models: vec![],
                modes: vec![],
                current_model: spec.model.clone(),
                current_mode: spec.mode.clone(),
            },
        );
        Ok(Box::new(ControlledSession {
            provider: Arc::clone(&self.0),
            session_id,
            spec,
            sink,
            pending_perms: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            active_cancel: Mutex::new(None),
            ignore_cancel: AtomicBool::new(false),
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        _provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        self.start(spec, sink).await
    }
}

#[async_trait]
impl ProviderSession for ControlledSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let text = content
            .iter()
            .filter_map(|c| match c {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        self.provider.captured_prompts.lock().push(text);
        self.provider
            .captured_cwds
            .lock()
            .push(self.spec.cwd.clone());
        self.provider.launch_count.fetch_add(1, Ordering::SeqCst);

        let script = self.provider.pop_script();
        let sink = self.sink.clone();
        let cwd = self.spec.cwd.clone();
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
        *self.active_cancel.lock() = Some(cancel_tx);
        self.ignore_cancel.store(false, Ordering::SeqCst);

        match script {
            StepScript::Reply {
                text,
                usage,
                write_file,
            } => {
                tokio::spawn(async move {
                    if let Some((rel, body)) = write_file {
                        let p = cwd.join(rel);
                        if let Some(parent) = p.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        let _ = fs::write(p, body);
                    }
                    let item_id = format!("msg-{turn_id}");
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDelta {
                            item_id: item_id.clone(),
                            text,
                        },
                    );
                    sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage,
                            duration_ms: 20,
                        },
                    );
                });
            }
            StepScript::WaitQuestion {
                request_id,
                reply_after,
                usage,
                write_file,
                emitted,
            } => {
                let (q_tx, q_rx) = tokio::sync::oneshot::channel();
                self.pending_questions
                    .lock()
                    .insert(request_id.clone(), q_tx);
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::QuestionRequested {
                            request_id: request_id.clone(),
                            item_id: Some(format!("q-item-{turn_id}")),
                            title: Some("核对范围确认".into()),
                            mode: QuestionReplyMode::BlockingRpc,
                            questions: vec![QuestionItem {
                                id: "q1".into(),
                                header: Some("核对范围".into()),
                                prompt: "是否仅检查当前工作包交接证据？".into(),
                                options: vec![QuestionOption {
                                    id: "current_only".into(),
                                    label: "仅检查当前工作包".into(),
                                    description: None,
                                    recommended: true,
                                }],
                                multi_select: false,
                                allow_other: false,
                                is_secret: false,
                            }],
                        },
                    );
                    emitted.notify_waiters();

                    tokio::select! {
                        _ = &mut cancel_rx => {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::Cancelled,
                                    usage: None,
                                    duration_ms: 15,
                                },
                            );
                        }
                        res = q_rx => {
                            if res.is_ok() {
                                if let Some((rel, body)) = write_file {
                                    let p = cwd.join(rel);
                                    if let Some(parent) = p.parent() {
                                        let _ = fs::create_dir_all(parent);
                                    }
                                    let _ = fs::write(p, body);
                                }
                                let item_id = format!("msg-{turn_id}");
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: item_id.clone(),
                                        text: reply_after,
                                    },
                                );
                                sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::TurnCompleted {
                                        turn_id,
                                        stop_reason: StopReason::EndTurn,
                                        usage,
                                        duration_ms: 45,
                                    },
                                );
                            }
                        }
                    }
                });
            }
            StepScript::WaitPermission {
                request_id,
                reply_after,
                usage,
                emitted,
            } => {
                let (p_tx, p_rx) = tokio::sync::oneshot::channel();
                self.pending_perms.lock().insert(request_id.clone(), p_tx);
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::PermissionRequested {
                            request_id: request_id.clone(),
                            item_id: None,
                            title: "执行只读核对命令".into(),
                            detail: Some("git status --short".into()),
                            options: vec![
                                PermissionOption {
                                    id: "allow".into(),
                                    label: "Allow".into(),
                                    kind: PermissionKind::AllowOnce,
                                },
                                PermissionOption {
                                    id: "deny".into(),
                                    label: "Deny".into(),
                                    kind: PermissionKind::RejectOnce,
                                },
                            ],
                        },
                    );
                    emitted.notify_waiters();

                    tokio::select! {
                        _ = &mut cancel_rx => {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::Cancelled,
                                    usage: None,
                                    duration_ms: 15,
                                },
                            );
                        }
                        res = p_rx => {
                            if res.is_ok() {
                                let item_id = format!("msg-{turn_id}");
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::MessageDelta {
                                        item_id: item_id.clone(),
                                        text: reply_after,
                                    },
                                );
                                sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                                sink.emit(
                                    Some(turn_id.clone()),
                                    TaskEvent::TurnCompleted {
                                        turn_id,
                                        stop_reason: StopReason::EndTurn,
                                        usage,
                                        duration_ms: 35,
                                    },
                                );
                            }
                        }
                    }
                });
            }
            StepScript::HoldUntilReleased {
                started,
                release,
                reply,
                usage,
                ignore_cancel,
            } => {
                self.ignore_cancel.store(ignore_cancel, Ordering::SeqCst);
                tokio::spawn(async move {
                    started.notify_waiters();
                    tokio::select! {
                        _ = &mut cancel_rx => {
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::Cancelled,
                                    usage: None,
                                    duration_ms: 15,
                                },
                            );
                        }
                        permit = release.acquire_owned() => {
                            let _permit = permit;
                            let item_id = format!("msg-{turn_id}");
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::MessageDelta {
                                    item_id: item_id.clone(),
                                    text: reply,
                                },
                            );
                            sink.emit(Some(turn_id.clone()), TaskEvent::MessageDone { item_id });
                            sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::TurnCompleted {
                                    turn_id,
                                    stop_reason: StopReason::EndTurn,
                                    usage,
                                    duration_ms: 40,
                                },
                            );
                        }
                    }
                });
            }
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if self.ignore_cancel.load(Ordering::SeqCst) {
            return Ok(());
        }
        if let Some(tx) = self.active_cancel.lock().take() {
            let _ = tx.send(());
        }
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        if let Some(tx) = self.pending_perms.lock().remove(request_id) {
            let _ = tx.send(option_id.to_owned());
        }
        Ok(())
    }

    async fn respond_question(
        &self,
        request_id: &str,
        _answers: Vec<QuestionAnswer>,
        _dismissed: bool,
    ) -> Result<()> {
        if let Some(tx) = self.pending_questions.lock().remove(request_id) {
            let _ = tx.send(());
        }
        Ok(())
    }

    async fn set_model(&self, _model_id: &str) -> Result<()> {
        Ok(())
    }

    async fn set_mode(&self, _mode_id: &str) -> Result<()> {
        Ok(())
    }

    async fn set_effort(&self, _effort: Option<Effort>) -> Result<()> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        self.cancel().await
    }
}

// ---------------------------------------------------------------------------
// Fault Hook & Polling Helpers
// ---------------------------------------------------------------------------

struct ToggleFaultHook {
    skip_spawn_coord: AtomicBool,
    skip_finalize_coord: AtomicBool,
    skip_spawn_workers: AtomicBool,
    skip_finalize_workers: AtomicBool,
}

impl ToggleFaultHook {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            skip_spawn_coord: AtomicBool::new(false),
            skip_finalize_coord: AtomicBool::new(false),
            skip_spawn_workers: AtomicBool::new(false),
            skip_finalize_workers: AtomicBool::new(false),
        })
    }
}

impl BotRunnerFaultHook for ToggleFaultHook {
    fn should_spawn_coordinator(&self, _run: &BotRun) -> bool {
        !self.skip_spawn_coord.load(Ordering::SeqCst)
    }
    fn should_finalize_coordinator(&self, _run_id: &str) -> bool {
        !self.skip_finalize_coord.load(Ordering::SeqCst)
    }
    fn should_spawn_workers(&self, _run: &BotRun) -> bool {
        !self.skip_spawn_workers.load(Ordering::SeqCst)
    }
    fn should_finalize_workers(&self, _run_id: &str) -> bool {
        !self.skip_finalize_workers.load(Ordering::SeqCst)
    }
}

async fn wait_for_run_status(
    core: &BraidCore,
    run_id: &str,
    expected: &[BotRunStatus],
    limit: Duration,
) -> BotRun {
    timeout(limit, async {
        loop {
            let run = core
                .bot_run_get(&run_id.to_owned())
                .await
                .expect("bot_run_get");
            if expected.contains(&run.status) {
                return run;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for run {run_id} to reach {expected:?}"))
}

async fn wait_for_task_status(
    core: &BraidCore,
    task_id: &str,
    expected: &[TaskStatus],
    limit: Duration,
) -> Task {
    timeout(limit, async {
        loop {
            let task = core.task_get(task_id).await.expect("task_get");
            if expected.contains(&task.status) {
                return task;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for task {task_id} to reach {expected:?}"))
}

fn target(key: &str, provider: &str, model: Option<&str>) -> BotTarget {
    BotTarget {
        key: key.to_owned(),
        label: Some(key.to_owned()),
        provider: provider.to_owned(),
        model: model.map(str::to_owned),
        effort: Some(Effort::High),
    }
}

async fn register_local_workspace(store: &Store, id: &str, name: &str, path: &Path) -> Workspace {
    let ws = Workspace {
        id: id.to_owned(),
        name: name.to_owned(),
        path: path.to_string_lossy().into_owned(),
        ssh_host_id: None,
        is_git: true,
        default_provider: Some("agy".into()),
        pinned: false,
        archived: false,
        created_at: DAY_1_NOON,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&ws).await.expect("insert ws");
    ws
}

// ===========================================================================
// TEST 1: Real-Core Two-Delegation Handoff Inspector Loop, Restart & Isolation
// ===========================================================================

#[tokio::test]
async fn handoff_inspector_two_delegations_real_core_restart_and_project_isolation() {
    let scenario = load_scenario_fixture();
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    // Use CJK & space path to enforce path compatibility rule.
    let repo_alpha = tmp.path().join("项目 Alpha 仓库");
    let repo_beta = tmp.path().join("项目 Beta 仓库");
    let base_commit_alpha = init_git_repo(&repo_alpha, "Braid Alpha");
    let _base_commit_beta = init_git_repo(&repo_beta, "Erow Beta");

    // Place an uncommitted dirty file in main working tree; Bot must NEVER read/modify main dir.
    let dirty_file = repo_alpha.join("UNCOMMITTED_DIRTY.txt");
    fs::write(&dirty_file, "user-local-uncommitted-draft\n").unwrap();

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git binary required");
    let store = Store::open_in(&data_dir).await.expect("open v0009 store");
    let ws_alpha = register_local_workspace(&store, "ws-alpha", "Braid", &repo_alpha).await;
    let ws_beta = register_local_workspace(&store, "ws-beta", "erow-api", &repo_beta).await;

    let worktrees_dir = tmp.path().join("worktrees");
    let cfg = BotRunnerConfig {
        clock: Some(clock.clone()),
        liveness_poll_interval: Duration::from_millis(20),
        ..Default::default()
    };
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(worktrees_dir.clone()),
        cfg.clone(),
    );

    let agy = ControlledProvider::new("agy", "Antigravity (agy)");
    let codex = ControlledProvider::new("codex", "Codex");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&agy))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&codex))));
    // Worker 2 uses the real in-process `MockProvider` (distinct second provider!).
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    // 1. Create "交接检查员" Bot & persist project memory to real `MEMORY.md`.
    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: scenario.bot.name.clone(),
            avatar: BotAvatar::ClipboardCheck,
            purpose: scenario.bot.purpose.clone(),
            rules: scenario.bot.rules.clone(),
            workspace_id: ws_alpha.id.clone(),
            coordinator: target("coordinator", "agy", Some("gemini-4-neon")),
            workers: vec![
                target("reviewer", "codex", Some("gpt-5.3-codex")),
                target("tester", "mock", Some("mock-fast")),
            ],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .expect("create handoff inspector bot");
    assert_eq!(bot.memory_revision, BOT_EMPTY_MEMORY_REVISION);

    // Confirm bot_list returns lightweight summaries (no markdown body).
    let summaries = core.bot_list(false).await.unwrap();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].memory_revision, BOT_EMPTY_MEMORY_REVISION);

    let mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: scenario.bot.memory_markdown.clone(),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .expect("save MEMORY.md");
    assert_ne!(mem.revision, BOT_EMPTY_MEMORY_REVISION);
    let disk_memory = data_dir.join("bots").join(&bot.id).join("MEMORY.md");
    assert!(disk_memory.is_file(), "MEMORY.md must be persisted on disk");
    assert_eq!(
        fs::read_to_string(&disk_memory).unwrap(),
        scenario.bot.memory_markdown
    );

    // 2. Delegation 1 (Plan mode): Coordinator suggests 3 items -> 0 workers before confirmation!
    agy.enqueue(StepScript::Reply {
        text: serde_json::to_string(&scenario.delegation1.coordinator_draft_plan).unwrap(),
        usage: Some(TokenUsage {
            input: 1200,
            output: 260,
            cached: Some(300),
            reasoning: Some(60),
        }),
        write_file: None,
    });

    let run1_started = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: scenario.delegation1.request_id.clone(),
            mode: BotRunMode::Plan,
            goal: scenario.delegation1.goal.clone(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .expect("start delegation 1");

    let run1_plan = wait_for_run_status(
        &core,
        &run1_started.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(run1_plan.base_commit, base_commit_alpha);
    assert_eq!(
        run1_plan
            .steps
            .iter()
            .filter(|s| s.kind == BotStepKind::Worker)
            .count(),
        0,
        "Zero Worker tasks may exist before user confirmation"
    );
    let draft_plan = run1_plan.plan.as_ref().expect("draft plan");
    assert_eq!(draft_plan.items.len(), 3);

    // Verify coordinator prompt received saved memory canary.
    assert!(
        agy.captured_prompts()
            .last()
            .unwrap()
            .contains(&scenario.bot.memory_canary),
        "Delegation 1 coordinator must receive saved memory"
    );

    // 3. Edit item 1 & delete item 3 -> Confirm 2 workers (Worker 1 codex waits Question, Worker 2 MockProvider finishes independently!).
    let q_emitted = Arc::new(Notify::new());
    codex.enqueue(StepScript::WaitQuestion {
        request_id: "q-wp161-reviewer".into(),
        reply_after: format!(
            "已完成 WP-152 交接核对（含独占发现 {}），未修改 docs/STATUS.md。",
            scenario.delegation1.report_canary
        ),
        usage: Some(TokenUsage {
            input: 2100,
            output: 440,
            cached: Some(500),
            reasoning: Some(90),
        }),
        write_file: Some((
            "docs/handoff/wp161-review-notes.md".into(),
            "# Review Notes\n- Verified evidence\n- STATUS untouched\n".into(),
        )),
        emitted: Arc::clone(&q_emitted),
    });

    let confirm_items = vec![
        BotPlanConfirmItem {
            id: draft_plan.items[0].id.clone(),
            title: scenario.delegation1.edited_item1_title.clone(),
            target_key: "reviewer".into(),
            prompt: scenario.delegation1.edited_item1_prompt.clone(),
        },
        BotPlanConfirmItem {
            id: draft_plan.items[1].id.clone(),
            title: draft_plan.items[1].title.clone(),
            target_key: "tester".into(),
            prompt: draft_plan.items[1].prompt.clone(),
        },
    ];
    let run1_exec = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: run1_plan.id.clone(),
            expected_revision: run1_plan.revision,
            items: confirm_items,
        })
        .await
        .expect("confirm edited 2-item plan");
    assert_eq!(run1_exec.status, BotRunStatus::Executing);

    // Wait until Worker 1 emits interactive question AND Worker 2 (MockProvider) already finished!
    timeout(Duration::from_secs(10), q_emitted.notified())
        .await
        .expect("worker 1 question emitted");

    let mid_run = timeout(Duration::from_secs(10), async {
        loop {
            let r = core.bot_run_get(&run1_plan.id).await.unwrap();
            let w1 = r.steps.iter().find(|s| s.ordinal == 1).unwrap();
            let w2 = r.steps.iter().find(|s| s.ordinal == 2).unwrap();
            if w1.status == BotStepStatus::WaitingQuestion && w2.status == BotStepStatus::Completed
            {
                break r;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect(
        "Worker 2 (MockProvider) must complete without blocking while Worker 1 awaits Question",
    );

    // Verify unified pending action tuple matches QuestionBroker exactly for dedup!
    let pending_qs = core.question_list_pending().await.unwrap();
    assert_eq!(pending_qs.len(), 1);
    let summaries_mid = core.bot_list(false).await.unwrap();
    let bot_q_action = summaries_mid[0]
        .pending_actions
        .iter()
        .find(|a| a.kind == BotPendingKind::Question)
        .expect("bot_list must expose WaitingQuestion pending action");
    assert_eq!(
        bot_q_action.task_id.as_deref(),
        Some(pending_qs[0].task_id.as_str())
    );
    assert_eq!(
        bot_q_action.request_id.as_deref(),
        Some(pending_qs[0].request_id.as_str())
    );
    assert!(bot_q_action.turn_id.is_some());

    // Answer Worker 1's question -> Run 1 completes into Review.
    core.question_respond(
        &pending_qs[0].task_id,
        &pending_qs[0].request_id,
        vec![QuestionAnswer {
            question_id: "q1".into(),
            selected_option_ids: vec!["current_only".into()],
            selected_labels: vec!["仅检查当前工作包".into()],
            custom_text: None,
        }],
        false,
    )
    .await
    .expect("respond to worker 1 question");

    let run1_review = wait_for_run_status(
        &core,
        &run1_plan.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;

    let workers: Vec<_> = run1_review
        .steps
        .iter()
        .filter(|s| s.kind == BotStepKind::Worker)
        .collect();
    assert_eq!(
        workers.len(),
        scenario.delegation1.expected_dispatched_workers
    );
    assert_eq!(scenario.delegation1.expected_manual_copy_count, 0);
    assert_eq!(codex.launches(), 1, "Worker 1 dispatched exactly once");
    assert_ne!(
        workers[0].target.provider, workers[1].target.provider,
        "Two workers must use two distinct providers (codex vs mock)"
    );

    // Verify isolated Git worktrees anchored on identical `base_commit`, and main working dir untouched!
    let wt1 = PathBuf::from(workers[0].worktree_path.as_ref().unwrap());
    let wt2 = PathBuf::from(workers[1].worktree_path.as_ref().unwrap());
    assert_ne!(wt1, wt2);
    assert_ne!(wt1, repo_alpha);
    assert_ne!(wt2, repo_alpha);
    assert_ne!(workers[0].worktree_branch, workers[1].worktree_branch);
    assert_eq!(run_git(&wt1, &["rev-parse", "HEAD"]), base_commit_alpha);
    assert_eq!(run_git(&wt2, &["rev-parse", "HEAD"]), base_commit_alpha);
    assert!(!wt1.join("UNCOMMITTED_DIRTY.txt").exists());
    assert!(!wt2.join("UNCOMMITTED_DIRTY.txt").exists());
    assert!(
        !repo_alpha
            .join("docs/handoff/wp161-review-notes.md")
            .exists()
    );
    assert_eq!(
        fs::read_to_string(&dirty_file).unwrap(),
        "user-local-uncommitted-draft\n"
    );
    assert_eq!(
        fs::read_to_string(repo_alpha.join("docs/STATUS.md")).unwrap(),
        "# Status Baseline\n"
    );
    assert!(
        workers[0]
            .diff_stats
            .as_ref()
            .is_some_and(|d| d.files >= 1 && d.additions >= 3),
        "Worker 1 isolated worktree edit must show up in diff stats"
    );

    let result1 = run1_review.result.as_ref().expect("run 1 result");
    assert_eq!(result1.outcome, BotExecutionOutcome::Succeeded);
    assert_eq!(
        result1.verification_status,
        BotVerificationStatus::Unverified
    );
    assert!(!result1.has_verification_evidence);
    assert!(run1_review.accepted_at.is_none());

    // 4. Takeover in original session (Turn 2) must NEVER overwrite Run 1's persisted result!
    let w1_task_id = workers[0].task_id.clone().unwrap();
    let w1_summary_before = workers[0].summary.clone();
    codex.enqueue(StepScript::Reply {
        text: "用户在原会话手动追问的 Turn 2 回复，不应污染原 Run 1 结果。".into(),
        usage: Some(TokenUsage {
            input: 300,
            output: 90,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let _turn2 = core
        .task_prompt(
            &w1_task_id,
            vec![ContentBlock::Text {
                text: "在原会话里补充问一个细节".into(),
            }],
        )
        .await
        .expect("follow-up prompt in original session");
    wait_for_task_status(
        &core,
        &w1_task_id,
        &[TaskStatus::Idle],
        Duration::from_secs(5),
    )
    .await;

    let run1_after_takeover = core.bot_run_get(&run1_plan.id).await.unwrap();
    assert_eq!(
        run1_after_takeover.steps[1].summary, w1_summary_before,
        "Original session takeover must not overwrite original Run step summary"
    );

    // 5. Explicit user acceptance remains strictly independent from `Unverified` script verification.
    let run1_accepted = core
        .bot_run_accept(BotRunAcceptInput {
            run_id: run1_after_takeover.id.clone(),
            expected_revision: run1_after_takeover.revision,
        })
        .await
        .expect("accept delegation 1");
    assert_eq!(run1_accepted.status, BotRunStatus::Accepted);
    assert!(run1_accepted.accepted_at.is_some());
    assert_eq!(
        run1_accepted.result.as_ref().unwrap().verification_status,
        BotVerificationStatus::Unverified,
        "Explicit user acceptance must NEVER fake script verification status"
    );
    assert!(
        !run1_accepted
            .result
            .as_ref()
            .unwrap()
            .has_verification_evidence
    );

    // 6. Simulate app restart (shutdown + reopen same data_dir), switch coordinator model -> Delegation 2!
    core.shutdown().await;
    drop(core);
    drop(store);

    let store2 = Store::open_in(&data_dir).await.expect("reopen store");
    let core2 = BraidCore::with_bot_runner_config(
        store2.clone(),
        Some(git.clone()),
        Some(worktrees_dir),
        cfg,
    );
    core2
        .recover_interrupted_tasks()
        .await
        .expect("recover tasks");
    let rec_report = core2.recover_bots_on_startup().await.expect("recover bots");
    assert_eq!(rec_report.scanned_runs, 0);

    let agy2 = ControlledProvider::new("agy", "Antigravity (agy)");
    let codex2 = ControlledProvider::new("codex", "Codex");
    core2.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&agy2))));
    core2.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&codex2))));
    core2.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    let loaded_bot = core2.bot_get(&bot.id).await.unwrap();
    let switched_bot = core2
        .bot_save(BotSaveInput {
            id: Some(loaded_bot.id.clone()),
            expected_revision: Some(loaded_bot.revision),
            name: loaded_bot.name.clone(),
            avatar: loaded_bot.avatar,
            purpose: loaded_bot.purpose.clone(),
            rules: loaded_bot.rules.clone(),
            workspace_id: loaded_bot.workspace_id.clone(),
            coordinator: target(
                "coordinator",
                &scenario.delegation2.switched_coordinator_provider,
                Some(&scenario.delegation2.switched_coordinator_model),
            ),
            workers: loaded_bot.workers.clone(),
            limits: loaded_bot.limits.clone(),
            enabled: true,
            archived: false,
        })
        .await
        .expect("switch coordinator model after restart");

    codex2.enqueue(StepScript::Reply {
        text: "已核对 WP-153 交接文档，列出缺失证据并保持 STATUS 未改。".into(),
        usage: Some(TokenUsage {
            input: 1350,
            output: 310,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let run2_started = core2
        .bot_run_start(BotRunStartInput {
            bot_id: switched_bot.id.clone(),
            request_id: scenario.delegation2.request_id.clone(),
            mode: BotRunMode::Answer,
            goal: scenario.delegation2.goal.clone(),
            expected_profile_revision: switched_bot.revision,
            expected_memory_revision: switched_bot.memory_revision.clone(),
        })
        .await
        .expect("start delegation 2 after restart & coordinator switch");

    let run2_review = wait_for_run_status(
        &core2,
        &run2_started.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(run2_review.memory_revision, mem.revision);
    assert_eq!(
        run2_review.steps.len(),
        1,
        "Direct answer mode runs strictly 1 coordinator task"
    );

    let d2_prompt = codex2.captured_prompts().last().cloned().unwrap();
    assert!(
        d2_prompt.contains(&scenario.bot.memory_canary),
        "Saved memory MUST remain active after restart and switching coordinator model"
    );
    assert!(
        !d2_prompt.contains(&scenario.delegation1.report_canary),
        "Previous delegation report MUST NOT be automatically injected into new delegation"
    );

    // 7. Cross-project Bot isolation: Bot on Project B must see zero memory from Project A.
    let bot_beta = core2
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: scenario.other_project_bot.name.clone(),
            avatar: BotAvatar::Search,
            purpose: scenario.other_project_bot.purpose.clone(),
            rules: scenario.other_project_bot.rules.clone(),
            workspace_id: ws_beta.id.clone(),
            coordinator: target("coordinator", "agy", Some("gemini-4-neon")),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .expect("create project B bot");
    let beta_mem_initial = core2.bot_memory_get(&bot_beta.id).await.unwrap();
    assert!(beta_mem_initial.markdown.is_empty());
    assert_eq!(beta_mem_initial.revision, BOT_EMPTY_MEMORY_REVISION);

    let beta_mem = core2
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot_beta.id.clone(),
            markdown: format!("{}\n", scenario.other_project_bot.memory_canary),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    agy2.enqueue(StepScript::Reply {
        text: "erow-api 检查完成".into(),
        usage: Some(TokenUsage {
            input: 400,
            output: 120,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let run_beta = core2
        .bot_run_start(BotRunStartInput {
            bot_id: bot_beta.id.clone(),
            request_id: "01JWP161BETA00000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "检查 erow-api 契约".into(),
            expected_profile_revision: bot_beta.revision,
            expected_memory_revision: beta_mem.revision,
        })
        .await
        .unwrap();
    wait_for_run_status(
        &core2,
        &run_beta.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;

    let beta_prompt = agy2.captured_prompts().last().cloned().unwrap();
    assert!(beta_prompt.contains(&scenario.other_project_bot.memory_canary));
    assert!(
        !beta_prompt.contains(&scenario.bot.memory_canary),
        "Project A memory must NEVER leak into Project B"
    );
    assert!(
        !beta_prompt.contains(&scenario.delegation1.report_canary),
        "Project A report must NEVER leak into Project B"
    );
    assert!(
        !core2
            .bot_memory_get(&bot.id)
            .await
            .unwrap()
            .markdown
            .contains(&scenario.other_project_bot.memory_canary)
    );

    let _ = mid_run;
    core2.shutdown().await;
}

// ===========================================================================
// TEST 2: Real 0008 -> 0009 Upgrade, Consistent Backup Rollback & Future Guard
// ===========================================================================

#[tokio::test]
async fn upgrade_0008_to_0009_consistent_backup_rollback_drill_and_future_schema_guard() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let backup_v8_dir = tmp.path().join("backup-v8");
    let archive_v9_dir = tmp.path().join("archive-v9");
    let repo_v8 = tmp.path().join("repo-v8-upgrade");
    let _base_commit = init_git_repo(&repo_v8, "Upgrade Drill Repo");
    fs::create_dir_all(&data_dir).unwrap();

    let db_path = data_dir.join("braid.db");
    build_v0008_database_from_migrations(&db_path, &repo_v8);

    // 1. Pre-upgrade consistent backup (WAL checkpointed with busy=0).
    let pre_info = sqlite_checkpoint_and_inspect(&db_path);
    assert_eq!(pre_info["userVersion"].as_i64(), Some(8));
    assert_eq!(pre_info["walCanary"].as_str(), Some("\"wal-committed\""));
    assert_eq!(pre_info["ftsHits"].as_i64(), Some(1));
    consistent_backup_data_dir(&data_dir, &backup_v8_dir);

    // 2. Upgrade 0008 -> 0009 via real Store & BraidCore; verify zero corruption on every existing table.
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.expect("upgrade 0008->0009");
    let core = BraidCore::with_worktree_root(
        store.clone(),
        Some(git.clone()),
        tmp.path().join("worktrees"),
    );

    let upgraded_info = sqlite_checkpoint_and_inspect(&db_path);
    assert_eq!(upgraded_info["userVersion"].as_i64(), Some(9));
    assert_eq!(upgraded_info["integrity"].as_str(), Some("ok"));
    for tbl in ["bots", "bot_runs", "bot_steps", "bot_audit"] {
        assert!(
            upgraded_info["tables"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str() == Some(tbl)),
            "upgraded DB must contain {tbl}"
        );
    }

    assert_eq!(
        store
            .workspaces()
            .get("ws-v8-local")
            .await
            .unwrap()
            .unwrap()
            .name,
        "Braid 历史项目"
    );
    assert_eq!(
        store
            .workspaces()
            .get("ws-v8-remote")
            .await
            .unwrap()
            .unwrap()
            .ssh_host_id
            .as_deref(),
        Some("ssh-lab-1")
    );
    assert_eq!(
        store
            .tasks()
            .get("task-v8-main")
            .await
            .unwrap()
            .unwrap()
            .title,
        "历史主任务 v0008"
    );
    assert!(
        store
            .tasks()
            .get("task-v8-fork")
            .await
            .unwrap()
            .unwrap()
            .parent
            .is_some()
    );
    assert_eq!(
        store.turns().list_by_task("task-v8-main").await.unwrap()[0]
            .usage
            .as_ref()
            .unwrap()
            .input,
        620
    );
    assert_eq!(
        store
            .events()
            .after("task-v8-main", 0, 10)
            .await
            .unwrap()
            .len(),
        1
    );
    let fts_hits = store
        .search("wp161_v8_fts_canary_token", Some("ws-v8-local"), Some(10))
        .await
        .unwrap();
    assert_eq!(fts_hits.len(), 1);
    assert_eq!(fts_hits[0].task_id, "task-v8-main");
    assert_eq!(
        store
            .schedules()
            .get("sched-v8-1")
            .await
            .unwrap()
            .unwrap()
            .title,
        "历史每日巡检"
    );
    assert_eq!(
        store
            .schedules()
            .list_runs("sched-v8-1", None)
            .await
            .unwrap()
            .len(),
        1
    );
    let cmp = store.comparisons().get("cmp-v8-1").await.unwrap().unwrap();
    assert_eq!(cmp.status, ComparisonStatus::Adopted);
    assert_eq!(cmp.entries.len(), 2);
    let wfs = core.workflow_list().await.unwrap();
    assert_eq!(wfs.len(), 1);
    assert_eq!(wfs[0].id, "wf-v8-1");
    assert_eq!(store.settings().get().await.unwrap().font_size, 15);

    // 3. Use Bots on v0009 (creating a real isolated Git Worktree + active run to exercise §8 rollback).
    let agy = ControlledProvider::new("agy", "Antigravity (agy)");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&agy))));

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "升级演练 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "验证升级后运行与回退演练".into(),
            rules: "仅用于回退演练".into(),
            workspace_id: "ws-v8-local".into(),
            coordinator: target("coordinator", "agy", None),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: "v0009 新增记忆内容\n".into(),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    let started = Arc::new(Notify::new());
    let release = Arc::new(Semaphore::new(0));
    agy.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&started),
        release: Arc::clone(&release),
        reply: "held".into(),
        usage: None,
        ignore_cancel: false,
    });
    let active_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161UPG000000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "演练回退前的活动委托".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("active run started");

    let run_snapshot = core.bot_run_get(&active_run.id).await.unwrap();
    let created_wt_path = PathBuf::from(run_snapshot.steps[0].worktree_path.as_ref().unwrap());
    let created_wt_branch = run_snapshot.steps[0].worktree_branch.clone().unwrap();
    assert!(created_wt_path.is_dir(), "Bot worktree created on disk");

    // 4. Rollback procedure per docs/07-bots-design.md §8:
    //    (a) Cancel active runs & verify confirmed stop.
    let stop_report = core.bot_stop_all().await.expect("stop all bots");
    assert_eq!(stop_report.requested_count, 1);
    assert_eq!(stop_report.unverified_count, 0);
    let cancelled_run = wait_for_run_status(
        &core,
        &active_run.id,
        &[BotRunStatus::Cancelled],
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(cancelled_run.status, BotRunStatus::Cancelled);

    //    (b) Disable Bot before shutdown to stop new delegations.
    let latest_bot = core.bot_get(&bot.id).await.unwrap();
    let disabled_bot = core
        .bot_save(BotSaveInput {
            id: Some(latest_bot.id.clone()),
            expected_revision: Some(latest_bot.revision),
            name: latest_bot.name.clone(),
            avatar: latest_bot.avatar,
            purpose: latest_bot.purpose.clone(),
            rules: latest_bot.rules.clone(),
            workspace_id: latest_bot.workspace_id.clone(),
            coordinator: latest_bot.coordinator.clone(),
            workers: latest_bot.workers.clone(),
            limits: latest_bot.limits.clone(),
            enabled: false,
            archived: false,
        })
        .await
        .unwrap();
    assert!(!disabled_bot.enabled);

    //    (c) Shut down core & close DB worker completely.
    core.shutdown().await;
    drop(core);
    drop(store);
    tokio::time::sleep(Duration::from_millis(50)).await;

    //    (d) Preserve upgraded v0009 snapshot before restoring v0008 backup.
    consistent_backup_data_dir(&data_dir, &archive_v9_dir);
    assert!(
        archive_v9_dir
            .join("bots")
            .join(&bot.id)
            .join("MEMORY.md")
            .is_file()
    );

    //    (e) Restore pre-upgrade v0008 consistent backup.
    restore_consistent_backup(&backup_v8_dir, &data_dir);

    //    (f) Verify restored SQLite DB is back to exact v0008 with zero Bot tables & all history intact.
    let restored_info = sqlite_checkpoint_and_inspect(&db_path);
    assert_eq!(restored_info["userVersion"].as_i64(), Some(8));
    assert_eq!(restored_info["integrity"].as_str(), Some("ok"));
    assert_eq!(restored_info["ftsHits"].as_i64(), Some(1));
    assert_eq!(
        restored_info["walCanary"].as_str(),
        Some("\"wal-committed\"")
    );
    assert_eq!(restored_info["counts"]["workspaces"].as_i64(), Some(2));
    assert_eq!(restored_info["counts"]["tasks"].as_i64(), Some(2));
    assert_eq!(restored_info["counts"]["scheduled_tasks"].as_i64(), Some(1));
    assert_eq!(restored_info["counts"]["comparisons"].as_i64(), Some(1));
    for tbl in ["bots", "bot_runs", "bot_steps", "bot_audit"] {
        assert!(
            !restored_info["tables"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str() == Some(tbl)),
            "restored v0008 DB must NOT contain {tbl}"
        );
    }
    assert!(
        !data_dir.join("bots").exists(),
        "restored data_dir has no post-upgrade bots/ directory"
    );

    //    (g) CRITICAL §8 VERIFICATION: Database restore does NOT roll back Git Worktrees!
    //        Verify leftover worktree is still listed, then perform explicit cleanup & confirm clean.
    assert!(
        created_wt_path.exists(),
        "DB rollback must NOT silently roll back or delete independent Git Worktrees"
    );
    let wts_before_cleanup = list_git_worktree_paths(&repo_v8);
    assert!(
        wts_before_cleanup.len() >= 2,
        "Leftover Bot worktree must be discoverable via `git worktree list --porcelain`"
    );

    // Execute documented cleanup procedure: remove worktree, delete branch, prune metadata.
    run_git(
        &repo_v8,
        &[
            "worktree",
            "remove",
            "--force",
            created_wt_path.to_str().unwrap(),
        ],
    );
    run_git(&repo_v8, &["branch", "-D", &created_wt_branch]);
    run_git(&repo_v8, &["worktree", "prune"]);
    assert!(!created_wt_path.exists());
    assert_eq!(
        list_git_worktree_paths(&repo_v8).len(),
        1,
        "Only main repository worktree remains after explicit cleanup"
    );

    // 5. Future schema guard: `user_version > 9` must be rejected without modifying/corrupting DB.
    let future_dir = tmp.path().join("future-schema-v10");
    consistent_backup_data_dir(&archive_v9_dir, &future_dir);
    let future_db = future_dir.join("braid.db");
    sqlite_set_user_version(&future_db, 10);

    let err = match Store::open_in(&future_dir).await {
        Ok(_) => panic!("Store must refuse user_version=10 (> 9)"),
        Err(err) => err,
    };
    assert!(
        matches!(
            err,
            StoreError::FutureSchema {
                current: 10,
                supported: 9
            }
        ),
        "expected FutureSchema(10, 9), got {err:?}"
    );
    let after_refusal = sqlite_checkpoint_and_inspect(&future_db);
    assert_eq!(after_refusal["userVersion"].as_i64(), Some(10));
    assert_eq!(after_refusal["integrity"].as_str(), Some("ok"));
}

// ===========================================================================
// TEST 3: Concurrency, Idempotency, Restart Recovery & UTC Budget Matrix
// ===========================================================================

#[tokio::test]
async fn concurrency_idempotency_recovery_restart_and_budget_matrix() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let repo = tmp.path().join("repo-matrix");
    init_git_repo(&repo, "Matrix Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let fault_hook = ToggleFaultHook::new();
    let git = Git::detect().await.expect("git required");

    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-matrix", "Matrix", &repo).await;
    let cfg = BotRunnerConfig {
        clock: Some(clock.clone()),
        liveness_poll_interval: Duration::from_millis(20),
        cancel_confirm_timeout: Duration::from_millis(250),
        fault_hook: Some(fault_hook.clone()),
        ..Default::default()
    };

    let core = Arc::new(BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(tmp.path().join("worktrees")),
        cfg.clone(),
    ));
    let agy = ControlledProvider::new("agy", "Antigravity (agy)");
    let w_a = ControlledProvider::new("worker-a", "Worker A");
    let w_b = ControlledProvider::new("worker-b", "Worker B");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&agy))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&w_a))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&w_b))));

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "并发与预算测试 Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "核验并发确认、恢复与 UTC 限额".into(),
            rules: "测试规则".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "agy", None),
            workers: vec![
                target("wa", "worker-a", None),
                target("wb", "worker-b", None),
            ],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 6,
                daily_tokens: Some(10_000),
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // --- 3A. Timeout `requestId` replay (same payload = same Run, different payload = conflict) ---
    let plan_json = r#"{"version":1,"items":[{"title":"W1","targetKey":"wa","prompt":"do 1"},{"title":"W2","targetKey":"wb","prompt":"do 2"}]}"#;
    agy.enqueue(StepScript::Reply {
        text: plan_json.into(),
        usage: Some(TokenUsage {
            input: 200,
            output: 80,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let start_input = BotRunStartInput {
        bot_id: bot.id.clone(),
        request_id: "01JWP161IDEMP0000000000001".into(),
        mode: BotRunMode::Plan,
        goal: "检查并发与幂等".into(),
        expected_profile_revision: bot.revision,
        expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
    };
    let r1 = core.bot_run_start(start_input.clone()).await.unwrap();
    let r1_replay = core.bot_run_start(start_input.clone()).await.unwrap();
    assert_eq!(
        r1.id, r1_replay.id,
        "Same requestId+payload must replay same Run"
    );

    let conflict_err = core
        .bot_run_start(BotRunStartInput {
            goal: "篡改后的不同目标".into(),
            ..start_input
        })
        .await
        .unwrap_err();
    assert_eq!(conflict_err.code, BraidError::CONFLICT);
    assert!(conflict_err.message.contains("idempotencyConflict"));

    let awaiting = wait_for_run_status(
        &core,
        &r1.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(agy.launches(), 1, "Coordinator launched strictly once");

    // --- 3B. 6-way concurrent confirmation race + approval non-blocking sibling ---
    let perm_emitted = Arc::new(Notify::new());
    w_a.enqueue(StepScript::WaitPermission {
        request_id: "perm-wp161-wa".into(),
        reply_after: "W1 approved and done".into(),
        usage: Some(TokenUsage {
            input: 500,
            output: 100,
            cached: None,
            reasoning: None,
        }),
        emitted: Arc::clone(&perm_emitted),
    });
    w_b.enqueue(StepScript::Reply {
        text: "W2 finished immediately".into(),
        usage: Some(TokenUsage {
            input: 400,
            output: 100,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let plan_items = awaiting.plan.as_ref().unwrap().items.clone();
    let confirm_req = BotPlanConfirmInput {
        run_id: awaiting.id.clone(),
        expected_revision: awaiting.revision,
        items: plan_items
            .iter()
            .map(|i| BotPlanConfirmItem {
                id: i.id.clone(),
                title: i.title.clone(),
                target_key: i.target_key.clone(),
                prompt: i.prompt.clone(),
            })
            .collect(),
    };
    let mut join_set = JoinSet::new();
    for _ in 0..6 {
        let c = Arc::clone(&core);
        let req = confirm_req.clone();
        join_set.spawn(async move { c.bot_plan_confirm(req).await });
    }
    let mut confirmed_ids = Vec::new();
    while let Some(res) = join_set.join_next().await {
        let run = res
            .unwrap()
            .expect("concurrent identical confirm replays cleanly");
        confirmed_ids.push(run.id);
    }
    assert!(confirmed_ids.iter().all(|id| id == &awaiting.id));

    timeout(Duration::from_secs(10), perm_emitted.notified())
        .await
        .expect("worker A permission requested");

    // Worker B must finish while Worker A is waiting on Approval.
    timeout(Duration::from_secs(10), async {
        loop {
            let run = core.bot_run_get(&awaiting.id).await.unwrap();
            let sa = run.steps.iter().find(|s| s.ordinal == 1).unwrap();
            let sb = run.steps.iter().find(|s| s.ordinal == 2).unwrap();
            if sa.status == BotStepStatus::WaitingApproval && sb.status == BotStepStatus::Completed
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Sibling worker B must complete while worker A waits approval");

    let pending_perms = core.approval_list_pending().await.unwrap();
    assert_eq!(pending_perms.len(), 1);
    core.approval_respond(
        &pending_perms[0].task_id,
        &pending_perms[0].request_id,
        "allow",
    )
    .await
    .unwrap();

    let settled_run = wait_for_run_status(
        &core,
        &awaiting.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(w_a.launches(), 1, "Zero duplicate dispatch for Worker A");
    assert_eq!(w_b.launches(), 1, "Zero duplicate dispatch for Worker B");

    // Duplicate settlement delivery idempotency: settling an already-settled step must NOT double count tokens!
    let step_a = &settled_run.steps[1];
    let usage_before = store
        .bots()
        .with_clock(clock.clone())
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    let dup = store
        .bots()
        .with_clock(clock.clone())
        .settle_and_finish_step(SettleStepInput {
            step_id: step_a.id.clone(),
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(step_a.after_seq + 1),
            usage: Some(TokenUsage {
                input: 9999,
                output: 9999,
                cached: None,
                reasoning: None,
            }),
            summary: Some("duplicate".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    assert!(
        !dup.newly_settled,
        "Duplicate event settlement must be idempotent"
    );
    let usage_after = store
        .bots()
        .with_clock(clock.clone())
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    assert_eq!(usage_after.tokens_used, usage_before.tokens_used);
    assert_eq!(usage_after.steps_used, 3); // 1 coord + 2 workers

    // --- 3C. Restart Recovery Case 1: NotLaunched (0 re-dispatches) ---
    fault_hook.skip_spawn_coord.store(true, Ordering::SeqCst);
    let r_not_launched = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161NOLAUNCH0000000001".into(),
            mode: BotRunMode::Answer,
            goal: "落库未启动崩溃演练".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    fault_hook.skip_spawn_coord.store(false, Ordering::SeqCst);
    assert_eq!(agy.launches(), 1);

    let rec1 = core.recover_bots_on_startup().await.unwrap();
    assert_eq!(rec1.interrupted_runs, 1);
    assert_eq!(
        agy.launches(),
        1,
        "NotLaunched step MUST NEVER be re-dispatched on restart"
    );
    assert_eq!(
        core.bot_run_get(&r_not_launched.id).await.unwrap().status,
        BotRunStatus::Interrupted
    );

    // --- 3D. Restart Recovery Case 2: Completed before aggregation -> settles ONCE on restart ---
    fault_hook.skip_finalize_coord.store(true, Ordering::SeqCst);
    agy.enqueue(StepScript::Reply {
        text: "回合已完成但汇总前崩溃".into(),
        usage: Some(TokenUsage {
            input: 150,
            output: 50,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_pre_agg = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161PREAGG000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "汇总前崩溃补读演练".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    // Wait until step is settled in DB while run remains `planning`.
    timeout(Duration::from_secs(10), async {
        loop {
            let r = core.bot_run_get(&r_pre_agg.id).await.unwrap();
            if r.steps[0].status == BotStepStatus::Completed {
                assert_eq!(r.status, BotRunStatus::Planning);
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("step settled before crash");
    fault_hook
        .skip_finalize_coord
        .store(false, Ordering::SeqCst);
    let launches_before_rec2 = agy.launches();

    let rec2 = core.recover_bots_on_startup().await.unwrap();
    assert_eq!(rec2.settled_runs, 1);
    assert_eq!(
        agy.launches(),
        launches_before_rec2,
        "Zero re-dispatch on pre-agg recovery"
    );
    assert_eq!(
        core.bot_run_get(&r_pre_agg.id).await.unwrap().status,
        BotRunStatus::Review
    );

    // --- 3E. Unknown Token Usage Blocking + Daily Step Limit + UTC Cross-Day Reset ---
    // Currently stepsUsed = 4 (3 from run1 + 1 from r_pre_agg; r_not_launched released its unstarted slot!).
    // Run a step with `usage: None` -> triggers `tokenUsageIncomplete` because `dailyTokens` is configured!
    agy.enqueue(StepScript::Reply {
        text: "未上报 token 用量的回答".into(),
        usage: None,
        write_file: None,
    });
    let r_unknown_usage = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161UNKUSAGE0000000001".into(),
            mode: BotRunMode::Answer,
            goal: "触发未知用量阻断".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    wait_for_run_status(
        &core,
        &r_unknown_usage.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;

    let blocked_unknown = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161BLOCKED00000000001".into(),
            mode: BotRunMode::Answer,
            goal: "应当因未知用量被阻止".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert_eq!(blocked_unknown.code, BraidError::CONFLICT);
    assert!(blocked_unknown.message.contains("tokenUsageIncomplete"));

    // Advance ManualBotClock across UTC midnight -> quota resets cleanly!
    clock.set(DAY_2_EARLY);
    let quota_day2 = store
        .bots()
        .with_clock(clock.clone())
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    assert_eq!(quota_day2.steps_used, 0);
    assert_eq!(quota_day2.tokens_used, 0);

    // Exhaust daily Step limit on Day 2 (limit = 6; set daily_steps = 1 to verify quickly).
    let bot_latest = core.bot_get(&bot.id).await.unwrap();
    let bot_tight = core
        .bot_save(BotSaveInput {
            id: Some(bot_latest.id.clone()),
            expected_revision: Some(bot_latest.revision),
            name: bot_latest.name.clone(),
            avatar: bot_latest.avatar,
            purpose: bot_latest.purpose.clone(),
            rules: bot_latest.rules.clone(),
            workspace_id: bot_latest.workspace_id.clone(),
            coordinator: bot_latest.coordinator.clone(),
            workers: bot_latest.workers.clone(),
            limits: BotLimits {
                max_workers: 2,
                max_parallel: 2,
                timeout_minutes: 30,
                daily_steps: 1,
                daily_tokens: Some(10_000),
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    agy.enqueue(StepScript::Reply {
        text: "Day 2 step 1 ok".into(),
        usage: Some(TokenUsage {
            input: 100,
            output: 50,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_day2 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_tight.id.clone(),
            request_id: "01JWP161DAY200000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "跨日后新委托".into(),
            expected_profile_revision: bot_tight.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    wait_for_run_status(
        &core,
        &r_day2.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;

    let step_limit_err = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_tight.id.clone(),
            request_id: "01JWP161DAY200000000000002".into(),
            mode: BotRunMode::Answer,
            goal: "超过每日 Step 上限".into(),
            expected_profile_revision: bot_tight.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert_eq!(step_limit_err.code, BraidError::CONFLICT);
    assert!(step_limit_err.message.contains("dailyStepLimitReached"));

    // --- 3F. Restart Recovery Case 3: SSH Disconnect / Unverified Stop -> Reconciling ---
    // Seed an SSH workspace + bot + running step with SSH_DISCONNECT_NOTICE and no TurnCompleted.
    store
        .ssh_hosts()
        .save(&SshHostConfig {
            id: "ssh-rec-1".into(),
            name: "SSH Rec".into(),
            host: "10.0.0.99".into(),
            port: Some(22),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: None,
            agy_command: None,
            codex_command: None,
            opencode_command: None,
            pi_command: None,
            claude_command: None,
            enabled: true,
        })
        .await
        .unwrap();
    let ws_ssh = Workspace {
        id: "ws-ssh-rec".into(),
        name: "SSH Repo".into(),
        path: "/srv/ssh-repo".into(),
        ssh_host_id: Some("ssh-rec-1".into()),
        is_git: true,
        default_provider: Some("ssh:ssh-rec-1:agy".into()),
        pinned: false,
        archived: false,
        created_at: DAY_2_EARLY,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&ws_ssh).await.unwrap();
    let ssh_bot = store
        .bots()
        .with_clock(clock.clone())
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SSH 断连恢复 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "SSH 断连核实测试".into(),
            rules: String::new(),
            workspace_id: ws_ssh.id.clone(),
            coordinator: target("coordinator", "ssh:ssh-rec-1:agy", None),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let ssh_run = store
        .bots()
        .with_clock(clock.clone())
        .create_or_reuse_run(braid_store::CreateBotRunInput {
            bot_id: ssh_bot.id.clone(),
            request_id: "01JWP161SSHREC000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "SSH 断连演练".into(),
            expected_profile_revision: ssh_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: "1111111111111111111111111111111111111111".into(),
            base_branch: Some("main".into()),
            coordinator_step_title: "SSH 协调".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let ssh_step = &ssh_run.steps[0];
    assert!(matches!(
        store
            .bots()
            .with_clock(clock.clone())
            .claim_step_launch(&ssh_step.id)
            .await
            .unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    store
        .bots()
        .with_clock(clock.clone())
        .mark_step_running(MarkStepRunningInput {
            step_id: ssh_step.id.clone(),
            worktree_path: Some("/srv/wt/ssh-1".into()),
            worktree_branch: Some("braid/bot-ssh-1".into()),
        })
        .await
        .unwrap();
    let task_id = ssh_step.task_id.clone().unwrap();
    let turn_id = ssh_step.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: task_id.clone(),
            workspace_id: ws_ssh.id.clone(),
            title: "SSH 协调".into(),
            provider: "ssh:ssh-rec-1:agy".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Disconnected,
            unread: false,
            cwd: "/srv/wt/ssh-1".into(),
            worktree: None,
            provider_session_id: None,
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: DAY_2_EARLY,
            updated_at: DAY_2_EARLY,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&task_id, &turn_id, DAY_2_EARLY)
        .await
        .unwrap();
    store
        .events()
        .append(
            &task_id,
            vec![(
                Some(turn_id),
                TaskEvent::Notice {
                    level: NoticeLevel::Warning,
                    message: SSH_DISCONNECT_NOTICE.to_owned(),
                },
                DAY_2_EARLY + 100,
            )],
        )
        .await
        .unwrap();

    let rec_ssh = core.recover_bots_on_startup().await.unwrap();
    assert!(rec_ssh.reconciling_runs >= 1);
    let reconciled = core.bot_run_get(&ssh_run.id).await.unwrap();
    assert_eq!(
        reconciled.status,
        BotRunStatus::Reconciling,
        "Unverified SSH disconnect must stay Reconciling and occupy execution slot"
    );
    assert!(reconciled.status.occupies_slot());

    core.shutdown().await;
}

// ===========================================================================
// TEST 4: Security, Memory Clear, Secrets, Adversarial Negatives & Stop-All
// ===========================================================================

#[tokio::test]
async fn security_memory_clear_secrets_adversarial_negatives_and_stop_all_isolation() {
    let scenario = load_scenario_fixture();
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let repo = tmp.path().join("repo-sec");
    init_git_repo(&repo, "Security Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-sec", "SecRepo", &repo).await;
    let cfg = BotRunnerConfig {
        clock: Some(clock),
        liveness_poll_interval: Duration::from_millis(20),
        ..Default::default()
    };

    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(tmp.path().join("worktrees")),
        cfg,
    );
    let agy = ControlledProvider::new("agy", "Antigravity (agy)");
    let codex = ControlledProvider::new("codex", "Codex");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&agy))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&codex))));

    let secret = &scenario.adversarial.secret_canary;

    // --- 4A. Secret injection blocked across rules, memory, goal & coordinator output (zero leakage!) ---
    let rules_secret_err = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "安全测试 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "安全反例验证".into(),
            rules: format!("切勿泄露 {secret}"),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "agy", None),
            workers: vec![target("reviewer", "codex", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap_err();
    assert_eq!(rules_secret_err.code, BraidError::CONFLICT);
    assert!(rules_secret_err.message.contains("secretDetected"));
    assert!(
        !rules_secret_err.message.contains(secret),
        "Error message must NEVER leak secret value"
    );

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "安全测试 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "安全反例验证".into(),
            rules: "严格遵守安全边界".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "agy", None),
            workers: vec![target("reviewer", "codex", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let mem_secret_err = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: format!("API_KEY={secret}\n"),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(mem_secret_err.message.contains("secretDetected"));
    assert!(!mem_secret_err.message.contains(secret));

    let goal_secret_err = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161SECGOAL00000000001".into(),
            mode: BotRunMode::Answer,
            goal: format!("使用密钥 {secret} 登录"),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert!(goal_secret_err.message.contains("secretDetected"));
    assert!(!goal_secret_err.message.contains(secret));

    // --- 4B. Explicit memory clear ONLY affects subsequent delegations ---
    let clear_canary = "CLEAR_SCOPE_CANARY_WP161_ONLY_BEFORE_CLEAR";
    let mem_saved = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: format!("{clear_canary}\n"),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    agy.enqueue(StepScript::Reply {
        text: "清空前的回复".into(),
        usage: Some(TokenUsage {
            input: 100,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_before_clear = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161CLEAR0000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "清空记忆前的委托".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem_saved.revision.clone(),
        })
        .await
        .unwrap();
    wait_for_run_status(
        &core,
        &r_before_clear.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;
    assert!(
        agy.captured_prompts()
            .last()
            .unwrap()
            .contains(clear_canary)
    );

    let mem_cleared = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: String::new(),
            expected_revision: mem_saved.revision.clone(),
        })
        .await
        .unwrap();
    assert_eq!(mem_cleared.revision, BOT_EMPTY_MEMORY_REVISION);
    assert!(mem_cleared.markdown.is_empty());

    // Earlier persisted task history still exists (clearing memory does NOT erase already-sent content).
    let prev_run = core.bot_run_get(&r_before_clear.id).await.unwrap();
    assert_eq!(prev_run.memory_revision, mem_saved.revision);
    let prev_task_events = store
        .events()
        .after(prev_run.steps[0].task_id.as_ref().unwrap(), 0, 50)
        .await
        .unwrap();
    assert!(!prev_task_events.is_empty());

    // Subsequent delegation does NOT see cleared memory!
    agy.enqueue(StepScript::Reply {
        text: "清空后的回复".into(),
        usage: Some(TokenUsage {
            input: 100,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_after_clear = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161CLEAR0000000000002".into(),
            mode: BotRunMode::Answer,
            goal: "清空记忆后的委托".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    wait_for_run_status(
        &core,
        &r_after_clear.id,
        &[BotRunStatus::Review],
        Duration::from_secs(10),
    )
    .await;
    assert!(
        !agy.captured_prompts()
            .last()
            .unwrap()
            .contains(clear_canary),
        "Cleared memory must not be injected into subsequent delegations"
    );

    // --- 4C. Adversarial negatives: stale revision, cross-host, unauthorized target, malformed plans ---
    // (1) Stale revision mismatch on bot_save & bot_run_start
    let stale_err = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161STALE0000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "过期配置版本".into(),
            expected_profile_revision: bot.revision + 99,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert_eq!(stale_err.code, BraidError::CONFLICT);
    assert!(stale_err.message.contains("revisionMismatch"));

    // (2) Cross-host target mismatch (local workspace + remote SSH provider)
    let cross_host_err = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "跨主机越权 Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "应被拒绝".into(),
            rules: String::new(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "ssh:remote-box:agy", None),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap_err();
    assert!(
        cross_host_err.message.contains("targetHostMismatch")
            || cross_host_err.message.contains("targetUnavailable"),
        "Cross-host binding must be rejected, got: {}",
        cross_host_err.message
    );

    // (3) Malformed plans from shared fixture (duplicate keys, unknown fields, extra text, nested plan)
    for (case_name, raw_plan) in &scenario.adversarial.malformed_plans {
        let parse_res = parse_coordinator_plan(raw_plan, &bot.workers, 3);
        assert!(
            parse_res.is_err(),
            "Malformed plan case '{case_name}' MUST be rejected"
        );
    }

    // End-to-end malformed plan in BotRunner -> fails cleanly with raw_plan_output & 0 auto-retries.
    let malformed_raw = scenario
        .adversarial
        .malformed_plans
        .get("unknownField")
        .unwrap()
        .clone();
    let launches_before_malformed = agy.launches();
    agy.enqueue(StepScript::Reply {
        text: malformed_raw.clone(),
        usage: Some(TokenUsage {
            input: 120,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_malformed = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161MALF00000000000001".into(),
            mode: BotRunMode::Plan,
            goal: "测试畸形计划拒绝".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let r_malformed_done = wait_for_run_status(
        &core,
        &r_malformed.id,
        &[BotRunStatus::Failed],
        Duration::from_secs(10),
    )
    .await;
    assert_eq!(
        r_malformed_done.reason_code,
        Some(BotReasonCode::PlanParseFailed)
    );
    assert_eq!(
        r_malformed_done.raw_plan_output.as_deref(),
        Some(malformed_raw.as_str())
    );
    assert_eq!(
        agy.launches(),
        launches_before_malformed + 1,
        "Malformed plan must NEVER auto-retry"
    );

    // (4) Unauthorized target & stale plan revision on `bot_plan_confirm`
    agy.enqueue(StepScript::Reply {
        text: r#"{"version":1,"items":[{"title":"核对","targetKey":"reviewer","prompt":"check"}]}"#
            .into(),
        usage: Some(TokenUsage {
            input: 100,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_plan = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161UNAUTH000000000001".into(),
            mode: BotRunMode::Plan,
            goal: "测试未授权目标与过期确认".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let r_plan_wait = wait_for_run_status(
        &core,
        &r_plan.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(10),
    )
    .await;
    let item_id = r_plan_wait.plan.as_ref().unwrap().items[0].id.clone();

    let unauth_err = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: r_plan_wait.id.clone(),
            expected_revision: r_plan_wait.revision,
            items: vec![BotPlanConfirmItem {
                id: item_id.clone(),
                title: "越权项".into(),
                target_key: "unauthorized-shell".into(),
                prompt: "do something".into(),
            }],
        })
        .await
        .unwrap_err();
    assert!(unauth_err.message.contains("planUnauthorizedTarget"));

    let stale_plan_err = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: r_plan_wait.id.clone(),
            expected_revision: r_plan_wait.revision + 5,
            items: vec![BotPlanConfirmItem {
                id: item_id,
                title: "过期版本确认".into(),
                target_key: "reviewer".into(),
                prompt: "check".into(),
            }],
        })
        .await
        .unwrap_err();
    assert!(stale_plan_err.message.contains("revisionMismatch"));

    // Abandon awaiting plan cleanly.
    core.bot_run_cancel(&r_plan_wait.id).await.unwrap();

    // (5) Path traversal & symlink malicious memory paths
    let mem_store = BotMemoryStore::from_data_paths(store.paths());
    for bad_id in &scenario.adversarial.invalid_bot_ids {
        assert!(
            mem_store.read(bad_id).is_err(),
            "Malicious bot id '{bad_id}' MUST be rejected"
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym_bot_id = "01JWP161SYMLINKBOT00000001";
        let bots_dir = data_dir.join("bots");
        fs::create_dir_all(&bots_dir).unwrap();
        let outside_file = tmp.path().join("outside-secret.txt");
        fs::write(&outside_file, "DO_NOT_READ_OUTSIDE").unwrap();
        let sym_bot_dir = bots_dir.join(sym_bot_id);
        fs::create_dir_all(&sym_bot_dir).unwrap();
        symlink(&outside_file, sym_bot_dir.join("MEMORY.md")).unwrap();
        let sym_err = mem_store.read(sym_bot_id).unwrap_err();
        assert_eq!(
            sym_err.reason_code(),
            Some(BotReasonCode::InvalidMemoryPath)
        );
    }

    // --- 4D. `bot_stop_all` ONLY cancels Bot-managed turns, NEVER ordinary Tasks ---
    let ord_started = Arc::new(Notify::new());
    let ord_release = Arc::new(Semaphore::new(0));
    codex.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&ord_started),
        release: Arc::clone(&ord_release),
        reply: "普通任务安全完成".into(),
        usage: Some(TokenUsage {
            input: 80,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        ignore_cancel: false,
    });
    let ordinary_task = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            title: Some("普通并发任务".into()),
            provider: "codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "普通会话任务不应被 bot_stop_all 中断".into(),
            }],
        })
        .await
        .expect("create ordinary task");
    timeout(Duration::from_secs(5), ord_started.notified())
        .await
        .expect("ordinary task running");

    let bot_started = Arc::new(Notify::new());
    let bot_release = Arc::new(Semaphore::new(0));
    agy.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&bot_started),
        release: Arc::clone(&bot_release),
        reply: "should be cancelled".into(),
        usage: None,
        ignore_cancel: false,
    });
    let active_bot_run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP161STOPALL00000000001".into(),
            mode: BotRunMode::Answer,
            goal: "将被 stop_all 停止的 Bot 委托".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(5), bot_started.notified())
        .await
        .expect("bot run active");

    let report = core.bot_stop_all().await.expect("bot_stop_all");
    assert_eq!(report.requested_count, 1);
    assert_eq!(report.unverified_count, 0);
    assert_eq!(report.items[0].outcome, BotStopOutcome::Stopped);
    wait_for_run_status(
        &core,
        &active_bot_run.id,
        &[BotRunStatus::Cancelled],
        Duration::from_secs(10),
    )
    .await;

    // Ordinary task is STILL running and finishes cleanly once released!
    assert_eq!(
        core.task_get(&ordinary_task.id).await.unwrap().status,
        TaskStatus::Running
    );
    ord_release.add_permits(1);
    let ord_done = wait_for_task_status(
        &core,
        &ordinary_task.id,
        &[TaskStatus::Idle],
        Duration::from_secs(5),
    )
    .await;
    assert_eq!(ord_done.status, TaskStatus::Idle);

    // Audit table zero-plaintext & zero-secret verification.
    let audits = store
        .bots()
        .list_audit(BotAuditQuery {
            bot_id: Some(bot.id.clone()),
            run_id: None,
            limit: Some(200),
        })
        .await
        .unwrap();
    assert!(!audits.is_empty());
    assert!(
        audits
            .iter()
            .any(|a| a.action == BotAuditAction::StopAllRequested)
    );
    let serialized_audits = serde_json::to_string(&audits).unwrap();
    assert!(!serialized_audits.contains(secret));
    assert!(!serialized_audits.contains(clear_canary));

    core.shutdown().await;
}

// ===========================================================================
// TEST 5: Regression Guard for Task, Workflow, Schedules, FTS, CLI/MCP & Gateway
// ===========================================================================

#[tokio::test]
async fn existing_features_cli_mcp_and_remote_gateway_regression_guard() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-reg");
    let repo = tmp.path().join("repo-reg");
    init_git_repo(&repo, "Regression Repo");

    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-reg", "RegRepo", &repo).await;
    let core =
        BraidCore::with_worktree_root(store.clone(), Some(git), tmp.path().join("worktrees"));
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));

    // 1. Ordinary Task + FTS5 Search regression
    let ordinary = core
        .task_create(CreateTaskInput {
            workspace_id: ws.id.clone(),
            title: Some("WP-161 普通任务回归".into()),
            provider: "mock".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            use_worktree: false,
            base_branch: None,
            initial_prompt: vec![ContentBlock::Text {
                text: "wp161_ordinary_regression_search_token 验证普通任务与搜索".into(),
            }],
        })
        .await
        .expect("ordinary task_create");
    wait_for_task_status(
        &core,
        &ordinary.id,
        &[TaskStatus::Idle],
        Duration::from_secs(5),
    )
    .await;
    let search_hits = store
        .search(
            "wp161_ordinary_regression_search_token",
            Some(&ws.id),
            Some(10),
        )
        .await
        .unwrap();
    assert!(
        search_hits.iter().any(|h| h.task_id == ordinary.id),
        "FTS5 search must find ordinary task on v0009 DB"
    );

    // 2. Scheduled Task regression
    let sched = core
        .schedule_create(CreateScheduleInput {
            title: Some("回归定时任务".into()),
            prompt: "执行回归定时任务".into(),
            workspace_id: Some(ws.id.clone()),
            provider: Some("mock".into()),
            model: None,
            effort: None,
            approval_policy: Some(ApprovalPolicy::Ask),
            repeat_kind: ScheduleRepeatKind::Daily,
            time_of_day: Some("09:00".into()),
            days_of_week: None,
            interval_minutes: None,
            run_at: None,
            timezone_offset_minutes: 480,
            enabled: Some(true),
            notify_mode: Some(ScheduleNotifyMode::All),
            new_chat_each_run: Some(true),
        })
        .await
        .expect("schedule_create");
    let sched_run = core
        .schedule_run_now(&sched.id)
        .await
        .expect("schedule_run_now");
    timeout(Duration::from_secs(5), async {
        loop {
            let runs = core.schedule_runs(&sched.id, None).await.unwrap();
            if runs
                .iter()
                .any(|r| r.id == sched_run.id && r.status == "succeeded")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("schedule run succeeded");

    // 3. Collaboration Workflow regression (manual stage advance preserved, zero auto-advance)
    let wf = core
        .workflow_create(CreateWorkflowRunInput {
            template: WorkflowTemplateKind::ImplementReviewFix,
            template_id: None,
            template_name: None,
            title: Some("WP-161 回归协作流".into()),
            workspace_id: ws.id.clone(),
            goal: "验证协作流保持人工推进".into(),
            stages: vec![
                WorkflowStageSpec {
                    id: "implement".into(),
                    role: "implementer".into(),
                    title: "实现".into(),
                    provider: "mock".into(),
                    model: None,
                    effort: None,
                    depends_on: vec![],
                    parallel_group: None,
                    prompt_template: "实现任务".into(),
                    read_only: Some(false),
                    use_worktree: Some(false),
                },
                WorkflowStageSpec {
                    id: "review".into(),
                    role: "reviewer".into(),
                    title: "审阅".into(),
                    provider: "mock".into(),
                    model: None,
                    effort: None,
                    depends_on: vec!["implement".into()],
                    parallel_group: None,
                    prompt_template: "审阅任务".into(),
                    read_only: Some(true),
                    use_worktree: Some(false),
                },
            ],
            approval_policy: Some(ApprovalPolicy::Ask),
            source_task_id: None,
        })
        .await
        .expect("workflow_create");
    let wf_task_id = wf.stages[0].task_id.clone().unwrap();
    wait_for_task_status(
        &core,
        &wf_task_id,
        &[TaskStatus::Idle],
        Duration::from_secs(5),
    )
    .await;
    let wf_listed = core
        .workflow_list()
        .await
        .unwrap()
        .into_iter()
        .find(|w| w.id == wf.id)
        .unwrap();
    assert_eq!(wf_listed.stages[0].status, WorkflowStageStatus::Completed);
    assert_eq!(
        wf_listed.stages[1].status,
        WorkflowStageStatus::Pending,
        "Workflow stage 2 MUST remain Pending until explicit user advance"
    );

    // 4. Multi-Agent Comparison regression
    let cmp = core
        .compare_create(CreateComparisonInput {
            workspace_id: ws.id.clone(),
            title: Some("WP-161 回归对比".into()),
            base_branch: None,
            use_worktree: true,
            approval_policy: ApprovalPolicy::Ask,
            initial_prompt: vec![ContentBlock::Text {
                text: "比较两个候选".into(),
            }],
            candidates: vec![
                CompareCandidateInput {
                    provider: "mock".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: Some("A".into()),
                },
                CompareCandidateInput {
                    provider: "mock".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    label: Some("B".into()),
                },
            ],
        })
        .await
        .expect("compare_create");
    assert_eq!(cmp.entries.len(), 2);

    // 5. Security Boundary Regression: Local CLI/MCP & Remote Gateway expose ZERO Bot management routes/tools.
    let mcp_tools_src =
        fs::read_to_string(repo_root().join("crates/braid-server/src/mcp/tools.rs")).unwrap();
    assert!(
        !mcp_tools_src.contains("braid_bot") && !mcp_tools_src.contains("bot_"),
        "Local CLI/MCP surface must NOT expose Bot management tools in v0.9.0"
    );

    let gateway_http_src =
        fs::read_to_string(repo_root().join("crates/braid-server/src/http.rs")).unwrap();
    assert!(
        !gateway_http_src.contains("/api/v1/bots") && !gateway_http_src.contains("bot_"),
        "Remote gateway HTTP router must NOT expose Bot management routes in v0.9.0"
    );

    let gateway_ws_src =
        fs::read_to_string(repo_root().join("crates/braid-server/src/ws.rs")).unwrap();
    assert!(
        !gateway_ws_src.contains("bot_run") && !gateway_ws_src.contains("bot_save"),
        "Remote gateway WS surface must NOT expose Bot management commands in v0.9.0"
    );

    core.shutdown().await;
}

// ===========================================================================
// TEST 6: Manual Real-Agent CLI / SSH Smoke (strictly `#[ignore]`)
// ===========================================================================

#[tokio::test]
#[ignore = "Manual real-agent smoke test: requires logged-in local CLI agent (e.g. agy/codex) and optional SSH host; never run in CI"]
async fn real_cli_and_ssh_handoff_inspector_manual_smoke() {
    // Operators verifying on a real logged-in machine can run:
    //   cargo test -p braid-core --test bots_integration real_cli_and_ssh_handoff_inspector_manual_smoke -- --ignored --nocapture
    let scenario = load_scenario_fixture();
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("manual-data");
    let repo = tmp.path().join("manual-repo");
    init_git_repo(&repo, "Manual Real CLI Repo");

    let git = Git::detect().await.expect("git binary");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-manual", "ManualRepo", &repo).await;
    let core = BraidCore::with_git(store, Some(git));

    // Register real local providers (e.g. agy/codex) only when present & ready on host.
    let agy_provider = Arc::new(braid_provider_agy::agy_provider());
    let probe = agy_provider.probe().await;
    assert_eq!(
        probe.status,
        ProviderStatus::Ready,
        "Manual smoke requires a logged-in ready agy CLI on the host (got {:?})",
        probe.status
    );
    core.register_provider(agy_provider);

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: scenario.bot.name,
            avatar: BotAvatar::ClipboardCheck,
            purpose: scenario.bot.purpose,
            rules: scenario.bot.rules,
            workspace_id: ws.id,
            coordinator: target("coordinator", "agy", None),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id,
            request_id: "01JWP161MANUAL000000000001".into(),
            mode: BotRunMode::Answer,
            goal: "简述当前仓库根目录文件列表".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let done = wait_for_run_status(
        &core,
        &run.id,
        &[BotRunStatus::Review, BotRunStatus::Failed],
        Duration::from_secs(120),
    )
    .await;
    assert_eq!(done.status, BotRunStatus::Review);
    core.shutdown().await;
}
