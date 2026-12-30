//! Generic [`AcpProvider`] and [`AcpFlavor`] abstraction implementing
//! [`braid_core::provider::Provider`] and [`braid_core::provider::ProviderSession`].

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{
    EventSink, ExternalHistory, Provider, ProviderSession, SessionSpec, external_cwd_matches,
};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ExternalSessionInfo, ModelInfo, NoticeLevel, ProviderId,
    ProviderInfo, ProviderUsage, QuestionAnswer, SlashCommand, StopReason, TaskEvent, TokenUsage,
    TurnId,
};
use serde_json::{Value, json};
use tracing::{debug, warn};

use crate::error::AcpError;
use crate::mapper::{
    AcpMapper, build_elicitation_response, build_session_started_event, map_prompt_result,
};
use crate::pool::{
    AcpConnection, AcpLaunch, AcpPoolConfig, AcpProcessPool, CommandsCallbackFn, ConnectionLease,
    ExtraMapperFn, ProcessMode, SessionState,
};
use crate::types::{
    AcpContentBlock, PromptParams, PromptResult, SessionForkParams, SessionListResult,
    SessionSetupResult, SessionUpdate,
};
use ulid::Ulid;

/// One external history source scanned by [`AcpProvider::list_external_sessions`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalSessionSource {
    /// Optional logical source tag stored in [`ExternalSessionInfo::source`]
    /// (for example `"antigravity-cli"` or `"antigravity-desktop"`).
    pub source_id: Option<String>,
    /// Stable suffix appended to the flavor ID when isolating history pool keys
    /// (for example `"history"` or `"history:desktop"`).
    pub pool_key_suffix: String,
    /// Optional namespace prefix prepended to raw ACP session IDs from this source
    /// (for example `Some("desktop:".into())`).
    pub session_id_prefix: Option<String>,
    /// Process-level launch profile used to query this source.
    pub launch: AcpLaunch,
    /// Host environment variables stripped before spawning this source.
    pub env_remove: Vec<String>,
}

/// Resolved wire routing target for a persisted ACP session ID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAcpSession {
    /// Raw ACP session ID transmitted over JSON-RPC (`session/load`, `session/resume`,
    /// `session/prompt`, `session/cancel`, `session/close`, config updates, etc.).
    pub wire_session_id: String,
    /// Optional namespace prefix preserved on `TaskEvent::SessionStarted` and
    /// [`AcpSession::provider_session_id`].
    pub id_prefix: Option<String>,
    /// Optional suffix appended to the flavor ID when acquiring a live pooled process so
    /// non-default sources stay isolated from default CLI pools and command probes.
    pub live_pool_suffix: Option<String>,
    /// Suffix appended to the flavor ID when acquiring a history replay connection.
    pub history_pool_suffix: String,
    /// Process-level launch profile for this session.
    pub launch: AcpLaunch,
    /// Host environment variables stripped before spawning this session.
    pub env_remove: Vec<String>,
}

impl ResolvedAcpSession {
    /// Re-attaches [`Self::id_prefix`] (if any) to a wire-level ACP session ID.
    pub fn encode_provider_session_id(&self, wire_id: &str) -> String {
        match &self.id_prefix {
            Some(prefix) => format!("{prefix}{wire_id}"),
            None => wire_id.to_string(),
        }
    }
}

