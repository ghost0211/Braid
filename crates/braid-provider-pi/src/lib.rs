//! Pi Agent (`pi --mode rpc`) provider for Braid.
//!
//! Directly implements [`braid_core::provider::Provider`] and
//! [`braid_core::provider::ProviderSession`] over the official Pi JSONL RPC protocol
//! (`@earendil-works/pi-coding-agent`, verified on `pi 1.8.0`):
//! - Credential-file-free discovery and `--mode rpc --no-session` probing
//! - Strict byte LF framing and command `id` response correlation (immune to async
//!   `extension_ui_request` interleaving)
//! - Multi-provider model IDs (`"{provider}/{id}"` decoded via `split_once('/')`) and
//!   `thinkingLevelMap`-aware effort selection
//! - Streaming text, thinking, and tool execution (`partialResult`) event mapping
//! - Extension UI dialog bridging (`confirm` -> `PermissionRequested`,
//!   `select`/`input`/`editor` -> `QuestionRequested` + `respond_question`)
//! - Built-in slash command execution (`/compact`, `/reload` hot process restart)
//! - Session persistence via `sessionFile`, `--session` resume, and native `clone` fork

pub mod launch;
pub mod mapper;
pub mod models;
pub mod probe;
pub mod raw_log;
pub mod transport;
pub mod types;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::process::spawn_agent_with_options;
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ContentBlock, Effort, ModelInfo, NoticeLevel, ProviderId, ProviderInfo, ProviderUsage,
    QuestionAnswer, SlashCommand, StopReason, TaskEvent, TurnId,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};
use tracing::{debug, warn};

pub use crate::launch::PiConfig;
use crate::launch::{
    build_fork_spawn_options, build_session_spawn_options, normalize_cache_path_for,
};
use crate::mapper::{
    ExtensionUiOutcome, PendingExtensionDialog, PendingExtensionQuestion, PiMapper,
    content_blocks_to_pi_prompt,
};
use crate::models::{
    MODE_DEFAULT, convert_pi_commands, convert_pi_models, decode_model_id, default_pi_modes,
    effort_to_pi_level, encode_model_id, normalize_mode,
};
use crate::probe::{
    INSTALL_GUIDANCE, fetch_pi_commands, fetch_pi_models, fetch_pi_models_fresh, probe_pi,
    probe_supports_fork,
};
use crate::raw_log::RawLogWriter;
use crate::transport::{PiTransport, PiTransportHandler};
use crate::types::{
    PiAvailableModelsData, PiCancelledData, PiCommandsData, PiExtensionUiRequest, PiModel,
    PiPromptData, PiRpcResponse, PiSessionStatsData, PiStateData,
};

/// Stable Braid provider identifier for Pi Agent.
pub const PROVIDER_ID: &str = "pi";

/// User-facing display name for Pi Agent.
pub const DISPLAY_NAME: &str = "Pi";

/// Default TTL for cached models and per-cwd slash commands.
pub const DEFAULT_CACHE_TTL: Duration = Duration::from_secs(60);

const RPC_CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
const ABORT_RPC_TIMEOUT: Duration = Duration::from_secs(10);
const CLEAR_QUEUE_TIMEOUT: Duration = Duration::from_secs(2);
const COMPACT_RPC_TIMEOUT: Duration = Duration::from_secs(120);
const SESSION_STATS_TIMEOUT: Duration = Duration::from_secs(3);
const SESSION_SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
const CANCEL_IDLE_VERIFY_DELAY: Duration = Duration::from_millis(250);

#[derive(Clone)]
struct CachedModels {
    models: Vec<ModelInfo>,
    raw_models: Vec<PiModel>,
    fetched_at: Instant,
}

#[derive(Clone)]
struct CachedCommands {
    commands: Vec<SlashCommand>,
    fetched_at: Instant,
}

/// Braid [`Provider`] backed by `pi --mode rpc`.
pub struct PiProvider {
    id: String,
    display_name: String,
    config: RwLock<PiConfig>,
    cache_ttl: Duration,
    cached_models: Arc<Mutex<Option<CachedModels>>>,
    cached_commands: Arc<Mutex<HashMap<String, CachedCommands>>>,
    cached_supports_fork: Mutex<Option<bool>>,
    active_transports: Arc<Mutex<Vec<Weak<LiveTransportSlot>>>>,
}

impl Default for PiProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl PiProvider {
    /// Creates a [`PiProvider`] using automatic `pi` executable discovery.
    pub fn new() -> Self {
        Self::with_config(PiConfig::default())
    }

