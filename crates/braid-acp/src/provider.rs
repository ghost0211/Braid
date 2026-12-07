//! Generic [`AcpProvider`] and [`AcpFlavor`] abstraction implementing
//! [`braid_core::provider::Provider`] and [`braid_core::provider::ProviderSession`].

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ContentBlock, Effort, ModelInfo, ProviderId, ProviderInfo, ProviderUsage, SlashCommand,
    StopReason, TaskEvent, TurnId,
};
use serde_json::Value;
use tracing::{debug, warn};

use crate::error::AcpError;
use crate::mapper::{AcpMapper, build_session_started_event, map_prompt_result};
use crate::pool::{
    AcpConnection, AcpLaunch, AcpPoolConfig, AcpProcessPool, CommandsCallbackFn, ConnectionLease,
    ExtraMapperFn, ProcessMode, SessionState,
};
use crate::types::{AcpContentBlock, PromptParams, PromptResult};

/// Provider-specific flavor plugged into [`AcpProvider`].
///
/// Downstream providers (such as `braid-provider-agy` or `braid-provider-claude`)
/// implement this trait to supply launch parameters, probing/model discovery,
/// post-setup session configuration, and optional vendor-specific event mapping.
#[async_trait]
pub trait AcpFlavor: Send + Sync + 'static {
    /// Stable provider identifier (e.g. `"agy"`, `"claude"`, `"acp:<name>"`).
    fn id(&self) -> ProviderId;

    /// Human-readable provider display name.
    fn display_name(&self) -> &str;

    /// Computes process-level launch configuration (`program`, `args`, `env`).
    ///
    /// Must only contain process-level arguments so tasks with matching
    /// signatures share a single pooled ACP process.
    fn launch(&self, spec: &SessionSpec) -> AcpLaunch;

    /// Optional environment variable names to strip from the inherited process
    /// environment (for example, `AGY_*` / `ANTIGRAVITY_*` / `JETSKI_*`).
    fn env_remove(&self, _spec: &SessionSpec) -> Vec<String> {
        Vec::new()
    }

    /// Probes installation, version, authentication status, and capabilities.
    async fn probe(&self) -> ProviderInfo;

    /// Lists models offered by this provider.
    async fn list_models(&self) -> Result<Vec<ModelInfo>>;

    /// Lists slash commands offered by this provider for an optional workspace
    /// working directory.
    async fn list_commands(
        &self,
        _pool: &AcpProcessPool,
        _cwd: Option<&Path>,
    ) -> Result<Vec<SlashCommand>> {
        Ok(Vec::new())
    }

    /// Invoked whenever any live session receives `available_commands_update`,
    /// allowing flavors to hot-update their command cache.
    fn on_commands_available(&self, _cwd: Option<&Path>, _commands: &[SlashCommand]) {}

    /// Optionally reports account/quota usage for this provider.
    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    /// Applies session-level settings (model, effort/thought level, mode) right
    /// after `session/new`, `session/resume`, or `session/load`.
    async fn configure_session(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        spec: &SessionSpec,
    ) -> Result<()>;

    /// Optional runtime model switch hook; defaults to `session/set_config_option`
    /// with fallback to `session/set_model`.
    async fn set_model(&self, conn: &AcpConnection, session_id: &str, model: &str) -> Result<()> {
        conn.set_model_default(session_id, model).await
    }

    /// Optional runtime mode switch hook; defaults to `session/set_mode` with
    /// fallback to `session/set_config_option`.
    async fn set_mode(&self, conn: &AcpConnection, session_id: &str, mode: &str) -> Result<()> {
        conn.set_mode_default(session_id, mode).await
    }

    /// Optional runtime reasoning effort switch hook; defaults to a no-op.
    async fn set_effort(
        &self,
        _conn: &AcpConnection,
        _session_id: &str,
        _effort: Option<Effort>,
    ) -> Result<()> {
        Ok(())
    }

    /// Optional extra mapping hook for flavor-specific `session/update` payloads
    /// (for example, mapping `agy`'s `update_steps` tool call to `TaskEvent::PlanUpdated`).
    fn extra_mapping(&self, _update: &Value) -> Vec<TaskEvent> {
        Vec::new()
    }
}

/// Generic ACP provider backed by an [`AcpFlavor`] and an [`AcpProcessPool`].
pub struct AcpProvider<F: AcpFlavor> {
    flavor: Arc<F>,
    pool: AcpProcessPool,
}

impl<F: AcpFlavor> AcpProvider<F> {
    /// Creates an [`AcpProvider`] using default pool settings (`ProcessMode::Shared`, 60s idle timeout).
    pub fn new(flavor: F) -> Self {
        Self::with_pool(flavor, AcpProcessPool::default())
    }