/// Provider-specific flavor plugged into [`AcpProvider`].
///
/// Downstream providers (such as `braid-provider-agy` or `braid-provider-claude`)
/// implement this trait to supply launch parameters, probing/model discovery,
/// post-setup session configuration, and optional vendor-specific event mapping.
#[async_trait]
pub trait AcpFlavor: Send + Sync + 'static {
    /// Stable provider identifier (e.g. `"agy"`, `"claude"`, `"acp:<name>"`).
    fn id(&self) -> ProviderId;

    /// Enables native history import for flavors whose replay behavior is supported.
    fn supports_external_sessions(&self) -> bool {
        false
    }

    /// Asks an optional provider-specific side question outside the main turn.
    async fn side_question(
        &self,
        _conn: &AcpConnection,
        _id: &str,
        _question: &str,
    ) -> Result<String> {
        Err(BraidError::not_implemented("ACP side question"))
    }

    /// Parses the vendor's session-list timestamp, in Unix milliseconds.
    fn external_session_timestamp(&self, _timestamp: &str) -> Option<i64> {
        None
    }

    /// Declares external history sources to scan when [`Self::supports_external_sessions`]
    /// returns `true`. Defaults to a single source matching [`Self::launch`].
    fn external_session_sources(&self, spec: &SessionSpec) -> Vec<ExternalSessionSource> {
        vec![ExternalSessionSource {
            source_id: None,
            pool_key_suffix: "history".to_string(),
            session_id_prefix: None,
            launch: self.launch(spec),
            env_remove: self.env_remove(spec),
        }]
    }

    /// Resolves a persisted `provider_session_id` (which may carry a source namespace prefix
    /// such as `desktop:<raw_id>`) into the wire session ID and process launch profile used by
    /// `load_external_history` and `resume`.
    fn resolve_session(
        &self,
        spec: &SessionSpec,
        provider_session_id: &str,
    ) -> Result<ResolvedAcpSession> {
        Ok(ResolvedAcpSession {
            wire_session_id: provider_session_id.to_string(),
            id_prefix: None,
            live_pool_suffix: None,
            history_pool_suffix: "history".to_string(),
            launch: self.launch(spec),
            env_remove: self.env_remove(spec),
        })
    }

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

    /// Lists models offered by this provider, bypassing any internal model cache.
    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.list_models().await
    }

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

    /// Executes this flavor's CLI self-update where supported.
    async fn update_cli(&self) -> Result<Option<String>> {
        Err(BraidError::not_implemented("provider update"))
    }

    /// Returns a non-secret label describing the active authentication source, if known.
    fn auth_source(&self) -> Option<String> {
        None
    }

    /// Executes this flavor's official CLI logout flow where supported.
    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        Err(BraidError::not_implemented("provider logout"))
    }

    /// Whether this flavor can supplement a pending prompt's native usage reports.
    fn polls_prompt_context(&self) -> bool {
        false
    }

    /// Reports provisional context occupancy and tokens observed since this prompt started.
    async fn read_prompt_context(
        &self,
        _session_id: &str,
        _since_ms: i64,
    ) -> Option<(u64, TokenUsage)> {
        None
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

    /// Maps flavor-specific ACP RPC errors into user-friendly [`BraidError`]s.
    fn map_acp_error(&self, _operation: &str, err: AcpError) -> BraidError {
        BraidError::from(err)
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

    fn history_spec() -> SessionSpec {
        let temp = std::env::temp_dir();
        SessionSpec {
            task_id: "__acp_history__".into(),
            cwd: temp,
            additional_dirs: Vec::new(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: Vec::new(),
            env: Vec::new(),
            // Replaying an 85-turn session used to write ~16 MB of raw JSONL into the
            // temporary directory. Keep history logging opt-in for troubleshooting.
            raw_log_path: history_raw_log_path(
                std::env::var("BRAID_ACP_HISTORY_LOG").ok().as_deref(),
            ),
        }
    }

    async fn history_connection_for(
        pool: &AcpProcessPool,
        flavor_id: &str,
        pool_key_suffix: &str,
        launch: &AcpLaunch,
        env_remove: &[String],
        spec: &SessionSpec,
    ) -> Result<ConnectionLease> {
        // Separate pool key so closing a replay cannot close a user's live session with the same ID,
        // and each external source stays isolated in its own pooled process.
        pool.acquire(
            &format!("{flavor_id}:{pool_key_suffix}"),
            launch,
            env_remove,
            &spec.task_id,
            &spec.cwd,
            &spec.raw_log_path,
        )
        .await
    }

    async fn list_source_sessions(
        flavor: Arc<F>,
        pool: AcpProcessPool,
        source: ExternalSessionSource,
        spec: Arc<SessionSpec>,
        cwd: Option<PathBuf>,
    ) -> Result<Vec<ExternalSessionInfo>> {
        let lease = Self::history_connection_for(
            &pool,
            &flavor.id(),
            &source.pool_key_suffix,
            &source.launch,
            &source.env_remove,
            &spec,
        )
        .await?;
        let conn = lease.connection();
        if flavor.id() == crate::kimi::PROVIDER_ID
            && !(conn.capabilities().supports_list_session()
                && conn.capabilities().supports_load_session())
        {
            return Ok(Vec::new());
        }
        let mut entries = Vec::new();
        let mut cursor = None;
        let mut seen = std::collections::HashSet::new();
        loop {
            let params = cursor.as_ref().map_or_else(
                || serde_json::json!({}),
                |cursor| serde_json::json!({ "cursor": cursor }),
            );
            let response = match conn.request("session/list", params).await {
                Ok(response) => response,
                Err(err)
                    if flavor.id() == crate::kimi::PROVIDER_ID
                        && entries.is_empty()
                        && crate::presets::is_optional_method_missing(&err) =>
                {
                    return Ok(Vec::new());
                }
                Err(err) => return Err(err),
            };
            cursor = response
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let page: SessionListResult = serde_json::from_value(response).map_err(|err| {
                AcpError::Protocol(format!("Invalid session/list response: {err}"))
            })?;
            entries.extend(page.sessions.into_iter().filter_map(|entry| {
                let path = entry.normalized_cwd();
                if entry.session_id.is_empty()
                    || cwd.as_deref().is_some_and(|filter| {
                        !external_cwd_matches(&path, &filter.to_string_lossy())
                    })
                {
                    return None;
                }
                let provider_session_id = match &source.session_id_prefix {
                    Some(prefix) => format!("{prefix}{}", entry.session_id),
                    None => entry.session_id,
                };
                Some(ExternalSessionInfo {
                    provider: flavor.id(),
                    provider_session_id,
                    title: entry
                        .title
                        .filter(|title| !title.trim().is_empty())
                        .unwrap_or_else(|| format!("{} 历史会话", flavor.display_name())),
                    cwd: (!path.is_empty()).then_some(path),
                    updated_at: entry
                        .updated_at
                        .as_deref()
                        .and_then(|ts| flavor.external_session_timestamp(ts)),
                    model: None,
                    already_imported_task_id: None,
                    matched_workspace_id: None,
                    source: source.source_id.clone(),
                })
            }));
            if !cursor
                .as_ref()
                .is_some_and(|cursor| seen.insert(cursor.clone()))
            {
                break;
            }
        }
        Ok(entries)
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

    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.flavor.list_models_fresh().await
    }

    async fn list_commands(&self, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        self.flavor.list_commands(&self.pool, cwd).await
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        self.flavor.usage().await
    }

    async fn drain_for_update(&self) {
        self.shutdown_pool().await;
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        self.flavor.update_cli().await
    }

    fn auth_source(&self) -> Option<String> {
        self.flavor.auth_source()
    }

    async fn logout_cli(&self, target: Option<&str>) -> Result<Option<String>> {
        self.flavor.logout_cli(target).await
    }

    fn supports_external_sessions(&self) -> bool {
        self.flavor.supports_external_sessions()
    }

    async fn list_external_sessions(&self, cwd: Option<&Path>) -> Result<Vec<ExternalSessionInfo>> {
        if !self.supports_external_sessions() {
            return Ok(Vec::new());
        }
        let spec = Arc::new(Self::history_spec());
        let sources = self.flavor.external_session_sources(&spec);
        if sources.is_empty() {
            return Ok(Vec::new());
        }

        let cwd_buf = cwd.map(Path::to_path_buf);
        let mut entries = Vec::new();
        let mut first_error = None;
        let mut any_success = false;

        if sources.len() == 1 {
            let source = sources.into_iter().next().unwrap();
            entries = Self::list_source_sessions(
                Arc::clone(&self.flavor),
                self.pool.clone(),
                source,
                Arc::clone(&spec),
                cwd_buf,
            )
            .await?;
        } else {
            let mut set = tokio::task::JoinSet::new();
            for source in sources {
                let source_id = source.source_id.clone();
                let flavor = Arc::clone(&self.flavor);
                let pool = self.pool.clone();
                let spec_clone = Arc::clone(&spec);
                let cwd_clone = cwd_buf.clone();
                set.spawn(async move {
                    let res =
                        Self::list_source_sessions(flavor, pool, source, spec_clone, cwd_clone)
                            .await;
                    (source_id, res)
                });
            }
            while let Some(joined) = set.join_next().await {
                match joined {
                    Ok((_, Ok(mut list))) => {
                        any_success = true;
                        entries.append(&mut list);
                    }
                    Ok((source_id, Err(err))) => {
                        warn!(
                            provider = %self.flavor.id(),
                            source = ?source_id,
                            error = %err,
                            "Failed to list external sessions for ACP source"
                        );
                        first_error.get_or_insert(err);
                    }
                    Err(err) => {
                        warn!(
                            provider = %self.flavor.id(),
                            error = %err,
                            "External session scan task failed"
                        );
                        first_error.get_or_insert_with(|| {
                            BraidError::new(BraidError::INTERNAL, err.to_string())
                        });
                    }
                }
            }
            if !any_success && let Some(err) = first_error {
                return Err(err);
            }
        }

        entries.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.provider_session_id.cmp(&right.provider_session_id))
        });
        Ok(entries)
    }

    async fn load_external_history(&self, id: &str, cwd: &Path) -> Result<ExternalHistory> {
        if !self.supports_external_sessions() {
            return Err(BraidError::not_implemented("ACP external history"));
        }
        let spec = Self::history_spec();
        let resolved = self.flavor.resolve_session(&spec, id)?;
        let lease = Self::history_connection_for(
            &self.pool,
            &self.flavor.id(),
            &resolved.history_pool_suffix,
            &resolved.launch,
            &resolved.env_remove,
            &spec,
        )
        .await?;
        if self.flavor.id() == crate::kimi::PROVIDER_ID
            && !lease.connection().capabilities().supports_load_session()
        {
            return Err(BraidError::not_implemented("Kimi session/load"));
        }
        let fallback = std::env::temp_dir();
        let load_cwd = if cwd.is_absolute() && cwd.is_dir() {
            cwd
        } else {
            &fallback
        };
        let (setup, updates) = lease
            .connection()
            .replay_history(&resolved.wire_session_id, load_cwd)
            .await
            .map_err(|err| {
                if self.flavor.id() == crate::kimi::PROVIDER_ID && err.is_method_not_found() {
                    BraidError::not_implemented("Kimi session/load")
                } else {
                    self.flavor.map_acp_error("session/load", err)
                }
            })?;
        let mut mapper = AcpMapper::new(cwd);
        let mut events = Vec::new();
        let mut turn = None;
        let mut user_blocks = Vec::new();
        let mut title = None;
        let mut model = setup
            .config_options
            .iter()
            .find(|opt| opt.effective_category() == "model")
            .and_then(|opt| opt.current_value_str().map(str::to_owned))
            .or_else(|| setup.models.and_then(|models| models.current_model_id));
        let mut last_was_user = false;
        for raw in updates {
            let Ok(update) = SessionUpdate::from_value(&raw) else {
                continue;
            };
            if let SessionUpdate::UserMessageChunk(chunk) = update {
                if !last_was_user {
                    finish_replay_turn(&mut mapper, &mut events, turn.take());
                }
                last_was_user = true;
                match chunk.content {
                    AcpContentBlock::Text { text } => {
                        if let Some(ContentBlock::Text { text: previous }) = user_blocks.last_mut()
                        {
                            previous.push_str(&text);
                        } else {
                            user_blocks.push(ContentBlock::Text { text });
                        }
                    }
                    AcpContentBlock::Image { mime_type, data } => {
                        user_blocks.push(ContentBlock::Image {
                            mime_type,
                            data_base64: data,
                        })
                    }
                    AcpContentBlock::Other => {}
                }
                continue;
            }
            // Metadata between user chunks must not split a single message.
            if matches!(
                &update,
                SessionUpdate::AgentMessageChunk(_)
                    | SessionUpdate::AgentThoughtChunk(_)
                    | SessionUpdate::ToolCall(_)
                    | SessionUpdate::ToolCallUpdate(_)
                    | SessionUpdate::Plan(_)
                    | SessionUpdate::PlanUpdate(_)
            ) {
                start_replay_turn(&mut events, &mut turn, &mut user_blocks);
                last_was_user = false;
            }
            let mut mapped = mapper.map_update(update);
            mapped.extend(self.flavor.extra_mapping(&raw));
            for event in mapped {
                match event {
                    TaskEvent::TitleSuggested { title: suggested } => title = Some(suggested),
                    TaskEvent::ModelChanged { model: selected } => model = Some(selected),
                    TaskEvent::CommandsAvailable { .. } | TaskEvent::ModeChanged { .. } => {}
                    others => events.push((turn.clone(), others)),
                }
            }
        }
        if !user_blocks.is_empty() {
            start_replay_turn(&mut events, &mut turn, &mut user_blocks);
        }
        finish_replay_turn(&mut mapper, &mut events, turn);
        Ok(ExternalHistory {
            model,
            title,
            events,
            ..Default::default()
        })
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
            pending_elicitations: Default::default(),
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
            wire_session_id: session_id.clone(),
            provider_session_id: session_id,
            flavor: Arc::clone(&self.flavor),
            lease: parking_lot::Mutex::new(Some(lease)),
            conn,
            closed: AtomicBool::new(false),
            cancelling: AtomicBool::new(false),
        }))
    }

    async fn fork_session(&self, spec: &SessionSpec, id: &str) -> Result<Option<String>> {
        let resolved = self.flavor.resolve_session(spec, id)?;
        let provider_id = match &resolved.live_pool_suffix {
            Some(suffix) => format!("{}:{suffix}", self.flavor.id()),
            None => self.flavor.id(),
        };
        let lease = self
            .pool
            .acquire(
                &provider_id,
                &resolved.launch,
                &resolved.env_remove,
                &spec.task_id,
                &spec.cwd,
                &spec.raw_log_path,
            )
            .await?;
        let params = serde_json::to_value(SessionForkParams {
            session_id: resolved.wire_session_id.clone(),
            cwd: spec.cwd.to_string_lossy().into_owned(),
            mcp_servers: Vec::new(),
        })
        .map_err(|err| AcpError::Protocol(err.to_string()))?;
        let response = lease
            .connection()
            .request_acp("session/fork", params)
            .await
            .map_err(|err| self.flavor.map_acp_error("session/fork", err))?;
        let setup: SessionSetupResult = serde_json::from_value(response)
            .map_err(|err| AcpError::Protocol(format!("Invalid session/fork response: {err}")))?;
        Ok(setup
            .session_id
            .filter(|id| !id.trim().is_empty() && id != &resolved.wire_session_id)
            .map(|id| resolved.encode_provider_session_id(&id)))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let resolved = self.flavor.resolve_session(&spec, provider_session_id)?;
        let pool_provider_id = match &resolved.live_pool_suffix {
            Some(suffix) => format!("{}:{suffix}", self.flavor.id()),
            None => self.flavor.id(),
        };
        let lease = self
            .pool
            .acquire(
                &pool_provider_id,
                &resolved.launch,
                &resolved.env_remove,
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

        let wire_session_id = resolved.wire_session_id.as_str();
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
            pending_elicitations: Default::default(),
            config_options: Vec::new(),
            current_model: None,
            current_mode: None,
        };
        let session_arc =
            conn.register_session(wire_session_id, spec.raw_log_path.clone(), initial_state);

        // Prefer `session/resume` (does not replay history chunks); fall back to `session/load`.
        let mut attempted_op = "session/load";
        let setup_res = if can_resume {
            attempted_op = "session/resume";
            match conn.session_resume(wire_session_id, &spec.cwd).await {
                Ok(setup) => Ok(setup),
                Err(err) if err.is_method_not_found() && can_load => {
                    debug!(
                        session_id = %wire_session_id,
                        "session/resume returned -32601; falling back to session/load"
                    );
                    attempted_op = "session/load";
                    session_arc.lock().suppressing_load_replay = true;
                    conn.session_load(wire_session_id, &spec.cwd).await
                }
                Err(err) => Err(err),
            }
        } else {
            conn.session_load(wire_session_id, &spec.cwd).await
        };

        let setup = match setup_res {
            Ok(setup) => setup,
            Err(err) => {
                conn.unregister_session(wire_session_id);
                lease.release();
                return Err(self.flavor.map_acp_error(attempted_op, err));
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
            .configure_session(&conn, wire_session_id, &spec)
            .await
        {
            conn.unregister_session(wire_session_id);
            let _ = conn.session_close(wire_session_id).await;
            lease.release();
            return Err(err);
        }

        let resolved_wire_id = setup
            .session_id
            .clone()
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| resolved.wire_session_id.clone());
        let external_session_id = resolved.encode_provider_session_id(&resolved_wire_id);

        {
            let mut state = session_arc.lock();
            let started = build_session_started_event(
                external_session_id.clone(),
                &setup,
                None,
                state.current_model.clone().or_else(|| spec.model.clone()),
                state.current_mode.clone().or_else(|| spec.mode.clone()),
            );
            state.flush_startup_with_session_started(started);
        }

        Ok(Box::new(AcpSession {
            wire_session_id: resolved_wire_id,
            provider_session_id: external_session_id,
            flavor: Arc::clone(&self.flavor),
            lease: parking_lot::Mutex::new(Some(lease)),
            conn,
            closed: AtomicBool::new(false),
            cancelling: AtomicBool::new(false),
        }))
    }
}