    /// Creates a [`PiProvider`] with custom [`PiConfig`].
    pub fn with_config(config: PiConfig) -> Self {
        Self {
            id: config
                .remote_id()
                .unwrap_or_else(|| PROVIDER_ID.to_string()),
            display_name: config.display_name(),
            config: RwLock::new(config),
            cache_ttl: DEFAULT_CACHE_TTL,
            cached_models: Arc::new(Mutex::new(None)),
            cached_commands: Arc::new(Mutex::new(HashMap::new())),
            cached_supports_fork: Mutex::new(None),
            active_transports: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Returns a snapshot of this provider's current [`PiConfig`].
    pub fn config(&self) -> PiConfig {
        self.config.read().clone()
    }

    /// Replaces this provider's runtime configuration and invalidates metadata caches.
    pub fn set_config(&self, config: PiConfig) {
        *self.config.write() = config;
        self.clear_caches();
    }

    /// Clears cached models, per-cwd slash commands, and probed CLI flags.
    pub fn clear_caches(&self) {
        *self.cached_models.lock() = None;
        self.cached_commands.lock().clear();
        *self.cached_supports_fork.lock() = None;
    }

    async fn resolve_supports_fork(&self, executable: &Path, config: &PiConfig) -> bool {
        if let Some(cached) = *self.cached_supports_fork.lock() {
            return cached;
        }
        let supported = probe_supports_fork(executable, config).await;
        *self.cached_supports_fork.lock() = Some(supported);
        supported
    }

    /// Returns cached models if populated and not expired.
    pub fn cached_models(&self) -> Option<Vec<ModelInfo>> {
        let guard = self.cached_models.lock();
        let entry = guard.as_ref()?;
        (entry.fetched_at.elapsed() < self.cache_ttl).then(|| entry.models.clone())
    }

    /// Bypasses the TTL cache, re-probes Pi models with dynamic catalog settle, and updates cache.
    pub async fn refresh_models(&self) -> Result<Vec<ModelInfo>> {
        let cfg = self.config();
        let (models, raw_models) = fetch_pi_models_fresh(&cfg).await?;
        *self.cached_models.lock() = Some(CachedModels {
            models: models.clone(),
            raw_models,
            fetched_at: Instant::now(),
        });
        Ok(models)
    }

    /// Gracefully shuts down all live `pi --mode rpc` session child processes.
    pub async fn shutdown_all(&self) {
        let live: Vec<PiTransport> = {
            let mut guard = self.active_transports.lock();
            guard.retain(|w| w.strong_count() > 0);
            guard
                .iter()
                .filter_map(|w| w.upgrade())
                .filter_map(|slot| slot.current())
                .collect()
        };

        let mut joins = tokio::task::JoinSet::new();
        for transport in live {
            joins.spawn(async move {
                transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
            });
        }
        while joins.join_next().await.is_some() {}
    }

    fn track_transport_slot(&self, slot: &Arc<LiveTransportSlot>) {
        let mut guard = self.active_transports.lock();
        guard.retain(|w| w.strong_count() > 0);
        guard.push(Arc::downgrade(slot));
    }

    async fn launch_session(
        &self,
        spec: SessionSpec,
        resume_session_file: Option<&str>,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let cfg = self.config();
        let executable = cfg
            .resolved_executable()
            .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

        let initial_mode = normalize_mode(spec.mode.as_deref()).to_string();
        let transport_slot = Arc::new(LiveTransportSlot::new());
        let shared = Arc::new(Mutex::new(SessionSharedState::new(sink)));

        let (transport, detached) = spawn_session_transport(
            &executable,
            &cfg,
            &spec,
            &initial_mode,
            resume_session_file,
            Arc::clone(&shared),
            Arc::clone(&transport_slot),
        )?;
        transport_slot.replace(Some((transport.clone(), detached)));
        self.track_transport_slot(&transport_slot);

        let init_result = initialize_live_session(
            &transport,
            &spec,
            resume_session_file,
            &initial_mode,
            cfg.is_remote(),
            &shared,
            &self.cached_models,
            &self.cached_commands,
        )
        .await;

        let setup = match init_result {
            Ok(setup) => setup,
            Err(err) => {
                let _ = transport_slot.replace(None);
                transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
                return Err(err);
            }
        };

        Ok(Box::new(PiSession {
            session_id: setup.provider_session_id,
            session_file: Mutex::new(setup.session_file),
            executable,
            config: cfg,
            spec,
            transport_slot,
            shared,
            provider_cached_models: Arc::clone(&self.cached_models),
            provider_cached_commands: Arc::clone(&self.cached_commands),
            runtime: Mutex::new(PiSessionRuntime {
                mode: initial_mode,
                model_id: setup.active_model_id,
                raw_models: setup.raw_models,
                effort: setup.active_effort,
                default_thinking_level: setup.default_thinking_level,
            }),
        }))
    }
}

/// Convenience constructor matching `braid_provider_codex::codex_provider`.
pub fn pi_provider() -> PiProvider {
    PiProvider::new()
}

/// Convenience constructor matching `braid_provider_codex::codex_provider_with_config`.
pub fn pi_provider_with_config(config: PiConfig) -> PiProvider {
    PiProvider::with_config(config)
}

#[async_trait]
impl Provider for PiProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    async fn probe(&self) -> ProviderInfo {
        let cfg = self.config();
        let mut outcome = probe_pi(&cfg).await;
        if let (Some(models), Some(raw_models)) = (outcome.models, outcome.raw_models) {
            *self.cached_models.lock() = Some(CachedModels {
                models,
                raw_models,
                fetched_at: Instant::now(),
            });
        }
        outcome.info.id = self.id();
        outcome.info.display_name = self.display_name.clone();
        outcome.info
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        if let Some(cached) = self.cached_models() {
            return Ok(cached);
        }
        let cfg = self.config();
        let (models, raw_models) = fetch_pi_models(&cfg).await?;
        *self.cached_models.lock() = Some(CachedModels {
            models: models.clone(),
            raw_models,
            fetched_at: Instant::now(),
        });
        Ok(models)
    }

    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.refresh_models().await
    }

    async fn list_commands(&self, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        let cfg = self.config();
        let is_remote = cfg.is_remote();
        let effective_cwd: Option<PathBuf> = if is_remote {
            cwd.filter(|p| p.to_str().is_some_and(braid_core::ssh::valid_absolute_path))
                .map(Path::to_path_buf)
        } else {
            Some(
                cwd.filter(|p| p.is_dir())
                    .map(Path::to_path_buf)
                    .unwrap_or_else(std::env::temp_dir),
            )
        };
        let cache_key = effective_cwd
            .as_deref()
            .map(|p| normalize_cache_path_for(p, is_remote))
            .unwrap_or_else(|| "~".to_string());

        {
            let guard = self.cached_commands.lock();
            if let Some(entry) = guard.get(&cache_key)
                && entry.fetched_at.elapsed() < self.cache_ttl
            {
                return Ok(entry.commands.clone());
            }
        }

        let commands = fetch_pi_commands(&cfg, effective_cwd.as_deref()).await?;
        self.cached_commands.lock().insert(
            cache_key,
            CachedCommands {
                commands: commands.clone(),
                fetched_at: Instant::now(),
            },
        );
        Ok(commands)
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn drain_for_update(&self) {
        self.shutdown_all().await;
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        let result = probe::update_pi(&self.config()).await;
        self.clear_caches();
        result
    }

    async fn logout_cli(&self, target: Option<&str>) -> Result<Option<String>> {
        let result = probe::logout_pi(&self.config(), target).await;
        self.clear_caches();
        result
    }

    async fn fork_session(
        &self,
        spec: &SessionSpec,
        provider_session_id: &str,
    ) -> Result<Option<String>> {
        let source_session = provider_session_id.trim();
        if source_session.is_empty() {
            return Ok(None);
        }

        let cfg = self.config();
        let executable = cfg
            .resolved_executable()
            .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

        let mode = normalize_mode(spec.mode.as_deref());

        // Prefer native Pi 1.11+ `--fork <path|id>` when supported (local and SSH remote).
        if self.resolve_supports_fork(&executable, &cfg).await {
            match build_fork_spawn_options(&executable, &cfg, spec, mode, source_session) {
                Ok(fork_options) => {
                    let process = spawn_agent_with_options(&fork_options)?;
                    let slot = Arc::new(LiveTransportSlot::new());
                    let handler = Arc::new(ForkHelperHandler {
                        slot: Arc::clone(&slot),
                    });
                    let transport = PiTransport::spawn(
                        process,
                        RawLogWriter::noop(),
                        Arc::clone(&handler) as Arc<dyn PiTransportHandler>,
                    )
                    .map_err(BraidError::from)?;
                    slot.replace(Some((transport.clone(), Arc::new(AtomicBool::new(false)))));

                    let fork_outcome = async {
                        let state_data = transport
                            .request("get_state", Map::new(), Some(RPC_CONTROL_TIMEOUT))
                            .await
                            .map_err(BraidError::from)?;
                        let state: PiStateData = state_data
                            .and_then(|v| serde_json::from_value(v).ok())
                            .unwrap_or_default();
                        let forked_id = state
                            .session_file
                            .filter(|s| !s.trim().is_empty())
                            .or_else(|| state.session_id.filter(|s| !s.trim().is_empty()))
                            .filter(|id| id.trim() != source_session);
                        Ok::<Option<String>, BraidError>(forked_id)
                    }
                    .await;

                    let _ = slot.replace(None);
                    transport.shutdown(SESSION_SHUTDOWN_GRACE).await;

                    match fork_outcome {
                        Ok(Some(forked_id)) => return Ok(Some(forked_id)),
                        Ok(None) => {
                            debug!(
                                source_session = %source_session,
                                "Pi `--fork` did not produce a distinct session ID; falling back to RPC `clone`"
                            );
                        }
                        Err(err) => {
                            warn!(
                                source_session = %source_session,
                                error = %err,
                                "Pi `--fork` failed; falling back to RPC `clone`"
                            );
                            *self.cached_supports_fork.lock() = Some(false);
                        }
                    }
                }
                Err(err) => {
                    return Err(err);
                }
            }
        }

        let options =
            build_session_spawn_options(&executable, &cfg, spec, mode, Some(source_session))?;
        let process = spawn_agent_with_options(&options)?;

        let slot = Arc::new(LiveTransportSlot::new());
        let handler = Arc::new(ForkHelperHandler {
            slot: Arc::clone(&slot),
        });
        let transport = PiTransport::spawn(
            process,
            RawLogWriter::noop(),
            Arc::clone(&handler) as Arc<dyn PiTransportHandler>,
        )
        .map_err(BraidError::from)?;
        slot.replace(Some((transport.clone(), Arc::new(AtomicBool::new(false)))));

        let outcome = async {
            let clone_data = transport
                .request("clone", Map::new(), Some(RPC_CONTROL_TIMEOUT))
                .await
                .map_err(BraidError::from)?;
            let parsed_clone: PiCancelledData = clone_data
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            if parsed_clone.cancelled {
                return Ok(None);
            }

            let state_data = transport
                .request("get_state", Map::new(), Some(RPC_CONTROL_TIMEOUT))
                .await
                .map_err(BraidError::from)?;
            let state: PiStateData = state_data
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let cloned_id = state
                .session_file
                .filter(|s| !s.trim().is_empty())
                .or_else(|| state.session_id.filter(|s| !s.trim().is_empty()));
            Ok(cloned_id)
        }
        .await;

        let _ = slot.replace(None);
        transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
        outcome
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        self.launch_session(spec, None, sink).await
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let is_remote = self.config().is_remote();
        let resume_target = provider_session_id.trim();
        let target = (!resume_target.is_empty())
            .then_some(resume_target)
            .filter(|id| {
                if is_remote {
                    // Remote session files live on the SSH host; never pre-check locally.
                    return true;
                }
                // Pi creates `sessionFile` lazily on the first message; if a task disconnected
                // before any turn materialized the file on disk, start fresh instead of failing.
                let looks_like_path = id.contains('/') || id.contains('\\');
                !looks_like_path || Path::new(id).is_file()
            });
        self.launch_session(spec, target, sink).await
    }
}

struct ForkHelperHandler {
    slot: Arc<LiveTransportSlot>,
}

impl PiTransportHandler for ForkHelperHandler {
    fn on_extension_ui_request(&self, request: PiExtensionUiRequest) {
        if matches!(
            request.method.as_str(),
            "select" | "confirm" | "input" | "editor"
        ) && !request.id.is_empty()
            && let Some(transport) = self.slot.current()
        {
            let _ = transport.send_raw(serde_json::json!({
                "type": "extension_ui_response",
                "id": request.id,
                "cancelled": true,
            }));
        }
    }