    /// Creates an [`AcpProvider`] with custom [`AcpPoolConfig`].
    pub fn with_pool_config(flavor: F, config: AcpPoolConfig) -> Self {
        Self::with_pool(flavor, AcpProcessPool::new(config))
    }

    /// Creates an [`AcpProvider`] sharing an externally managed [`AcpProcessPool`].
    pub fn with_pool(flavor: F, pool: AcpProcessPool) -> Self {
        Self {
            flavor: Arc::new(flavor),
            pool,
        }
    }

    /// Returns a reference to the underlying flavor.
    pub fn flavor(&self) -> &F {
        &self.flavor
    }

    /// Returns a reference to the underlying process pool.
    pub fn pool(&self) -> &AcpProcessPool {
        &self.pool
    }

    /// Updates the pooling mode (`Shared` vs `PerTask`) for future sessions.
    pub fn set_process_mode(&self, mode: ProcessMode) {
        self.pool.set_process_mode(mode);
    }

    /// Gracefully shuts down all live processes managed by this provider's pool.
    pub async fn shutdown_pool(&self) {
        self.pool.shutdown_all().await;
    }

    fn extra_mapper_fn(&self) -> ExtraMapperFn {
        let flavor = Arc::clone(&self.flavor);
        Arc::new(move |update: &Value| flavor.extra_mapping(update))
    }

    fn commands_callback_fn(&self, cwd: PathBuf) -> CommandsCallbackFn {
        let flavor = Arc::clone(&self.flavor);
        Arc::new(move |commands: &[SlashCommand]| {
            flavor.on_commands_available(Some(cwd.as_path()), commands);
        })
    }
}

#[async_trait]
impl<F: AcpFlavor> Provider for AcpProvider<F> {
    fn id(&self) -> ProviderId {
        self.flavor.id()
    }

    fn display_name(&self) -> &str {
        self.flavor.display_name()
    }

    async fn probe(&self) -> ProviderInfo {
        self.flavor.probe().await
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        self.flavor.list_models().await
    }

