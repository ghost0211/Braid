//! Shared `codex app-server` process pool (ADR-001) and multiplexed thread connection.
//!
//! Tasks sharing the same `(provider_id, launch_signature)` share a single
//! `codex app-server --stdio` child process; each task owns a distinct thread
//! routed by `threadId`. In [`ProcessMode::PerTask`], `task_id` is mixed into
//! the pool key so each task gets its own isolated process.
//!
//! Features:
//! - Windows `CREATE_NO_WINDOW` + Job Object tree containment via [`braid_core::process`]
//! - Pooled processes spawn in `std::env::temp_dir()` so warm idle processes never
//!   lock a task's worktree or temporary repository directory on Windows
//! - Singleflight initialization lock guarantees `initialize` + `initialized` run
//!   exactly once per process
//! - Idle reclaim after the last thread closes (`idle_timeout`, default 60s)
//! - Crash broadcast delivering `TaskEvent::Error { recoverable: true }` to every
//!   active thread on an unexpectedly exited process

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use braid_core::error::{BraidError, Result};
use braid_core::process::{SpawnOptions, spawn_agent_with_options};
use braid_core::provider::EventSink;
use braid_protocol::{
    McpServerItem, McpServerStatus, ModelInfo, NoticeLevel, ProviderId, ProviderUsage,
    QuestionAnswer, SkillItem, SlashCommand, TaskEvent, TurnId,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::{debug, info, warn};
use ulid::Ulid;

use crate::error::CodexError;
use crate::mapper::{ApprovalRequestKind, CodexMapper, PendingApprovalMeta, PendingQuestionMeta};
use crate::models::convert_codex_models;
use crate::raw_log::{LogTarget, RawLogRouter};
use crate::transport::{
    CodexTransport, InboundNotification, InboundRequest, InboundRequestAction,
    JSONRPC_METHOD_NOT_FOUND, TransportHandler, extract_thread_id,
};
use crate::types::{
    AccountRateLimitsUpdatedNotification, CodexMcpServerStatus, GetAccountRateLimitsResponse,
    HistoryThread, InitializeResponse, ListMcpServerStatusResponse, ModelListResponse,
    ReviewStartResponse, ServerRequestResolvedNotification, SkillsListResponse, ThreadForkParams,
    ThreadForkResponse, ThreadListResponse, ThreadReadResponse, ThreadSetupResponse,
    TurnLifecycleNotification, TurnStartResponse,
};
use crate::usage::{now_epoch_ms, response_to_provider_usage, snapshot_to_provider_usage};

/// Default idle reclaim delay after the last active thread closes (ADR-001: 60s).
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const COMMAND_OUTPUT_WINDOW: Duration = Duration::from_millis(100);
/// Default timeout for control-plane RPC requests (`initialize`, `thread/start`, etc.).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Default graceful shutdown window before forcibly terminating the process tree.
pub const DEFAULT_SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

/// Process-level launch specification for `codex app-server`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// Process pooling strategy (mirrors `provider_configs.config_json.processMode`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessMode {
    /// Share one `codex app-server` child process across tasks with identical launch signatures.
    #[default]
    Shared,
    /// Spawn a dedicated child process per task (mixes `task_id` into pool key).
    PerTask,
}

/// Runtime tuning options for [`CodexProcessPool`].
#[derive(Debug, Clone)]
pub struct CodexPoolConfig {
    pub process_mode: ProcessMode,
    pub idle_timeout: Duration,
    pub request_timeout: Duration,
    pub shutdown_grace: Duration,
    /// Optional directory for process-level raw JSONL logs (`initialize`, etc.).
    /// When `None`, derived from the spawning task's `SessionSpec.raw_log_path` directory.
    pub process_log_dir: Option<PathBuf>,
}

impl Default for CodexPoolConfig {
    fn default() -> Self {
        Self {
            process_mode: ProcessMode::Shared,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            shutdown_grace: DEFAULT_SHUTDOWN_GRACE,
            process_log_dir: None,
        }
    }
}

/// Callback invoked whenever `account/rateLimits/updated` produces a non-empty [`ProviderUsage`].
pub type UsageCallback = Arc<dyn Fn(ProviderUsage) + Send + Sync>;

/// Composite pool key `(provider_id, launch_signature)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PoolKey {
    pub provider_id: ProviderId,
    pub signature: String,
}

impl PoolKey {
    /// Computes a deterministic pool key from provider ID, launch config, `process_mode`,
    /// and (when in [`ProcessMode::PerTask`]) `task_id`.
    pub fn compute(
        provider_id: &str,
        launch: &CodexLaunch,
        process_mode: ProcessMode,
        task_id: &str,
    ) -> Self {
        let mut sorted_env = launch.env.clone();
        sorted_env.sort();

        let mut hasher = DefaultHasher::new();
        launch.program.to_string_lossy().hash(&mut hasher);
        launch.args.hash(&mut hasher);
        sorted_env.hash(&mut hasher);
        if process_mode == ProcessMode::PerTask {
            "per_task".hash(&mut hasher);
            task_id.hash(&mut hasher);
        }
        let signature = format!("{:016x}", hasher.finish());

        Self {
            provider_id: provider_id.to_string(),
            signature,
        }
    }
}

/// Per-thread state stored inside a [`CodexConnection`].
pub(crate) struct ThreadSessionState {
    pub(crate) sink: EventSink,
    pub(crate) mapper: CodexMapper,
    pub(crate) active_braid_turn_id: Option<TurnId>,
    pub(crate) active_codex_turn_id: Option<String>,
    pub(crate) turn_started_at: Option<Instant>,
    pub(crate) cancel_requested: bool,
    pub(crate) compact_turn_active: bool,
    pub(crate) review_turn_active: bool,
    pub(crate) compact_notice_emitted: bool,
    pub(crate) compact_saw_async_turn: bool,
    pub(crate) buffering_startup: bool,
    pub(crate) startup_buffer: Vec<(Option<TurnId>, TaskEvent)>,
    pub(crate) pending_approvals: HashMap<String, PendingApprovalMeta>,
    pub(crate) pending_questions: HashMap<String, PendingQuestionMeta>,
    pub(crate) last_emitted_usage: Option<ProviderUsage>,
    command_output_flush_scheduled: bool,
}

impl ThreadSessionState {
    pub(crate) fn new(sink: EventSink, cwd: PathBuf, remote: bool) -> Self {
        Self {
            sink,
            mapper: CodexMapper::with_path_kind(cwd, remote),
            active_braid_turn_id: None,
            active_codex_turn_id: None,
            turn_started_at: None,
            cancel_requested: false,
            compact_turn_active: false,
            review_turn_active: false,
            compact_notice_emitted: false,
            compact_saw_async_turn: false,
            buffering_startup: true,
            startup_buffer: Vec::new(),
            pending_approvals: HashMap::new(),
            pending_questions: HashMap::new(),
            last_emitted_usage: None,
            command_output_flush_scheduled: false,
        }
    }