    fn on_event(&self, _event_type: &str, _raw: Value) {}

    fn on_closed(&self, _reason: String, _intentional: bool) {}
}

struct LiveTransportSlot {
    entry: Mutex<Option<(PiTransport, Arc<AtomicBool>)>>,
}

impl LiveTransportSlot {
    fn new() -> Self {
        Self {
            entry: Mutex::new(None),
        }
    }

    fn current(&self) -> Option<PiTransport> {
        self.entry.lock().as_ref().map(|(t, _)| t.clone())
    }

    /// Replaces the active transport, marking any previous handler as detached so its
    /// intentional shutdown callbacks (`on_closed`, trailing events) never disrupt the
    /// live session or active turn.
    fn replace(&self, next: Option<(PiTransport, Arc<AtomicBool>)>) -> Option<PiTransport> {
        let mut guard = self.entry.lock();
        let previous = guard.take();
        *guard = next;
        if let Some((old_transport, old_detached)) = previous {
            old_detached.store(true, Ordering::Release);
            Some(old_transport)
        } else {
            None
        }
    }
}

struct SessionSharedState {
    sink: EventSink,
    mapper: PiMapper,
    active_turn_id: Option<TurnId>,
    turn_started_at: Option<Instant>,
    cancel_requested: bool,
    steerable: bool,
    finalizing_turn: bool,
    buffering_startup: bool,
    startup_buffer: Vec<(Option<TurnId>, TaskEvent)>,
    pending_dialogs: HashMap<String, PendingExtensionDialog>,
    pending_questions: HashMap<String, PendingExtensionQuestion>,
}

impl SessionSharedState {
    fn new(sink: EventSink) -> Self {
        Self {
            sink,
            mapper: PiMapper::new(),
            active_turn_id: None,
            turn_started_at: None,
            cancel_requested: false,
            steerable: false,
            finalizing_turn: false,
            buffering_startup: true,
            startup_buffer: Vec::new(),
            pending_dialogs: HashMap::new(),
            pending_questions: HashMap::new(),
        }
    }

    fn emit(&mut self, turn_id: Option<TurnId>, event: TaskEvent) {
        if self.buffering_startup {
            self.startup_buffer.push((turn_id, event));
        } else {
            self.sink.emit(turn_id, event);
        }
    }

    fn flush_startup(&mut self, session_started: TaskEvent, commands: Vec<SlashCommand>) {
        self.buffering_startup = false;
        self.sink.emit(None, session_started);
        if !commands.is_empty() {
            self.sink
                .emit(None, TaskEvent::CommandsAvailable { commands });
        }
        for (turn_id, ev) in self.startup_buffer.drain(..) {
            self.sink.emit(turn_id, ev);
        }
    }
}

struct SessionTransportHandler {
    shared: Arc<Mutex<SessionSharedState>>,
    transport_slot: Arc<LiveTransportSlot>,
    detached: Arc<AtomicBool>,
}

impl PiTransportHandler for SessionTransportHandler {
    fn on_extension_ui_request(&self, request: PiExtensionUiRequest) {
        if self.detached.load(Ordering::Acquire) {
            return;
        }
        debug!(
            id = %request.id,
            method = %request.method,
            "Received Pi extension_ui_request"
        );

        let is_blocking = matches!(
            request.method.as_str(),
            "confirm" | "select" | "input" | "editor"
        );

        let (reply_to_send, events_to_emit) = {
            let mut state = self.shared.lock();
            if state.cancel_requested && is_blocking {
                // Immediately cancel blocking extension UI dialogs while a cancel is in flight
                // to break infinite extension dialog loops cleanly without emitting UI events.
                let reply = (!request.id.is_empty()).then(|| {
                    json!({
                        "type": "extension_ui_response",
                        "id": request.id,
                        "cancelled": true,
                    })
                });
                (reply, None)
            } else {
                let turn_id = state.active_turn_id.clone();
                match state.mapper.map_extension_ui_request(&request) {
                    ExtensionUiOutcome::FireAndForget(events) => (None, Some((turn_id, events))),
                    ExtensionUiOutcome::ImmediateReply { reply, events } => {
                        (Some(reply), Some((turn_id, events)))
                    }
                    ExtensionUiOutcome::PromptPermission {
                        request_id,
                        pending,
                        events,
                    } => {
                        state.pending_dialogs.insert(request_id, pending);
                        (None, Some((turn_id, events)))
                    }
                    ExtensionUiOutcome::PromptQuestion {
                        request_id,
                        pending,
                        events,
                    } => {
                        state.pending_questions.insert(request_id, pending);
                        (None, Some((turn_id, events)))
                    }
                }
            }
        };

        if let Some(reply) = reply_to_send
            && let Some(transport) = self.transport_slot.current()
            && let Err(err) = transport.send_raw(reply)
        {
            warn!(error = %err, "Failed to send immediate Pi extension_ui_response");
        }

        if let Some((turn_id, events)) = events_to_emit {
            let mut state = self.shared.lock();
            for ev in events {
                state.emit(turn_id.clone(), ev);
            }
        }
    }