    async fn list_commands(&self, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        self.flavor.list_commands(&self.pool, cwd).await
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        self.flavor.usage().await
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let launch = self.flavor.launch(&spec);
        let env_remove = self.flavor.env_remove(&spec);
        let lease = self
            .pool
            .acquire(
                &self.flavor.id(),
                &launch,
                &env_remove,
                &spec.task_id,
                &spec.cwd,
                &spec.raw_log_path,
            )
            .await?;
        let conn = Arc::clone(lease.connection());

        let (session_id, setup) = match conn.session_new(&spec.cwd, &spec.raw_log_path).await {
            Ok(pair) => pair,
            Err(err) => {
                lease.release();
                return Err(BraidError::from(err));
            }
        };

        let mut mapper = AcpMapper::with_path_kind(
            &spec.cwd,
            braid_core::ssh::provider_host(&self.flavor.id()).is_some(),
        );
        mapper.seed_from_session_setup(&setup);

        let initial_state = SessionState {
            sink,
            mapper,
            current_turn_id: None,
            extra_mapper: self.extra_mapper_fn(),
            on_commands_available: Some(self.commands_callback_fn(spec.cwd.clone())),
            buffering_startup: true,
            startup_buffer: Vec::new(),
            suppressing_load_replay: false,
            pending_permissions: Default::default(),
            config_options: setup.config_options.clone(),
            current_model: None,
            current_mode: None,
        };
        let session_arc =
            conn.register_session(&session_id, spec.raw_log_path.clone(), initial_state);

        if let Err(err) = self
            .flavor
            .configure_session(&conn, &session_id, &spec)
            .await
        {
            conn.unregister_session(&session_id);
            let _ = conn.session_close(&session_id).await;
            lease.release();
            return Err(err);
        }

        {
            let mut state = session_arc.lock();
            let started = build_session_started_event(
                session_id.clone(),
                &setup,
                None,
                state.current_model.clone().or_else(|| spec.model.clone()),
                state.current_mode.clone().or_else(|| spec.mode.clone()),
            );
            state.flush_startup_with_session_started(started);
        }

        Ok(Box::new(AcpSession {
            session_id,
            flavor: Arc::clone(&self.flavor),
            lease: parking_lot::Mutex::new(Some(lease)),
            conn,
            closed: AtomicBool::new(false),
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let launch = self.flavor.launch(&spec);
        let env_remove = self.flavor.env_remove(&spec);
        let lease = self
            .pool
            .acquire(
                &self.flavor.id(),
                &launch,
                &env_remove,
                &spec.task_id,
                &spec.cwd,
                &spec.raw_log_path,
            )
            .await?;
        let conn = Arc::clone(lease.connection());

        let caps = conn.capabilities().clone();
        let can_resume = caps.supports_resume_session();
        let can_load = caps.supports_load_session();
        if !can_resume && !can_load {
            lease.release();
            return Err(BraidError::new(
                BraidError::NOT_IMPLEMENTED,
                format!(
                    "Provider `{}` does not advertise session/resume or session/load",
                    self.flavor.id()
                ),
            ));
        }

        let initial_state = SessionState {
            sink,
            mapper: AcpMapper::with_path_kind(
                &spec.cwd,
                braid_core::ssh::provider_host(&self.flavor.id()).is_some(),
            ),
            current_turn_id: None,
            extra_mapper: self.extra_mapper_fn(),
            on_commands_available: Some(self.commands_callback_fn(spec.cwd.clone())),
            buffering_startup: true,
            startup_buffer: Vec::new(),
            suppressing_load_replay: !can_resume && can_load,
            pending_permissions: Default::default(),
            config_options: Vec::new(),
            current_model: None,
            current_mode: None,
        };
        let session_arc = conn.register_session(
            provider_session_id,
            spec.raw_log_path.clone(),
            initial_state,
        );

        // Prefer `session/resume` (does not replay history chunks); fall back to `session/load`.
        let setup_res = if can_resume {
            match conn.session_resume(provider_session_id, &spec.cwd).await {
                Ok(setup) => Ok(setup),
                Err(err) if err.is_method_not_found() && can_load => {
                    debug!(
                        session_id = %provider_session_id,
                        "session/resume returned -32601; falling back to session/load"
                    );
                    session_arc.lock().suppressing_load_replay = true;
                    conn.session_load(provider_session_id, &spec.cwd).await
                }
                Err(err) => Err(err),
            }
        } else {
            conn.session_load(provider_session_id, &spec.cwd).await
        };

        let setup = match setup_res {
            Ok(setup) => setup,
            Err(err) => {
                conn.unregister_session(provider_session_id);
                lease.release();
                return Err(BraidError::from(err));
            }
        };

        {
            let mut state = session_arc.lock();
            state.suppressing_load_replay = false;
            state.config_options = setup.config_options.clone();
            state.mapper.seed_from_session_setup(&setup);
        }

        // Cross-process restore resets model/mode to defaults on ACP servers (SP-01 Q3),
        // so always re-apply persisted task settings via `configure_session`.
        if let Err(err) = self
            .flavor
            .configure_session(&conn, provider_session_id, &spec)
            .await
        {
            conn.unregister_session(provider_session_id);
            let _ = conn.session_close(provider_session_id).await;
            lease.release();
            return Err(err);
        }

        let resolved_id = setup
            .session_id
            .clone()
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| provider_session_id.to_string());

        {
            let mut state = session_arc.lock();
            let started = build_session_started_event(
                resolved_id.clone(),
                &setup,
                None,
                state.current_model.clone().or_else(|| spec.model.clone()),
                state.current_mode.clone().or_else(|| spec.mode.clone()),
            );
            state.flush_startup_with_session_started(started);
        }

        Ok(Box::new(AcpSession {
            session_id: resolved_id,
            flavor: Arc::clone(&self.flavor),
            lease: parking_lot::Mutex::new(Some(lease)),
            conn,
            closed: AtomicBool::new(false),
        }))
    }
}

/// Active session inside a pooled [`AcpConnection`].
pub struct AcpSession<F: AcpFlavor> {
    session_id: String,
    flavor: Arc<F>,
    conn: Arc<AcpConnection>,
    lease: parking_lot::Mutex<Option<ConnectionLease>>,
    closed: AtomicBool,
}

impl<F: AcpFlavor> AcpSession<F> {
    /// Returns the OS PID of the underlying ACP child process (useful for diagnostics and tests).
    pub fn process_pid(&self) -> Option<u32> {
        self.conn.pid()
    }

    fn cancel_pending_permissions(&self) {
        let pending: Vec<_> = if let Some(session_arc) = self.conn.get_session(&self.session_id) {
            session_arc
                .lock()
                .pending_permissions
                .drain()
                .map(|(_, wire_id)| wire_id)
                .collect()
        } else {
            Vec::new()
        };

        for wire_id in pending {
            if let Err(err) = self.conn.reply_permission_cancelled(wire_id) {
                debug!(
                    session_id = %self.session_id,
                    error = %err,
                    "Failed to reply cancelled for pending permission"
                );
            }
        }
    }
}

#[async_trait]
impl<F: AcpFlavor> ProviderSession for AcpSession<F> {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        if self.closed.load(Ordering::Acquire) || self.conn.is_closed() {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "ACP session is disconnected",
            ));
        }

