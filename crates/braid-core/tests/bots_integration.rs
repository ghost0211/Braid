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
use braid_core::bot_context::{
    BOT_REDACTED_SECRET_PLACEHOLDER, BotMemoryStore, parse_coordinator_plan,
};
use braid_core::bot_runner::{BotRunnerConfig, BotRunnerFaultHook};
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::ssh::SSH_DISCONNECT_NOTICE;
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BOT_MAX_SUMMARY_BYTES, BotAuditAction, BotAvatar,
    BotExecutionOutcome, BotLimits, BotMemorySaveInput, BotPendingKind, BotPlan,
    BotPlanConfirmInput, BotPlanConfirmItem, BotPlanItem, BotReasonCode, BotReconcileAction,
    BotRun, BotRunAcceptInput, BotRunMode, BotRunReconcileInput, BotRunStartInput, BotRunStatus,
    BotSaveInput, BotStepKind, BotStepStatus, BotStopOutcome, BotTarget, BotUsageCompleteness,
    BotVerificationStatus, CompareCandidateInput, ComparisonStatus, ContentBlock,
    CreateComparisonInput, CreateScheduleInput, CreateTaskInput, CreateWorkflowRunInput, DiffStats,
    Effort, ModelInfo, NoticeLevel, PermissionKind, PermissionOption, ProviderCapabilities,
    ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, QuestionAnswer, QuestionItem,
    QuestionOption, QuestionReplyMode, ScheduleNotifyMode, ScheduleRepeatKind, SshHostConfig,
    StopReason, Task, TaskEvent, TaskStatus, TokenUsage, TurnId, WorkflowStageSpec,
    WorkflowStageStatus, WorkflowTemplateKind, Workspace,
};
use braid_provider_mock::MockProvider;
use braid_store::{
    BotAuditQuery, ConfirmPlanInput, CreateBotRunInput, MS_PER_UTC_DAY, ManualBotClock,
    MarkRunReconcilingInput, MarkStepRunningInput, RecordPlanDraftInput, SettleStepInput,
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

/// Resolves a working Python 3 interpreter with stdlib `sqlite3` across Unix and Windows.
fn resolve_sqlite_python() -> (&'static str, &'static [&'static str]) {
    static PYTHON_CMD: std::sync::OnceLock<(&'static str, &'static [&'static str])> =
        std::sync::OnceLock::new();
    *PYTHON_CMD.get_or_init(|| {
        #[cfg(windows)]
        let candidates: &[(&str, &[&str])] = &[("python", &[]), ("py", &["-3"]), ("python3", &[])];
        #[cfg(not(windows))]
        let candidates: &[(&str, &[&str])] = &[("python3", &[]), ("python", &[])];

        for &(program, prefix_args) in candidates {
            if let Ok(status) = Command::new(program)
                .args(prefix_args)
                .args(["-c", "import sqlite3"])
                .env("PYTHONUTF8", "1")
                .env("PYTHONIOENCODING", "utf-8")
                .status()
                && status.success()
            {
                return (program, prefix_args);
            }
        }
        panic!(
            "A Python 3 interpreter with stdlib sqlite3 must be available for SQLite v0008 upgrade/rollback verification"
        );
    })
}

/// Runs a small SQLite helper script via Python 3 (stdlib `sqlite3`) with UTF-8 stdio enabled
/// so upgrade/rollback drills execute real SQLite engine commands across Unix and Windows without
/// adding `rusqlite` to `braid-core/Cargo.toml`.
fn run_sqlite_python(script: &str, args: &[&str]) -> String {
    let (program, prefix_args) = resolve_sqlite_python();
    let out = Command::new(program)
        .args(prefix_args)
        .arg("-c")
        .arg(script)
        .args(args)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .output()
        .expect("failed to execute resolved Python 3 interpreter");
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
    let mut info = sqlite_checkpoint_and_inspect(&src_db);
    for _ in 0..20 {
        if info["busy"].as_i64() == Some(0) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        info = sqlite_checkpoint_and_inspect(&src_db);
    }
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
    FailError {
        message: String,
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
            StepScript::FailError { message } => {
                tokio::spawn(async move {
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::Error {
                            message,
                            recoverable: false,
                            raw: None,
                        },
                    );
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::Error,
                            usage: Some(TokenUsage {
                                input: 45,
                                output: 15,
                                cached: None,
                                reasoning: None,
                            }),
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
    coord_settled_notify: Arc<Notify>,
    workers_settled_notify: Arc<Notify>,
}

impl ToggleFaultHook {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            skip_spawn_coord: AtomicBool::new(false),
            skip_finalize_coord: AtomicBool::new(false),
            skip_spawn_workers: AtomicBool::new(false),
            skip_finalize_workers: AtomicBool::new(false),
            coord_settled_notify: Arc::new(Notify::new()),
            workers_settled_notify: Arc::new(Notify::new()),
        })
    }
}

impl BotRunnerFaultHook for ToggleFaultHook {
    fn should_spawn_coordinator(&self, _run: &BotRun) -> bool {
        !self.skip_spawn_coord.load(Ordering::SeqCst)
    }
    fn should_finalize_coordinator(&self, _run_id: &str) -> bool {
        self.coord_settled_notify.notify_waiters();
        !self.skip_finalize_coord.load(Ordering::SeqCst)
    }
    fn should_spawn_workers(&self, _run: &BotRun) -> bool {
        !self.skip_spawn_workers.load(Ordering::SeqCst)
    }
    fn should_finalize_workers(&self, _run_id: &str) -> bool {
        self.workers_settled_notify.notify_waiters();
        !self.skip_finalize_workers.load(Ordering::SeqCst)
    }
}

fn sqlite_dump_raw_bot_tables(db_path: &Path) -> serde_json::Value {
    let script = r#"
import json, sqlite3, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path, timeout=10.0)
conn.row_factory = sqlite3.Row
conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
runs = [dict(r) for r in conn.execute("SELECT * FROM bot_runs").fetchall()]
steps = [dict(r) for r in conn.execute("SELECT * FROM bot_steps").fetchall()]
audits = [dict(r) for r in conn.execute("SELECT * FROM bot_audit").fetchall()]
conn.close()
print(json.dumps({"bot_runs": runs, "bot_steps": steps, "bot_audit": audits}, ensure_ascii=False))
"#;
    let out = run_sqlite_python(script, &[db_path.to_str().unwrap()]);
    serde_json::from_str(&out).expect("parse raw sqlite bot tables json")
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
        Duration::from_secs(30),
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
    timeout(Duration::from_secs(30), q_emitted.notified())
        .await
        .expect("worker 1 question emitted");

    let mid_run = timeout(Duration::from_secs(30), async {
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
    timeout(Duration::from_secs(30), started.notified())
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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

    timeout(Duration::from_secs(30), perm_emitted.notified())
        .await
        .expect("worker A permission requested");

    // Worker B must finish while Worker A is waiting on Approval.
    timeout(Duration::from_secs(30), async {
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
        Duration::from_secs(30),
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
    timeout(Duration::from_secs(30), async {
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
    timeout(Duration::from_secs(30), ord_started.notified())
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
    timeout(Duration::from_secs(30), bot_started.notified())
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
        Duration::from_secs(30),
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
    timeout(Duration::from_secs(30), async {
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
        Duration::from_secs(30),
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

// ===========================================================================
// WP-165 PERMANENT REGRESSION SUITE FOR ASTRA AUDIT DEFECTS (BUG-02..BUG-06)
// ===========================================================================

// ---------------------------------------------------------------------------
// WP-165 BUG-02: Zero secret leakage across raw SQLite columns (`bot_steps` /
//                `bot_runs` / `bot_audit`) AND IPC (`bot_run_get` / `bot_run_list`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp165_bug02_secret_zero_leakage_across_raw_sqlite_and_ipc() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-bug02");
    let repo = tmp.path().join("repo-bug02");
    init_git_repo(&repo, "BUG-02 Secret Redaction Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-bug02", "Bug02Repo", &repo).await;
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(tmp.path().join("worktrees")),
        BotRunnerConfig {
            clock: Some(clock),
            liveness_poll_interval: Duration::from_millis(20),
            ..Default::default()
        },
    );

    let coord = ControlledProvider::new("bug02-coord", "BUG-02 Coord");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&coord))));

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-02 全链路脱敏核验 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验助手回复与 Provider 错误中的密钥零落盘、零 IPC 泄露".into(),
            rules: "禁止记录任何密钥".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "bug02-coord", None),
            workers: vec![target("worker", "bug02-coord", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // Persist clean disk MEMORY.md so real disk memory + real SQLite + real Git all participate.
    let mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            markdown: "严格脱敏验证基线。\n".into(),
            expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();

    // Exact Astra reproduction simulated secret + generic `api_key=...` simulated secret.
    let astra_canary = "sk-ant-api03-CANARYSECRET998877665544332211";
    let generic_canary_val = "BRAIDCANARYGENERICSECRET9876543210";
    let generic_assignment = format!("api_key={generic_canary_val}");

    // 1. Assistant direct-answer reply containing Astra canary.
    coord.enqueue(StepScript::Reply {
        text: format!("检查到配置片段：{astra_canary}，请勿保存。"),
        usage: Some(TokenUsage {
            input: 80,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_ans_astra = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG02ANS0000000001".into(),
            mode: BotRunMode::Answer,
            goal: "测试助手回复中的 Anthropic 格式模拟密钥脱敏".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let d_ans_astra = wait_for_run_status(
        &core,
        &r_ans_astra.id,
        &[BotRunStatus::Review],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(
        d_ans_astra.steps[0].summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );

    // 2. Coordinator Plan reply containing Astra canary -> rejected with SecretDetected & zero raw persistence.
    let leaked_plan_json = serde_json::json!({
        "version": 1,
        "items": [{
            "title": "核对配置",
            "targetKey": "worker",
            "prompt": format!("use {astra_canary} to query")
        }]
    })
    .to_string();
    coord.enqueue(StepScript::Reply {
        text: leaked_plan_json,
        usage: Some(TokenUsage {
            input: 90,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_plan_astra = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG02PLN0000000002".into(),
            mode: BotRunMode::Plan,
            goal: "测试协调器计划输出中的模拟密钥拦截与脱敏".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let d_plan_astra = wait_for_run_status(
        &core,
        &r_plan_astra.id,
        &[BotRunStatus::Failed],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(
        d_plan_astra.reason_code,
        Some(BotReasonCode::SecretDetected)
    );
    assert!(d_plan_astra.raw_plan_output.is_none());
    assert_eq!(
        d_plan_astra.steps[0].summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );

    // 3. Assistant reply containing generic `api_key=...` pattern.
    coord.enqueue(StepScript::Reply {
        text: format!("发现明文赋值 {generic_assignment}，已提示清理。"),
        usage: Some(TokenUsage {
            input: 70,
            output: 25,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_ans_generic = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG02GEN0000000003".into(),
            mode: BotRunMode::Answer,
            goal: "测试助手回复中的通用 api_key 赋值脱敏".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let d_ans_generic = wait_for_run_status(
        &core,
        &r_ans_generic.id,
        &[BotRunStatus::Review],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(
        d_ans_generic.steps[0].summary.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );

    // 4. Provider TurnError containing Astra canary.
    coord.enqueue(StepScript::FailError {
        message: format!("provider auth error while using {astra_canary}"),
    });
    let r_err_astra = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG02ERR0000000004".into(),
            mode: BotRunMode::Answer,
            goal: "测试 Provider TurnError 中的 Anthropic 模拟密钥脱敏".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let d_err_astra = wait_for_run_status(
        &core,
        &r_err_astra.id,
        &[BotRunStatus::Failed],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(d_err_astra.reason_code, Some(BotReasonCode::TurnError));
    assert_eq!(
        d_err_astra.error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert_eq!(
        d_err_astra.steps[0].error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );

    // 5. Provider TurnError containing generic `api_key=...` pattern.
    coord.enqueue(StepScript::FailError {
        message: format!("upstream rejected {generic_assignment} during request"),
    });
    let r_err_generic = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG02ERR0000000005".into(),
            mode: BotRunMode::Answer,
            goal: "测试 Provider TurnError 中的通用 api_key 赋值脱敏".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let d_err_generic = wait_for_run_status(
        &core,
        &r_err_generic.id,
        &[BotRunStatus::Failed],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(d_err_generic.reason_code, Some(BotReasonCode::TurnError));
    assert_eq!(
        d_err_generic.error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );
    assert_eq!(
        d_err_generic.steps[0].error.as_deref(),
        Some(BOT_REDACTED_SECRET_PLACEHOLDER)
    );

    // Direct IPC assertions across `bot_run_get`, `bot_run_list`, and `bot_list`.
    for run_id in [
        &d_ans_astra.id,
        &d_plan_astra.id,
        &d_ans_generic.id,
        &d_err_astra.id,
        &d_err_generic.id,
    ] {
        let fetched = core.bot_run_get(run_id).await.unwrap();
        let ipc_json = serde_json::to_string(&fetched).unwrap();
        assert!(
            !ipc_json.contains(astra_canary)
                && !ipc_json.contains("CANARYSECRET998877665544332211"),
            "bot_run_get leaked Astra canary for run {run_id}"
        );
        assert!(
            !ipc_json.contains(generic_canary_val),
            "bot_run_get leaked generic api_key canary for run {run_id}"
        );
    }
    let list_page = core.bot_run_list(&bot.id, None, Some(20)).await.unwrap();
    assert_eq!(list_page.items.len(), 5);
    let list_json = serde_json::to_string(&list_page).unwrap();
    assert!(!list_json.contains(astra_canary) && !list_json.contains(generic_canary_val));
    let summaries_json = serde_json::to_string(&core.bot_list(true).await.unwrap()).unwrap();
    assert!(!summaries_json.contains(astra_canary) && !summaries_json.contains(generic_canary_val));

    // Direct raw SQLite query on `bot_steps`, `bot_runs`, and `bot_audit` columns in `braid.db`!
    let raw_dump = sqlite_dump_raw_bot_tables(&data_dir.join("braid.db"));
    assert_eq!(raw_dump["bot_runs"].as_array().unwrap().len(), 5);
    assert_eq!(raw_dump["bot_steps"].as_array().unwrap().len(), 5);
    let raw_dump_str = serde_json::to_string(&raw_dump).unwrap();
    assert!(
        !raw_dump_str.contains(astra_canary)
            && !raw_dump_str.contains("CANARYSECRET998877665544332211"),
        "Raw SQLite bot_runs/bot_steps/bot_audit leaked Astra simulated secret!"
    );
    assert!(
        !raw_dump_str.contains(generic_canary_val),
        "Raw SQLite bot_runs/bot_steps/bot_audit leaked generic api_key simulated secret!"
    );

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-165 BUG-03: Strict `max_parallel = 1` concurrency protection when
//                Worker 1 times out and ignores cancel (no Worker 2 launch!)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp165_bug03_max_parallel_cap_holds_when_worker_times_out_unverified() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-bug03");
    let repo = tmp.path().join("repo-bug03");
    init_git_repo(&repo, "BUG-03 Parallel Guard Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-bug03", "Bug03Repo", &repo).await;
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(tmp.path().join("worktrees")),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(20),
            step_timeout_override: Some(Duration::from_millis(2500)),
            cancel_confirm_timeout: Duration::from_millis(300),
            ..Default::default()
        },
    );

    let coord = ControlledProvider::new("bug03-coord", "BUG-03 Coord");
    let worker = ControlledProvider::new("bug03-worker", "BUG-03 Hung Worker");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&coord))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&worker))));

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-03 并发上限守卫 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验 max_parallel=1 时 Worker 1 超时忽略取消绝不启动 Worker 2".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "bug03-coord", None),
            workers: vec![target("w", "bug03-worker", None)],
            limits: BotLimits {
                max_workers: 2,
                max_parallel: 1,
                timeout_minutes: 1,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    coord.enqueue(StepScript::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "超时忽略取消的 W1", "targetKey": "w", "prompt": "step 1"},
                {"title": "绝不可启动的 W2", "targetKey": "w", "prompt": "step 2"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 60,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let started = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG030000000000001".into(),
            mode: BotRunMode::Plan,
            goal: "验证并发上限刚性保护".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting = wait_for_run_status(
        &core,
        &started.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(30),
    )
    .await;

    let w1_started = Arc::new(Notify::new());
    let w1_release = Arc::new(Semaphore::new(0));
    worker.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&w1_started),
        release: Arc::clone(&w1_release),
        reply: "never finishes before timeout".into(),
        usage: None,
        ignore_cancel: true,
    });

    let confirm_items: Vec<BotPlanConfirmItem> = awaiting
        .plan
        .as_ref()
        .unwrap()
        .items
        .iter()
        .map(|it| BotPlanConfirmItem {
            id: it.id.clone(),
            title: it.title.clone(),
            target_key: it.target_key.clone(),
            prompt: it.prompt.clone(),
        })
        .collect();
    core.bot_plan_confirm(BotPlanConfirmInput {
        run_id: awaiting.id.clone(),
        expected_revision: awaiting.revision,
        items: confirm_items,
    })
    .await
    .unwrap();

    let rec_run = wait_for_run_status(
        &core,
        &awaiting.id,
        &[BotRunStatus::Reconciling],
        Duration::from_secs(30),
    )
    .await;
    // Allow extra window to confirm dispatcher will never spawn Worker 2.
    tokio::time::sleep(Duration::from_millis(250)).await;
    let rec_stable = core.bot_run_get(&rec_run.id).await.unwrap();

    assert_eq!(
        worker.launches(),
        1,
        "BUG-03: max_parallel=1 must strictly launch 1 worker when Worker 1 times out unverified"
    );
    let w1 = rec_stable.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let w2 = rec_stable.steps.iter().find(|s| s.ordinal == 2).unwrap();
    assert_eq!(w1.status, BotStepStatus::Reconciling);
    assert_eq!(w1.reason_code, Some(BotReasonCode::StopUnverified));
    assert_eq!(w2.status, BotStepStatus::Blocked);
    assert_eq!(w2.reason_code, Some(BotReasonCode::ReconciliationPending));
    assert!(w2.started_at.is_none());

    // Unused step reservation for W2 must be released (1 coordinator + 1 started W1 = 2).
    let daily = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot.id)
        .await
        .unwrap();
    assert_eq!(daily.steps_used, 2);

    // WP-166 P1-01: While local Worker 1 is still actively running (`w1_release` not yet released),
    // `ConfirmStopped` MUST reject with `conflict [stopUnverified]` and keep the slot occupied!
    let live_err = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_stable.id.clone(),
            expected_revision: rec_stable.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap_err();
    assert_eq!(live_err.code, BraidError::CONFLICT);
    assert!(live_err.message.contains("[stopUnverified]"));
    assert_eq!(worker.launches(), 1);

    // Once Worker 1 actually finishes (releases), `ConfirmStopped` preserves W1's completed
    // output (`Partial`) and frees the slot!
    w1_release.add_permits(1);
    let w1_task_id = w1.task_id.as_deref().unwrap();
    let w1_turn_id = w1.turn_id.as_deref().unwrap();
    timeout(Duration::from_secs(30), async {
        loop {
            if !core
                .bots()
                .executor()
                .is_managed_turn_active(w1_task_id, w1_turn_id)
                .await
                .unwrap()
                .is_active()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let settled = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_stable.id.clone(),
            expected_revision: rec_stable.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(settled.status, BotRunStatus::Partial);
    assert!(settled.status.has_released_slot());

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-165 BUG-04: Complete SSH disconnect -> Reconciling -> double cancel stays
//                Reconciling -> ActiveRunExists -> Reprobe (keep & auto-settle) ->
//                ConfirmStopped (preserve Completed, redacted audit, new run OK)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp165_bug04_ssh_reconciling_manual_verify_and_reprobe_recovery_loop() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-bug04");
    let wt_dir = tmp.path().join("worktrees");
    let repo = tmp.path().join("repo-bug04");
    let base_commit = init_git_repo(&repo, "BUG-04 Reconcile Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();

    // Seed SSH host + remote workspace + disconnected running remote Bot step.
    store
        .ssh_hosts()
        .save(&SshHostConfig {
            id: "wp165-ssh".into(),
            name: "WP-165 SSH".into(),
            host: "wp165-ssh.invalid".into(),
            port: Some(22),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/dev".into()),
            agy_command: None,
            codex_command: None,
            claude_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
        })
        .await
        .unwrap();
    let remote_ws = Workspace {
        id: "ws-wp165-ssh".into(),
        name: "WP-165 Remote Repo".into(),
        path: "/home/dev/repo".into(),
        ssh_host_id: Some("wp165-ssh".into()),
        is_git: true,
        default_provider: Some("ssh:wp165-ssh:codex".into()),
        pinned: false,
        archived: false,
        created_at: DAY_1_NOON,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&remote_ws).await.unwrap();

    let bots_repo = store.bots().with_clock(Arc::clone(&clock) as _);
    let remote_bot = bots_repo
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-04 SSH 待核实恢复 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验 SSH 断连待核实恢复闭环".into(),
            rules: "".into(),
            workspace_id: remote_ws.id.clone(),
            coordinator: target("coordinator", "ssh:wp165-ssh:codex", None),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    let secret_goal_canary = "BUG04_GOAL_PLAINTEXT_MUST_NOT_ENTER_AUDIT";
    let ssh_run = bots_repo
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "01JWP165BUG04SSH0000000001".into(),
            mode: BotRunMode::Answer,
            goal: format!("远端 SSH 断连任务 {secret_goal_canary}"),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH 协调".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let s1 = &ssh_run.steps[0];
    assert!(matches!(
        bots_repo.claim_step_launch(&s1.id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: s1.id.clone(),
            worktree_path: Some("/home/dev/.local/share/braid/worktrees/wp165-ssh-1".into()),
            worktree_branch: Some("braid/bot-wp165-ssh-1".into()),
        })
        .await
        .unwrap();
    let t1_id = s1.task_id.clone().unwrap();
    let turn1_id = s1.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: t1_id.clone(),
            workspace_id: remote_ws.id.clone(),
            title: "[Bot] SSH 协调".into(),
            provider: "ssh:wp165-ssh:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Running,
            unread: false,
            cwd: "/home/dev/.local/share/braid/worktrees/wp165-ssh-1".into(),
            worktree: None,
            provider_session_id: Some("remote-sess-wp165-1".into()),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: DAY_1_NOON,
            updated_at: DAY_1_NOON,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&t1_id, &turn1_id, DAY_1_NOON)
        .await
        .unwrap();
    store
        .events()
        .append(
            &t1_id,
            vec![
                (
                    Some(turn1_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn1_id.clone(),
                        content: vec![ContentBlock::Text {
                            text: "remote prompt".into(),
                        }],
                    },
                    DAY_1_NOON,
                ),
                (
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    DAY_1_NOON + 50,
                ),
            ],
        )
        .await
        .unwrap();

    // 1. Simulated restart -> recovers into `Reconciling`.
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git.clone()),
        Some(wt_dir.clone()),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            cancel_confirm_timeout: Duration::from_millis(200),
            ..Default::default()
        },
    );
    let _ = core.recover_interrupted_tasks().await.unwrap();
    let rec_report = core.recover_bots_on_startup().await.unwrap();
    assert_eq!(rec_report.reconciling_runs, 1);

    // 2. Two `bot_run_cancel` calls MUST keep `Reconciling` (`StopUnverified`).
    let cancel1 = core.bot_run_cancel(&ssh_run.id).await.unwrap();
    assert_eq!(cancel1.status, BotRunStatus::Reconciling);
    assert_eq!(cancel1.reason_code, Some(BotReasonCode::StopUnverified));

    let cancel2 = core.bot_run_cancel(&ssh_run.id).await.unwrap();
    assert_eq!(cancel2.status, BotRunStatus::Reconciling);
    assert_eq!(cancel2.reason_code, Some(BotReasonCode::StopUnverified));

    // 3. `bot_run_start` blocked by `ActiveRunExists`.
    let active_err = core
        .bot_run_start(BotRunStartInput {
            bot_id: remote_bot.id.clone(),
            request_id: "01JWP165BUG04BLK0000000002".into(),
            mode: BotRunMode::Answer,
            goal: "待核实占槽期间应被阻止".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap_err();
    assert_eq!(active_err.code, BraidError::CONFLICT);
    assert!(active_err.message.contains("[activeRunExists]"));

    // 4. `bot_run_reconcile(Reprobe)` while still unverified stays `Reconciling` and bumps revision.
    let reprobed = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: cancel2.id.clone(),
            expected_revision: cancel2.revision,
            action: BotReconcileAction::Reprobe,
        })
        .await
        .unwrap();
    assert_eq!(reprobed.status, BotRunStatus::Reconciling);
    assert_eq!(reprobed.revision, cancel2.revision + 1);

    // 5. `bot_run_reconcile(ConfirmStopped)` frees slot (`Interrupted`), writes redacted audit.
    let confirmed = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: reprobed.id.clone(),
            expected_revision: reprobed.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(confirmed.status, BotRunStatus::Interrupted);
    assert!(confirmed.status.has_released_slot());
    assert_eq!(
        confirmed.result.as_ref().unwrap().verification_status,
        BotVerificationStatus::Unverified
    );

    let audits = store
        .bots()
        .list_audit(BotAuditQuery {
            bot_id: Some(remote_bot.id.clone()),
            run_id: Some(confirmed.id.clone()),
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
    let audits_json = serde_json::to_string(&audits).unwrap();
    assert!(
        !audits_json.contains(secret_goal_canary),
        "Reconcile audit must stay redacted and never contain raw goal plaintext"
    );

    // 6. Second SSH run: once persisted TurnCompleted arrives, `Reprobe` auto-settles & frees slot!
    let ssh_run2 = bots_repo
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "01JWP165BUG04REP0000000003".into(),
            mode: BotRunMode::Answer,
            goal: "补齐终态后 Reprobe 自动释放槽位".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit: base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH 协调 2".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .expect("slot must be free after ConfirmStopped")
        .run;
    let s2 = &ssh_run2.steps[0];
    bots_repo.claim_step_launch(&s2.id).await.unwrap();
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: s2.id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let t2_id = s2.task_id.clone().unwrap();
    let turn2_id = s2.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: t2_id.clone(),
            workspace_id: remote_ws.id.clone(),
            title: "[Bot] SSH 协调 2".into(),
            provider: "ssh:wp165-ssh:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: "/home/dev/repo".into(),
            worktree: None,
            provider_session_id: Some("remote-sess-wp165-2".into()),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: DAY_1_NOON + 1000,
            updated_at: DAY_1_NOON + 1000,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&t2_id, &turn2_id, DAY_1_NOON + 1000)
        .await
        .unwrap();
    store
        .events()
        .append(
            &t2_id,
            vec![
                (
                    Some(turn2_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn2_id.clone(),
                        content: vec![ContentBlock::Text {
                            text: "remote prompt 2".into(),
                        }],
                    },
                    DAY_1_NOON + 1000,
                ),
                (
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    DAY_1_NOON + 1020,
                ),
            ],
        )
        .await
        .unwrap();
    let rec2 = bots_repo
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: ssh_run2.id.clone(),
            expected_revision: None,
            step_ids: vec![s2.id.clone()],
            reason_code: BotReasonCode::ReconciliationPending,
            error: Some("断连待核实".into()),
        })
        .await
        .unwrap();
    store
        .events()
        .append(
            &t2_id,
            vec![
                (
                    Some(turn2_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: "msg-wp165-ssh2".into(),
                        text: "远端补齐后的最终结论".into(),
                    },
                    DAY_1_NOON + 1050,
                ),
                (
                    Some(turn2_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id: turn2_id.clone(),
                        stop_reason: StopReason::EndTurn,
                        usage: Some(TokenUsage {
                            input: 100,
                            output: 40,
                            cached: None,
                            reasoning: None,
                        }),
                        duration_ms: 40,
                    },
                    DAY_1_NOON + 1060,
                ),
            ],
        )
        .await
        .unwrap();

    let reprobe_settled = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec2.id.clone(),
            expected_revision: rec2.revision,
            action: BotReconcileAction::Reprobe,
        })
        .await
        .unwrap();
    assert_eq!(reprobe_settled.status, BotRunStatus::Review);
    assert_eq!(reprobe_settled.steps[0].status, BotStepStatus::Completed);
    assert_eq!(
        reprobe_settled.steps[0].summary.as_deref(),
        Some("远端补齐后的最终结论")
    );

    // 7. Local multi-worker Reconciling (W1 Completed + W2 Reconciling): ConfirmStopped
    //    preserves W1 Completed -> settles to `Partial`, and new `bot_run_start` succeeds immediately!
    let p_local = ControlledProvider::new("bug04-local", "BUG-04 Local");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&p_local))));
    let local_ws = register_local_workspace(&store, "ws-bug04-local", "Bug04Local", &repo).await;
    let local_bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-04 保留已完成步与新委托验证 Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "核验 ConfirmStopped 保留已完成步结为 Partial 且立即允许新委托".into(),
            rules: "".into(),
            workspace_id: local_ws.id.clone(),
            coordinator: target("coordinator", "bug04-local", None),
            workers: vec![target("w", "bug04-local", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let partial_run = bots_repo
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: local_bot.id.clone(),
            request_id: "01JWP165BUG04PRT0000000004".into(),
            mode: BotRunMode::Plan,
            goal: "W1 已完成且 W2 待核实".into(),
            expected_profile_revision: local_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            base_commit,
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] 规划".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let coord_id = partial_run.steps[0].id.clone();
    bots_repo.claim_step_launch(&coord_id).await.unwrap();
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: coord_id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_repo
        .settle_and_finish_step(SettleStepInput {
            step_id: coord_id,
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(1),
            usage: Some(TokenUsage {
                input: 40,
                output: 20,
                cached: None,
                reasoning: None,
            }),
            summary: Some("plan ok".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let awaiting_p = bots_repo
        .record_plan_draft(RecordPlanDraftInput {
            run_id: partial_run.id.clone(),
            expected_revision: partial_run.revision,
            plan: BotPlan {
                version: 1,
                items: vec![
                    BotPlanItem {
                        id: "01JWP165PITEM0000000000001".into(),
                        title: "W1 已完成项".into(),
                        target_key: "w".into(),
                        prompt: "p1".into(),
                        resolved_target: local_bot.workers[0].clone(),
                    },
                    BotPlanItem {
                        id: "01JWP165PITEM0000000000002".into(),
                        title: "W2 待核实项".into(),
                        target_key: "w".into(),
                        prompt: "p2".into(),
                        resolved_target: local_bot.workers[0].clone(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let exec_p = bots_repo
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: awaiting_p.id.clone(),
            expected_revision: awaiting_p.revision,
            items: awaiting_p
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
    let pw1 = exec_p.steps[1].id.clone();
    let pw2 = exec_p.steps[2].id.clone();
    bots_repo.claim_step_launch(&pw1).await.unwrap();
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: pw1.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_repo
        .settle_and_finish_step(SettleStepInput {
            step_id: pw1.clone(),
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(2),
            usage: Some(TokenUsage {
                input: 100,
                output: 50,
                cached: None,
                reasoning: None,
            }),
            summary: Some("W1 保留产出证据".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_repo.claim_step_launch(&pw2).await.unwrap();
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: pw2.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let pw2_task_id = exec_p.steps[2].task_id.clone().unwrap();
    let pw2_turn_id = exec_p.steps[2].turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: pw2_task_id.clone(),
            workspace_id: local_ws.id.clone(),
            title: "W2 待核实项".into(),
            provider: "bug04-local".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Running,
            unread: false,
            cwd: repo.to_string_lossy().into_owned(),
            worktree: None,
            provider_session_id: Some("sess-bug04-pw2".into()),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: DAY_1_NOON,
            updated_at: DAY_1_NOON,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&pw2_task_id, &pw2_turn_id, DAY_1_NOON)
        .await
        .unwrap();
    let rec_partial = bots_repo
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: exec_p.id.clone(),
            expected_revision: None,
            step_ids: vec![pw2.clone()],
            reason_code: BotReasonCode::StopUnverified,
            error: Some("W2 停止未证实".into()),
        })
        .await
        .unwrap();

    let settled_partial = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_partial.id.clone(),
            expected_revision: rec_partial.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(settled_partial.status, BotRunStatus::Partial);
    assert_eq!(
        settled_partial
            .steps
            .iter()
            .find(|s| s.id == pw1)
            .unwrap()
            .status,
        BotStepStatus::Completed
    );
    assert_eq!(
        settled_partial
            .steps
            .iter()
            .find(|s| s.id == pw1)
            .unwrap()
            .summary
            .as_deref(),
        Some("W1 保留产出证据")
    );
    assert_eq!(
        settled_partial
            .steps
            .iter()
            .find(|s| s.id == pw2)
            .unwrap()
            .status,
        BotStepStatus::Interrupted
    );

    // Immediately start a fresh delegation on the freed slot!
    p_local.enqueue(StepScript::Reply {
        text: "释放槽位后的全新委托顺利完成".into(),
        usage: Some(TokenUsage {
            input: 50,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let fresh = core
        .bot_run_start(BotRunStartInput {
            bot_id: local_bot.id.clone(),
            request_id: "01JWP165BUG04NEW0000000005".into(),
            mode: BotRunMode::Answer,
            goal: "确认释放后立即可发起新委托".into(),
            expected_profile_revision: local_bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let fresh_done = wait_for_run_status(
        &core,
        &fresh.id,
        &[BotRunStatus::Review],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(fresh_done.status, BotRunStatus::Review);

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-165 BUG-05: Deleting active Worker 1 Task (or takeover) halts remaining
//                serial workers W2/W3 as Blocked & releases their reservations
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp165_bug05_deleting_active_worker_task_or_takeover_halts_remaining_workers() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-bug05");
    let repo = tmp.path().join("repo-bug05");
    init_git_repo(&repo, "BUG-05 Task Delete Halt Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-bug05", "Bug05Repo", &repo).await;
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(tmp.path().join("worktrees")),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            liveness_poll_interval: Duration::from_millis(20),
            ..Default::default()
        },
    );

    let coord = ControlledProvider::new("bug05-coord", "BUG-05 Coord");
    let worker_del = ControlledProvider::new("bug05-worker-del", "BUG-05 Worker Del");
    let worker_to = ControlledProvider::new("bug05-worker-to", "BUG-05 Worker Takeover");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&coord))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&worker_del))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&worker_to))));

    // Part A: 3 serial workers (`max_parallel = 1`), delete active Worker 1's Task -> strictly 1 launch!
    let bot_del = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-05 删任务联动中止 Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "核验删除运行中首个 Task 立即阻断剩余 W2/W3".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "bug05-coord", None),
            workers: vec![target("w", "bug05-worker-del", None)],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 1,
                timeout_minutes: 10,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    coord.enqueue(StepScript::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "串行 W1", "targetKey": "w", "prompt": "run 1"},
                {"title": "串行 W2", "targetKey": "w", "prompt": "run 2"},
                {"title": "串行 W3", "targetKey": "w", "prompt": "run 3"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 50,
            output: 25,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_del = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_del.id.clone(),
            request_id: "01JWP165BUG05DEL0000000001".into(),
            mode: BotRunMode::Plan,
            goal: "3 串行 Worker 删除首个运行中 Task".into(),
            expected_profile_revision: bot_del.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_del = wait_for_run_status(
        &core,
        &r_del.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(30),
    )
    .await;

    let w1_started = Arc::new(Notify::new());
    let w1_release = Arc::new(Semaphore::new(0));
    worker_del.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&w1_started),
        release: Arc::clone(&w1_release),
        reply: "never completes because task is deleted".into(),
        usage: None,
        ignore_cancel: false,
    });

    let del_items: Vec<BotPlanConfirmItem> = awaiting_del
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
        .collect();
    core.bot_plan_confirm(BotPlanConfirmInput {
        run_id: awaiting_del.id.clone(),
        expected_revision: awaiting_del.revision,
        items: del_items,
    })
    .await
    .unwrap();

    timeout(Duration::from_secs(30), w1_started.notified())
        .await
        .expect("worker 1 started");
    let running_del = core.bot_run_get(&awaiting_del.id).await.unwrap();
    let w1_task_id = running_del
        .steps
        .iter()
        .find(|s| s.ordinal == 1)
        .unwrap()
        .task_id
        .clone()
        .expect("worker 1 task_id");

    // Delete Worker 1's active Task!
    core.task_delete(&w1_task_id).await.unwrap();
    w1_release.add_permits(3);

    let done_del = wait_for_run_status(
        &core,
        &awaiting_del.id,
        &[
            BotRunStatus::Failed,
            BotRunStatus::Cancelled,
            BotRunStatus::Partial,
            BotRunStatus::Interrupted,
        ],
        Duration::from_secs(30),
    )
    .await;

    assert_eq!(
        worker_del.launches(),
        1,
        "BUG-05: deleting active Worker 1 task must launch STRICTLY 1 worker (never W2 or W3)"
    );
    let dw1 = done_del.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let dw2 = done_del.steps.iter().find(|s| s.ordinal == 2).unwrap();
    let dw3 = done_del.steps.iter().find(|s| s.ordinal == 3).unwrap();
    assert!(dw1.task_missing);
    assert_eq!(dw1.reason_code, Some(BotReasonCode::TaskDeleted));
    assert_eq!(dw2.status, BotStepStatus::Blocked);
    assert_eq!(dw2.reason_code, Some(BotReasonCode::TaskDeleted));
    assert!(dw2.started_at.is_none());
    assert_eq!(dw3.status, BotStepStatus::Blocked);
    assert_eq!(dw3.reason_code, Some(BotReasonCode::TaskDeleted));
    assert!(dw3.started_at.is_none());

    // Unused reservations for W2 & W3 must be released (coord + W1 = 2).
    let daily_del = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot_del.id)
        .await
        .unwrap();
    assert_eq!(daily_del.steps_used, 2);

    // Part B: 3 serial workers, W1 taken over in original session -> strictly 1 launch,
    //         W1 Completed preserved as `Partial`, W2/W3 Blocked(TaskTakenOver) & reservations released!
    let bot_to = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-05 原会话接管联动中止 Bot".into(),
            avatar: BotAvatar::Code,
            purpose: "核验原会话接管中止未启动 W2/W3 并保留 W1 完成结果".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "bug05-coord", None),
            workers: vec![target("w", "bug05-worker-to", None)],
            limits: BotLimits {
                max_workers: 3,
                max_parallel: 1,
                timeout_minutes: 10,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    coord.enqueue(StepScript::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "接管 W1", "targetKey": "w", "prompt": "to 1"},
                {"title": "接管 W2", "targetKey": "w", "prompt": "to 2"},
                {"title": "接管 W3", "targetKey": "w", "prompt": "to 3"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 40,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_to = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot_to.id.clone(),
            request_id: "01JWP165BUG05TKO0000000002".into(),
            mode: BotRunMode::Plan,
            goal: "验证原会话接管中止后续 Worker".into(),
            expected_profile_revision: bot_to.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    let awaiting_to = wait_for_run_status(
        &core,
        &r_to.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(30),
    )
    .await;

    let to_started = Arc::new(Notify::new());
    let to_release = Arc::new(Semaphore::new(0));
    worker_to.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&to_started),
        release: Arc::clone(&to_release),
        reply: "W1 接管前托管产出".into(),
        usage: Some(TokenUsage {
            input: 80,
            output: 30,
            cached: None,
            reasoning: None,
        }),
        ignore_cancel: false,
    });
    let to_items: Vec<BotPlanConfirmItem> = awaiting_to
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
        .collect();
    let confirmed_to = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: awaiting_to.id.clone(),
            expected_revision: awaiting_to.revision,
            items: to_items,
        })
        .await
        .unwrap();
    timeout(Duration::from_secs(30), to_started.notified())
        .await
        .expect("takeover w1 started");
    let to_w1_task = confirmed_to
        .steps
        .iter()
        .find(|s| s.ordinal == 1)
        .unwrap()
        .task_id
        .clone()
        .unwrap();
    // Simulate user follow-up takeover turn on W1's original session.
    store
        .turns()
        .insert(&to_w1_task, "wp165-user-takeover-turn", DAY_1_NOON + 500)
        .await
        .unwrap();
    to_release.add_permits(1);

    let done_to = wait_for_run_status(
        &core,
        &confirmed_to.id,
        &[BotRunStatus::Partial],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(worker_to.launches(), 1);
    assert_eq!(done_to.reason_code, Some(BotReasonCode::TaskTakenOver));
    assert_eq!(
        done_to
            .steps
            .iter()
            .find(|s| s.ordinal == 1)
            .unwrap()
            .status,
        BotStepStatus::Completed
    );
    assert_eq!(
        done_to
            .steps
            .iter()
            .find(|s| s.ordinal == 2)
            .unwrap()
            .status,
        BotStepStatus::Blocked
    );
    assert_eq!(
        done_to
            .steps
            .iter()
            .find(|s| s.ordinal == 2)
            .unwrap()
            .reason_code,
        Some(BotReasonCode::TaskTakenOver)
    );
    assert_eq!(
        done_to
            .steps
            .iter()
            .find(|s| s.ordinal == 3)
            .unwrap()
            .status,
        BotStepStatus::Blocked
    );
    let daily_to = store
        .bots()
        .with_clock(Arc::clone(&clock) as _)
        .daily_quota_usage(&bot_to.id)
        .await
        .unwrap();
    assert_eq!(daily_to.steps_used, 2);

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-165 BUG-06: Late `bot_run_cancel` after coordinator/tail step Completed
//                but before finalize preserves outcome (`Review` / `AwaitingPlan`)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp165_bug06_late_cancel_before_finalize_preserves_completed_results() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-bug06");
    let repo = tmp.path().join("repo-bug06");
    init_git_repo(&repo, "BUG-06 Late Cancel Guard Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-bug06", "Bug06Repo", &repo).await;

    let fault_hook = ToggleFaultHook::new();
    fault_hook.skip_finalize_coord.store(true, Ordering::SeqCst);
    fault_hook
        .skip_finalize_workers
        .store(true, Ordering::SeqCst);

    let core = BraidCore::with_bot_runner_config(
        store,
        Some(git),
        Some(tmp.path().join("worktrees")),
        BotRunnerConfig {
            clock: Some(clock),
            liveness_poll_interval: Duration::from_millis(20),
            fault_hook: Some(Arc::clone(&fault_hook) as _),
            ..Default::default()
        },
    );

    let coord = ControlledProvider::new("bug06-coord", "BUG-06 Coord");
    let worker = ControlledProvider::new("bug06-worker", "BUG-06 Worker");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&coord))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&worker))));

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "BUG-06 迟到取消保护 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验步骤已完成但汇总前调用 bot_run_cancel 绝不覆写为 Cancelled".into(),
            rules: "".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "bug06-coord", None),
            workers: vec![target("w1", "bug06-worker", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // 1. Answer mode: coordinator step Completed before `finalize_run` -> late cancel settles to `Review`!
    coord.enqueue(StepScript::Reply {
        text: "直接答复已完成但尚待汇总".into(),
        usage: Some(TokenUsage {
            input: 110,
            output: 70,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_ans = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG06ANS0000000001".into(),
            mode: BotRunMode::Answer,
            goal: "直接答复汇总前迟到取消".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(30),
        fault_hook.coord_settled_notify.notified(),
    )
    .await
    .expect("answer coordinator settled");
    let pre_ans = core.bot_run_get(&r_ans.id).await.unwrap();
    assert_eq!(pre_ans.status, BotRunStatus::Planning);
    assert_eq!(pre_ans.steps[0].status, BotStepStatus::Completed);

    let after_ans_cancel = core.bot_run_cancel(&r_ans.id).await.unwrap();
    assert_eq!(
        after_ans_cancel.status,
        BotRunStatus::Review,
        "BUG-06: late cancel after answer coordinator Completed must settle to Review, NEVER Cancelled"
    );
    assert_eq!(after_ans_cancel.steps[0].status, BotStepStatus::Completed);
    assert_eq!(
        after_ans_cancel.result.as_ref().unwrap().usage.total_tokens,
        180
    );

    // 2. Plan mode coordinator: Completed before `record_plan_draft` -> late cancel settles to `AwaitingPlan`!
    coord.enqueue(StepScript::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "迟到取消保留草稿项", "targetKey": "w1", "prompt": "检查并输出结论"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 95,
            output: 45,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let r_plan = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP165BUG06PLN0000000002".into(),
            mode: BotRunMode::Plan,
            goal: "规划阶段落盘草稿前迟到取消".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(30),
        fault_hook.coord_settled_notify.notified(),
    )
    .await
    .expect("plan coordinator settled");

    let after_plan_cancel = core.bot_run_cancel(&r_plan.id).await.unwrap();
    assert_eq!(
        after_plan_cancel.status,
        BotRunStatus::AwaitingPlan,
        "BUG-06: late cancel after plan coordinator Completed must settle to AwaitingPlan, NEVER Cancelled"
    );
    assert_eq!(after_plan_cancel.plan.as_ref().unwrap().items.len(), 1);

    // 3. Plan mode tail worker: Completed before `finalize_run` -> late cancel settles to `Review`!
    worker.enqueue(StepScript::Reply {
        text: "尾步 Worker 已完成但尚待汇总".into(),
        usage: Some(TokenUsage {
            input: 130,
            output: 70,
            cached: None,
            reasoning: None,
        }),
        write_file: Some(("docs/handoff/wp165-bug06-note.md".into(), "# OK\n".into())),
    });
    let plan_item = &after_plan_cancel.plan.as_ref().unwrap().items[0];
    let confirmed = core
        .bot_plan_confirm(BotPlanConfirmInput {
            run_id: after_plan_cancel.id.clone(),
            expected_revision: after_plan_cancel.revision,
            items: vec![BotPlanConfirmItem {
                id: plan_item.id.clone(),
                title: plan_item.title.clone(),
                target_key: plan_item.target_key.clone(),
                prompt: plan_item.prompt.clone(),
            }],
        })
        .await
        .unwrap();
    timeout(
        Duration::from_secs(30),
        fault_hook.workers_settled_notify.notified(),
    )
    .await
    .expect("tail worker settled");
    let pre_exec = core.bot_run_get(&confirmed.id).await.unwrap();
    assert_eq!(pre_exec.status, BotRunStatus::Executing);
    assert_eq!(pre_exec.steps[1].status, BotStepStatus::Completed);

    let after_worker_cancel = core.bot_run_cancel(&confirmed.id).await.unwrap();
    assert_eq!(
        after_worker_cancel.status,
        BotRunStatus::Review,
        "BUG-06: late cancel after tail worker Completed must settle to Review, NEVER Cancelled"
    );
    assert_eq!(
        after_worker_cancel.steps[1].status,
        BotStepStatus::Completed
    );
    assert_eq!(
        after_worker_cancel.steps[1].summary.as_deref(),
        Some("尾步 Worker 已完成但尚待汇总")
    );

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-168 P1-01: Live local Worker in `Reconciling` under `maxParallel = 1`
//               MUST reject `ConfirmStopped` (`conflict [stopUnverified]`),
//               hold the slot against a 2nd `bot_run_start` (`ActiveRunExists`),
//               keep total launches == 1, and allow the 2nd delegation ONLY
//               after the live local Worker exits and the slot is reconciled.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp168_p1_01_live_local_worker_reconcile_confirm_stopped_rejects_and_protects_max_parallel()
{
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-wp168-p1-01");
    let repo = tmp.path().join("项目 P1-01 并发守卫仓库");
    init_git_repo(&repo, "WP-168 P1-01 Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();
    let ws = register_local_workspace(&store, "ws-wp168-p101", "P101Repo", &repo).await;
    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(tmp.path().join("worktrees")),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            step_timeout_override: Some(Duration::from_millis(2500)),
            cancel_confirm_timeout: Duration::from_millis(300),
            liveness_poll_interval: Duration::from_millis(20),
            shutdown_grace_timeout: Duration::from_millis(300),
            ..Default::default()
        },
    );

    let coord = ControlledProvider::new("wp168-p101-coord", "WP-168 P1-01 Coord");
    let worker = ControlledProvider::new("wp168-p101-worker", "WP-168 P1-01 Live Worker");
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&coord))));
    core.register_provider(Arc::new(ArcControlledProvider(Arc::clone(&worker))));

    let bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "WP-168 P1-01 并发上限回归 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验活跃本地 Worker 超时进入 Reconciling 时 ConfirmStopped 拒放且严格保槽"
                .into(),
            rules: "始终在确认退出后才释放执行槽".into(),
            workspace_id: ws.id.clone(),
            coordinator: target("coordinator", "wp168-p101-coord", None),
            workers: vec![target("w1", "wp168-p101-worker", None)],
            limits: BotLimits {
                max_workers: 2,
                max_parallel: 1,
                timeout_minutes: 10,
                daily_steps: 20,
                daily_tokens: None,
            },
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();

    // Persist real `MEMORY.md` on disk and bind every delegation to its revision.
    let mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: bot.id.clone(),
            expected_revision: bot.memory_revision.clone(),
            markdown: "# WP-168 P1-01 Memory\n- maxParallel=1 严格不突破\n".into(),
        })
        .await
        .unwrap();
    assert!(
        data_dir
            .join("bots")
            .join(&bot.id)
            .join("MEMORY.md")
            .exists(),
        "real MEMORY.md must exist on disk"
    );

    coord.enqueue(StepScript::Reply {
        text: serde_json::json!({
            "version": 1,
            "items": [
                {"title": "W1 本地持续存活任务", "targetKey": "w1", "prompt": "执行步骤 1"},
                {"title": "W2 禁止抢槽启动任务", "targetKey": "w1", "prompt": "执行步骤 2"}
            ]
        })
        .to_string(),
        usage: Some(TokenUsage {
            input: 55,
            output: 25,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });

    let run1 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP168P101RUN10000000001".into(),
            mode: BotRunMode::Plan,
            goal: "验证存活本地 Worker 时 ConfirmStopped 拒绝放行".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let awaiting1 = wait_for_run_status(
        &core,
        &run1.id,
        &[BotRunStatus::AwaitingPlan],
        Duration::from_secs(30),
    )
    .await;

    let w1_started = Arc::new(Notify::new());
    let w1_release = Arc::new(Semaphore::new(0));
    worker.enqueue(StepScript::HoldUntilReleased {
        started: Arc::clone(&w1_started),
        release: Arc::clone(&w1_release),
        reply: "W1 本地任务退出后产出的完整结果".into(),
        usage: Some(TokenUsage {
            input: 80,
            output: 40,
            cached: None,
            reasoning: None,
        }),
        ignore_cancel: true,
    });

    let items1: Vec<BotPlanConfirmItem> = awaiting1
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
        .collect();
    core.bot_plan_confirm(BotPlanConfirmInput {
        run_id: awaiting1.id.clone(),
        expected_revision: awaiting1.revision,
        items: items1,
    })
    .await
    .unwrap();

    let rec_run = wait_for_run_status(
        &core,
        &awaiting1.id,
        &[BotRunStatus::Reconciling],
        Duration::from_secs(30),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    let w1 = rec_run.steps.iter().find(|s| s.ordinal == 1).unwrap();
    let w2 = rec_run.steps.iter().find(|s| s.ordinal == 2).unwrap();
    let w1_task_id = w1.task_id.as_deref().unwrap();
    let w1_turn_id = w1.turn_id.as_deref().unwrap();
    assert_eq!(w1.status, BotStepStatus::Reconciling);
    assert_eq!(w2.status, BotStepStatus::Blocked);
    assert_eq!(
        core.bots()
            .executor()
            .is_managed_turn_active(w1_task_id, w1_turn_id)
            .await
            .unwrap(),
        braid_core::bot_execution::ManagedTurnActivity::Running
    );
    assert_eq!(worker.launches(), 1);

    // 1. `ConfirmStopped` while local Worker 1 is still actively running MUST fail with
    //    `conflict [stopUnverified]` and keep the run in `Reconciling` without bumping revision.
    let reject_err = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_run.id.clone(),
            expected_revision: rec_run.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap_err();
    assert_eq!(reject_err.code, BraidError::CONFLICT);
    assert!(
        reject_err.message.contains("[stopUnverified]"),
        "expected [stopUnverified], got: {}",
        reject_err.message
    );
    let after_reject = core.bot_run_get(&rec_run.id).await.unwrap();
    assert_eq!(after_reject.status, BotRunStatus::Reconciling);
    assert_eq!(after_reject.revision, rec_run.revision);

    // 2. A second `bot_run_start` MUST be rejected by `ActiveRunExists`, keeping total launches == 1!
    let active_err = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP168P101RUN2BLOCK00002".into(),
            mode: BotRunMode::Plan,
            goal: "活跃本地 Worker 占槽期间禁止二次委托".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap_err();
    assert_eq!(active_err.code, BraidError::CONFLICT);
    assert!(
        active_err.message.contains("[activeRunExists]"),
        "expected [activeRunExists], got: {}",
        active_err.message
    );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        worker.launches(),
        1,
        "P1-01: cumulative worker launches MUST remain strictly 1 while Worker 1 is still alive"
    );

    // 3. Release local Worker 1 and wait until its managed turn genuinely stops (`!is_active()`).
    w1_release.add_permits(1);
    timeout(Duration::from_secs(30), async {
        loop {
            if !core
                .bots()
                .executor()
                .is_managed_turn_active(w1_task_id, w1_turn_id)
                .await
                .unwrap()
                .is_active()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Worker 1 must exit cleanly after permit release");

    // 4. Now reconcile releases the slot (and preserves W1's arrived completed output as `Partial`).
    let settled = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: after_reject.id.clone(),
            expected_revision: after_reject.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(settled.status, BotRunStatus::Partial);
    assert!(settled.status.has_released_slot());
    let w1_done = settled.steps.iter().find(|s| s.ordinal == 1).unwrap();
    assert_eq!(w1_done.status, BotStepStatus::Completed);
    assert_eq!(
        w1_done.summary.as_deref(),
        Some("W1 本地任务退出后产出的完整结果")
    );

    // 5. Only now can a second delegation start and complete cleanly!
    coord.enqueue(StepScript::Reply {
        text: "槽位核实释放后第二次委托顺利完成".into(),
        usage: Some(TokenUsage {
            input: 40,
            output: 20,
            cached: None,
            reasoning: None,
        }),
        write_file: None,
    });
    let run2 = core
        .bot_run_start(BotRunStartInput {
            bot_id: bot.id.clone(),
            request_id: "01JWP168P101RUN2OK00000003".into(),
            mode: BotRunMode::Answer,
            goal: "本地 Worker 退出释放槽位后的二次委托".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: mem.revision.clone(),
        })
        .await
        .unwrap();
    let run2_done = wait_for_run_status(
        &core,
        &run2.id,
        &[BotRunStatus::Review],
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(run2_done.status, BotRunStatus::Review);
    assert_eq!(run2_done.memory_revision, mem.revision);
    assert_eq!(
        run2_done.steps[0].summary.as_deref(),
        Some("槽位核实释放后第二次委托顺利完成")
    );

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-168 P1-02: SSH disconnect `Reconciling` -> persisted assistant reply,
//               TokenUsage & `TurnCompleted` arrive -> `ConfirmStopped` MUST
//               settle to `Review (Succeeded)` preserving full reply & usage
//               (NEVER overwrite as `Interrupted`); dual-worker (1 arrived
//               Completed + 1 genuinely unverified) settles to `Partial`.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp168_p1_02_ssh_reconciling_confirm_stopped_preserves_arrived_completion_and_dual_worker_partial()
 {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-wp168-p1-02");
    let wt_dir = tmp.path().join("worktrees");
    let repo = tmp.path().join("repo-wp168-p1-02");
    let base_commit = init_git_repo(&repo, "WP-168 P1-02 Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();

    store
        .ssh_hosts()
        .save(&SshHostConfig {
            id: "wp168-p102-ssh".into(),
            name: "WP-168 P1-02 SSH".into(),
            host: "wp168-p102.invalid".into(),
            port: Some(22),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/dev".into()),
            agy_command: None,
            codex_command: None,
            claude_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
        })
        .await
        .unwrap();
    let remote_ws = Workspace {
        id: "ws-wp168-p102-ssh".into(),
        name: "WP-168 Remote P1-02".into(),
        path: "/home/dev/repo".into(),
        ssh_host_id: Some("wp168-p102-ssh".into()),
        is_git: true,
        default_provider: Some("ssh:wp168-p102-ssh:codex".into()),
        pinned: false,
        archived: false,
        created_at: DAY_1_NOON,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&remote_ws).await.unwrap();

    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            cancel_confirm_timeout: Duration::from_millis(200),
            ..Default::default()
        },
    );

    let remote_bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "WP-168 P1-02 SSH 完成证据保护 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验 ConfirmStopped 绝不将已补齐的持久化完成结果覆写为 Interrupted".into(),
            rules: "".into(),
            workspace_id: remote_ws.id.clone(),
            coordinator: target("coordinator", "ssh:wp168-p102-ssh:codex", None),
            workers: vec![target("w1", "ssh:wp168-p102-ssh:codex", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: remote_bot.id.clone(),
            expected_revision: remote_bot.memory_revision.clone(),
            markdown: "# WP-168 P1-02 Memory\n- 保护已到达持久化完成证据\n".into(),
        })
        .await
        .unwrap();

    let bots_repo = store.bots().with_clock(Arc::clone(&clock) as _);

    // Part A: Single-step Answer SSH disconnect -> persisted reply + TokenUsage + TurnCompleted
    //         arrive later -> `ConfirmStopped` MUST settle to `Review (Succeeded)`!
    let ans_run = bots_repo
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "01JWP168P102ANS00000000001".into(),
            mode: BotRunMode::Answer,
            goal: "SSH 断连补回终态后 ConfirmStopped 保留完整答复与用量".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: mem.revision.clone(),
            base_commit: base_commit.clone(),
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH Answer".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let s0 = &ans_run.steps[0];
    assert!(matches!(
        bots_repo.claim_step_launch(&s0.id).await.unwrap(),
        StepLaunchClaim::Claimed(_)
    ));
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: s0.id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let t0_id = s0.task_id.clone().unwrap();
    let turn0_id = s0.turn_id.clone().unwrap();
    store
        .tasks()
        .insert(&Task {
            id: t0_id.clone(),
            workspace_id: remote_ws.id.clone(),
            title: "[Bot] SSH Answer".into(),
            provider: "ssh:wp168-p102-ssh:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: "/home/dev/repo".into(),
            worktree: None,
            provider_session_id: Some("sess-wp168-p102-a".into()),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: DAY_1_NOON,
            updated_at: DAY_1_NOON,
            last_event_seq: 0,
            parent: None,
        })
        .await
        .unwrap();
    store
        .turns()
        .insert(&t0_id, &turn0_id, DAY_1_NOON)
        .await
        .unwrap();
    store
        .events()
        .append(
            &t0_id,
            vec![
                (
                    Some(turn0_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn0_id.clone(),
                        content: vec![ContentBlock::Text {
                            text: "remote prompt".into(),
                        }],
                    },
                    DAY_1_NOON,
                ),
                (
                    None,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    DAY_1_NOON + 10,
                ),
            ],
        )
        .await
        .unwrap();
    let rec_a = bots_repo
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: ans_run.id.clone(),
            expected_revision: None,
            step_ids: vec![s0.id.clone()],
            reason_code: BotReasonCode::ReconciliationPending,
            error: Some("断连待核实".into()),
        })
        .await
        .unwrap();

    // Persist authoritative assistant reply + TokenUsage + TurnCompleted!
    let full_reply = "远端补齐的完整核验答复（P1-02 必须完整保留，不可覆写为 Interrupted）";
    store
        .events()
        .append(
            &t0_id,
            vec![
                (
                    Some(turn0_id.clone()),
                    TaskEvent::MessageDelta {
                        item_id: "msg-wp168-p102-a".into(),
                        text: full_reply.into(),
                    },
                    DAY_1_NOON + 20,
                ),
                (
                    Some(turn0_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id: turn0_id.clone(),
                        stop_reason: StopReason::EndTurn,
                        usage: Some(TokenUsage {
                            input: 110,
                            output: 55,
                            cached: None,
                            reasoning: None,
                        }),
                        duration_ms: 25,
                    },
                    DAY_1_NOON + 30,
                ),
            ],
        )
        .await
        .unwrap();

    let settled_a = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_a.id.clone(),
            expected_revision: rec_a.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(settled_a.status, BotRunStatus::Review);
    assert!(settled_a.status.has_released_slot());
    assert_eq!(settled_a.steps[0].status, BotStepStatus::Completed);
    assert_eq!(settled_a.steps[0].summary.as_deref(), Some(full_reply));
    assert!(settled_a.steps[0].error.is_none());
    assert_eq!(
        settled_a.steps[0].usage,
        Some(TokenUsage {
            input: 110,
            output: 55,
            cached: None,
            reasoning: None,
        })
    );
    let res_a = settled_a.result.as_ref().unwrap();
    assert_eq!(res_a.outcome, BotExecutionOutcome::Succeeded);
    assert_eq!(res_a.usage.input_tokens, 110);
    assert_eq!(res_a.usage.output_tokens, 55);
    assert_eq!(res_a.usage.total_tokens, 165);
    assert_eq!(res_a.usage.completeness, BotUsageCompleteness::Complete);

    let audits_a = bots_repo
        .list_audit(BotAuditQuery {
            bot_id: Some(remote_bot.id.clone()),
            run_id: Some(settled_a.id.clone()),
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(
        audits_a
            .iter()
            .any(|a| a.action == BotAuditAction::RunReconciled)
    );
    assert!(
        !audits_a
            .iter()
            .any(|a| a.action == BotAuditAction::RunInterrupted),
        "fully arrived completion must not emit RunInterrupted"
    );

    // Part B: Dual-worker SSH Reconciling where W1 receives persisted Completed reply & usage
    //         while W2 remains genuinely unverified -> `ConfirmStopped` preserves W1 Completed
    //         and settles Run to `Partial` (W2 = Interrupted)!
    let dual_run = bots_repo
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: remote_bot.id.clone(),
            request_id: "01JWP168P102DUAL0000000002".into(),
            mode: BotRunMode::Plan,
            goal: "双 Worker：W1 已补回完成 + W2 仍未核实".into(),
            expected_profile_revision: remote_bot.revision,
            expected_memory_revision: mem.revision.clone(),
            base_commit,
            base_branch: Some("main".into()),
            coordinator_step_title: "[Bot] SSH Dual Coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let c_id = dual_run.steps[0].id.clone();
    bots_repo.claim_step_launch(&c_id).await.unwrap();
    bots_repo
        .mark_step_running(MarkStepRunningInput {
            step_id: c_id.clone(),
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    bots_repo
        .settle_and_finish_step(SettleStepInput {
            step_id: c_id,
            status: BotStepStatus::Completed,
            stop_reason: Some(StopReason::EndTurn),
            reason_code: None,
            after_seq: Some(1),
            usage: Some(TokenUsage {
                input: 30,
                output: 10,
                cached: None,
                reasoning: None,
            }),
            summary: Some("plan ok".into()),
            error: None,
            diff_stats: None,
            worktree_path: None,
            worktree_branch: None,
        })
        .await
        .unwrap();
    let awaiting_b = bots_repo
        .record_plan_draft(RecordPlanDraftInput {
            run_id: dual_run.id.clone(),
            expected_revision: dual_run.revision,
            plan: BotPlan {
                version: 1,
                items: vec![
                    BotPlanItem {
                        id: "01JWP168P102ITEM0000000001".into(),
                        title: "W1 已补回完成".into(),
                        target_key: "w1".into(),
                        prompt: "p1".into(),
                        resolved_target: remote_bot.workers[0].clone(),
                    },
                    BotPlanItem {
                        id: "01JWP168P102ITEM0000000002".into(),
                        title: "W2 仍真正未核实".into(),
                        target_key: "w1".into(),
                        prompt: "p2".into(),
                        resolved_target: remote_bot.workers[0].clone(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let exec_b = bots_repo
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: awaiting_b.id.clone(),
            expected_revision: awaiting_b.revision,
            items: awaiting_b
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

    let w1 = &exec_b.steps[1];
    let w2 = &exec_b.steps[2];
    for w in [w1, w2] {
        bots_repo.claim_step_launch(&w.id).await.unwrap();
        bots_repo
            .mark_step_running(MarkStepRunningInput {
                step_id: w.id.clone(),
                worktree_path: None,
                worktree_branch: None,
            })
            .await
            .unwrap();
        let tid = w.task_id.clone().unwrap();
        let turn_id = w.turn_id.clone().unwrap();
        store
            .tasks()
            .insert(&Task {
                id: tid.clone(),
                workspace_id: remote_ws.id.clone(),
                title: w.title.clone(),
                provider: "ssh:wp168-p102-ssh:codex".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                status: TaskStatus::Idle,
                unread: false,
                cwd: "/home/dev/repo".into(),
                worktree: None,
                provider_session_id: Some(format!("sess-wp168-w{}", w.ordinal)),
                diff_stats: DiffStats {
                    files: 0,
                    additions: 0,
                    deletions: 0,
                },
                pinned: false,
                archived: false,
                created_at: DAY_1_NOON + 1000,
                updated_at: DAY_1_NOON + 1000,
                last_event_seq: 0,
                parent: None,
            })
            .await
            .unwrap();
        store
            .turns()
            .insert(&tid, &turn_id, DAY_1_NOON + 1000)
            .await
            .unwrap();
        store
            .events()
            .append(
                &tid,
                vec![
                    (
                        Some(turn_id.clone()),
                        TaskEvent::TurnStarted {
                            turn_id: turn_id.clone(),
                            content: vec![ContentBlock::Text { text: "go".into() }],
                        },
                        DAY_1_NOON + 1000,
                    ),
                    (
                        None,
                        TaskEvent::Notice {
                            level: NoticeLevel::Warning,
                            message: SSH_DISCONNECT_NOTICE.to_owned(),
                        },
                        DAY_1_NOON + 1010,
                    ),
                ],
            )
            .await
            .unwrap();
    }

    let rec_b = bots_repo
        .mark_run_reconciling(MarkRunReconcilingInput {
            run_id: exec_b.id.clone(),
            expected_revision: None,
            step_ids: vec![w1.id.clone(), w2.id.clone()],
            reason_code: BotReasonCode::ReconciliationPending,
            error: Some("双 Worker SSH 断连待核实".into()),
        })
        .await
        .unwrap();

    // Only W1 receives authoritative completion evidence; W2 remains genuinely unverified.
    let w1_tid = w1.task_id.clone().unwrap();
    let w1_turn = w1.turn_id.clone().unwrap();
    store
        .events()
        .append(
            &w1_tid,
            vec![
                (
                    Some(w1_turn.clone()),
                    TaskEvent::MessageDelta {
                        item_id: "msg-wp168-w1".into(),
                        text: "W1 远端补齐的完整产出".into(),
                    },
                    DAY_1_NOON + 1020,
                ),
                (
                    Some(w1_turn.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id: w1_turn,
                        stop_reason: StopReason::EndTurn,
                        usage: Some(TokenUsage {
                            input: 120,
                            output: 60,
                            cached: None,
                            reasoning: None,
                        }),
                        duration_ms: 40,
                    },
                    DAY_1_NOON + 1030,
                ),
            ],
        )
        .await
        .unwrap();

    let settled_b = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_b.id.clone(),
            expected_revision: rec_b.revision,
            action: BotReconcileAction::ConfirmStopped,
        })
        .await
        .unwrap();
    assert_eq!(settled_b.status, BotRunStatus::Partial);
    assert!(settled_b.status.has_released_slot());
    let w1_after = settled_b.steps.iter().find(|s| s.id == w1.id).unwrap();
    let w2_after = settled_b.steps.iter().find(|s| s.id == w2.id).unwrap();
    assert_eq!(w1_after.status, BotStepStatus::Completed);
    assert_eq!(w1_after.summary.as_deref(), Some("W1 远端补齐的完整产出"));
    assert!(w1_after.error.is_none());
    assert_eq!(
        w1_after.usage,
        Some(TokenUsage {
            input: 120,
            output: 60,
            cached: None,
            reasoning: None,
        })
    );
    assert_eq!(w2_after.status, BotStepStatus::Interrupted);

    let res_b = settled_b.result.as_ref().unwrap();
    assert_eq!(res_b.outcome, BotExecutionOutcome::Partial);
    assert_eq!(res_b.verification_status, BotVerificationStatus::Unverified);
    assert!(!res_b.has_verification_evidence);
    assert_eq!(res_b.usage.input_tokens, 150); // coord 30 + W1 120
    assert_eq!(res_b.usage.output_tokens, 70); // coord 10 + W1 60
    assert_eq!(res_b.usage.completeness, BotUsageCompleteness::Partial);

    let audits_b = bots_repo
        .list_audit(BotAuditQuery {
            bot_id: Some(remote_bot.id.clone()),
            run_id: Some(settled_b.id.clone()),
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(
        audits_b
            .iter()
            .any(|a| a.action == BotAuditAction::RunReconciled)
    );
    assert!(
        audits_b
            .iter()
            .any(|a| a.action == BotAuditAction::RunInterrupted)
    );

    core.shutdown().await;
}

// ---------------------------------------------------------------------------
// WP-168 P1-03: `Plan` mode coordinator SSH disconnect `Reconciling` ->
//               invalid plan JSON settles to `Failed(PlanParseFailed)`,
//               `plan == None`, `bot_run_accept` rejected under BOTH `Reprobe`
//               and `ConfirmStopped`; valid plan JSON (>2 KiB untruncated)
//               transitions to `AwaitingPlan` with 0 Worker steps!
// ---------------------------------------------------------------------------

#[tokio::test]
async fn wp168_p1_03_plan_mode_ssh_reconciling_validates_plan_json_on_reprobe_and_confirm_stopped()
{
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data-wp168-p1-03");
    let wt_dir = tmp.path().join("worktrees");
    let repo = tmp.path().join("repo-wp168-p1-03");
    let base_commit = init_git_repo(&repo, "WP-168 P1-03 Repo");

    let clock = Arc::new(ManualBotClock::new(DAY_1_NOON));
    let git = Git::detect().await.expect("git required");
    let store = Store::open_in(&data_dir).await.unwrap();

    store
        .ssh_hosts()
        .save(&SshHostConfig {
            id: "wp168-p103-ssh".into(),
            name: "WP-168 P1-03 SSH".into(),
            host: "wp168-p103.invalid".into(),
            port: Some(22),
            user: Some("dev".into()),
            identity_file: None,
            extra_ssh_args: vec![],
            default_remote_root: Some("/home/dev".into()),
            agy_command: None,
            codex_command: None,
            claude_command: None,
            opencode_command: None,
            pi_command: None,
            enabled: true,
        })
        .await
        .unwrap();
    let remote_ws = Workspace {
        id: "ws-wp168-p103-ssh".into(),
        name: "WP-168 Remote P1-03".into(),
        path: "/home/dev/repo".into(),
        ssh_host_id: Some("wp168-p103-ssh".into()),
        is_git: true,
        default_provider: Some("ssh:wp168-p103-ssh:codex".into()),
        pinned: false,
        archived: false,
        created_at: DAY_1_NOON,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&remote_ws).await.unwrap();

    let core = BraidCore::with_bot_runner_config(
        store.clone(),
        Some(git),
        Some(wt_dir),
        BotRunnerConfig {
            clock: Some(Arc::clone(&clock) as _),
            cancel_confirm_timeout: Duration::from_millis(200),
            ..Default::default()
        },
    );

    let remote_bot = core
        .bot_save(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "WP-168 P1-03 计划模式核实解析 Bot".into(),
            avatar: BotAvatar::Shield,
            purpose: "核验 Plan 模式经 Reprobe 与 ConfirmStopped 恢复时严格解析计划 JSON".into(),
            rules: "".into(),
            workspace_id: remote_ws.id.clone(),
            coordinator: target("coordinator", "ssh:wp168-p103-ssh:codex", None),
            workers: vec![target("w1", "ssh:wp168-p103-ssh:codex", None)],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let mem = core
        .bot_memory_save(BotMemorySaveInput {
            bot_id: remote_bot.id.clone(),
            expected_revision: remote_bot.memory_revision.clone(),
            markdown: "# WP-168 P1-03 Memory\n- Plan 模式恢复必须走严格 JSON 解析\n".into(),
        })
        .await
        .unwrap();

    let bots_repo = store.bots().with_clock(Arc::clone(&clock) as _);

    let seed_reconciling_plan = |req_id: &'static str, assistant_output: String| {
        let store = store.clone();
        let clock = Arc::clone(&clock);
        let bot = remote_bot.clone();
        let ws_id = remote_ws.id.clone();
        let base_commit = base_commit.clone();
        let mem_rev = mem.revision.clone();
        async move {
            let repo = store.bots().with_clock(clock as _);
            let run = repo
                .create_or_reuse_run(CreateBotRunInput {
                    bot_id: bot.id.clone(),
                    request_id: req_id.to_owned(),
                    mode: BotRunMode::Plan,
                    goal: format!("Plan 模式 SSH 断连恢复校验 {req_id}"),
                    expected_profile_revision: bot.revision,
                    expected_memory_revision: mem_rev,
                    base_commit,
                    base_branch: Some("main".into()),
                    coordinator_step_title: format!("[Bot] Plan {req_id}"),
                    run_id: None,
                    coordinator_step_id: None,
                    coordinator_task_id: None,
                    coordinator_turn_id: None,
                })
                .await
                .unwrap()
                .run;
            let step = &run.steps[0];
            repo.claim_step_launch(&step.id).await.unwrap();
            repo.mark_step_running(MarkStepRunningInput {
                step_id: step.id.clone(),
                worktree_path: None,
                worktree_branch: None,
            })
            .await
            .unwrap();
            let tid = step.task_id.clone().unwrap();
            let turn_id = step.turn_id.clone().unwrap();
            store
                .tasks()
                .insert(&Task {
                    id: tid.clone(),
                    workspace_id: ws_id,
                    title: step.title.clone(),
                    provider: "ssh:wp168-p103-ssh:codex".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    status: TaskStatus::Idle,
                    unread: false,
                    cwd: "/home/dev/repo".into(),
                    worktree: None,
                    provider_session_id: Some(format!("sess-{req_id}")),
                    diff_stats: DiffStats {
                        files: 0,
                        additions: 0,
                        deletions: 0,
                    },
                    pinned: false,
                    archived: false,
                    created_at: DAY_1_NOON,
                    updated_at: DAY_1_NOON,
                    last_event_seq: 0,
                    parent: None,
                })
                .await
                .unwrap();
            store
                .turns()
                .insert(&tid, &turn_id, DAY_1_NOON)
                .await
                .unwrap();
            store
                .events()
                .append(
                    &tid,
                    vec![
                        (
                            Some(turn_id.clone()),
                            TaskEvent::TurnStarted {
                                turn_id: turn_id.clone(),
                                content: vec![ContentBlock::Text { text: "go".into() }],
                            },
                            DAY_1_NOON,
                        ),
                        (
                            None,
                            TaskEvent::Notice {
                                level: NoticeLevel::Warning,
                                message: SSH_DISCONNECT_NOTICE.to_owned(),
                            },
                            DAY_1_NOON + 10,
                        ),
                    ],
                )
                .await
                .unwrap();
            let rec = repo
                .mark_run_reconciling(MarkRunReconcilingInput {
                    run_id: run.id.clone(),
                    expected_revision: None,
                    step_ids: vec![step.id.clone()],
                    reason_code: BotReasonCode::ReconciliationPending,
                    error: Some("断连待核实".into()),
                })
                .await
                .unwrap();
            store
                .events()
                .append(
                    &tid,
                    vec![
                        (
                            Some(turn_id.clone()),
                            TaskEvent::MessageDelta {
                                item_id: format!("msg-{req_id}"),
                                text: assistant_output,
                            },
                            DAY_1_NOON + 20,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::TurnCompleted {
                                turn_id,
                                stop_reason: StopReason::EndTurn,
                                usage: Some(TokenUsage {
                                    input: 90,
                                    output: 40,
                                    cached: None,
                                    reasoning: None,
                                }),
                                duration_ms: 20,
                            },
                            DAY_1_NOON + 30,
                        ),
                    ],
                )
                .await
                .unwrap();
            rec
        }
    };

    // Part A: Invalid plan JSON (`not-valid-plan-json`) MUST settle to `Failed(PlanParseFailed)`,
    //         `plan == None`, and reject `bot_run_accept` under BOTH `Reprobe` and `ConfirmStopped`!
    for (req_id, action) in [
        ("01JWP168P103INVREP00000001", BotReconcileAction::Reprobe),
        (
            "01JWP168P103INVCFM00000002",
            BotReconcileAction::ConfirmStopped,
        ),
    ] {
        let rec = seed_reconciling_plan(req_id, "not-valid-plan-json".into()).await;
        let settled = core
            .bot_run_reconcile(BotRunReconcileInput {
                run_id: rec.id.clone(),
                expected_revision: rec.revision,
                action,
            })
            .await
            .unwrap();
        assert_eq!(settled.status, BotRunStatus::Failed);
        assert_eq!(settled.reason_code, Some(BotReasonCode::PlanParseFailed));
        assert!(settled.plan.is_none());
        assert_eq!(settled.steps[0].status, BotStepStatus::Completed);
        assert_eq!(
            settled.steps[0].summary.as_deref(),
            Some("not-valid-plan-json")
        );
        assert_eq!(
            settled.result.as_ref().unwrap().outcome,
            BotExecutionOutcome::Failed
        );

        let accept_err = core
            .bot_run_accept(BotRunAcceptInput {
                run_id: settled.id.clone(),
                expected_revision: settled.revision,
            })
            .await
            .unwrap_err();
        assert_eq!(
            accept_err.code,
            BraidError::CONFLICT,
            "Failed(PlanParseFailed) run must NEVER be acceptable via bot_run_accept"
        );

        let audits = bots_repo
            .list_audit(BotAuditQuery {
                bot_id: Some(remote_bot.id.clone()),
                run_id: Some(settled.id.clone()),
                limit: Some(50),
            })
            .await
            .unwrap();
        assert!(
            audits
                .iter()
                .any(|a| a.action == BotAuditAction::PlanRejected)
        );
        assert!(
            audits
                .iter()
                .any(|a| a.action == BotAuditAction::RunReconciled)
        );
    }

    // Part B: Valid plan JSON (>2 KiB untruncated text) -> `Reprobe` MUST transition to
    //         `AwaitingPlan` with 0 Worker steps awaiting explicit user confirmation!
    let long_detail = "计划核验说明".repeat(200);
    let valid_plan_json = serde_json::json!({
        "version": 1,
        "items": [
            {
                "title": "核对核心实现与审计记录",
                "targetKey": "w1",
                "prompt": format!("详述：{long_detail}")
            },
            {
                "title": "补充边界回归断言",
                "targetKey": "w1",
                "prompt": "核查边界条件与错误码"
            }
        ]
    })
    .to_string();
    assert!(
        valid_plan_json.len() > BOT_MAX_SUMMARY_BYTES,
        "valid plan JSON must exceed summary truncation cap to prove untruncated raw text parsing"
    );

    let rec_valid = seed_reconciling_plan("01JWP168P103VALREP00000003", valid_plan_json).await;
    let awaiting = core
        .bot_run_reconcile(BotRunReconcileInput {
            run_id: rec_valid.id.clone(),
            expected_revision: rec_valid.revision,
            action: BotReconcileAction::Reprobe,
        })
        .await
        .unwrap();
    assert_eq!(awaiting.status, BotRunStatus::AwaitingPlan);
    assert!(awaiting.reason_code.is_none());
    assert!(awaiting.error.is_none());
    let plan = awaiting.plan.as_ref().expect("valid plan draft recorded");
    assert_eq!(plan.items.len(), 2);
    assert_eq!(awaiting.steps.len(), 1);
    assert!(
        !awaiting.steps.iter().any(|s| s.kind == BotStepKind::Worker),
        "Plan recovery must create strictly 0 Worker steps before explicit user confirmation"
    );

    let audits_valid = bots_repo
        .list_audit(BotAuditQuery {
            bot_id: Some(remote_bot.id.clone()),
            run_id: Some(awaiting.id.clone()),
            limit: Some(50),
        })
        .await
        .unwrap();
    assert!(
        audits_valid
            .iter()
            .any(|a| a.action == BotAuditAction::PlanParsed)
    );
    assert!(
        audits_valid
            .iter()
            .any(|a| a.action == BotAuditAction::RunReconciled)
    );

    // Cleanly cancel the awaiting plan to verify slot release works as expected.
    let cancelled = core.bot_run_cancel(&awaiting.id).await.unwrap();
    assert_eq!(cancelled.status, BotRunStatus::Cancelled);
    assert!(cancelled.status.has_released_slot());

    core.shutdown().await;
}
