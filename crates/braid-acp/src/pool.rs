//! Shared ACP process pool (ADR-001) and multiplexed multi-session connection.
//!
//! Tasks sharing the same `(provider_id, launch_signature)` reuse a single ACP
//! child process. `initialize` runs once per process and its result is cached.
//! When `ProcessMode::PerTask` is configured, the launch signature incorporates
//! `task_id` so each task runs in its own isolated child process.
//!
//! After the last active session on a connection closes, the process remains warm
//! for `idle_timeout` (default 60 seconds) and then shuts down cleanly. If a
//! process crashes unexpectedly, every active session on it receives
//! `TaskEvent::Error { recoverable: true, .. }`.

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use braid_core::error::{BraidError, Result};
use braid_core::process::{SpawnOptions, spawn_agent_with_options};
use braid_core::provider::EventSink;
use braid_protocol::{NoticeLevel, ProviderId, SlashCommand, TaskEvent, TurnId};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::{debug, info, warn};
use ulid::Ulid;

use crate::error::AcpError;
use crate::mapper::{AcpMapper, ElicitationMeta, map_elicitation_request, map_permission_request};
use crate::raw_log::{LogTarget, RawLogRouter};
use crate::transport::{
    AcpTransport, InboundNotification, InboundRequest, InboundRequestAction,
    JSONRPC_METHOD_NOT_FOUND, JsonRpcId, PendingRpcCall, TransportHandler,
};
use crate::types::{
    AgentCapabilities, AvailableCommandsUpdate, ElicitationCreateParams, InitializeParams,
    InitializeResult, RequestPermissionParams, SessionConfigOption, SessionIdParams,
    SessionNewParams, SessionRestoreParams, SessionSetupResult, SessionUpdate,
    SessionUpdateNotification, SetConfigOptionParams, SetConfigOptionResult, SetModeParams,
    SetModelParams,
};

/// Default idle reclaim window after the last session closes (ADR-001: 60s).
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Default timeout for control-plane RPC requests (`initialize`, `session/new`, etc.).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Default graceful shutdown window before forcibly terminating the process tree.
pub const DEFAULT_SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

/// Process-level launch specification computed by an [`crate::AcpFlavor`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcpLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// Process pooling strategy (mirrors `provider_configs.config_json.processMode`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProcessMode {
    /// Share one child process across tasks with identical launch signatures.
    #[default]
    Shared,
    /// Spawn a dedicated child process per task (appends `task_id` to pool key).
    PerTask,
}

/// Runtime tuning options for [`AcpProcessPool`].
#[derive(Debug, Clone)]
pub struct AcpPoolConfig {
    pub process_mode: ProcessMode,
    pub idle_timeout: Duration,
    pub request_timeout: Duration,
    pub shutdown_grace: Duration,
    /// Optional directory for process-level raw JSONL logs (`initialize`, etc.).
    /// When `None`, derived from the spawning task's `SessionSpec.raw_log_path` directory.
    pub process_log_dir: Option<PathBuf>,
}

impl Default for AcpPoolConfig {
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

/// Flavor-supplied hook for mapping vendor-specific `session/update` payloads.
pub type ExtraMapperFn = Arc<dyn Fn(&Value) -> Vec<TaskEvent> + Send + Sync>;

/// Callback invoked whenever a session receives an `available_commands_update`.
pub(crate) type CommandsCallbackFn = Arc<dyn Fn(&[SlashCommand]) + Send + Sync>;

/// Composite pool key `(provider_id, launch_signature)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PoolKey {
    pub provider_id: ProviderId,
    pub signature: String,
}