        let Some(session_arc) = self.conn.get_session(&self.session_id) else {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "ACP session is no longer registered",
            ));
        };

        {
            let mut state = session_arc.lock();
            if state.current_turn_id.is_some() {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("Session `{}` already has an active turn", self.session_id),
                ));
            }
            state.current_turn_id = Some(turn_id.clone());
            state.sink.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content: content.clone(),
                },
            );
        }

        let acp_blocks: Vec<AcpContentBlock> =
            content.iter().map(AcpContentBlock::from_braid).collect();
        let params = serde_json::to_value(PromptParams {
            session_id: self.session_id.clone(),
            prompt: acp_blocks,
        })
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;

        // Queue `session/prompt` onto stdin synchronously so an immediate `cancel()`
        // always arrives strictly after `session/prompt`.
        let pending = match self.conn.start_prompt_request(&self.session_id, params) {
            Ok(p) => p,
            Err(err) => {
                session_arc.lock().current_turn_id = None;
                return Err(BraidError::from(err));
            }
        };

        let started_at = Instant::now();
        let session_id = self.session_id.clone();
        let conn = Arc::clone(&self.conn);
        tokio::spawn(async move {
            let result = pending.wait(None).await;
            let duration_ms = started_at.elapsed().as_millis() as u64;

            let Some(session_arc) = conn.get_session(&session_id) else {
                // Connection already crashed/unregistered and emitted Error via on_closed.
                return;
            };

            match result {
                Ok(raw_val) => {
                    let parsed: PromptResult = match serde_json::from_value(raw_val.clone()) {
                        Ok(p) => p,
                        Err(err) => {
                            warn!(
                                session_id = %session_id,
                                error = %err,
                                "Failed to parse session/prompt response; defaulting to end_turn"
                            );
                            PromptResult {
                                stop_reason: Some("end_turn".into()),
                                usage: None,
                                meta: None,
                            }
                        }
                    };
                    let mut state = session_arc.lock();
                    let finish_events = state.mapper.finish_turn();
                    state.current_turn_id = None;
                    for ev in finish_events {
                        state.sink.emit(Some(turn_id.clone()), ev);
                    }
                    state.sink.emit(
                        Some(turn_id.clone()),
                        map_prompt_result(turn_id, &parsed, duration_ms),
                    );
                }
                Err(AcpError::TransportClosed { .. }) => {
                    // `on_closed` already emitted `Error { recoverable: true }` for all sessions.
                    let mut state = session_arc.lock();
                    let finish_events = state.mapper.finish_turn();
                    state.current_turn_id = None;
                    for ev in finish_events {
                        state.sink.emit(Some(turn_id.clone()), ev);
                    }
                }
                Err(err) => {
                    let mut state = session_arc.lock();
                    let finish_events = state.mapper.finish_turn();
                    state.current_turn_id = None;
                    for ev in finish_events {
                        state.sink.emit(Some(turn_id.clone()), ev);
                    }
                    state.sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::Error {
                            message: err.to_string(),
                            recoverable: true,
                            raw: None,
                        },
                    );
                    state.sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::Error,
                            usage: None,
                            duration_ms,
                        },
                    );
                }
            }
        });

        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if self.closed.load(Ordering::Acquire) || self.conn.is_closed() {
            return Ok(());
        }
        // Per ACP v1 spec, reply `cancelled` to any pending permission requests before/with cancel.
        self.cancel_pending_permissions();
        self.conn
            .notify_cancel(&self.session_id)
            .map_err(BraidError::from)
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        self.flavor
            .set_model(&self.conn, &self.session_id, model)
            .await
    }

    async fn set_mode(&self, mode: &str) -> Result<()> {
        self.flavor
            .set_mode(&self.conn, &self.session_id, mode)
            .await
    }

    async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
        self.flavor
            .set_effort(&self.conn, &self.session_id, effort)
            .await
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        let wire_id = self
            .conn
            .get_session(&self.session_id)
            .and_then(|s| s.lock().pending_permissions.remove(request_id))
            .ok_or_else(|| {
                BraidError::from(AcpError::PermissionNotFound(request_id.to_string()))
            })?;

        self.conn
            .reply_permission_selected(wire_id, option_id)
            .map_err(BraidError::from)
    }

    async fn shutdown(&self) -> Result<()> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        self.cancel_pending_permissions();
        let close_res = self.conn.session_close(&self.session_id).await;
        self.conn.unregister_session(&self.session_id);
        self.conn.flush_raw_logs().await;
        if let Some(lease) = self.lease.lock().take() {
            lease.release();
        }
        close_res.map_err(BraidError::from)
    }
}

impl<F: AcpFlavor> Drop for AcpSession<F> {
    fn drop(&mut self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.cancel_pending_permissions();
            self.conn.unregister_session(&self.session_id);
            if let Some(lease) = self.lease.lock().take() {
                lease.release();
            }
        }
    }
}