    pub(crate) fn emit(&mut self, turn_id: Option<TurnId>, event: TaskEvent) {
        if self.buffering_startup {
            self.startup_buffer.push((turn_id, event));
        } else {
            self.sink.emit(turn_id, event);
        }
    }

    fn flush_command_output(&mut self) {
        let turn_id = self.active_braid_turn_id.clone();
        for event in self.mapper.flush_command_output() {
            self.emit(turn_id.clone(), event);
        }
    }

    pub(crate) fn flush_startup_with_session_started(&mut self, started: TaskEvent) {
        self.buffering_startup = false;
        self.sink.emit(None, started);
        for (turn_id, ev) in self.startup_buffer.drain(..) {
            self.sink.emit(turn_id, ev);
        }
    }
}

struct LeaseState {
    active_leases: usize,
    idle_generation: u64,
    shutting_down: bool,
}

/// Live connection to one `codex app-server` child process multiplexing multiple threads.
pub struct CodexConnection {
    key: PoolKey,
    transport: CodexTransport,
    initialize_response: OnceLock<InitializeResponse>,
    request_timeout: Duration,
    idle_timeout: Duration,
    shutdown_grace: Duration,
    dispatcher: Arc<ConnectionDispatcher>,
    leases: Mutex<LeaseState>,
    pool: Weak<PoolInner>,
}

struct ConnectionDispatcher {
    remote: bool,
    threads: Mutex<HashMap<String, Arc<Mutex<ThreadSessionState>>>>,
    raw_log: RawLogRouter,
    connection: OnceLock<Weak<CodexConnection>>,
    on_usage: Option<UsageCallback>,
}

impl TransportHandler for ConnectionDispatcher {
    fn on_notification(&self, notification: InboundNotification) {
        // Account-level rate-limit updates have no threadId: cache globally and broadcast
        // deduplicated `UsageUpdated` to active threads.
        if notification.method == "account/rateLimits/updated" {
            if let Ok(parsed) =
                serde_json::from_value::<AccountRateLimitsUpdatedNotification>(notification.params)
                && let Some(usage) = snapshot_to_provider_usage(&parsed.rate_limits, now_epoch_ms())
            {
                if let Some(cb) = &self.on_usage {
                    cb(usage.clone());
                }
                let active: Vec<Arc<Mutex<ThreadSessionState>>> =
                    self.threads.lock().values().cloned().collect();
                for session_arc in active {
                    let mut state = session_arc.lock();
                    let same_items = state
                        .last_emitted_usage
                        .as_ref()
                        .is_some_and(|prev| prev.items == usage.items);
                    if !same_items {
                        state.last_emitted_usage = Some(usage.clone());
                        let turn_id = state.active_braid_turn_id.clone();
                        state.emit(
                            turn_id,
                            TaskEvent::UsageUpdated {
                                usage: usage.clone(),
                            },
                        );
                    }
                }
            }
            return;
        }

        if notification.method == "configWarning" {
            if let Some(summary) = notification.params.get("summary").and_then(Value::as_str) {
                warn!(summary = %summary, "Codex reported configWarning");
            }
            return;
        }

        // Codex 0.180.0+ emits connection-scoped `thread/sample/textDelta` notifications
        // carrying `requestId` (without `threadId`). Safely ignore provisional deltas.
        if notification.method == "thread/sample/textDelta" {
            if let Ok(parsed) = serde_json::from_value::<
                crate::types::ThreadSampleTextDeltaNotification,
            >(notification.params)
            {
                debug!(
                    request_id = ?parsed.request_id,
                    delta_len = parsed.delta.len(),
                    "Ignoring provisional Codex thread/sample/textDelta notification"
                );
            }
            return;
        }

        let Some(thread_id) = extract_thread_id(&notification.params).map(str::to_string) else {
            debug!(method = %notification.method, "Ignoring process-level Codex notification");
            return;
        };

        let session_arc = { self.threads.lock().get(&thread_id).cloned() };
        let Some(session_arc) = session_arc else {
            debug!(
                thread_id = %thread_id,
                method = %notification.method,
                "Ignoring Codex notification for unregistered thread"
            );
            return;
        };

        match notification.method.as_str() {
            "turn/started" => {
                if let Ok(parsed) =
                    serde_json::from_value::<TurnLifecycleNotification>(notification.params)
                {
                    let mut state = session_arc.lock();
                    if state.compact_turn_active {
                        state.compact_saw_async_turn = true;
                    }
                    if state.active_codex_turn_id.is_none() {
                        state.active_codex_turn_id = Some(parsed.turn.id);
                    }
                }
            }
            "thread/compacted" => {
                let mut state = session_arc.lock();
                if state.compact_turn_active && !state.compact_notice_emitted {
                    state.compact_notice_emitted = true;
                    let turn_id = state.active_braid_turn_id.clone();
                    state.emit(
                        turn_id,
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: "上下文已压缩".into(),
                        },
                    );
                }
            }
            "turn/completed" => {
                let Ok(parsed) =
                    serde_json::from_value::<TurnLifecycleNotification>(notification.params)
                else {
                    warn!(thread_id = %thread_id, "Failed to parse turn/completed notification");
                    return;
                };
                let mut state = session_arc.lock();
                state.flush_command_output();
                let Some(braid_turn_id) = state.active_braid_turn_id.take() else {
                    debug!(
                        thread_id = %thread_id,
                        codex_turn_id = %parsed.turn.id,
                        "Ignoring turn/completed with no active Braid turn"
                    );
                    return;
                };
                let fallback_ms = state
                    .turn_started_at
                    .take()
                    .map(|started| started.elapsed().as_millis() as u64)
                    .unwrap_or(0);
                let need_compact_notice =
                    state.compact_turn_active && !state.compact_notice_emitted;
                state.active_codex_turn_id = None;
                state.cancel_requested = false;
                state.compact_turn_active = false;
                state.review_turn_active = false;
                state.compact_notice_emitted = false;
                state.compact_saw_async_turn = false;
                state.pending_approvals.clear();
                state.pending_questions.clear();

                if need_compact_notice {
                    state.emit(
                        Some(braid_turn_id.clone()),
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: "上下文已压缩".into(),
                        },
                    );
                }

                let events =
                    state
                        .mapper
                        .map_turn_completed(braid_turn_id.clone(), &parsed, fallback_ms);
                for ev in events {
                    state.emit(Some(braid_turn_id.clone()), ev);
                }
            }
            "serverRequest/resolved" => {
                if let Ok(parsed) =
                    serde_json::from_value::<ServerRequestResolvedNotification>(notification.params)
                {
                    let mut state = session_arc.lock();
                    state
                        .pending_approvals
                        .retain(|_, meta| meta.wire_id != parsed.request_id);
                    state
                        .pending_questions
                        .retain(|_, meta| meta.wire_id != parsed.request_id);
                }
            }
            "item/commandExecution/outputDelta" => {
                let mut state = session_arc.lock();
                state
                    .mapper
                    .map_notification(&notification.method, &notification.params);
                if !state.command_output_flush_scheduled {
                    state.command_output_flush_scheduled = true;
                    let weak = Arc::downgrade(&session_arc);
                    tokio::spawn(async move {
                        tokio::time::sleep(COMMAND_OUTPUT_WINDOW).await;
                        if let Some(session) = weak.upgrade() {
                            let mut state = session.lock();
                            state.command_output_flush_scheduled = false;
                            state.flush_command_output();
                        }
                    });
                }
            }
            method => {
                let mut state = session_arc.lock();
                if method == "error" {
                    state.flush_command_output();
                }
                let turn_id = state.active_braid_turn_id.clone();
                let events = state.mapper.map_notification(method, &notification.params);
                for ev in events {
                    if state.compact_turn_active && matches!(ev, TaskEvent::Notice { .. }) {
                        state.compact_notice_emitted = true;
                    }
                    state.emit(turn_id.clone(), ev);
                }
            }
        }
    }

    fn on_request(&self, request: InboundRequest) -> InboundRequestAction {
        let Some(thread_id) = extract_thread_id(&request.params) else {
            return InboundRequestAction::ReplyError {
                code: JSONRPC_METHOD_NOT_FOUND,
                message: format!("Unsupported server request: {}", request.method),
            };
        };

        let session_arc = { self.threads.lock().get(thread_id).cloned() };
        let Some(session_arc) = session_arc else {
            return match request.method.as_str() {
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                    InboundRequestAction::ReplyResult(json!({ "decision": "cancel" }))
                }
                "item/permissions/requestApproval" => {
                    InboundRequestAction::ReplyResult(json!({ "permissions": {}, "scope": "turn" }))
                }
                "execCommandApproval" | "applyPatchApproval" => {
                    InboundRequestAction::ReplyResult(json!({ "decision": "abort" }))
                }
                "item/tool/requestUserInput" => {
                    InboundRequestAction::ReplyResult(PendingQuestionMeta::build_cancel_reply())
                }
                _ => InboundRequestAction::ReplyError {
                    code: JSONRPC_METHOD_NOT_FOUND,
                    message: format!("Unsupported server request: {}", request.method),
                },
            };
        };

        let mut state = session_arc.lock();
        if request.method == "item/tool/requestUserInput" {
            let Some((request_id, events, meta)) = state
                .mapper
                .map_user_input_request(request.id, &request.params)
            else {
                return InboundRequestAction::ReplyResult(PendingQuestionMeta::build_cancel_reply());
            };
            if state.cancel_requested {
                return InboundRequestAction::ReplyResult(PendingQuestionMeta::build_cancel_reply());
            }
            state.pending_questions.insert(request_id, meta);
            let turn_id = state.active_braid_turn_id.clone();
            for ev in events {
                state.emit(turn_id.clone(), ev);
            }
            return InboundRequestAction::Deferred;
        }

        let Some((request_id, events, meta)) =
            state
                .mapper
                .map_approval_request(request.id, &request.method, &request.params)
        else {
            return InboundRequestAction::ReplyError {
                code: JSONRPC_METHOD_NOT_FOUND,
                message: format!("Unsupported server request: {}", request.method),
            };
        };

        if state.cancel_requested {
            return InboundRequestAction::ReplyResult(meta.kind.build_cancel_reply());
        }

        state.pending_approvals.insert(request_id, meta);
        let turn_id = state.active_braid_turn_id.clone();
        for ev in events {
            state.emit(turn_id.clone(), ev);
        }

        InboundRequestAction::Deferred
    }

    fn on_closed(&self, reason: String, intentional: bool) {
        let reason = if self.remote {
            braid_core::ssh::connection_hint(&reason)
        } else {
            reason
        };
        if let Some(conn) = self.connection.get().and_then(Weak::upgrade) {
            conn.mark_shutting_down();
            if let Some(pool) = conn.pool.upgrade() {
                pool.evict_if_same(&conn.key, &conn);
            }
        }

        let drained: Vec<(String, Arc<Mutex<ThreadSessionState>>)> =
            self.threads.lock().drain().collect();
        for (thread_id, session_arc) in drained {
            self.raw_log.unregister_thread(&thread_id);
            if !intentional {
                let mut state = session_arc.lock();
                state.flush_command_output();
                let turn_id = state.active_braid_turn_id.take();
                state.active_codex_turn_id = None;
                state.compact_turn_active = false;
                state.compact_notice_emitted = false;
                state.compact_saw_async_turn = false;
                state.pending_approvals.clear();
                state.pending_questions.clear();
                let close_events = state.mapper.finish_open_streams();
                for ev in close_events {
                    state.sink.emit(turn_id.clone(), ev);
                }
                state.sink.emit(
                    turn_id,
                    TaskEvent::Error {
                        message: reason.clone(),
                        recoverable: true,
                        raw: None,
                    },
                );
            }
        }
    }
}