    fn on_event(&self, event_type: &str, raw: Value) {
        if self.detached.load(Ordering::Acquire) {
            return;
        }
        if event_type == "agent_settled" {
            let aborted = raw.get("aborted").and_then(Value::as_bool).unwrap_or(false);

            let pending_finalization = {
                let mut state = self.shared.lock();
                let Some(turn_id) = state.active_turn_id.clone() else {
                    // Spurious agent_settled outside an active turn (e.g. after a handled command).
                    return;
                };
                state.finalizing_turn = true;
                // Flush open text/thinking streams synchronously in strict wire order first.
                let closing = state.mapper.finish_open_streams();
                for ev in closing {
                    state.emit(Some(turn_id.clone()), ev);
                }
                let duration_ms = state
                    .turn_started_at
                    .map(|started| started.elapsed().as_millis() as u64)
                    .unwrap_or(0);
                let cancel_requested = state.cancel_requested;
                (turn_id, duration_ms, cancel_requested)
            };

            let shared = Arc::clone(&self.shared);
            let transport_opt = self.transport_slot.current();
            let (expected_turn_id, duration_ms, cancel_requested) = pending_finalization;

            // Fetch `get_session_stats` asynchronously off the stdout reader task so we never
            // deadlock waiting for its response, then emit ContextUpdated + TurnCompleted.
            tokio::spawn(async move {
                let stats: Option<PiSessionStatsData> = match transport_opt {
                    Some(transport) if !transport.is_closed() => transport
                        .request("get_session_stats", Map::new(), Some(SESSION_STATS_TIMEOUT))
                        .await
                        .ok()
                        .flatten()
                        .and_then(|val| serde_json::from_value(val).ok()),
                    _ => None,
                };

                let mut state = shared.lock();
                if state.active_turn_id.as_deref() != Some(expected_turn_id.as_str()) {
                    return;
                }
                state.active_turn_id = None;
                state.turn_started_at = None;
                state.cancel_requested = false;
                state.steerable = false;
                state.finalizing_turn = false;
                state.pending_dialogs.clear();
                state.pending_questions.clear();

                let events = state.mapper.finalize_turn(
                    expected_turn_id.clone(),
                    aborted,
                    cancel_requested,
                    duration_ms,
                    stats.as_ref(),
                );
                for ev in events {
                    state.emit(Some(expected_turn_id.clone()), ev);
                }
            });
            return;
        }

        let mut state = self.shared.lock();
        let turn_id = state.active_turn_id.clone();
        let events = state.mapper.map_event(event_type, &raw);
        for ev in events {
            state.emit(turn_id.clone(), ev);
        }
    }

    fn on_unmatched_response(&self, response: PiRpcResponse) {
        if self.detached.load(Ordering::Acquire) {
            return;
        }
        if !response.success
            && let Some(err_msg) = response.error
        {
            let mut state = self.shared.lock();
            let turn_id = state.active_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::Notice {
                    level: NoticeLevel::Warning,
                    message: format!("Pi RPC 异常（{}）：{err_msg}", response.command),
                },
            );
        }
    }

    fn on_closed(&self, reason: String, intentional: bool) {
        if self.detached.load(Ordering::Acquire) {
            return;
        }
        let mut state = self.shared.lock();
        state.pending_dialogs.clear();
        state.pending_questions.clear();

        if let Some(turn_id) = state.active_turn_id.take() {
            let duration_ms = state
                .turn_started_at
                .take()
                .map(|started| started.elapsed().as_millis() as u64)
                .unwrap_or(0);
            let cancel_requested = state.cancel_requested;
            state.cancel_requested = false;
            state.steerable = false;
            state.finalizing_turn = false;

            let closing = state.mapper.finish_open_streams();
            for ev in closing {
                state.emit(Some(turn_id.clone()), ev);
            }
            if !intentional && !cancel_requested {
                state.emit(
                    Some(turn_id.clone()),
                    TaskEvent::Error {
                        message: format!("Pi 进程意外退出：{reason}"),
                        recoverable: true,
                        raw: None,
                    },
                );
            }
            state.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: if intentional || cancel_requested {
                        StopReason::Cancelled
                    } else {
                        StopReason::Error
                    },
                    usage: None,
                    duration_ms,
                },
            );
        } else if !intentional {
            state.emit(
                None,
                TaskEvent::Error {
                    message: format!("Pi 会话已断开：{reason}"),
                    recoverable: true,
                    raw: None,
                },
            );
        }
    }
}

struct InitializedSessionData {
    provider_session_id: String,
    session_file: Option<String>,
    active_model_id: Option<String>,
    raw_models: Vec<PiModel>,
    active_effort: Option<Effort>,
    default_thinking_level: String,
}

fn spawn_session_transport(
    executable: &Path,
    config: &PiConfig,
    spec: &SessionSpec,
    mode: &str,
    resume_session_file: Option<&str>,
    shared: Arc<Mutex<SessionSharedState>>,
    transport_slot: Arc<LiveTransportSlot>,
) -> Result<(PiTransport, Arc<AtomicBool>)> {
    let options = build_session_spawn_options(executable, config, spec, mode, resume_session_file)?;
    let process = spawn_agent_with_options(&options)?;
    let raw_log = RawLogWriter::new(spec.raw_log_path.clone());
    let detached = Arc::new(AtomicBool::new(false));
    let handler = Arc::new(SessionTransportHandler {
        shared,
        transport_slot,
        detached: Arc::clone(&detached),
    });
    let transport = PiTransport::spawn(
        process,
        raw_log,
        Arc::clone(&handler) as Arc<dyn PiTransportHandler>,
    )
    .map_err(BraidError::from)?;
    Ok((transport, detached))
}