fn start_replay_turn(
    events: &mut Vec<(Option<TurnId>, TaskEvent)>,
    turn: &mut Option<TurnId>,
    content: &mut Vec<ContentBlock>,
) {
    if turn.is_some() {
        return;
    }
    let turn_id = Ulid::generate().to_string();
    events.push((
        Some(turn_id.clone()),
        TaskEvent::TurnStarted {
            turn_id: turn_id.clone(),
            content: std::mem::take(content),
        },
    ));
    *turn = Some(turn_id);
}

fn finish_replay_turn(
    mapper: &mut AcpMapper,
    events: &mut Vec<(Option<TurnId>, TaskEvent)>,
    turn: Option<TurnId>,
) {
    if let Some(turn_id) = turn {
        events.extend(
            mapper
                .finish_turn()
                .into_iter()
                .map(|event| (Some(turn_id.clone()), event)),
        );
        events.push((
            Some(turn_id.clone()),
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 0,
            },
        ));
    }
}

fn supports_steering(provider: &str, init: &crate::types::InitializeResult) -> bool {
    let known_flavor = matches!(provider, "kimi" | "opencode")
        || (provider.starts_with("ssh:")
            && provider.ends_with(":opencode")
            && !provider.contains(":acp:"));
    known_flavor
        && [init.meta.as_ref(), init.agent_capabilities.meta.as_ref()]
            .into_iter()
            .flatten()
            .any(|value| {
                value
                    .pointer("/steering/supported")
                    .and_then(Value::as_bool)
                    == Some(true)
            })
}