impl PoolKey {
    /// Computes a deterministic key from provider ID, launch config, `env_remove`,
    /// and (when in [`ProcessMode::PerTask`]) the `task_id`.
    pub fn compute(
        provider_id: &str,
        launch: &AcpLaunch,
        env_remove: &[String],
        process_mode: ProcessMode,
        task_id: &str,
    ) -> Self {
        let mut sorted_env = launch.env.clone();
        sorted_env.sort();
        let mut sorted_remove = env_remove.to_vec();
        sorted_remove.sort();

        let mut hasher = DefaultHasher::new();
        launch.program.to_string_lossy().hash(&mut hasher);
        launch.args.hash(&mut hasher);
        sorted_env.hash(&mut hasher);
        sorted_remove.hash(&mut hasher);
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

/// Session-local state stored inside an [`AcpConnection`].
pub(crate) struct SessionState {
    pub(crate) sink: EventSink,
    pub(crate) mapper: AcpMapper,
    pub(crate) current_turn_id: Option<TurnId>,
    pub(crate) extra_mapper: ExtraMapperFn,
    pub(crate) on_commands_available: Option<CommandsCallbackFn>,
    pub(crate) buffering_startup: bool,
    pub(crate) startup_buffer: Vec<(Option<TurnId>, TaskEvent)>,
    pub(crate) suppressing_load_replay: bool,
    pub(crate) pending_permissions: HashMap<String, JsonRpcId>,
    pub(crate) pending_elicitations: HashMap<String, (JsonRpcId, ElicitationMeta)>,
    pub(crate) config_options: Vec<SessionConfigOption>,
    pub(crate) current_model: Option<String>,
    pub(crate) current_mode: Option<String>,
}

impl SessionState {
    fn emit(&mut self, turn_id: Option<TurnId>, event: TaskEvent) {
        if self.buffering_startup {
            self.startup_buffer.push((turn_id, event));
        } else {
            self.sink.emit(turn_id, event);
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

/// A live connection to one ACP child process, multiplexing multiple sessions.
pub struct AcpConnection {
    key: PoolKey,
    transport: AcpTransport,
    initialize_result: OnceLock<InitializeResult>,
    request_timeout: Duration,
    idle_timeout: Duration,
    shutdown_grace: Duration,
    dispatcher: Arc<ConnectionDispatcher>,
    leases: Mutex<LeaseState>,
    pool: Weak<PoolInner>,
}

#[derive(Default)]
struct ProbeCommandsState {
    waiters: HashMap<String, tokio::sync::oneshot::Sender<Vec<SlashCommand>>>,
    pending: HashMap<String, Vec<SlashCommand>>,
}

struct ConnectionDispatcher {
    remote: bool,
    sessions: Mutex<HashMap<String, Arc<Mutex<SessionState>>>>,
    probe_commands: Mutex<ProbeCommandsState>,
    history_replays: Mutex<HashMap<String, Vec<Value>>>,
    raw_log: RawLogRouter,
    connection: OnceLock<Weak<AcpConnection>>,
}

impl TransportHandler for ConnectionDispatcher {
    fn on_notification(&self, notification: InboundNotification) {
        if notification.method == "elicitation/complete" {
            debug!("Ignoring ACP elicitation/complete notification");
            return;
        }
        if notification.method != "session/update" {
            debug!(method = %notification.method, "Ignoring non-update ACP notification");
            return;
        }
        let parsed: SessionUpdateNotification = match serde_json::from_value(notification.params) {
            Ok(p) => p,
            Err(err) => {
                warn!(error = %err, "Failed to parse session/update envelope");
                return;
            }
        };

        if let Some(updates) = self.history_replays.lock().get_mut(&parsed.session_id) {
            updates.push(parsed.update);
            return;
        }

        let session = {
            let map = self.sessions.lock();
            map.get(&parsed.session_id).cloned()
        };
        let session_arc = match session {
            Some(arc) => arc,
            None => {
                // Capture `available_commands_update` for unregistered sessions: this
                // serves lightweight command probes and prevents races when an agent
                // pushes commands immediately after `session/new` before `register_session`.
                let Ok(SessionUpdate::AvailableCommandsUpdate(cmd_update)) =
                    SessionUpdate::from_value(&parsed.update)
                else {
                    debug!(
                        session_id = %parsed.session_id,
                        "Received session/update for unregistered session"
                    );
                    return;
                };
                let commands = map_available_commands(&cmd_update);
                // Re-check `sessions` under the same lock order as `register_session`
                // (`sessions` -> `probe_commands`) so an update arriving concurrently with
                // `register_session` can never be stranded in `probe.pending`.
                let late_session = {
                    let sessions = self.sessions.lock();
                    if let Some(arc) = sessions.get(&parsed.session_id).cloned() {
                        Some(arc)
                    } else {
                        let mut probe = self.probe_commands.lock();
                        if let Some(waiter) = probe.waiters.remove(&parsed.session_id) {
                            let _ = waiter.send(commands);
                        } else {
                            if probe.pending.len() >= 64 {
                                probe.pending.clear();
                            }
                            probe.pending.insert(parsed.session_id.clone(), commands);
                        }
                        None
                    }
                };
                let Some(arc) = late_session else {
                    return;
                };
                arc
            }
        };

        let mut state = session_arc.lock();
        let update_parsed = match SessionUpdate::from_value(&parsed.update) {
            Ok(u) => u,
            Err(err) => {
                warn!(session_id = %parsed.session_id, error = %err, "Failed to parse session/update payload");
                return;
            }
        };

        if state.suppressing_load_replay && is_replay_transcript_update(&update_parsed) {
            return;
        }

        // Keep session-level config cache in sync for set_model/set_mode defaults.
        if let SessionUpdate::ConfigOptionUpdate(ref cfg) = update_parsed {
            state.config_options = cfg.config_options.clone();
            for opt in &cfg.config_options {
                if opt.effective_category() == "model"
                    && let Some(val) = opt.current_value_str()
                {
                    state.current_model = Some(val.to_string());
                } else if opt.effective_category() == "mode"
                    && let Some(val) = opt.current_value_str()
                {
                    state.current_mode = Some(val.to_string());
                }
            }
        } else if let SessionUpdate::CurrentModeUpdate(ref mode) = update_parsed {
            state.current_mode = Some(mode.current_mode_id.clone());
        }

        let turn_id = state.current_turn_id.clone();
        let mut events = state.mapper.map_update(update_parsed);
        let extra = (state.extra_mapper)(&parsed.update);
        events.extend(extra);

        for ev in events {
            if let TaskEvent::CommandsAvailable { ref commands } = ev
                && let Some(ref callback) = state.on_commands_available
            {
                callback(commands);
            }
            state.emit(turn_id.clone(), ev);
        }
    }

    fn on_request(&self, request: InboundRequest) -> InboundRequestAction {
        match request.method.as_str() {
            "session/request_permission" => {
                let params: RequestPermissionParams = match serde_json::from_value(request.params) {
                    Ok(p) => p,
                    Err(err) => {
                        warn!(error = %err, "Invalid session/request_permission payload");
                        return InboundRequestAction::ReplyError {
                            code: -32602,
                            message: format!(
                                "Invalid params for session/request_permission: {err}"
                            ),
                        };
                    }
                };

                let session = {
                    let map = self.sessions.lock();
                    map.get(&params.session_id).cloned()
                };
                let Some(session_arc) = session else {
                    return InboundRequestAction::ReplyResult(json!({
                        "outcome": { "outcome": "cancelled" }
                    }));
                };

                let request_id = Ulid::generate().to_string();
                let event = map_permission_request(request_id.clone(), &params);

                let mut state = session_arc.lock();
                state.pending_permissions.insert(request_id, request.id);
                let turn_id = state.current_turn_id.clone();
                state.emit(turn_id, event);

                InboundRequestAction::Deferred
            }
            "elicitation/create" => {
                let params: ElicitationCreateParams = match serde_json::from_value(request.params) {
                    Ok(p) => p,
                    Err(err) => {
                        warn!(error = %err, "Invalid elicitation/create payload");
                        return InboundRequestAction::ReplyError {
                            code: -32602,
                            message: format!("Invalid params for elicitation/create: {err}"),
                        };
                    }
                };

                let session = {
                    let map = self.sessions.lock();
                    map.get(&params.session_id).cloned()
                };
                let Some(session_arc) = session else {
                    return InboundRequestAction::ReplyResult(json!({
                        "action": "cancel"
                    }));
                };

                let request_id = Ulid::generate().to_string();
                let Some((event, meta)) = map_elicitation_request(request_id.clone(), &params)
                else {
                    // Non-form modes (e.g. "url") or schemas without valid fields decline immediately.
                    return InboundRequestAction::ReplyResult(json!({
                        "action": "decline"
                    }));
                };

                let mut state = session_arc.lock();
                state
                    .pending_elicitations
                    .insert(request_id, (request.id, meta));
                let turn_id = state.current_turn_id.clone();
                state.emit(turn_id, event);

                InboundRequestAction::Deferred
            }
            _ => {
                // Braid does not advertise `fs/*` or `terminal/*` capabilities.
                InboundRequestAction::ReplyError {
                    code: JSONRPC_METHOD_NOT_FOUND,
                    message: format!("Method not found: {}", request.method),
                }
            }
        }
    }

    fn on_closed(&self, reason: String, intentional: bool) {
        let reason = if self.remote {
            braid_core::ssh::connection_hint(&reason)
        } else {
            reason
        };
        {
            let mut probe = self.probe_commands.lock();
            probe.waiters.clear();
            probe.pending.clear();
        }
        if let Some(conn) = self.connection.get().and_then(Weak::upgrade) {
            conn.mark_shutting_down();
            if let Some(pool) = conn.pool.upgrade() {
                pool.evict_if_same(&conn.key, &conn);
            }
        }

        let drained: Vec<(String, Arc<Mutex<SessionState>>)> =
            self.sessions.lock().drain().collect();
        for (session_id, session_arc) in drained {
            self.raw_log.unregister_session(&session_id);
            let mut state = session_arc.lock();
            state.pending_permissions.clear();
            state.pending_elicitations.clear();
            if !intentional {
                let turn_id = state.current_turn_id.take();
                let finish_events = state.mapper.finish_turn();
                for ev in finish_events {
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

fn map_available_commands(update: &AvailableCommandsUpdate) -> Vec<SlashCommand> {
    update
        .available_commands
        .iter()
        .map(|cmd| SlashCommand {
            name: cmd.name.clone(),
            description: cmd.description.clone(),
            input_hint: cmd
                .input_hint
                .clone()
                .or_else(|| cmd.input.as_ref().and_then(|i| i.hint.clone())),
        })
        .collect()
}

fn is_replay_transcript_update(update: &SessionUpdate) -> bool {
    matches!(
        update,
        SessionUpdate::UserMessageChunk(_)
            | SessionUpdate::AgentMessageChunk(_)
            | SessionUpdate::AgentThoughtChunk(_)
            | SessionUpdate::ToolCall(_)
            | SessionUpdate::ToolCallUpdate(_)
            | SessionUpdate::Plan(_)
            | SessionUpdate::PlanUpdate(_)
    )
}

/// RAII lease tying one active task session to an [`AcpConnection`].
///
/// Dropping the last lease schedules the connection's idle reclaim timer.
pub struct ConnectionLease {
    conn: Arc<AcpConnection>,
    released: bool,
}

impl ConnectionLease {
    /// Returns a reference to the leased connection.
    pub fn connection(&self) -> &Arc<AcpConnection> {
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

impl AcpConnection {
    /// Returns the OS PID of the underlying ACP child process.
    pub fn pid(&self) -> Option<u32> {
        self.transport.pid()
    }

    /// Returns the cached `initialize` response for this process.
    pub fn initialize_result(&self) -> &InitializeResult {
        self.initialize_result
            .get()
            .expect("AcpConnection initialized before exposure")
    }

    /// Returns the cached agent capabilities advertised during `initialize`.
    pub fn capabilities(&self) -> &AgentCapabilities {
        &self.initialize_result().agent_capabilities
    }

    /// Returns true if the underlying process/transport has closed.
    pub fn is_closed(&self) -> bool {
        self.transport.is_closed()
    }

    /// Returns the process-level raw JSONL log path.
    pub fn process_log_path(&self) -> &Path {
        self.transport.raw_log().process_log_path()
    }

    /// Returns recent stderr lines collected from the agent process.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.transport.recent_stderr()
    }

    /// Sends an arbitrary JSON-RPC request using the pool's control request timeout.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        self.request_acp(method, params)
            .await
            .map_err(BraidError::from)
    }

    pub(crate) async fn request_acp(
        &self,
        method: &str,
        params: Value,
    ) -> std::result::Result<Value, AcpError> {
        self.transport
            .request(method, params, Some(self.request_timeout), None)
            .await
    }

    /// Calls `session/set_model` for a session.
    pub async fn set_model(&self, session_id: &str, model_id: &str) -> Result<()> {
        let params = serde_json::to_value(SetModelParams {
            session_id: session_id.to_string(),
            model_id: model_id.to_string(),
        })
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;
        self.request("session/set_model", params).await?;
        Ok(())
    }

    /// Calls `session/set_mode` for a session.
    pub async fn set_mode(&self, session_id: &str, mode_id: &str) -> Result<()> {
        let params = serde_json::to_value(SetModeParams {
            session_id: session_id.to_string(),
            mode_id: mode_id.to_string(),
        })
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;
        self.request("session/set_mode", params).await?;
        Ok(())
    }

    /// Calls `session/set_config_option` (`model`, `thought_level`, `mode`, etc.).
    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: impl Into<Value>,
    ) -> Result<SetConfigOptionResult> {
        let params = serde_json::to_value(SetConfigOptionParams {
            session_id: session_id.to_string(),
            config_id: config_id.to_string(),
            value: value.into(),
        })
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;
        let raw = self.request("session/set_config_option", params).await?;
        let parsed: SetConfigOptionResult = serde_json::from_value(raw).unwrap_or_default();

        if let Some(session_arc) = self.get_session(session_id)
            && !parsed.config_options.is_empty()
        {
            let mut state = session_arc.lock();
            state.config_options = parsed.config_options.clone();
            for opt in &parsed.config_options {
                if opt.effective_category() == "model"
                    && let Some(val) = opt.current_value_str()
                {
                    state.current_model = Some(val.to_string());
                } else if opt.effective_category() == "mode"
                    && let Some(val) = opt.current_value_str()
                {
                    state.current_mode = Some(val.to_string());
                }
            }
        }

        Ok(parsed)
    }

    /// Returns the most recent `configOptions` snapshot cached for a live session.
    pub fn session_config_options(&self, session_id: &str) -> Vec<SessionConfigOption> {
        self.get_session(session_id)
            .map(|session_arc| session_arc.lock().config_options.clone())
            .unwrap_or_default()
    }

    /// Emits a [`TaskEvent::Notice`] onto the given session's sink (useful inside
    /// `AcpFlavor::configure_session` when degrading optional setting failures).
    pub fn emit_notice(&self, session_id: &str, level: NoticeLevel, message: impl Into<String>) {
        if let Some(session_arc) = self.get_session(session_id) {
            let mut state = session_arc.lock();
            let turn_id = state.current_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::Notice {
                    level,
                    message: message.into(),
                },
            );
        }
    }

    /// Default model selection helper: prefers `session/set_config_option("model", ...)`
    /// when a matching option exists, falling back to `session/set_model`.
    pub async fn set_model_default(&self, session_id: &str, model: &str) -> Result<()> {
        let model_config_id = self.get_session(session_id).and_then(|s| {
            let guard = s.lock();
            guard
                .config_options
                .iter()
                .find(|opt| opt.effective_category() == "model")
                .map(|opt| opt.id.clone())
        });

        if let Some(config_id) = model_config_id {
            match self
                .set_config_option_raw(session_id, &config_id, Value::String(model.to_string()))
                .await
            {
                Ok(_) => return Ok(()),
                Err(err) if err.is_method_not_found() => {}
                Err(_) => {
                    // Some agents (e.g. agy) accept flat IDs with effort suffix on `session/set_model`
                    // even when `configOptions` lists model family IDs. Fall back cleanly.
                }
            }
        }

        self.set_model(session_id, model).await
    }

    /// Default mode selection helper: prefers `session/set_mode`, falling back to
    /// `session/set_config_option("mode", ...)` on `-32601`.
    pub async fn set_mode_default(&self, session_id: &str, mode: &str) -> Result<()> {
        let params = serde_json::to_value(SetModeParams {
            session_id: session_id.to_string(),
            mode_id: mode.to_string(),
        })
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;

        match self
            .transport
            .request("session/set_mode", params, Some(self.request_timeout), None)
            .await
        {
            Ok(_) => Ok(()),
            Err(err) if err.is_method_not_found() => {
                let mode_config_id = self
                    .get_session(session_id)
                    .and_then(|s| {
                        s.lock()
                            .config_options
                            .iter()
                            .find(|opt| opt.effective_category() == "mode")
                            .map(|opt| opt.id.clone())
                    })
                    .unwrap_or_else(|| "mode".to_string());
                self.set_config_option(session_id, &mode_config_id, mode)
                    .await
                    .map(|_| ())
            }
            Err(err) => Err(BraidError::from(err)),
        }
    }

    async fn set_config_option_raw(
        &self,
        session_id: &str,
        config_id: &str,
        value: Value,
    ) -> std::result::Result<SetConfigOptionResult, AcpError> {
        let params = serde_json::to_value(SetConfigOptionParams {
            session_id: session_id.to_string(),
            config_id: config_id.to_string(),
            value,
        })
        .map_err(|e| AcpError::Protocol(e.to_string()))?;
        let raw = self
            .transport
            .request(
                "session/set_config_option",
                params,
                Some(self.request_timeout),
                None,
            )
            .await?;
        let parsed: SetConfigOptionResult = serde_json::from_value(raw).unwrap_or_default();
        if let Some(session_arc) = self.get_session(session_id)
            && !parsed.config_options.is_empty()
        {
            let mut state = session_arc.lock();
            state.config_options = parsed.config_options.clone();
        }
        Ok(parsed)
    }

    pub(crate) async fn session_new(
        &self,
        cwd: &Path,
        raw_log_path: &Path,
    ) -> std::result::Result<(String, SessionSetupResult), AcpError> {
        self.session_new_with_log_target(cwd, LogTarget::Path(raw_log_path.to_path_buf()))
            .await
    }

    async fn session_new_with_log_target(
        &self,
        cwd: &Path,
        log_target: LogTarget,
    ) -> std::result::Result<(String, SessionSetupResult), AcpError> {
        let params = serde_json::to_value(SessionNewParams {
            cwd: cwd.to_string_lossy().into_owned(),
            mcp_servers: Vec::new(),
        })
        .map_err(|e| AcpError::Protocol(e.to_string()))?;

        let raw = self
            .transport
            .request(
                "session/new",
                params,
                Some(self.request_timeout),
                Some(log_target),
            )
            .await?;
        let setup: SessionSetupResult = serde_json::from_value(raw)
            .map_err(|e| AcpError::Protocol(format!("Invalid session/new response: {e}")))?;
        let session_id = setup
            .session_id
            .clone()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AcpError::Protocol("session/new response missing sessionId".into()))?;
        Ok((session_id, setup))
    }

    /// Runs a lightweight, token-free `session/new` probe to collect the initial
    /// `available_commands_update` notification, then immediately closes the
    /// temporary session via `session/close`. Never sends `session/prompt`.
    pub async fn probe_available_commands(
        &self,
        cwd: &Path,
        wait_timeout: Duration,
    ) -> Result<Vec<SlashCommand>> {
        let (session_id, _setup) = self
            .session_new_with_log_target(cwd, LogTarget::Process)
            .await
            .map_err(BraidError::from)?;

        let maybe_rx = {
            let mut probe = self.dispatcher.probe_commands.lock();
            if let Some(already) = probe.pending.remove(&session_id) {
                Err(already)
            } else {
                let (tx, rx) = tokio::sync::oneshot::channel();
                probe.waiters.insert(session_id.clone(), tx);
                Ok(rx)
            }
        };

        let commands = match maybe_rx {
            Err(already) => already,
            Ok(rx) => match tokio::time::timeout(wait_timeout, rx).await {
                Ok(Ok(cmds)) => cmds,
                Ok(Err(_)) | Err(_) => Vec::new(),
            },
        };

        {
            let mut probe = self.dispatcher.probe_commands.lock();
            probe.waiters.remove(&session_id);
            probe.pending.remove(&session_id);
        }

        if let Err(err) = self.session_close(&session_id).await {
            debug!(
                session_id = %session_id,
                error = %err,
                "Ignoring session/close error after command probe"
            );
        }

        Ok(commands)
    }

    pub(crate) async fn session_resume(
        &self,
        session_id: &str,
        cwd: &Path,
    ) -> std::result::Result<SessionSetupResult, AcpError> {
        let params = serde_json::to_value(SessionRestoreParams {
            session_id: session_id.to_string(),
            cwd: cwd.to_string_lossy().into_owned(),
            mcp_servers: Vec::new(),
        })
        .map_err(|e| AcpError::Protocol(e.to_string()))?;

        let raw = self
            .transport
            .request(
                "session/resume",
                params,
                Some(self.request_timeout),
                Some(LogTarget::Session(session_id.to_string())),
            )
            .await?;
        let setup: SessionSetupResult = serde_json::from_value(raw)
            .map_err(|e| AcpError::Protocol(format!("Invalid session/resume response: {e}")))?;
        Ok(setup)
    }

    /// Captures replay notifications on the transport reader before the load reply is delivered.
    pub(crate) async fn replay_history(
        &self,
        id: &str,
        cwd: &Path,
    ) -> std::result::Result<(SessionSetupResult, Vec<Value>), AcpError> {
        use std::collections::hash_map::Entry;
        if let Entry::Vacant(entry) = self.dispatcher.history_replays.lock().entry(id.to_owned()) {
            entry.insert(Vec::new());
        } else {
            return Err(AcpError::Core(BraidError::new(
                BraidError::CONFLICT,
                "ACP session is already being imported",
            )));
        }
        let result = self.session_load(id, cwd).await;
        let close = self.session_close(id).await;
        let updates = self
            .dispatcher
            .history_replays
            .lock()
            .remove(id)
            .unwrap_or_default();
        let setup = result?;
        close?;
        Ok((setup, updates))
    }

    pub(crate) async fn session_load(
        &self,
        session_id: &str,
        cwd: &Path,
    ) -> std::result::Result<SessionSetupResult, AcpError> {
        let params = serde_json::to_value(SessionRestoreParams {
            session_id: session_id.to_string(),
            cwd: cwd.to_string_lossy().into_owned(),
            mcp_servers: Vec::new(),
        })
        .map_err(|e| AcpError::Protocol(e.to_string()))?;

        let raw = self
            .transport
            .request(
                "session/load",
                params,
                Some(self.request_timeout),
                Some(LogTarget::Session(session_id.to_string())),
            )
            .await?;
        let setup: SessionSetupResult = serde_json::from_value(raw)
            .map_err(|e| AcpError::Protocol(format!("Invalid session/load response: {e}")))?;
        Ok(setup)
    }

    pub(crate) async fn session_close(
        &self,
        session_id: &str,
    ) -> std::result::Result<(), AcpError> {
        if self.is_closed() {
            return Ok(());
        }
        let params = serde_json::to_value(SessionIdParams {
            session_id: session_id.to_string(),
        })
        .map_err(|e| AcpError::Protocol(e.to_string()))?;
        let close_timeout = self.request_timeout.min(Duration::from_secs(5));
        match self
            .transport
            .request(
                "session/close",
                params,
                Some(close_timeout),
                Some(LogTarget::Session(session_id.to_string())),
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(err) if err.is_method_not_found() => Ok(()),
            Err(AcpError::TransportClosed { .. }) => Ok(()),
            Err(err) => Err(err),
        }
    }

    pub(crate) fn start_prompt_request(
        &self,
        session_id: &str,
        params: Value,
    ) -> std::result::Result<PendingRpcCall, AcpError> {
        self.transport.start_request(
            "session/prompt",
            params,
            Some(LogTarget::Session(session_id.to_string())),
        )
    }

    pub(crate) fn notify_cancel(&self, session_id: &str) -> std::result::Result<(), AcpError> {
        let params = serde_json::to_value(SessionIdParams {
            session_id: session_id.to_string(),
        })
        .map_err(|e| AcpError::Protocol(e.to_string()))?;
        self.transport.notify(
            "session/cancel",
            params,
            Some(LogTarget::Session(session_id.to_string())),
        )
    }

    pub(crate) fn reply_permission_selected(
        &self,
        wire_id: JsonRpcId,
        option_id: &str,
    ) -> std::result::Result<(), AcpError> {
        self.transport.reply_result(
            wire_id,
            json!({
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id,
                }
            }),
        )
    }

    pub(crate) fn reply_permission_cancelled(
        &self,
        wire_id: JsonRpcId,
    ) -> std::result::Result<(), AcpError> {
        self.transport.reply_result(
            wire_id,
            json!({
                "outcome": {
                    "outcome": "cancelled"
                }
            }),
        )
    }

    pub(crate) fn reply_elicitation(
        &self,
        wire_id: JsonRpcId,
        payload: Value,
    ) -> std::result::Result<(), AcpError> {
        self.transport.reply_result(wire_id, payload)
    }

    pub(crate) fn register_session(
        &self,
        session_id: &str,
        raw_log_path: PathBuf,
        state: SessionState,
    ) -> Arc<Mutex<SessionState>> {
        self.transport
            .raw_log()
            .register_session(session_id, raw_log_path);
        let arc = Arc::new(Mutex::new(state));
        // Hold `sessions` and `probe_commands` in strict lock order (`sessions` -> `probe_commands`)
        // to make session registration and draining early `available_commands_update` atomic.
        let buffered_commands = {
            let mut sessions = self.dispatcher.sessions.lock();
            let mut probe = self.dispatcher.probe_commands.lock();
            sessions.insert(session_id.to_string(), Arc::clone(&arc));
            probe.pending.remove(session_id)
        };
        if let Some(commands) = buffered_commands {
            let mut guard = arc.lock();
            if let Some(ref callback) = guard.on_commands_available {
                callback(&commands);
            }
            guard.emit(None, TaskEvent::CommandsAvailable { commands });
        }

        arc
    }

    pub(crate) fn get_session(&self, session_id: &str) -> Option<Arc<Mutex<SessionState>>> {
        self.dispatcher.sessions.lock().get(session_id).cloned()
    }

    pub(crate) fn unregister_session(&self, session_id: &str) {
        self.dispatcher.sessions.lock().remove(session_id);
        self.transport.raw_log().unregister_session(session_id);
    }

    pub(crate) async fn flush_raw_logs(&self) {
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
            let idle_timeout = self.idle_timeout;
            tokio::spawn(async move {
                tokio::time::sleep(idle_timeout).await;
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
                    info!(
                        provider = %conn.key.provider_id,
                        pid = ?conn.pid(),
                        idle_secs = idle_timeout.as_secs_f64(),
                        "Reclaiming idle ACP process after last session closed"
                    );
                    if let Some(pool) = conn.pool.upgrade() {
                        pool.evict_if_same(&conn.key, &conn);
                    }
                    conn.transport.shutdown(conn.shutdown_grace).await;
                }
            });
        }
    }

    fn mark_shutting_down(&self) {
        self.leases.lock().shutting_down = true;
    }

    pub(crate) async fn shutdown_now(&self) {
        self.mark_shutting_down();
        self.transport.shutdown(self.shutdown_grace).await;
    }
}

type PoolSlot = Arc<tokio::sync::Mutex<Option<Arc<AcpConnection>>>>;

struct PoolInner {
    config: Mutex<AcpPoolConfig>,
    slots: Mutex<HashMap<PoolKey, PoolSlot>>,
}

impl PoolInner {
    fn evict_if_same(&self, key: &PoolKey, target: &Arc<AcpConnection>) {
        let slot = { self.slots.lock().get(key).cloned() };
        if let Some(slot) = slot
            && let Ok(mut guard) = slot.try_lock()
            && guard.as_ref().is_some_and(|c| Arc::ptr_eq(c, target))
        {
            *guard = None;
        }
    }
}

/// Shared process pool implementing ADR-001.
#[derive(Clone)]
pub struct AcpProcessPool {
    inner: Arc<PoolInner>,
}

impl Default for AcpProcessPool {
    fn default() -> Self {
        Self::new(AcpPoolConfig::default())
    }
}

impl AcpProcessPool {
    /// Creates a new process pool with the specified configuration.
    pub fn new(config: AcpPoolConfig) -> Self {
        Self {
            inner: Arc::new(PoolInner {
                config: Mutex::new(config),
                slots: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Returns a snapshot of the pool's current configuration.
    pub fn config(&self) -> AcpPoolConfig {
        self.inner.config.lock().clone()
    }

    /// Updates the pool's process mode (`Shared` or `PerTask`) for future sessions.
    pub fn set_process_mode(&self, mode: ProcessMode) {
        self.inner.config.lock().process_mode = mode;
    }

    /// Returns the number of currently live pooled ACP processes.
    pub async fn active_process_count(&self) -> usize {
        let slots: Vec<_> = self.inner.slots.lock().values().cloned().collect();
        let mut count = 0;
        for slot in slots {
            let guard = slot.lock().await;
            if guard.as_ref().is_some_and(|c| !c.is_closed()) {
                count += 1;
            }
        }
        count
    }

    /// Attempts to acquire a lease on any already-live pooled connection for
    /// `provider_id`, avoiding spawning a new process when one is already warm.
    pub async fn try_acquire_any_live(&self, provider_id: &str) -> Option<ConnectionLease> {
        let slots: Vec<_> = {
            self.inner
                .slots
                .lock()
                .iter()
                .filter(|(key, _)| key.provider_id == provider_id)
                .map(|(_, slot)| Arc::clone(slot))
                .collect()
        };
        for slot in slots {
            let guard = slot.lock().await;
            if let Some(conn) = guard.as_ref()
                && let Some(lease) = conn.try_acquire_lease()
            {
                return Some(lease);
            }
        }
        None
    }

    /// Acquires a lease on a live, initialized [`AcpConnection`] matching the
    /// launch parameters, spawning and initializing a new process when needed.
    pub async fn acquire(
        &self,
        provider_id: &str,
        launch: &AcpLaunch,
        env_remove: &[String],
        task_id: &str,
        spawn_cwd: &Path,
        task_raw_log_path: &Path,
    ) -> Result<ConnectionLease> {
        let cfg = self.config();
        let key = PoolKey::compute(provider_id, launch, env_remove, cfg.process_mode, task_id);

        let slot = {
            let mut map = self.inner.slots.lock();
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None)))
                .clone()
        };

        // Singleflight per PoolKey: concurrent tasks with identical signature share one spawn.
        let mut guard = slot.lock().await;
        if let Some(existing) = guard.as_ref()
            && let Some(lease) = existing.try_acquire_lease()
        {
            return Ok(lease);
        }

        let conn = self
            .spawn_and_initialize(&key, launch, env_remove, spawn_cwd, task_raw_log_path, &cfg)
            .await?;
        let lease = conn.try_acquire_lease().ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "Newly spawned ACP process closed before session registration",
            )
        })?;
        *guard = Some(conn);
        Ok(lease)
    }

    async fn spawn_and_initialize(
        &self,
        key: &PoolKey,
        launch: &AcpLaunch,
        env_remove: &[String],
        spawn_cwd: &Path,
        task_raw_log_path: &Path,
        cfg: &AcpPoolConfig,
    ) -> Result<Arc<AcpConnection>> {
        let base_provider_id = key
            .provider_id
            .strip_suffix(":metadata")
            .or_else(|| key.provider_id.strip_suffix(":history:desktop"))
            .or_else(|| key.provider_id.strip_suffix(":history"))
            .or_else(|| key.provider_id.strip_suffix(":desktop"))
            .unwrap_or(&key.provider_id);
        let remote = braid_core::ssh::provider_host(base_provider_id).is_some();
        let options = SpawnOptions::new(
            launch.program.clone(),
            launch.args.clone(),
            if remote {
                std::env::temp_dir()
            } else {
                spawn_cwd.to_path_buf()
            },
            launch.env.clone(),
        )
        .with_env_remove(env_remove.to_vec());

        let process = spawn_agent_with_options(&options)?;
        let pid = process.pid();

        let process_log_path = resolve_process_log_path(cfg, key, pid, task_raw_log_path);
        // History replay connections opt out of raw JSONL logging; only spawn a
        // writer task when a concrete log destination was configured.
        let raw_log = if uses_noop_raw_log(task_raw_log_path, cfg) {
            RawLogRouter::noop()
        } else {
            RawLogRouter::new(process_log_path)
        };

        let dispatcher = Arc::new(ConnectionDispatcher {
            remote,
            sessions: Mutex::new(HashMap::new()),
            probe_commands: Mutex::new(ProbeCommandsState::default()),
            history_replays: Mutex::new(HashMap::new()),
            raw_log: raw_log.clone(),
            connection: OnceLock::new(),
        });

        let transport =
            AcpTransport::spawn(process, raw_log, dispatcher.clone()).map_err(BraidError::from)?;

        let conn = Arc::new(AcpConnection {
            key: key.clone(),
            transport,
            initialize_result: OnceLock::new(),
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

        let init_params = serde_json::to_value(InitializeParams::braid_default())
            .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;
        let init_raw = match conn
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
                let transport_closed = matches!(err, AcpError::TransportClosed { .. });
                conn.shutdown_now().await;
                if remote && transport_closed {
                    let message =
                        braid_core::ssh::connection_hint(&conn.recent_stderr().join("\n"));
                    return Err(BraidError::new(BraidError::PROVIDER_UNAVAILABLE, message));
                }
                return Err(BraidError::from(err));
            }
        };

        let init_result: InitializeResult = match serde_json::from_value(init_raw) {
            Ok(parsed) => parsed,
            Err(err) => {
                conn.shutdown_now().await;
                return Err(BraidError::new(
                    BraidError::INTERNAL,
                    format!("Failed to parse ACP initialize response: {err}"),
                ));
            }
        };

        let _ = conn.initialize_result.set(init_result);
        info!(
            provider = %key.provider_id,
            signature = %key.signature,
            pid = ?conn.pid(),
            "Initialized pooled ACP process"
        );
        Ok(conn)
    }

    /// Gracefully shuts down all live processes in the pool and kills their process trees.
    pub async fn shutdown_all(&self) {
        let slots: Vec<_> = { self.inner.slots.lock().drain().map(|(_, s)| s).collect() };
        for slot in slots {
            let conn = { slot.lock().await.take() };
            if let Some(conn) = conn {
                conn.shutdown_now().await;
            }
        }
    }
}

fn uses_noop_raw_log(task_raw_log_path: &Path, cfg: &AcpPoolConfig) -> bool {
    task_raw_log_path.as_os_str().is_empty() && cfg.process_log_dir.is_none()
}

fn resolve_process_log_path(
    cfg: &AcpPoolConfig,
    key: &PoolKey,
    pid: Option<u32>,
    task_raw_log_path: &Path,
) -> PathBuf {
    let dir = cfg
        .process_log_dir
        .clone()
        .or_else(|| {
            task_raw_log_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(|| std::env::temp_dir().join("braid-acp-logs"));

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
    let short_sig = &key.signature[..key.signature.len().min(8)];
    let pid_part = pid.map(|p| p.to_string()).unwrap_or_else(|| "0".into());
    dir.join(format!(
        "process-{safe_provider}-{short_sig}-{pid_part}.jsonl"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_replay_pool_uses_a_noop_raw_log() {
        let cfg = AcpPoolConfig::default();
        assert!(uses_noop_raw_log(Path::new(""), &cfg));
        assert!(!uses_noop_raw_log(Path::new("task.jsonl"), &cfg));

        let explicit_dir = AcpPoolConfig {
            process_log_dir: Some(std::env::temp_dir()),
            ..AcpPoolConfig::default()
        };
        assert!(!uses_noop_raw_log(Path::new(""), &explicit_dir));
    }

    #[test]
    fn pool_key_depends_on_launch_args_env_and_process_mode() {
        let launch_a = AcpLaunch {
            program: PathBuf::from("agy"),
            args: vec!["acp".into()],
            env: vec![("A".into(), "1".into()), ("B".into(), "2".into())],
        };
        let launch_a_reordered_env = AcpLaunch {
            program: PathBuf::from("agy"),
            args: vec!["acp".into()],
            env: vec![("B".into(), "2".into()), ("A".into(), "1".into())],
        };
        let launch_full_auto = AcpLaunch {
            program: PathBuf::from("agy"),
            args: vec!["acp".into(), "--dangerously-skip-permissions".into()],
            env: vec![("A".into(), "1".into()), ("B".into(), "2".into())],
        };

        let k1 = PoolKey::compute("agy", &launch_a, &[], ProcessMode::Shared, "task-1");
        let k2 = PoolKey::compute(
            "agy",
            &launch_a_reordered_env,
            &[],
            ProcessMode::Shared,
            "task-2",
        );
        let k3 = PoolKey::compute("agy", &launch_full_auto, &[], ProcessMode::Shared, "task-1");
        let k4 = PoolKey::compute("agy", &launch_a, &[], ProcessMode::PerTask, "task-1");
        let k5 = PoolKey::compute("agy", &launch_a, &[], ProcessMode::PerTask, "task-2");

        assert_eq!(k1, k2, "shared mode with same args & env set shares key");
        assert_ne!(k1, k3, "different args yield different pool key");
        assert_ne!(k4, k5, "perTask mode isolates by task_id");
    }
}