#[allow(clippy::too_many_arguments)]
async fn initialize_live_session(
    transport: &PiTransport,
    spec: &SessionSpec,
    resume_session_file: Option<&str>,
    initial_mode: &str,
    is_remote: bool,
    shared: &Arc<Mutex<SessionSharedState>>,
    cached_models: &Mutex<Option<CachedModels>>,
    cached_commands: &Mutex<HashMap<String, CachedCommands>>,
) -> Result<InitializedSessionData> {
    let state_val = transport
        .request("get_state", Map::new(), Some(RPC_CONTROL_TIMEOUT))
        .await
        .map_err(BraidError::from)?;
    let mut state: PiStateData = state_val
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();

    let raw_models: Vec<PiModel> = match transport
        .request(
            "get_available_models",
            Map::new(),
            Some(RPC_CONTROL_TIMEOUT),
        )
        .await
    {
        Ok(Some(val)) => serde_json::from_value::<PiAvailableModelsData>(val)
            .map(|d| d.models)
            .unwrap_or_default(),
        Ok(None) => Vec::new(),
        Err(err) => {
            debug!(error = %err, "Optional get_available_models during session startup failed");
            cached_models
                .lock()
                .as_ref()
                .map(|c| c.raw_models.clone())
                .unwrap_or_default()
        }
    };

    // Apply requested initial model via `set_model`.
    if let Some(requested_model) = spec
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some((provider, model_id)) =
            resolve_provider_and_model_id(requested_model, &raw_models)
    {
        let mut params = Map::new();
        params.insert("provider".into(), Value::String(provider));
        params.insert("modelId".into(), Value::String(model_id));
        match transport
            .request("set_model", params, Some(RPC_CONTROL_TIMEOUT))
            .await
        {
            Ok(Some(model_val)) => {
                if let Ok(updated) = serde_json::from_value::<PiModel>(model_val) {
                    state.model = Some(updated);
                }
            }
            Ok(None) => {}
            Err(err) => {
                warn!(
                    model = %requested_model,
                    error = %err,
                    "Failed to apply initial Pi model; keeping session default"
                );
            }
        }
    }

    let default_thinking_level = state
        .thinking_level
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if state.model.as_ref().is_some_and(|m| m.reasoning) {
                "medium".to_string()
            } else {
                "off".to_string()
            }
        });

    // Apply requested initial thinking effort via `set_thinking_level`.
    if let Some(effort) = spec.effort.as_ref() {
        let mut params = Map::new();
        params.insert(
            "level".into(),
            Value::String(effort_to_pi_level(effort).to_string()),
        );
        if let Err(err) = transport
            .request("set_thinking_level", params, Some(RPC_CONTROL_TIMEOUT))
            .await
        {
            warn!(
                effort = ?effort,
                error = %err,
                "Failed to apply initial Pi thinking level"
            );
        }
    }

    let commands: Vec<SlashCommand> = match transport
        .request("get_commands", Map::new(), Some(RPC_CONTROL_TIMEOUT))
        .await
    {
        Ok(Some(val)) => {
            let parsed = serde_json::from_value::<PiCommandsData>(val).unwrap_or_default();
            convert_pi_commands(&parsed.commands)
        }
        Ok(None) => convert_pi_commands(&[]),
        Err(err) => {
            debug!(
                error = %err,
                "get_commands during session startup failed; falling back to built-in commands"
            );
            convert_pi_commands(&[])
        }
    };

    let models = {
        let mut guard = cached_models.lock();
        if let Some(existing) = guard.as_mut() {
            if !raw_models.is_empty() {
                existing.raw_models = raw_models.clone();
            }
            existing.models.clone()
        } else {
            let converted = convert_pi_models(&raw_models, state.model.as_ref());
            if !converted.is_empty() {
                *guard = Some(CachedModels {
                    models: converted.clone(),
                    raw_models: raw_models.clone(),
                    fetched_at: Instant::now(),
                });
            }
            converted
        }
    };
    if !commands.is_empty() {
        cached_commands.lock().insert(
            normalize_cache_path_for(&spec.cwd, is_remote),
            CachedCommands {
                commands: commands.clone(),
                fetched_at: Instant::now(),
            },
        );
    }

    let active_model_id = state
        .model
        .as_ref()
        .filter(|m| !m.id.trim().is_empty())
        .map(|m| encode_model_id(&m.provider, &m.id))
        .or_else(|| {
            spec.model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        });

    let session_file = state
        .session_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            resume_session_file
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        });

    let provider_session_id = session_file
        .clone()
        .or_else(|| {
            state
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| format!("pi-{}", spec.task_id));

    let session_started = TaskEvent::SessionStarted {
        provider_session_id: provider_session_id.clone(),
        models,
        modes: default_pi_modes(),
        current_model: active_model_id.clone(),
        current_mode: Some(initial_mode.to_string()),
    };

    {
        let mut guard = shared.lock();
        guard
            .mapper
            .set_context_window(state.model.as_ref().and_then(|m| m.context_window));
        guard.flush_startup(session_started, commands);
    }

    Ok(InitializedSessionData {
        provider_session_id,
        session_file,
        active_model_id,
        raw_models,
        active_effort: spec.effort.clone(),
        default_thinking_level,
    })
}

fn resolve_provider_and_model_id(
    encoded: &str,
    raw_models: &[PiModel],
) -> Option<(String, String)> {
    let trimmed = encoded.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Check exact match in cached raw models first (handles unusual provider/id combinations).
    if let Some(found) = raw_models
        .iter()
        .find(|m| encode_model_id(&m.provider, &m.id) == trimmed)
    {
        return Some((found.provider.clone(), found.id.clone()));
    }
    // Always split on the FIRST `/` so IDs containing `/` (e.g. `agy-router/codex/gpt-6-luna`)
    // decode accurately to ("agy-router", "codex/gpt-6-luna").
    decode_model_id(trimmed).map(|(p, id)| (p.to_string(), id.to_string()))
}