/// Active session inside a pooled [`AcpConnection`].
pub struct AcpSession<F: AcpFlavor> {
    /// Raw ACP session ID used on JSON-RPC wire calls and dispatcher registration.
    wire_session_id: String,
    /// Persisted Braid provider session ID (preserves any source namespace prefix such as `desktop:`).
    provider_session_id: String,
    flavor: Arc<F>,
    conn: Arc<AcpConnection>,
    lease: parking_lot::Mutex<Option<ConnectionLease>>,
    cancelling: AtomicBool,
    closed: AtomicBool,
}

impl<F: AcpFlavor> AcpSession<F> {
    /// Returns the OS PID of the underlying ACP child process (useful for diagnostics and tests).
    pub fn process_pid(&self) -> Option<u32> {
        self.conn.pid()
    }

    fn cancel_pending_permissions(&self) {
        let pending: Vec<_> =
            if let Some(session_arc) = self.conn.get_session(&self.wire_session_id) {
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
                    session_id = %self.wire_session_id,
                    error = %err,
                    "Failed to reply cancelled for pending permission"
                );
            }
        }
    }

    fn cancel_pending_elicitations(&self) {
        let pending: Vec<_> =
            if let Some(session_arc) = self.conn.get_session(&self.wire_session_id) {
                session_arc
                    .lock()
                    .pending_elicitations
                    .drain()
                    .map(|(_, (wire_id, _))| wire_id)
                    .collect()
            } else {
                Vec::new()
            };

        for wire_id in pending {
            if let Err(err) = self
                .conn
                .reply_elicitation(wire_id, json!({ "action": "cancel" }))
            {
                debug!(
                    session_id = %self.wire_session_id,
                    error = %err,
                    "Failed to reply cancel for pending elicitation"
                );
            }
        }
    }
}