/// RAII lease tying one active task thread to a pooled [`CodexConnection`].
pub struct ConnectionLease {
    conn: Arc<CodexConnection>,
    released: bool,
}

impl ConnectionLease {
    /// Returns a reference to the leased connection.
    pub fn connection(&self) -> &Arc<CodexConnection> {
        &self.conn
    }

    /// Explicitly releases this lease early.
    pub fn release(mut self) {
        if !self.released {
            self.released = true;
            self.conn.release_lease();
        }
    }
}

impl Drop for ConnectionLease {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            self.conn.release_lease();
        }
    }
}

impl CodexConnection {
    /// Returns the OS PID of the underlying `codex app-server` child process.
    pub fn pid(&self) -> Option<u32> {
        self.transport.pid()
    }

    /// Returns the cached `initialize` response for this process.
    pub fn initialize_response(&self) -> &InitializeResponse {
        self.initialize_response
            .get()
            .expect("CodexConnection initialized before exposure")
    }

    /// Returns `true` if the underlying process/transport has closed.
    pub fn is_closed(&self) -> bool {
        self.transport.is_closed()
    }

    /// Returns the process-level raw JSONL log path.
    pub fn process_log_path(&self) -> &Path {
        self.transport.raw_log().process_log_path()
    }

    /// Returns recent stderr lines collected from the process.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.transport.recent_stderr()
    }

    /// Fetches all visible models via `model/list` on this live connection.
    pub async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        let mut raw_models = Vec::new();
        let mut cursor: Option<String> = None;

        for _ in 0..16 {
            let mut params = serde_json::Map::new();
            params.insert("includeHidden".to_string(), Value::Bool(false));
            if let Some(c) = cursor.take() {
                params.insert("cursor".to_string(), Value::String(c));
            }
            let val = self
                .transport
                .request(
                    "model/list",
                    Value::Object(params),
                    Some(self.request_timeout),
                    Some(LogTarget::Process),
                )
                .await
                .map_err(BraidError::from)?;
            let page: ModelListResponse = serde_json::from_value(val).map_err(|e| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!("Invalid model/list response: {e}"),
                )
            })?;
            raw_models.extend(page.data);
            match page.next_cursor {
                Some(next) if !next.is_empty() => cursor = Some(next),
                _ => break,
            }
        }
        Ok(convert_codex_models(&raw_models))
    }

    /// Queries `account/rateLimits/read` on this live connection.
    pub async fn read_rate_limits(&self) -> Result<Option<ProviderUsage>> {
        match self
            .transport
            .request(
                "account/rateLimits/read",
                json!({}),
                Some(self.request_timeout),
                Some(LogTarget::Process),
            )
            .await
        {
            Ok(val) => {
                let parsed: GetAccountRateLimitsResponse =
                    serde_json::from_value(val).unwrap_or_default();
                Ok(response_to_provider_usage(&parsed, now_epoch_ms()))
            }
            Err(err) if err.is_auth_required() || err.is_method_not_found() => Ok(None),
            Err(err) => Err(BraidError::from(err)),
        }
    }

    /// Queries enabled Codex skills for `cwd` and converts them to [`SlashCommand`]s.
    pub async fn list_skills_as_commands(&self, cwd: &Path) -> Vec<SlashCommand> {
        self.list_skills_as_commands_opt(Some(cwd)).await
    }

    /// Queries enabled Codex skills for an optional `cwd` (`None` queries user/global skills)
    /// and converts them to [`SlashCommand`]s.
    pub async fn list_skills_as_commands_opt(&self, cwd: Option<&Path>) -> Vec<SlashCommand> {
        self.list_skills_detailed(cwd).await.1
    }

    /// Queries Codex `skills/list` for an optional `cwd` and returns both the full
    /// [`SkillItem`] catalog (including disabled skills) and enabled [`SlashCommand`] entries.
    pub async fn list_skills_detailed(
        &self,
        cwd: Option<&Path>,
    ) -> (Vec<SkillItem>, Vec<SlashCommand>) {
        let cwds: Vec<String> = cwd
            .map(|dir| vec![dir.to_string_lossy().into_owned()])
            .unwrap_or_default();
        let params = json!({
            "cwds": cwds,
            "forceReload": false,
        });
        let timeout = self.request_timeout.min(Duration::from_secs(10));
        let Ok(val) = self
            .transport
            .request(
                "skills/list",
                params,
                Some(timeout),
                Some(LogTarget::Process),
            )
            .await
        else {
            return (Vec::new(), Vec::new());
        };
        let Ok(resp) = serde_json::from_value::<SkillsListResponse>(val) else {
            return (Vec::new(), Vec::new());
        };

        let mut seen = HashSet::new();
        let mut items = Vec::new();
        let mut commands = Vec::new();
        for entry in resp.data {
            for skill in entry.skills {
                let name = skill.name.trim();
                if name.is_empty() || !seen.insert(name.to_ascii_lowercase()) {
                    continue;
                }
                let raw_desc = skill
                    .interface
                    .as_ref()
                    .and_then(|i| i.short_description.as_deref())
                    .or(skill.short_description.as_deref())
                    .unwrap_or(skill.description.as_str());
                let description = summarize_skill_description(raw_desc, 160);
                let input_hint = skill
                    .interface
                    .as_ref()
                    .and_then(|i| i.default_prompt.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let source = skill
                    .plugin_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|pid| format!("plugin:{pid}"))
                    .or_else(|| {
                        skill
                            .scope
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                    });

                items.push(SkillItem {
                    name: name.to_string(),
                    description: (!description.is_empty()).then(|| description.clone()),
                    source,
                    enabled: skill.enabled,
                    input_hint: input_hint.clone(),
                });

                if skill.enabled {
                    commands.push(SlashCommand {
                        name: name.to_string(),
                        description,
                        input_hint,
                    });
                }
            }
        }
        (items, commands)
    }

    /// Queries official Codex v2 `mcpServerStatus/list` across all pages.
    ///
    /// Returns `(servers, true)` when the RPC is supported, or `(Vec::new(), false)`
    /// on older Codex releases returning `-32601` / unsupported method errors.
    pub async fn list_mcp_server_statuses(&self) -> (Vec<McpServerItem>, bool) {
        let timeout = self.request_timeout.min(Duration::from_secs(10));
        let mut servers = Vec::new();
        let mut seen_names = HashSet::new();
        let mut seen_cursors = HashSet::new();
        let mut cursor: Option<String> = None;

        for page_idx in 0..16 {
            let mut params = serde_json::Map::new();
            if let Some(c) = cursor.take() {
                params.insert("cursor".to_string(), Value::String(c));
            }
            match self
                .transport
                .request(
                    "mcpServerStatus/list",
                    Value::Object(params),
                    Some(timeout),
                    Some(LogTarget::Process),
                )
                .await
            {
                Ok(val) => {
                    let Ok(page) = serde_json::from_value::<ListMcpServerStatusResponse>(val)
                    else {
                        return (servers, page_idx > 0);
                    };
                    for entry in page.data {
                        let trimmed_name = entry.name.trim();
                        if trimmed_name.is_empty()
                            || !seen_names.insert(trimmed_name.to_ascii_lowercase())
                        {
                            continue;
                        }
                        servers.push(map_codex_mcp_server(entry));
                    }
                    match page.next_cursor {
                        Some(next) if !next.is_empty() && seen_cursors.insert(next.clone()) => {
                            cursor = Some(next);
                        }
                        _ => return (servers, true),
                    }
                }
                Err(err) if is_thread_fork_unavailable(&err) => {
                    debug!(
                        error = %err,
                        "Codex CLI does not support mcpServerStatus/list; degrading smoothly"
                    );
                    return (Vec::new(), false);
                }
                Err(err) => {
                    debug!(
                        error = %err,
                        page_idx,
                        "Codex mcpServerStatus/list failed; returning partial or empty inventory"
                    );
                    return if page_idx > 0 {
                        (servers, true)
                    } else {
                        (Vec::new(), false)
                    };
                }
            }
        }

        (servers, true)
    }

    /// Pages through native interactive history, including archived threads.
    pub(crate) async fn list_threads(&self) -> Result<Vec<HistoryThread>> {
        let mut threads = Vec::new();
        let mut ids = HashSet::new();
        for archived in [false, true] {
            let mut cursor = None;
            let mut cursors = HashSet::new();
            loop {
                let result = self.transport.request(
                    "thread/list",
                    json!({ "sortKey": "updated_at", "limit": 100, "cursor": cursor, "archived": archived }),
                    Some(self.request_timeout),
                    None,
                ).await.map_err(BraidError::from)?;
                let page: ThreadListResponse = serde_json::from_value(result).map_err(|err| {
                    CodexError::Protocol(format!("Invalid thread/list response: {err}"))
                })?;
                threads.extend(page.data.into_iter().filter(|thread| {
                    !thread.info.id.is_empty() && ids.insert(thread.info.id.clone())
                }));
                cursor = page.next_cursor;
                if !cursor
                    .as_ref()
                    .is_some_and(|cursor| cursors.insert(cursor.clone()))
                {
                    break;
                }
            }
        }
        Ok(threads)
    }

    /// Reads stored turns without subscribing to the thread or starting a turn.
    pub(crate) async fn read_thread(&self, id: &str) -> Result<HistoryThread> {
        let result = self
            .transport
            .request(
                "thread/read",
                json!({ "threadId": id, "includeTurns": true }),
                Some(self.request_timeout),
                None,
            )
            .await
            .map_err(BraidError::from)?;
        let response: ThreadReadResponse = serde_json::from_value(result)
            .map_err(|err| CodexError::Protocol(format!("Invalid thread/read response: {err}")))?;
        if response.thread.info.id != id {
            return Err(
                CodexError::Protocol("thread/read returned a different thread".into()).into(),
            );
        }
        Ok(response.thread)
    }

    /// Resolves the excluded turn in persisted history before requesting a native revert.
    pub(crate) async fn revert_thread_to_turn_index(
        &self,
        id: &str,
        cwd: &Path,
        turn_index: usize,
        local_turn_count: usize,
    ) -> Result<bool> {
        let thread = self.read_thread(id).await?;
        // A fresh provider session can continue an older Braid transcript using a summary.
        if thread.turns.len() != local_turn_count {
            return Ok(false);
        }
        let Some(turn) = thread
            .turns
            .get(turn_index)
            .filter(|turn| !turn.info.id.is_empty())
        else {
            return Ok(false);
        };
        let cold = self.get_thread(id).is_none();
        if cold {
            self.thread_resume(
                id,
                json!({
                    "threadId": id, "cwd": cwd.to_string_lossy(), "excludeTurns": true,
                }),
            )
            .await?;
        }
        let result = self
            .transport
            .request(
                "thread/revert",
                json!({ "threadId": id, "beforeTurnId": turn.info.id }),
                Some(self.request_timeout),
                Some(LogTarget::Thread(id.to_string())),
            )
            .await;
        if cold {
            let _ = self.thread_unsubscribe(id).await;
        }
        match result {
            Ok(_) => Ok(true),
            Err(err) if err.is_method_not_found() => Ok(false),
            Err(err) => Err(err.into()),
        }
    }

    /// Starts a new persistent thread (`thread/start`).
    pub(crate) async fn thread_start(
        &self,
        params: Value,
        raw_log_path: &Path,
    ) -> std::result::Result<ThreadSetupResponse, CodexError> {
        let raw = self
            .transport
            .request(
                "thread/start",
                params,
                Some(self.request_timeout),
                Some(LogTarget::Path(raw_log_path.to_path_buf())),
            )
            .await?;
        serde_json::from_value(raw)
            .map_err(|e| CodexError::Protocol(format!("Invalid thread/start response: {e}")))
    }

    /// Resumes an existing thread (`thread/resume`).
    pub(crate) async fn thread_resume(
        &self,
        thread_id: &str,
        params: Value,
    ) -> std::result::Result<ThreadSetupResponse, CodexError> {
        let raw = self
            .transport
            .request(
                "thread/resume",
                params,
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await?;
        serde_json::from_value(raw)
            .map_err(|e| CodexError::Protocol(format!("Invalid thread/resume response: {e}")))
    }

    /// Forks an existing thread (`thread/fork`), gracefully degrading to `Ok(None)` when
    /// an older Codex CLI does not implement `thread/fork` (`-32601` / method unavailable).
    pub(crate) async fn thread_fork(
        &self,
        params: &ThreadForkParams,
        raw_log_path: &Path,
    ) -> std::result::Result<Option<ThreadForkResponse>, CodexError> {
        let payload = serde_json::to_value(params).map_err(|e| {
            CodexError::Protocol(format!("Failed to serialize thread/fork params: {e}"))
        })?;
        match self
            .transport
            .request(
                "thread/fork",
                payload,
                Some(self.request_timeout),
                Some(LogTarget::Path(raw_log_path.to_path_buf())),
            )
            .await
        {
            Ok(raw) => {
                let parsed: ThreadForkResponse = serde_json::from_value(raw).map_err(|e| {
                    CodexError::Protocol(format!("Invalid thread/fork response: {e}"))
                })?;
                Ok(Some(parsed))
            }
            Err(err) if is_thread_fork_unavailable(&err) => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// Best-effort live thread settings update (`thread/settings/update`, experimental).
    pub(crate) async fn thread_settings_update(
        &self,
        thread_id: &str,
        params: Value,
    ) -> std::result::Result<(), CodexError> {
        let timeout = self.request_timeout.min(Duration::from_secs(10));
        match self
            .transport
            .request(
                "thread/settings/update",
                params,
                Some(timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(err) if err.is_method_not_found() => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Starts a new turn (`turn/start`) and returns Codex's assigned turn handle.
    pub(crate) async fn turn_start(
        &self,
        thread_id: &str,
        params: Value,
    ) -> std::result::Result<TurnStartResponse, CodexError> {
        let raw = self
            .transport
            .request(
                "turn/start",
                params,
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await?;
        serde_json::from_value(raw)
            .map_err(|e| CodexError::Protocol(format!("Invalid turn/start response: {e}")))
    }

    pub(crate) async fn turn_steer(
        &self,
        thread_id: &str,
        expected_id: &str,
        input: Vec<Value>,
    ) -> std::result::Result<(), CodexError> {
        let response = self
            .transport
            .request(
                "turn/steer",
                json!({"threadId":thread_id,"expectedTurnId":expected_id,"input":input}),
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await?;
        if response.get("turnId").and_then(Value::as_str) != Some(expected_id) {
            return Err(CodexError::Protocol(
                "Unexpected turn/steer acknowledgement".into(),
            ));
        }
        Ok(())
    }

    /// Triggers thread context compaction (`thread/compact/start`).
    pub(crate) async fn thread_compact_start(
        &self,
        thread_id: &str,
    ) -> std::result::Result<(), CodexError> {
        self.transport
            .request(
                "thread/compact/start",
                json!({ "threadId": thread_id }),
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await?;
        Ok(())
    }

    /// Starts an inline automated code review (`review/start`), safely forwarding
    /// `effort` when specified and falling back without `effort` if the server rejects
    /// the optional parameter.
    pub(crate) async fn review_start(
        &self,
        thread_id: &str,
        target: Value,
        effort: Option<&braid_protocol::Effort>,
    ) -> std::result::Result<ReviewStartResponse, CodexError> {
        let params = build_review_start_params(thread_id, target.clone(), effort);
        let raw = match self
            .transport
            .request(
                "review/start",
                params,
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await
        {
            Ok(raw) => raw,
            Err(err) if effort.is_some() && is_review_effort_unsupported_error(&err) => {
                debug!(
                    thread_id = %thread_id,
                    error = %err,
                    "Codex review/start rejected optional effort parameter; retrying without effort"
                );
                let fallback_params = build_review_start_params(thread_id, target, None);
                self.transport
                    .request(
                        "review/start",
                        fallback_params,
                        Some(self.request_timeout),
                        Some(LogTarget::Thread(thread_id.to_string())),
                    )
                    .await?
            }
            Err(err) => return Err(err),
        };
        serde_json::from_value(raw)
            .map_err(|e| CodexError::Protocol(format!("Invalid review/start response: {e}")))
    }

    /// Sets the active user goal for a thread (`thread/goal/set`).
    pub(crate) async fn thread_goal_set(
        &self,
        thread_id: &str,
        objective: &str,
    ) -> std::result::Result<(), CodexError> {
        self.transport
            .request(
                "thread/goal/set",
                json!({
                    "threadId": thread_id,
                    "origin": "user",
                    "objective": objective,
                    "status": "active",
                }),
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await?;
        Ok(())
    }

    /// Clears the user goal for a thread (`thread/goal/clear`).
    pub(crate) async fn thread_goal_clear(
        &self,
        thread_id: &str,
    ) -> std::result::Result<(), CodexError> {
        self.transport
            .request(
                "thread/goal/clear",
                json!({
                    "threadId": thread_id,
                    "origin": "user",
                }),
                Some(self.request_timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await?;
        Ok(())
    }

    /// Interrupts an in-flight turn (`turn/interrupt`).
    pub(crate) async fn turn_interrupt(
        &self,
        thread_id: &str,
        codex_turn_id: &str,
    ) -> std::result::Result<(), CodexError> {
        if self.is_closed() {
            return Ok(());
        }
        let timeout = self.request_timeout.min(Duration::from_secs(10));
        match self
            .transport
            .request(
                "turn/interrupt",
                json!({
                    "threadId": thread_id,
                    "turnId": codex_turn_id,
                }),
                Some(timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(CodexError::TransportClosed { .. }) => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Unsubscribes from a thread (`thread/unsubscribe`).
    pub(crate) async fn thread_unsubscribe(
        &self,
        thread_id: &str,
    ) -> std::result::Result<(), CodexError> {
        if self.is_closed() {
            return Ok(());
        }
        let timeout = self.request_timeout.min(Duration::from_secs(5));
        match self
            .transport
            .request(
                "thread/unsubscribe",
                json!({ "threadId": thread_id }),
                Some(timeout),
                Some(LogTarget::Thread(thread_id.to_string())),
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(err) if err.is_method_not_found() => Ok(()),
            Err(CodexError::TransportClosed { .. }) => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Replies to a deferred server approval request for `request_id` on `thread_id`.
    pub(crate) fn respond_approval(
        &self,
        thread_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<()> {
        let Some(session_arc) = self.get_thread(thread_id) else {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Codex thread `{thread_id}` is not active"),
            ));
        };

        let meta = {
            let mut state = session_arc.lock();
            let meta = state.pending_approvals.remove(request_id).ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Pending Codex approval `{request_id}` not found"),
                )
            })?;
            if ApprovalRequestKind::is_allow_option(option_id)
                && let Some(item_id) = &meta.item_id
            {
                let turn_id = state.active_braid_turn_id.clone();
                state.emit(
                    turn_id,
                    TaskEvent::ToolCallUpdated {
                        item_id: item_id.clone(),
                        status: braid_protocol::ToolStatus::InProgress,
                        title: None,
                        output: None,
                        locations: None,
                    },
                );
            }
            meta
        };

        let reply = meta.kind.build_reply(option_id);
        self.transport
            .reply_result(meta.wire_id, reply)
            .map_err(BraidError::from)
    }

    /// Replies to a deferred `item/tool/requestUserInput` server request.
    pub(crate) fn respond_question(
        &self,
        thread_id: &str,
        request_id: &str,
        answers: &[QuestionAnswer],
        dismissed: bool,
    ) -> Result<()> {
        let Some(session_arc) = self.get_thread(thread_id) else {
            return Err(BraidError::new(
                BraidError::NOT_FOUND,
                format!("Codex thread `{thread_id}` is not active"),
            ));
        };

        let meta = {
            let mut state = session_arc.lock();
            state.pending_questions.remove(request_id).ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Pending Codex question `{request_id}` not found"),
                )
            })?
        };

        let reply = meta.build_reply(answers, dismissed);
        self.transport
            .reply_result(meta.wire_id, reply)
            .map_err(BraidError::from)
    }

    /// Replies with cancellation to all pending approvals and questions on `thread_id`.
    pub(crate) fn cancel_all_pending_approvals(&self, thread_id: &str) {
        let Some(session_arc) = self.get_thread(thread_id) else {
            return;
        };
        let (drained_approvals, drained_questions): (
            Vec<PendingApprovalMeta>,
            Vec<PendingQuestionMeta>,
        ) = {
            let mut state = session_arc.lock();
            let approvals = state
                .pending_approvals
                .drain()
                .map(|(_, meta)| meta)
                .collect();
            let questions = state
                .pending_questions
                .drain()
                .map(|(_, meta)| meta)
                .collect();
            (approvals, questions)
        };
        for meta in drained_approvals {
            let _ = self
                .transport
                .reply_result(meta.wire_id, meta.kind.build_cancel_reply());
        }
        for meta in drained_questions {
            let _ = self
                .transport
                .reply_result(meta.wire_id, PendingQuestionMeta::build_cancel_reply());
        }
    }

    pub(crate) fn register_thread(
        &self,
        thread_id: &str,
        raw_log_path: PathBuf,
        state: ThreadSessionState,
    ) -> Arc<Mutex<ThreadSessionState>> {
        self.transport
            .raw_log()
            .register_thread(thread_id, raw_log_path);
        let arc = Arc::new(Mutex::new(state));
        self.dispatcher
            .threads
            .lock()
            .insert(thread_id.to_string(), Arc::clone(&arc));
        arc
    }

    pub(crate) fn get_thread(&self, thread_id: &str) -> Option<Arc<Mutex<ThreadSessionState>>> {
        self.dispatcher.threads.lock().get(thread_id).cloned()
    }

    pub(crate) fn unregister_thread(&self, thread_id: &str) {
        self.dispatcher.threads.lock().remove(thread_id);
        self.transport.raw_log().unregister_thread(thread_id);
    }

    /// Flushes all queued raw wire logs to disk.
    pub async fn flush_raw_logs(&self) {
        self.transport.raw_log().flush().await;
    }

    fn try_acquire_lease(self: &Arc<Self>) -> Option<ConnectionLease> {
        if self.is_closed() {
            return None;
        }
        let mut guard = self.leases.lock();
        if guard.shutting_down {
            return None;
        }
        guard.active_leases += 1;
        guard.idle_generation = guard.idle_generation.wrapping_add(1);
        Some(ConnectionLease {
            conn: Arc::clone(self),
            released: false,
        })
    }

    fn release_lease(self: &Arc<Self>) {
        let maybe_reclaim = {
            let mut guard = self.leases.lock();
            guard.active_leases = guard.active_leases.saturating_sub(1);
            if guard.active_leases == 0 && !guard.shutting_down {
                guard.idle_generation = guard.idle_generation.wrapping_add(1);
                Some(guard.idle_generation)
            } else {
                None
            }
        };

        if let Some(expected_gen) = maybe_reclaim {
            let conn = Arc::clone(self);
            let delay = self.idle_timeout;
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let should_shutdown = {
                    let mut guard = conn.leases.lock();
                    if guard.active_leases == 0
                        && guard.idle_generation == expected_gen
                        && !guard.shutting_down
                    {
                        guard.shutting_down = true;
                        true
                    } else {
                        false
                    }
                };
                if should_shutdown {
                    if let Some(pool) = conn.pool.upgrade() {
                        pool.evict_if_same(&conn.key, &conn);
                    }
                    info!(
                        provider = %conn.key.provider_id,
                        pid = ?conn.pid(),
                        idle_ms = delay.as_millis() as u64,
                        "Reclaiming idle Codex app-server process"
                    );
                    conn.transport.shutdown(conn.shutdown_grace).await;
                }
            });
        }
    }

    fn mark_shutting_down(&self) {
        self.leases.lock().shutting_down = true;
    }

    async fn shutdown_now(&self) {
        self.mark_shutting_down();
        self.transport.shutdown(self.shutdown_grace).await;
    }
}

struct PoolInner {
    config: Mutex<CodexPoolConfig>,
    connections: Mutex<HashMap<PoolKey, Arc<CodexConnection>>>,
    init_locks: Mutex<HashMap<PoolKey, Arc<tokio::sync::Mutex<()>>>>,
    on_usage: Option<UsageCallback>,
}

impl PoolInner {
    fn init_lock_for(&self, key: &PoolKey) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.init_locks.lock();
        locks
            .entry(key.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn evict_if_same(&self, key: &PoolKey, conn: &Arc<CodexConnection>) {
        let mut map = self.connections.lock();
        if let Some(existing) = map.get(key)
            && Arc::ptr_eq(existing, conn)
        {
            map.remove(key);
        }
    }
}

/// Shared process pool managing live [`CodexConnection`]s according to ADR-001.
#[derive(Clone)]
pub struct CodexProcessPool {
    inner: Arc<PoolInner>,
}

impl Default for CodexProcessPool {
    fn default() -> Self {
        Self::new(CodexPoolConfig::default())
    }
}

impl CodexProcessPool {
    /// Creates a process pool with the given configuration.
    pub fn new(config: CodexPoolConfig) -> Self {
        Self::with_usage_callback(config, None)
    }

    /// Creates a process pool with an optional callback invoked on rate-limit updates.
    pub fn with_usage_callback(config: CodexPoolConfig, on_usage: Option<UsageCallback>) -> Self {
        Self {
            inner: Arc::new(PoolInner {
                config: Mutex::new(config),
                connections: Mutex::new(HashMap::new()),
                init_locks: Mutex::new(HashMap::new()),
                on_usage,
            }),
        }
    }

    /// Returns a snapshot of the current pool configuration.
    pub fn config(&self) -> CodexPoolConfig {
        self.inner.config.lock().clone()
    }

    /// Updates [`ProcessMode`] at runtime (`shared` <-> `perTask`) for subsequent sessions.
    pub fn set_process_mode(&self, mode: ProcessMode) {
        self.inner.config.lock().process_mode = mode;
    }

    /// Returns the number of live child processes currently tracked in the pool.
    pub fn active_process_count(&self) -> usize {
        self.inner
            .connections
            .lock()
            .values()
            .filter(|c| !c.is_closed())
            .count()
    }

    /// Returns the first healthy live connection currently in the pool, if any.
    pub fn any_live_connection(&self) -> Option<Arc<CodexConnection>> {
        self.inner
            .connections
            .lock()
            .values()
            .find(|c| !c.is_closed())
            .cloned()
    }

    /// Acquires a [`ConnectionLease`] for `(provider_id, launch, task_id)`, spawning and
    /// initializing a new `codex app-server` child process when no matching healthy
    /// connection exists.
    pub async fn acquire(
        &self,
        provider_id: &str,
        launch: &CodexLaunch,
        task_id: &str,
        raw_log_hint: &Path,
    ) -> Result<ConnectionLease> {
        let cfg = self.config();
        let key = PoolKey::compute(provider_id, launch, cfg.process_mode, task_id);

        if let Some(existing) = self.inner.connections.lock().get(&key).cloned()
            && let Some(lease) = existing.try_acquire_lease()
        {
            return Ok(lease);
        }

        let init_lock = self.inner.init_lock_for(&key);
        let _guard = init_lock.lock().await;

        if let Some(existing) = self.inner.connections.lock().get(&key).cloned()
            && let Some(lease) = existing.try_acquire_lease()
        {
            return Ok(lease);
        }

        let conn = self
            .spawn_and_initialize(&key, launch, &cfg, raw_log_hint)
            .await?;
        let lease = conn.try_acquire_lease().ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "Newly spawned Codex process closed during startup",
            )
        })?;
        self.inner.connections.lock().insert(key, Arc::clone(&conn));
        Ok(lease)
    }

    /// Shuts down every pooled `codex app-server` child process and its process tree.
    pub async fn shutdown_all(&self) {
        let conns: Vec<Arc<CodexConnection>> = self
            .inner
            .connections
            .lock()
            .drain()
            .map(|(_, c)| c)
            .collect();
        for conn in conns {
            conn.shutdown_now().await;
        }
    }

    async fn spawn_and_initialize(
        &self,
        key: &PoolKey,
        launch: &CodexLaunch,
        cfg: &CodexPoolConfig,
        raw_log_hint: &Path,
    ) -> Result<Arc<CodexConnection>> {
        let remote = braid_core::ssh::provider_host(&key.provider_id).is_some();
        let process_log_path = derive_process_log_path(cfg, key, raw_log_hint);
        let raw_log = RawLogRouter::new(process_log_path);

        // Spawn pooled app-server in temp_dir rather than a task repo cwd so warm idle
        // processes never hold Windows directory locks on temporary worktrees/repos.
        let spawn_opts = SpawnOptions::new(
            launch.program.clone(),
            launch.args.clone(),
            std::env::temp_dir(),
            launch.env.clone(),
        );
        let process = spawn_agent_with_options(&spawn_opts)?;

        let dispatcher = Arc::new(ConnectionDispatcher {
            remote,
            threads: Mutex::new(HashMap::new()),
            raw_log: raw_log.clone(),
            connection: OnceLock::new(),
            on_usage: self.inner.on_usage.clone(),
        });

        let transport = CodexTransport::spawn(
            process,
            raw_log,
            Arc::clone(&dispatcher) as Arc<dyn TransportHandler>,
        )
        .map_err(BraidError::from)?;

        let conn = Arc::new(CodexConnection {
            key: key.clone(),
            transport,
            initialize_response: OnceLock::new(),
            request_timeout: cfg.request_timeout,
            idle_timeout: cfg.idle_timeout,
            shutdown_grace: cfg.shutdown_grace,
            dispatcher: Arc::clone(&dispatcher),
            leases: Mutex::new(LeaseState {
                active_leases: 0,
                idle_generation: 0,
                shutting_down: false,
            }),
            pool: Arc::downgrade(&self.inner),
        });
        let _ = dispatcher.connection.set(Arc::downgrade(&conn));

        let init_params = json!({
            "clientInfo": {
                "name": "braid",
                "title": "Braid",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": {
                "experimentalApi": true
            }
        });
        let init_val = match conn
            .transport
            .request(
                "initialize",
                init_params,
                Some(cfg.request_timeout),
                Some(LogTarget::Process),
            )
            .await
        {
            Ok(val) => val,
            Err(err) => {
                conn.shutdown_now().await;
                if remote && conn.is_closed() {
                    let message =
                        braid_core::ssh::connection_hint(&conn.recent_stderr().join("\n"));
                    return Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, message));
                }
                return Err(BraidError::from(err));
            }
        };

        let init_resp: InitializeResponse = serde_json::from_value(init_val).unwrap_or_default();
        if let Err(err) = conn
            .transport
            .notify("initialized", json!({}), Some(LogTarget::Process))
        {
            conn.shutdown_now().await;
            return Err(BraidError::from(err));
        }
        let _ = conn.initialize_response.set(init_resp);

        info!(
            provider = %key.provider_id,
            signature = %key.signature,
            pid = ?conn.pid(),
            "Initialized pooled Codex app-server process"
        );
        Ok(conn)
    }
}

fn derive_process_log_path(cfg: &CodexPoolConfig, key: &PoolKey, raw_log_hint: &Path) -> PathBuf {
    let dir = cfg
        .process_log_dir
        .clone()
        .or_else(|| {
            raw_log_hint
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(std::env::temp_dir);
    let safe_provider: String = key
        .provider_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let suffix = Ulid::generate();
    dir.join(format!(
        "_process-{safe_provider}-{}-{suffix}.jsonl",
        &key.signature[..8.min(key.signature.len())]
    ))
}

fn is_thread_fork_unavailable(err: &CodexError) -> bool {
    if err.is_method_not_found() {
        return true;
    }
    match err {
        CodexError::Rpc { message, .. } => {
            let lower = message.to_ascii_lowercase();
            lower.contains("method not found")
                || lower.contains("unknown method")
                || lower.contains("not implemented")
                || lower.contains("not supported")
                || lower.contains("unsupported")
                || lower.contains("method unavailable")
                || lower.contains("not available")
        }
        _ => false,
    }
}

fn map_codex_mcp_server(entry: CodexMcpServerStatus) -> McpServerItem {
    let tools_error = entry
        .tools_error
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| summarize_skill_description(s, 280));
    let runtime = entry.runtime_status.as_deref().map(str::trim);
    let auth = entry.auth_status.as_deref().map(str::trim);

    let (status, error) = match runtime {
        Some("connected") => {
            if let Some(err) = tools_error {
                (McpServerStatus::Failed, Some(err))
            } else {
                (McpServerStatus::Connected, None)
            }
        }
        Some("failed") => (McpServerStatus::Failed, tools_error),
        Some("authenticationRequired") => (
            McpServerStatus::Failed,
            tools_error.or_else(|| Some("Authentication required".to_string())),
        ),
        Some("notStarted" | "cancelled" | "disabled") => {
            (McpServerStatus::Disconnected, tools_error)
        }
        Some("starting") => (McpServerStatus::Unknown, tools_error),
        _ => {
            if let Some(err) = tools_error {
                (McpServerStatus::Failed, Some(err))
            } else if !entry.tools.is_empty() {
                (McpServerStatus::Connected, None)
            } else if matches!(auth, Some("notLoggedIn")) {
                (McpServerStatus::Disconnected, None)
            } else {
                (McpServerStatus::Unknown, None)
            }
        }
    };

    let tool_count = if status == McpServerStatus::Connected || !entry.tools.is_empty() {
        Some(entry.tools.len() as u32)
    } else {
        None
    };

    McpServerItem {
        name: entry.name.trim().to_string(),
        status,
        tool_count,
        error,
    }
}

fn summarize_skill_description(raw: &str, max_chars: usize) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let mut out = String::new();
    for (idx, ch) in first_line.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Builds `review/start` JSON-RPC parameters, attaching `effort` when requested.
pub(crate) fn build_review_start_params(
    thread_id: &str,
    target: Value,
    effort: Option<&braid_protocol::Effort>,
) -> Value {
    let mut params = json!({
        "threadId": thread_id,
        "delivery": "inline",
        "target": target,
    });
    if let Some(eff) = effort {
        params["effort"] = Value::String(crate::models::effort_to_codex_value(eff).to_string());
    }
    params
}

/// Returns `true` when `codex app-server` rejected the optional `effort` field on `review/start`.
pub(crate) fn is_review_effort_unsupported_error(err: &CodexError) -> bool {
    match err {
        CodexError::Rpc {
            code: -32602 | -32600,
            message,
            ..
        } => {
            let lower = message.to_ascii_lowercase();
            lower.contains("effort")
                || lower.contains("unknown field")
                || lower.contains("unexpected field")
                || lower.contains("invalid params")
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_start_params_forward_effort_and_detect_unsupported_fallback() {
        let with_effort = build_review_start_params(
            "thr-1",
            json!({ "type": "uncommittedChanges" }),
            Some(&braid_protocol::Effort::High),
        );
        assert_eq!(with_effort["threadId"], "thr-1");
        assert_eq!(with_effort["delivery"], "inline");
        assert_eq!(with_effort["effort"], "high");

        let without_effort =
            build_review_start_params("thr-1", json!({ "type": "uncommittedChanges" }), None);
        assert!(without_effort.get("effort").is_none());

        assert!(is_review_effort_unsupported_error(&CodexError::Rpc {
            code: -32602,
            message: "unknown field `effort`, expected one of `threadId`, `target`, `delivery`"
                .into(),
            data: None,
        }));
        assert!(!is_review_effort_unsupported_error(&CodexError::Rpc {
            code: -32001,
            message: "unauthorized".into(),
            data: None,
        }));
    }

    #[test]
    fn pool_key_shares_identical_launches_and_isolates_full_auto_and_per_task() {
        let base = CodexLaunch {
            program: PathBuf::from("codex.exe"),
            args: vec!["app-server".into(), "--stdio".into()],
            env: vec![("A".into(), "1".into()), ("B".into(), "2".into())],
        };
        let reordered_env = CodexLaunch {
            program: PathBuf::from("codex.exe"),
            args: vec!["app-server".into(), "--stdio".into()],
            env: vec![("B".into(), "2".into()), ("A".into(), "1".into())],
        };
        let full_auto = CodexLaunch {
            program: PathBuf::from("codex.exe"),
            args: vec![
                "app-server".into(),
                "--stdio".into(),
                "-c".into(),
                "approval_policy=\"never\"".into(),
                "-c".into(),
                "sandbox_mode=\"danger-full-access\"".into(),
            ],
            env: vec![("A".into(), "1".into()), ("B".into(), "2".into())],
        };

        assert_eq!(
            PoolKey::compute("codex", &base, ProcessMode::Shared, "t1"),
            PoolKey::compute("codex", &reordered_env, ProcessMode::Shared, "t2")
        );
        assert_ne!(
            PoolKey::compute("codex", &base, ProcessMode::Shared, "t1"),
            PoolKey::compute("codex", &full_auto, ProcessMode::Shared, "t3")
        );
        assert_ne!(
            PoolKey::compute("codex", &base, ProcessMode::PerTask, "t1"),
            PoolKey::compute("codex", &base, ProcessMode::PerTask, "t2")
        );
    }
}