struct PiSessionRuntime {
    mode: String,
    model_id: Option<String>,
    raw_models: Vec<PiModel>,
    effort: Option<Effort>,
    default_thinking_level: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PiBuiltinCommand {
    Reload,
    Compact { custom_instructions: Option<String> },
}

fn parse_builtin_slash_command(content: &[ContentBlock]) -> Option<PiBuiltinCommand> {
    if content.is_empty()
        || content
            .iter()
            .any(|b| !matches!(b, ContentBlock::Text { .. }))
    {
        return None;
    }
    let joined: String = content
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let trimmed = joined.trim();
    if trimmed.eq_ignore_ascii_case("/reload") {
        return Some(PiBuiltinCommand::Reload);
    }
    if trimmed.eq_ignore_ascii_case("/compact") {
        return Some(PiBuiltinCommand::Compact {
            custom_instructions: None,
        });
    }
    const COMPACT_CMD: &str = "/compact";
    if let Some(prefix) = trimmed.get(..COMPACT_CMD.len())
        && prefix.eq_ignore_ascii_case(COMPACT_CMD)
        && let Some(rest) = trimmed.get(COMPACT_CMD.len()..)
        && rest.chars().next().is_some_and(char::is_whitespace)
    {
        let instructions = rest.trim();
        return Some(PiBuiltinCommand::Compact {
            custom_instructions: (!instructions.is_empty()).then(|| instructions.to_string()),
        });
    }
    None
}

/// Active Braid [`ProviderSession`] backed by a dedicated `pi --mode rpc` subprocess.
pub struct PiSession {
    session_id: String,
    session_file: Mutex<Option<String>>,
    executable: PathBuf,
    config: PiConfig,
    spec: SessionSpec,
    transport_slot: Arc<LiveTransportSlot>,
    shared: Arc<Mutex<SessionSharedState>>,
    provider_cached_models: Arc<Mutex<Option<CachedModels>>>,
    provider_cached_commands: Arc<Mutex<HashMap<String, CachedCommands>>>,
    runtime: Mutex<PiSessionRuntime>,
}

impl PiSession {
    fn active_transport(&self) -> Result<PiTransport> {
        let transport = self.transport_slot.current().ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Pi session `{}` has already shut down", self.session_id),
            )
        })?;
        if transport.is_closed() {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Pi process backing session `{}` is closed", self.session_id),
            ));
        }
        Ok(transport)
    }

    fn cancel_all_pending_ui(&self, transport: &PiTransport) {
        let (dialogs, questions): (Vec<PendingExtensionDialog>, Vec<PendingExtensionQuestion>) = {
            let mut state = self.shared.lock();
            (
                state.pending_dialogs.drain().map(|(_, v)| v).collect(),
                state.pending_questions.drain().map(|(_, v)| v).collect(),
            )
        };
        for dialog in dialogs {
            let _ = transport.send_raw(dialog.build_cancel_reply());
        }
        for question in questions {
            let _ = transport.send_raw(question.build_cancel_reply());
        }
    }

    fn begin_builtin_turn(&self, turn_id: &TurnId, content: Vec<ContentBlock>) -> Result<Instant> {
        let mut state = self.shared.lock();
        if state.active_turn_id.is_some() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Pi session `{}` already has an active turn",
                    self.session_id
                ),
            ));
        }
        let started_at = Instant::now();
        state.active_turn_id = Some(turn_id.clone());
        state.steerable = false;
        state.turn_started_at = Some(started_at);
        state.cancel_requested = false;
        state.finalizing_turn = false;
        state.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnStarted {
                turn_id: turn_id.clone(),
                content,
            },
        );
        Ok(started_at)
    }

    fn finish_builtin_turn(
        &self,
        turn_id: TurnId,
        started_at: Instant,
        extra_events: Vec<TaskEvent>,
    ) {
        let mut state = self.shared.lock();
        if state.active_turn_id.as_deref() != Some(turn_id.as_str()) {
            return;
        }
        state.active_turn_id = None;
        state.turn_started_at = None;
        state.cancel_requested = false;
        state.finalizing_turn = false;
        for ev in extra_events {
            state.emit(Some(turn_id.clone()), ev);
        }
        state.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: started_at.elapsed().as_millis() as u64,
            },
        );
    }

    async fn run_builtin_compact(
        &self,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        custom_instructions: Option<String>,
    ) -> Result<()> {
        let transport = self.active_transport()?;
        let started_at = self.begin_builtin_turn(&turn_id, content)?;

        let mut fields = Map::new();
        if let Some(instructions) = custom_instructions {
            fields.insert("customInstructions".into(), Value::String(instructions));
        }

        let outcome = transport
            .request("compact", fields, Some(COMPACT_RPC_TIMEOUT))
            .await;

        let mut events = Vec::new();
        match outcome {
            Ok(_) => {
                if let Ok(Some(val)) = transport
                    .request("get_session_stats", Map::new(), Some(SESSION_STATS_TIMEOUT))
                    .await
                    && let Ok(stats) = serde_json::from_value::<PiSessionStatsData>(val)
                    && let Some(ctx) = stats.context_usage
                    && let (Some(used_tokens), Some(context_window)) =
                        (ctx.tokens, ctx.context_window.filter(|&w| w > 0))
                {
                    events.push(TaskEvent::ContextUpdated {
                        used_tokens,
                        context_window,
                        instructions_tokens: None,
                        last_usage: None,
                    });
                }
                events.push(TaskEvent::Notice {
                    level: NoticeLevel::Info,
                    message: "上下文已压缩".to_string(),
                });
            }
            Err(err) => {
                events.push(TaskEvent::Notice {
                    level: NoticeLevel::Error,
                    message: format!("压缩上下文失败：{err}"),
                });
            }
        }

        self.finish_builtin_turn(turn_id, started_at, events);
        Ok(())
    }

    async fn run_builtin_reload(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let old_transport = self.active_transport()?;
        let started_at = self.begin_builtin_turn(&turn_id, content)?;

        // Refresh `session_file` from the live process if it was not populated yet.
        let mut session_file = self.session_file.lock().clone();
        if session_file.is_none()
            && let Ok(Some(val)) = old_transport
                .request("get_state", Map::new(), Some(SESSION_STATS_TIMEOUT))
                .await
            && let Ok(st) = serde_json::from_value::<PiStateData>(val)
            && let Some(sf) = st
                .session_file
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            session_file = Some(sf.to_string());
            *self.session_file.lock() = session_file.clone();
        }

        let (mode, active_model, active_effort, fallback_models) = {
            let rt = self.runtime.lock();
            (
                rt.mode.clone(),
                rt.model_id.clone(),
                rt.effort.clone(),
                rt.raw_models.clone(),
            )
        };

        let resume_file = session_file
            .as_deref()
            .filter(|path| self.config.is_remote() || Path::new(path).is_file());

        let spawned = spawn_session_transport(
            &self.executable,
            &self.config,
            &self.spec,
            &mode,
            resume_file,
            Arc::clone(&self.shared),
            Arc::clone(&self.transport_slot),
        );

        let (new_transport, new_detached) = match spawned {
            Ok(pair) => pair,
            Err(err) => {
                self.finish_builtin_turn(
                    turn_id,
                    started_at,
                    vec![TaskEvent::Notice {
                        level: NoticeLevel::Error,
                        message: format!("重新加载 Pi 失败：{err}"),
                    }],
                );
                return Ok(());
            }
        };

        let reload_result: Result<(Vec<SlashCommand>, Vec<PiModel>, Option<PiStateData>)> = async {
            let state_val = new_transport
                .request("get_state", Map::new(), Some(RPC_CONTROL_TIMEOUT))
                .await
                .map_err(BraidError::from)?;
            let mut state: PiStateData = state_val
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();

            let raw_models: Vec<PiModel> = match new_transport
                .request(
                    "get_available_models",
                    Map::new(),
                    Some(RPC_CONTROL_TIMEOUT),
                )
                .await
            {
                Ok(Some(val)) => serde_json::from_value::<PiAvailableModelsData>(val)
                    .map(|d| d.models)
                    .unwrap_or_default(),
                Ok(None) => Vec::new(),
                Err(err) => {
                    debug!(error = %err, "get_available_models during /reload failed; keeping previous list");
                    fallback_models.clone()
                }
            };

            if let Some(model_str) = active_model.as_deref()
                && let Some((provider, model_id)) =
                    resolve_provider_and_model_id(model_str, &raw_models)
            {
                let mut params = Map::new();
                params.insert("provider".into(), Value::String(provider));
                params.insert("modelId".into(), Value::String(model_id));
                if let Ok(Some(model_val)) = new_transport
                    .request("set_model", params, Some(RPC_CONTROL_TIMEOUT))
                    .await
                    && let Ok(updated) = serde_json::from_value::<PiModel>(model_val)
                {
                    state.model = Some(updated);
                }
            }
            if let Some(effort) = active_effort.as_ref() {
                let mut params = Map::new();
                params.insert(
                    "level".into(),
                    Value::String(effort_to_pi_level(effort).to_string()),
                );
                let _ = new_transport
                    .request("set_thinking_level", params, Some(RPC_CONTROL_TIMEOUT))
                    .await;
            }

            let commands = match new_transport
                .request("get_commands", Map::new(), Some(RPC_CONTROL_TIMEOUT))
                .await
            {
                Ok(Some(val)) => {
                    let parsed = serde_json::from_value::<PiCommandsData>(val).unwrap_or_default();
                    convert_pi_commands(&parsed.commands)
                }
                Ok(None) => convert_pi_commands(&[]),
                Err(err) => {
                    warn!(error = %err, "get_commands during /reload failed; falling back to built-ins");
                    convert_pi_commands(&[])
                }
            };

            Ok((commands, raw_models, Some(state)))
        }
        .await;

        match reload_result {
            Ok((commands, raw_models, state_opt)) => {
                if let Some(prev) = self
                    .transport_slot
                    .replace(Some((new_transport, new_detached)))
                {
                    prev.shutdown(SESSION_SHUTDOWN_GRACE).await;
                }

                if let Some(st) = state_opt.as_ref() {
                    if let Some(sf) = st
                        .session_file
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        *self.session_file.lock() = Some(sf.to_string());
                    }
                    if let Some(cw) = st.model.as_ref().and_then(|m| m.context_window) {
                        self.shared.lock().mapper.set_context_window(Some(cw));
                    }
                }
                if !raw_models.is_empty() {
                    self.runtime.lock().raw_models = raw_models;
                }

                // Invalidate provider-wide command and model caches so newly installed
                // extensions/skills/models are immediately visible across Braid.
                *self.provider_cached_models.lock() = None;
                self.provider_cached_commands.lock().clear();

                let count = commands.len();
                self.finish_builtin_turn(
                    turn_id,
                    started_at,
                    vec![
                        TaskEvent::CommandsAvailable { commands },
                        TaskEvent::Notice {
                            level: NoticeLevel::Info,
                            message: format!("已重新加载 Pi 扩展、技能与命令（共 {count} 条）"),
                        },
                    ],
                );
            }
            Err(err) => {
                new_detached.store(true, Ordering::Release);
                new_transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
                self.finish_builtin_turn(
                    turn_id,
                    started_at,
                    vec![TaskEvent::Notice {
                        level: NoticeLevel::Error,
                        message: format!("重新加载 Pi 失败：{err}"),
                    }],
                );
            }
        }

        Ok(())
    }
}