#[async_trait]
impl<F: AcpFlavor> ProviderSession for AcpSession<F> {
    fn provider_session_id(&self) -> &str {
        &self.provider_session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        if self.closed.load(Ordering::Acquire) || self.conn.is_closed() {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "ACP session is disconnected",
            ));
        }

        let Some(session_arc) = self.conn.get_session(&self.wire_session_id) else {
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
                    format!(
                        "Session `{}` already has an active turn",
                        self.provider_session_id
                    ),
                ));
            }
            self.cancelling.store(false, Ordering::Release);
            state.current_turn_id = Some(turn_id.clone());
            state.mapper.native_context_this_turn = false;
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
            session_id: self.wire_session_id.clone(),
            prompt: acp_blocks,
        })
        .map_err(|e| BraidError::new(BraidError::INTERNAL, e.to_string()))?;

        // Queue `session/prompt` onto stdin synchronously so an immediate `cancel()`
        // always arrives strictly after `session/prompt`.
        let since_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        let pending = match self
            .conn
            .start_prompt_request(&self.wire_session_id, params)
        {
            Ok(p) => p,
            Err(err) => {
                session_arc.lock().current_turn_id = None;
                return Err(BraidError::from(err));
            }
        };

        let started_at = Instant::now();
        let session_id = self.wire_session_id.clone();
        let conn = Arc::clone(&self.conn);
        let flavor = Arc::clone(&self.flavor);
        tokio::spawn(async move {
            let result = if flavor.polls_prompt_context() {
                let response = pending.wait(None);
                tokio::pin!(response);
                let poll = async {
                    let mut previous = None;
                    loop {
                        tokio::time::sleep(Duration::from_secs(6)).await;
                        let sample = flavor.read_prompt_context(&session_id, since_ms).await;
                        let Some(session) = conn.get_session(&session_id) else {
                            return;
                        };
                        let mut state = session.lock();
                        if state.mapper.native_context_this_turn
                            || state.current_turn_id.as_ref() != Some(&turn_id)
                        {
                            return;
                        }
                        if let Some((used_tokens, usage)) = sample
                            && previous.as_ref() != Some(&(used_tokens, usage.clone()))
                        {
                            previous = Some((used_tokens, usage.clone()));
                            state.mapper.provisional_context = true;
                            let context_window = state
                                .mapper
                                .last_context_usage()
                                .map_or(0, |(_, size)| size);
                            state.sink.emit(
                                Some(turn_id.clone()),
                                TaskEvent::ContextUpdated {
                                    used_tokens,
                                    context_window,
                                    instructions_tokens: None,
                                    last_usage: Some(usage),
                                },
                            );
                        }
                    }
                };
                tokio::select! {
                    biased;
                    result = &mut response => result,
                    () = poll => response.await,
                }
            } else {
                pending.wait(None).await
            };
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
                Err(err) if err.is_pending_question_media_rejection() => {
                    // Recoverable parameter rejection (-32602): the live ACP session is healthy
                    // and still awaiting a plain-text answer to its pending question. Never emit
                    // a fatal Error that would tear down the session or mark the task Failed.
                    warn!(
                        session_id = %session_id,
                        error = %err,
                        "ACP rejected media attachments for pending question; keeping live session intact"
                    );
                    let mut state = session_arc.lock();
                    let finish_events = state.mapper.finish_turn();
                    state.current_turn_id = None;
                    for ev in finish_events {
                        state.sink.emit(Some(turn_id.clone()), ev);
                    }
                    state.sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::Notice {
                            level: NoticeLevel::Warning,
                            message: "当前有待回答问卷，请移除图片附件后以纯文本回复，或直接通过上方问卷卡片提交。".to_string(),
                        },
                    );
                    state.sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage: None,
                            duration_ms,
                        },
                    );
                }
                Err(err) => {
                    let quota_raw = match &err {
                        AcpError::Rpc {
                            code: crate::transport::JSONRPC_QUOTA_EXHAUSTED,
                            message,
                            data,
                        } => Some(
                            json!({
                                "code": crate::error::QUOTA_EXHAUSTED_CODE,
                                "rpcCode": crate::transport::JSONRPC_QUOTA_EXHAUSTED,
                                "message": message,
                                "data": data,
                            })
                            .to_string(),
                        ),
                        _ => None,
                    };
                    let mapped_err = flavor.map_acp_error("session/prompt", err);
                    let mut state = session_arc.lock();
                    let finish_events = state.mapper.finish_turn();
                    state.current_turn_id = None;
                    for ev in finish_events {
                        state.sink.emit(Some(turn_id.clone()), ev);
                    }
                    state.sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::Error {
                            message: mapped_err.message,
                            recoverable: true,
                            raw: quota_raw,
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

    fn steering_turn(&self) -> Option<TurnId> {
        if self.closed.load(Ordering::Acquire)
            || self.cancelling.load(Ordering::Acquire)
            || self.conn.is_closed()
            || !supports_steering(&self.flavor.id(), self.conn.initialize_result())
        {
            return None;
        }
        let session = self.conn.get_session(&self.wire_session_id)?;
        let state = session.lock();
        if !state.pending_permissions.is_empty() || !state.pending_elicitations.is_empty() {
            return None;
        }
        state.current_turn_id.clone()
    }

    async fn steer(&self, turn_id: &str, text: &str) -> Result<()> {
        if self.steering_turn().as_deref() != Some(turn_id) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "ACP turn is unavailable",
            ));
        }
        let response = self
            .conn
            .request(
                "_session/steering",
                json!({
                    "sessionId": self.wire_session_id,
                    "prompt": [{"type":"text","text":text}]
                }),
            )
            .await?;
        if response.get("outcome").and_then(Value::as_str) != Some("injected") {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "ACP steering not confirmed",
            ));
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if self.closed.load(Ordering::Acquire) || self.conn.is_closed() {
            return Ok(());
        }
        // Notify `session/cancel` first so the agent marks the turn cancelled before
        // unblocking any pending permission or elicitation requests.
        self.cancelling.store(true, Ordering::Release);
        let cancel_res = self.conn.notify_cancel(&self.wire_session_id);
        self.cancel_pending_permissions();
        self.cancel_pending_elicitations();
        cancel_res.map_err(BraidError::from)
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        self.flavor
            .set_model(&self.conn, &self.wire_session_id, model)
            .await
    }

    async fn set_mode(&self, mode: &str) -> Result<()> {
        self.flavor
            .set_mode(&self.conn, &self.wire_session_id, mode)
            .await
    }

    async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
        self.flavor
            .set_effort(&self.conn, &self.wire_session_id, effort)
            .await
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        let wire_id = self
            .conn
            .get_session(&self.wire_session_id)
            .and_then(|s| s.lock().pending_permissions.remove(request_id))
            .ok_or_else(|| {
                BraidError::from(AcpError::PermissionNotFound(request_id.to_string()))
            })?;

        self.conn
            .reply_permission_selected(wire_id, option_id)
            .map_err(BraidError::from)
    }

    async fn side_question(&self, question: &str) -> Result<String> {
        if self.closed.load(Ordering::Acquire) || self.conn.is_closed() {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "ACP session is disconnected",
            ));
        }
        self.flavor
            .side_question(&self.conn, &self.wire_session_id, question)
            .await
    }

    async fn respond_question(
        &self,
        request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        let (wire_id, meta) = self
            .conn
            .get_session(&self.wire_session_id)
            .and_then(|s| s.lock().pending_elicitations.remove(request_id))
            .ok_or_else(|| BraidError::from(AcpError::QuestionNotFound(request_id.to_string())))?;

        let payload = build_elicitation_response(&meta, &answers, dismissed);
        self.conn
            .reply_elicitation(wire_id, payload)
            .map_err(BraidError::from)
    }

    async fn shutdown(&self) -> Result<()> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        self.cancel_pending_permissions();
        self.cancel_pending_elicitations();
        let close_res = self.conn.session_close(&self.wire_session_id).await;
        self.conn.unregister_session(&self.wire_session_id);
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
            self.cancel_pending_elicitations();
            self.conn.unregister_session(&self.wire_session_id);
            if let Some(lease) = self.lease.lock().take() {
                lease.release();
            }
        }
    }
}

/// Resolves the raw log path for history replay connections.
///
/// Replaying a long session used to write tens of megabytes of JSONL into the
/// temporary directory on every sync. Only enable it explicitly for troubleshooting.
fn history_raw_log_path(override_value: Option<&str>) -> PathBuf {
    if override_value.is_some_and(|value| matches!(value.trim(), "1" | "true")) {
        std::env::temp_dir()
            .join("braid-acp-history")
            .join("process.jsonl")
    } else {
        PathBuf::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_replay_logging_is_disabled_by_default() {
        assert!(history_raw_log_path(None).as_os_str().is_empty());
        assert!(history_raw_log_path(Some("0")).as_os_str().is_empty());
        assert!(history_raw_log_path(Some("false")).as_os_str().is_empty());
    }

    #[test]
    fn history_replay_logging_can_be_enabled_explicitly() {
        for enabled in ["1", "true", " true "] {
            let path = history_raw_log_path(Some(enabled));
            assert!(
                path.ends_with(Path::new("braid-acp-history").join("process.jsonl")),
                "unexpected path for {enabled:?}: {}",
                path.display()
            );
        }
    }
}