#[async_trait]
impl ProviderSession for PiSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        if let Some(builtin) = parse_builtin_slash_command(&content) {
            return match builtin {
                PiBuiltinCommand::Compact {
                    custom_instructions,
                } => {
                    self.run_builtin_compact(turn_id, content, custom_instructions)
                        .await
                }
                PiBuiltinCommand::Reload => self.run_builtin_reload(turn_id, content).await,
            };
        }

        let transport = self.active_transport()?;

        // Capture pre-turn session token totals best-effort so fallback turn deltas stay exact.
        let baseline_tokens = transport
            .request("get_session_stats", Map::new(), Some(SESSION_STATS_TIMEOUT))
            .await
            .ok()
            .flatten()
            .and_then(|val| serde_json::from_value::<PiSessionStatsData>(val).ok())
            .and_then(|stats| stats.tokens);

        let payload = content_blocks_to_pi_prompt(&content);

        {
            let mut state = self.shared.lock();
            if state.active_turn_id.is_some() {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!(
                        "Pi session `{}` already has an active turn",
                        self.session_id
                    ),
                ));
            }
            state.active_turn_id = Some(turn_id.clone());
            state.turn_started_at = Some(Instant::now());
            state.cancel_requested = false;
            state.finalizing_turn = false;
            state.steerable = true;
            state.mapper.begin_turn(baseline_tokens);
            state.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
        }

        let mut fields = Map::new();
        fields.insert("message".into(), Value::String(payload.message));
        if !payload.images.is_empty() {
            fields.insert("images".into(), Value::Array(payload.images));
        }

        let resp_data = match transport
            .request("prompt", fields, Some(RPC_CONTROL_TIMEOUT))
            .await
        {
            Ok(data) => data,
            Err(err) => {
                let mut state = self.shared.lock();
                if state.active_turn_id.as_deref() == Some(turn_id.as_str()) {
                    state.active_turn_id = None;
                    state.turn_started_at = None;
                    state.cancel_requested = false;
                    state.steerable = false;
                    state.finalizing_turn = false;
                }
                return Err(BraidError::from(err));
            }
        };

        let parsed: PiPromptData = resp_data
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();

        // Extension commands or input handlers that immediately consume the prompt return
        // `disposition: "handled"` and do NOT emit `agent_settled`. Complete the Braid turn now.
        if parsed.disposition.as_deref() == Some("handled") {
            let mut state = self.shared.lock();
            if state.active_turn_id.as_deref() == Some(turn_id.as_str()) {
                let duration_ms = state
                    .turn_started_at
                    .take()
                    .map(|started| started.elapsed().as_millis() as u64)
                    .unwrap_or(0);
                state.active_turn_id = None;
                state.cancel_requested = false;
                state.steerable = false;
                state.finalizing_turn = false;
                let events =
                    state
                        .mapper
                        .finalize_turn(turn_id.clone(), false, false, duration_ms, None);
                for ev in events {
                    state.emit(Some(turn_id.clone()), ev);
                }
            }
        }

        Ok(())
    }

    fn has_active_turn(&self) -> bool {
        self.shared.lock().active_turn_id.is_some()
    }

    fn steering_turn(&self) -> Option<TurnId> {
        if self.active_transport().is_err() {
            return None;
        }
        let state = self.shared.lock();
        if !state.steerable
            || state.cancel_requested
            || state.finalizing_turn
            || !state.pending_dialogs.is_empty()
            || !state.pending_questions.is_empty()
        {
            return None;
        }
        state.active_turn_id.clone()
    }

    async fn steer(&self, turn_id: &str, text: &str) -> Result<()> {
        let transport = self.active_transport()?;
        let mut fields = Map::new();
        fields.insert("message".into(), Value::String(text.into()));
        if self.steering_turn().as_deref() != Some(turn_id) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Pi turn is unavailable",
            ));
        }
        let data = transport
            .request("steer", fields, Some(RPC_CONTROL_TIMEOUT))
            .await?;
        if !matches!(
            data.as_ref()
                .and_then(|data| data.get("disposition"))
                .and_then(Value::as_str),
            Some("queued" | "handled")
        ) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Unknown Pi steer acknowledgement",
            ));
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        let transport = self.active_transport()?;
        let active_turn = {
            let mut state = self.shared.lock();
            state.cancel_requested = true;
            state.active_turn_id.clone()
        };
        self.cancel_all_pending_ui(&transport);

        // Prioritize `abort` immediately so stuck extensions/tools terminate promptly;
        // run `clear_queue` best-effort afterward with a tight timeout so it can never delay stopping.
        let abort_res = transport
            .request("abort", Map::new(), Some(ABORT_RPC_TIMEOUT))
            .await;

        if let Err(err) = transport
            .request("clear_queue", Map::new(), Some(CLEAR_QUEUE_TIMEOUT))
            .await
        {
            debug!(error = %err, "Pi `clear_queue` after `abort` failed; ignoring");
        }

        if active_turn.is_none() {
            let mut state = self.shared.lock();
            if state.active_turn_id.is_none() {
                state.cancel_requested = false;
            }
        }

        abort_res.map_err(BraidError::from)?;

        // Safety net: if Pi already settled or an extension swallowed the turn without emitting
        // `agent_settled`, `abort` returns `success: true` on an idle Pi process and no
        // `agent_settled` event will ever arrive. Probe `get_state` after a short grace window
        // and synthesize `TurnCompleted(Cancelled)` only if Pi reports idle while our turn is
        // still open and not already finalizing.
        if let Some(expected_turn_id) = active_turn {
            let shared = Arc::clone(&self.shared);
            let transport_check = transport.clone();
            tokio::spawn(async move {
                tokio::time::sleep(CANCEL_IDLE_VERIFY_DELAY).await;
                let still_waiting = {
                    let state = shared.lock();
                    state.active_turn_id.as_deref() == Some(expected_turn_id.as_str())
                        && !state.finalizing_turn
                };
                if !still_waiting || transport_check.is_closed() {
                    return;
                }
                let is_idle = match transport_check
                    .request("get_state", Map::new(), Some(SESSION_STATS_TIMEOUT))
                    .await
                {
                    Ok(Some(val)) => serde_json::from_value::<PiStateData>(val)
                        .map(|st| !st.is_streaming && !st.is_compacting)
                        .unwrap_or(false),
                    _ => false,
                };
                if !is_idle {
                    return;
                }
                // Brief grace window so any already-piped `agent_settled` frame drains first.
                tokio::time::sleep(Duration::from_millis(100)).await;
                let mut state = shared.lock();
                if state.active_turn_id.as_deref() != Some(expected_turn_id.as_str())
                    || state.finalizing_turn
                {
                    return;
                }
                let duration_ms = state
                    .turn_started_at
                    .take()
                    .map(|started| started.elapsed().as_millis() as u64)
                    .unwrap_or(0);
                state.active_turn_id = None;
                state.cancel_requested = false;
                state.steerable = false;
                state.pending_dialogs.clear();
                state.pending_questions.clear();
                let closing = state.mapper.finish_open_streams();
                for ev in closing {
                    state.emit(Some(expected_turn_id.clone()), ev);
                }
                let events = state.mapper.finalize_turn(
                    expected_turn_id.clone(),
                    true,
                    true,
                    duration_ms,
                    None,
                );
                for ev in events {
                    state.emit(Some(expected_turn_id.clone()), ev);
                }
            });
        }

        Ok(())
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        let trimmed = model.trim();
        if trimmed.is_empty() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "Model ID cannot be empty",
            ));
        }

        let transport = self.active_transport()?;
        let raw_models = self.runtime.lock().raw_models.clone();
        let (provider, model_id) =
            resolve_provider_and_model_id(trimmed, &raw_models).ok_or_else(|| {
                BraidError::new(
                    BraidError::CONFLICT,
                    format!("Invalid Pi model ID `{trimmed}` (expected `provider/modelId`)"),
                )
            })?;

        let mut params = Map::new();
        params.insert("provider".into(), Value::String(provider));
        params.insert("modelId".into(), Value::String(model_id));

        let resp_val = transport
            .request("set_model", params, Some(RPC_CONTROL_TIMEOUT))
            .await
            .map_err(BraidError::from)?;

        let updated_model = resp_val.and_then(|v| serde_json::from_value::<PiModel>(v).ok());
        let effective_encoded = updated_model
            .as_ref()
            .filter(|m| !m.id.trim().is_empty())
            .map(|m| encode_model_id(&m.provider, &m.id))
            .unwrap_or_else(|| trimmed.to_string());

        {
            let mut rt = self.runtime.lock();
            rt.model_id = Some(effective_encoded.clone());
            if let Some(m) = updated_model.as_ref() {
                rt.default_thinking_level = if m.reasoning {
                    "medium".to_string()
                } else {
                    "off".to_string()
                };
            }
        }

        {
            let mut state = self.shared.lock();
            if let Some(m) = updated_model.as_ref() {
                state.mapper.set_context_window(m.context_window);
            }
            let turn_id = state.active_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::ModelChanged {
                    model: effective_encoded,
                },
            );
        }

        Ok(())
    }

    async fn set_mode(&self, mode: &str) -> Result<()> {
        let target_mode = normalize_mode(Some(mode)).to_string();
        let (current_mode, active_model, active_effort, raw_models) = {
            let rt = self.runtime.lock();
            (
                rt.mode.clone(),
                rt.model_id.clone(),
                rt.effort.clone(),
                rt.raw_models.clone(),
            )
        };
        if current_mode == target_mode {
            return Ok(());
        }

        let is_streaming = self.shared.lock().active_turn_id.is_some();
        if !is_streaming {
            // Pi enforces tool allowlists via `--tools` at process launch. Restart cleanly
            // against the persisted `sessionFile` (when materialized on disk) so the new
            // mode takes immediate effect.
            let session_file = self.session_file.lock().clone();
            let resume_file = session_file
                .as_deref()
                .filter(|path| self.config.is_remote() || Path::new(path).is_file());
            let (new_transport, new_detached) = spawn_session_transport(
                &self.executable,
                &self.config,
                &self.spec,
                &target_mode,
                resume_file,
                Arc::clone(&self.shared),
                Arc::clone(&self.transport_slot),
            )?;

            if let Some(model_str) = active_model.as_deref()
                && let Some((provider, model_id)) =
                    resolve_provider_and_model_id(model_str, &raw_models)
            {
                let mut params = Map::new();
                params.insert("provider".into(), Value::String(provider));
                params.insert("modelId".into(), Value::String(model_id));
                let _ = new_transport
                    .request("set_model", params, Some(RPC_CONTROL_TIMEOUT))
                    .await;
            }
            if let Some(effort) = active_effort.as_ref() {
                let mut params = Map::new();
                params.insert(
                    "level".into(),
                    Value::String(effort_to_pi_level(effort).to_string()),
                );
                let _ = new_transport
                    .request("set_thinking_level", params, Some(RPC_CONTROL_TIMEOUT))
                    .await;
            }

            if let Some(old) = self
                .transport_slot
                .replace(Some((new_transport, new_detached)))
            {
                old.shutdown(SESSION_SHUTDOWN_GRACE).await;
            }
        }

        self.runtime.lock().mode = target_mode.clone();
        {
            let mut state = self.shared.lock();
            let turn_id = state.active_turn_id.clone();
            state.emit(
                turn_id.clone(),
                TaskEvent::ModeChanged {
                    mode: target_mode.clone(),
                },
            );
            if is_streaming {
                let label = if target_mode == MODE_DEFAULT {
                    "默认模式"
                } else {
                    "只读模式"
                };
                state.emit(
                    turn_id,
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: format!("已记录 Pi 切换为{label}，将在下次会话启动时生效。"),
                    },
                );
            }
        }
        Ok(())
    }

    async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
        let transport = self.active_transport()?;
        let level = match effort.as_ref() {
            Some(eff) => effort_to_pi_level(eff).to_string(),
            None => self.runtime.lock().default_thinking_level.clone(),
        };

        let mut params = Map::new();
        params.insert("level".into(), Value::String(level));
        transport
            .request("set_thinking_level", params, Some(RPC_CONTROL_TIMEOUT))
            .await
            .map_err(BraidError::from)?;

        self.runtime.lock().effort = effort;
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        let transport = self.active_transport()?;
        let pending = self
            .shared
            .lock()
            .pending_dialogs
            .remove(request_id)
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Pending Pi extension dialog `{request_id}` not found"),
                )
            })?;

        let reply = pending.build_reply(option_id);
        transport.send_raw(reply).map_err(BraidError::from)?;
        Ok(())
    }

    async fn respond_question(
        &self,
        request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        let transport = self.active_transport()?;
        let pending = self
            .shared
            .lock()
            .pending_questions
            .remove(request_id)
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Pending Pi extension question `{request_id}` not found"),
                )
            })?;

        let reply = pending.build_reply(&answers, dismissed);
        transport.send_raw(reply).map_err(BraidError::from)?;
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        if let Some(transport) = self.transport_slot.current() {
            self.cancel_all_pending_ui(&transport);
        }
        if let Some(transport) = self.transport_slot.replace(None) {
            transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_builtin_reload_and_compact_slash_commands_strictly() {
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "  /reload  ".into()
            }]),
            Some(PiBuiltinCommand::Reload)
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "/compact".into()
            }]),
            Some(PiBuiltinCommand::Compact {
                custom_instructions: None
            })
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "/compact  focus on API changes ".into()
            }]),
            Some(PiBuiltinCommand::Compact {
                custom_instructions: Some("focus on API changes".into())
            })
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "/compactor".into()
            }]),
            None
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "/reload extra".into()
            }]),
            None
        );
        assert_eq!(
            parse_builtin_slash_command(&[
                ContentBlock::Text {
                    text: "/compact".into()
                },
                ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: "AQID".into()
                }
            ]),
            None
        );
        // Multi-byte UTF-8 inputs whose byte index 8 (`"/compact".len()`) falls inside a Chinese
        // character must never panic.
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "[会话恢复上下文摘要]\n以下为本任务此前最近 5 条对话摘要".into()
            }]),
            None
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "你为啥是通过前台的界面来录入的，直接写数据库/配置文件不就好了吗？".into()
            }]),
            None
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "先录入这3条测试下".into()
            }]),
            None
        );
        assert_eq!(
            parse_builtin_slash_command(&[ContentBlock::Text {
                text: "/compact 保留中文上下文".into()
            }]),
            Some(PiBuiltinCommand::Compact {
                custom_instructions: Some("保留中文上下文".into())
            })
        );
    }
}
