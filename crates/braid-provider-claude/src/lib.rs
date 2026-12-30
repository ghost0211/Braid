//! Claude Code (`claude -p --input-format stream-json --output-format stream-json`)
//! native first-class provider for Braid.
//!
//! Directly implements [`braid_core::provider::Provider`] and
//! [`braid_core::provider::ProviderSession`] over Claude Code's official bidirectional
//! JSONL protocol (verified against `claude 2.1.341`):
//! - Credential-file-free discovery and dual-path readiness probing: first-class support
//!   for official Claude subscription logins (`claude auth status`) AND seamless support
//!   for API Key / third-party Anthropic-compatible gateways (e.g. DeepSeek, OpenRouter,
//!   LiteLLM) via zero-token `--no-session-persistence` `initialize` handshakes
//! - Strict byte LF framing and `request_id`-correlated `control_request` /
//!   `control_response` multiplexing
//! - Streaming `thinking_delta` / `text_delta` (with `assistant` summary anti-ghosting
//!   deduplication), tool calls, `TodoWrite` -> `PlanUpdated`, and interactive
//!   `can_use_tool` permission approval roundtrips
//! - Unified cached token normalization (`input = input_tokens + cache_read + cache_creation`)
//!   and `ContextUpdated` reporting
//! - Live `set_model`, `set_mode` (`set_permission_mode`), `set_effort`
//!   (`--effort` + `set_max_thinking_tokens`), `--resume`, `--fork-session`, and
//!   `claude update` self-updating
//! - Remote SSH configuration hook via [`ClaudeConfig::with_ssh`]

pub mod history;
pub mod launch;
pub mod mapper;
pub mod models;
pub mod probe;
pub mod raw_log;
pub mod transport;
pub mod types;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::process::spawn_agent_with_options;
use braid_core::provider::{EventSink, ExternalHistory, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ContentBlock, Effort, ExternalSessionInfo, McpServerItem, ModelInfo, NoticeLevel, ProviderId,
    ProviderInfo, ProviderInventory, ProviderUsage, QuestionAnswer, SkillItem, SlashCommand,
    StopReason, TaskEvent, TurnId,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value};
use tracing::{debug, warn};

pub use crate::launch::ClaudeConfig;
use crate::launch::{
    ClaudeCliCapabilities, FORK_SESSION_PREFIX, ResumeMode,
    build_session_spawn_options_with_capabilities, generate_uuid_v4, is_unknown_option_error,
    normalize_cache_path_for,
};
use crate::mapper::{
    CanUseToolOutcome, ClaudeMapper, PendingPermission, PendingQuestion,
    content_blocks_to_claude_content, map_claude_mcp_servers, map_claude_system_skills,
    merge_provider_usage,
};
use crate::models::{
    build_claude_models, claude_permission_mode, convert_claude_commands,
    convert_slash_command_names, default_claude_modes, effort_to_claude_flag,
    effort_to_max_thinking_tokens, normalize_mode,
};
use crate::probe::{
    INSTALL_GUIDANCE, fetch_claude_commands, fetch_claude_models, probe_claude,
    probe_claude_with_env_check, probe_cli_capabilities,
};
use crate::raw_log::RawLogWriter;
use crate::transport::{ClaudeTransport, ClaudeTransportHandler};
use crate::types::{
    ClaudeControlResponseBody, ClaudeInboundControlRequest, ClaudeInitializeResponse,
};

/// Stable Braid provider identifier for Claude Code.
pub const PROVIDER_ID: &str = "claude";

/// User-facing display name for Claude Code.
pub const DISPLAY_NAME: &str = "Claude Code";

/// Default TTL for cached models and per-cwd slash commands.
pub const DEFAULT_CACHE_TTL: Duration = Duration::from_secs(60);

const CONTROL_TIMEOUT: Duration = Duration::from_secs(20);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(5);
const SESSION_SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

#[derive(Clone)]
struct CachedModels {
    models: Vec<ModelInfo>,
    fetched_at: Instant,
}

#[derive(Clone)]
struct CachedCommands {
    commands: Vec<SlashCommand>,
    fetched_at: Instant,
}

#[derive(Clone)]
struct CachedInitSnapshot {
    mcp_servers: Vec<McpServerItem>,
    skills: Vec<SkillItem>,
    commands: Vec<SlashCommand>,
    has_mcp_data: bool,
    observed_at: i64,
}

#[derive(Default)]
struct CachedSystemInventory {
    by_cwd: HashMap<String, CachedInitSnapshot>,
    latest: Option<CachedInitSnapshot>,
    init_skills_by_cwd: HashMap<String, Vec<SkillItem>>,
    latest_init_skills: Vec<SkillItem>,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Braid [`Provider`] backed by Claude Code's bidirectional `stream-json` protocol.
pub struct ClaudeProvider {
    id: String,
    display_name: String,
    config: RwLock<ClaudeConfig>,
    cache_ttl: Duration,
    cached_models: Mutex<Option<CachedModels>>,
    cached_commands: Mutex<HashMap<String, CachedCommands>>,
    cached_inventory: Arc<Mutex<CachedSystemInventory>>,
    cached_usage: Arc<Mutex<Option<ProviderUsage>>>,
    cached_cli_caps: Mutex<Option<ClaudeCliCapabilities>>,
    auth_source: RwLock<Option<String>>,
    active_transports: Arc<Mutex<Vec<Weak<LiveTransportSlot>>>>,
}

impl Default for ClaudeProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaudeProvider {
    /// Creates a [`ClaudeProvider`] using automatic `claude` executable discovery.
    pub fn new() -> Self {
        Self::with_config(ClaudeConfig::default())
    }

    /// Creates a [`ClaudeProvider`] with custom [`ClaudeConfig`].
    pub fn with_config(config: ClaudeConfig) -> Self {
        Self {
            id: config
                .remote_id()
                .unwrap_or_else(|| PROVIDER_ID.to_string()),
            display_name: config.display_name(),
            config: RwLock::new(config),
            cache_ttl: DEFAULT_CACHE_TTL,
            cached_models: Mutex::new(None),
            cached_commands: Mutex::new(HashMap::new()),
            cached_inventory: Arc::new(Mutex::new(CachedSystemInventory::default())),
            cached_usage: Arc::new(Mutex::new(None)),
            cached_cli_caps: Mutex::new(None),
            auth_source: RwLock::new(None),
            active_transports: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Returns a snapshot of this provider's current [`ClaudeConfig`].
    pub fn config(&self) -> ClaudeConfig {
        self.config.read().clone()
    }

    /// Replaces this provider's runtime configuration and invalidates metadata caches.
    pub fn set_config(&self, config: ClaudeConfig) {
        *self.config.write() = config;
        self.clear_caches();
    }

    /// Clears cached models, per-cwd slash commands, system:init inventory, and observed usage snapshot.
    pub fn clear_caches(&self) {
        *self.cached_models.lock() = None;
        self.cached_commands.lock().clear();
        {
            let mut inv = self.cached_inventory.lock();
            inv.by_cwd.clear();
            inv.latest = None;
            inv.init_skills_by_cwd.clear();
            inv.latest_init_skills.clear();
        }
        *self.cached_usage.lock() = None;
        *self.cached_cli_caps.lock() = None;
    }

    async fn resolve_cli_capabilities(
        &self,
        executable: &Path,
        config: &ClaudeConfig,
    ) -> ClaudeCliCapabilities {
        if let Some(caps) = *self.cached_cli_caps.lock() {
            return caps;
        }
        let caps = probe_cli_capabilities(executable, config).await;
        *self.cached_cli_caps.lock() = Some(caps);
        caps
    }

    /// Returns the latest passively observed [`ProviderUsage`] snapshot from active
    /// `stream-json` sessions, if any.
    pub fn cached_usage(&self) -> Option<ProviderUsage> {
        self.cached_usage.lock().clone()
    }

    /// Returns cached models if populated and not expired.
    pub fn cached_models(&self) -> Option<Vec<ModelInfo>> {
        let guard = self.cached_models.lock();
        let entry = guard.as_ref()?;
        (entry.fetched_at.elapsed() < self.cache_ttl).then(|| entry.models.clone())
    }

    /// Bypasses the TTL cache, re-probes Claude Code models, and updates cache.
    pub async fn refresh_models(&self) -> Result<Vec<ModelInfo>> {
        let cfg = self.config();
        let models = fetch_claude_models(&cfg).await?;
        *self.cached_models.lock() = Some(CachedModels {
            models: models.clone(),
            fetched_at: Instant::now(),
        });
        Ok(models)
    }

    /// Probes Claude Code while optionally skipping host process environment fallback
    /// (useful for deterministic isolated offline tests).
    pub async fn probe_isolated(&self) -> ProviderInfo {
        let cfg = self.config();
        let mut outcome = probe_claude_with_env_check(&cfg, false).await;
        if let Some(models) = outcome.models {
            *self.cached_models.lock() = Some(CachedModels {
                models,
                fetched_at: Instant::now(),
            });
        }
        if let Some(caps) = outcome.cli_capabilities {
            *self.cached_cli_caps.lock() = Some(caps);
        }
        *self.auth_source.write() = outcome.auth_source;
        outcome.info.id = self.id();
        outcome.info.display_name = self.display_name.clone();
        outcome.info
    }

    /// Gracefully shuts down all live Claude Code session child processes.
    pub async fn shutdown_all(&self) {
        let live: Vec<ClaudeTransport> = {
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
        resume_mode: ResumeMode,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let cfg = self.config();
        let executable = cfg
            .resolved_executable()
            .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;

        let initial_mode = normalize_mode(spec.mode.as_deref()).to_string();
        let cwd_key = normalize_cache_path_for(&spec.cwd, cfg.is_remote());
        let mut cli_caps = self.resolve_cli_capabilities(&executable, &cfg).await;

        let mut attempts = 0u8;
        let (transport_slot, shared, setup) = loop {
            attempts += 1;
            let options = build_session_spawn_options_with_capabilities(
                &executable,
                &cfg,
                &spec,
                &initial_mode,
                spec.effort.as_ref(),
                &resume_mode,
                cli_caps,
            )?;

            let transport_slot = Arc::new(LiveTransportSlot::new());
            let shared = Arc::new(Mutex::new(SessionSharedState::new(
                sink.clone(),
                initial_mode.clone(),
            )));
            let process = spawn_agent_with_options(&options)?;
            let raw_log = RawLogWriter::new(spec.raw_log_path.clone());
            let handler = Arc::new(SessionTransportHandler {
                shared: Arc::clone(&shared),
                transport_slot: Arc::clone(&transport_slot),
                cached_usage: Arc::clone(&self.cached_usage),
                cached_inventory: Arc::clone(&self.cached_inventory),
                cwd_key: cwd_key.clone(),
                is_remote: cfg.is_remote(),
            });
            let transport = ClaudeTransport::spawn(
                process,
                raw_log,
                Arc::clone(&handler) as Arc<dyn ClaudeTransportHandler>,
            )
            .map_err(BraidError::from)?;

            transport_slot.set(Some(transport.clone()));

            let init_result = initialize_live_session(
                &transport,
                &cfg,
                &spec,
                &initial_mode,
                &resume_mode,
                &shared,
                &self.cached_models,
                &self.cached_commands,
                &self.cached_inventory,
            )
            .await;

            match init_result {
                Ok(setup) => {
                    self.track_transport_slot(&transport_slot);
                    break (transport_slot, shared, setup);
                }
                Err(err) => {
                    transport_slot.set(None);
                    transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
                    if attempts <= 2 {
                        if cli_caps.forward_subagent_text
                            && is_unknown_option_error(&err.message, "--forward-subagent-text")
                        {
                            warn!(
                                error = %err.message,
                                "Claude CLI rejected --forward-subagent-text; retrying without it"
                            );
                            cli_caps.forward_subagent_text = false;
                            *self.cached_cli_caps.lock() = Some(cli_caps);
                            continue;
                        }
                        if cli_caps.effort
                            && spec.effort.is_some()
                            && is_unknown_option_error(&err.message, "--effort")
                        {
                            warn!(
                                error = %err.message,
                                "Claude CLI rejected --effort; retrying without startup --effort"
                            );
                            cli_caps.effort = false;
                            *self.cached_cli_caps.lock() = Some(cli_caps);
                            continue;
                        }
                        if matches!(resume_mode, ResumeMode::Fork { .. })
                            && is_unknown_option_error(&err.message, "--fork-session")
                        {
                            cli_caps.fork_session = false;
                            *self.cached_cli_caps.lock() = Some(cli_caps);
                            return Err(BraidError::new(
                                BraidError::NOT_IMPLEMENTED,
                                "当前 Claude Code CLI 版本不支持 `--fork-session` 原生分叉，请升级 Claude Code 后重试。",
                            ));
                        }
                    }
                    return Err(err);
                }
            }
        };

        Ok(Box::new(ClaudeSession {
            session_id: setup.provider_session_id,
            spec,
            transport_slot,
            shared,
            runtime: Mutex::new(ClaudeSessionRuntime {
                mode: initial_mode,
                model_id: setup.active_model_id,
                effort: setup.active_effort,
            }),
        }))
    }
}

/// Convenience constructor matching `braid_provider_pi::pi_provider`.
pub fn claude_provider() -> ClaudeProvider {
    ClaudeProvider::new()
}

/// Convenience constructor matching `braid_provider_pi::pi_provider_with_config`.
pub fn claude_provider_with_config(config: ClaudeConfig) -> ClaudeProvider {
    ClaudeProvider::with_config(config)
}

#[async_trait]
impl Provider for ClaudeProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    async fn probe(&self) -> ProviderInfo {
        let cfg = self.config();
        let mut outcome = probe_claude(&cfg).await;
        if let Some(models) = outcome.models {
            *self.cached_models.lock() = Some(CachedModels {
                models,
                fetched_at: Instant::now(),
            });
        }
        if let Some(caps) = outcome.cli_capabilities {
            *self.cached_cli_caps.lock() = Some(caps);
        }
        *self.auth_source.write() = outcome.auth_source;
        outcome.info.id = self.id();
        outcome.info.display_name = self.display_name.clone();
        outcome.info
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        if let Some(cached) = self.cached_models() {
            return Ok(cached);
        }
        let cfg = self.config();
        let models = fetch_claude_models(&cfg).await?;
        *self.cached_models.lock() = Some(CachedModels {
            models: models.clone(),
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

        let commands = fetch_claude_commands(&cfg, effective_cwd.as_deref()).await?;
        self.cached_commands.lock().insert(
            cache_key,
            CachedCommands {
                commands: commands.clone(),
                fetched_at: Instant::now(),
            },
        );
        Ok(commands)
    }

    /// Returns read-only inventory parsed from active session `system:init` frames
    /// and in-memory command caches without spawning extra Claude Code processes or
    /// reading external credential files.
    async fn inventory(&self, cwd: Option<&Path>) -> Result<ProviderInventory> {
        let is_remote = self.config().is_remote();
        let cache_key = cwd.map(|p| normalize_cache_path_for(p, is_remote));

        let (snapshot, init_skills) = {
            let guard = self.cached_inventory.lock();
            let snap = cache_key
                .as_deref()
                .and_then(|k| guard.by_cwd.get(k).cloned())
                .or_else(|| guard.latest.clone());
            let extra_skills = cache_key
                .as_deref()
                .and_then(|k| guard.init_skills_by_cwd.get(k).cloned())
                .unwrap_or_else(|| guard.latest_init_skills.clone());
            (snap, extra_skills)
        };

        let cached_cmds: Vec<SlashCommand> = {
            let guard = self.cached_commands.lock();
            cache_key
                .as_deref()
                .and_then(|k| guard.get(k).map(|entry| entry.commands.clone()))
                .or_else(|| {
                    guard
                        .values()
                        .max_by_key(|entry| entry.fetched_at)
                        .map(|entry| entry.commands.clone())
                })
                .unwrap_or_default()
        };

        let mut commands = Vec::new();
        let mut seen_cmds = HashSet::new();
        for cmd in cached_cmds {
            if seen_cmds.insert(cmd.name.to_ascii_lowercase()) {
                commands.push(cmd);
            }
        }
        if let Some(ref snap) = snapshot {
            for cmd in &snap.commands {
                if seen_cmds.insert(cmd.name.to_ascii_lowercase()) {
                    commands.push(cmd.clone());
                }
            }
        }

        let mut skills = Vec::new();
        let mut seen_skills = HashSet::new();
        if let Some(ref snap) = snapshot {
            for skill in &snap.skills {
                if seen_skills.insert(skill.name.to_ascii_lowercase()) {
                    skills.push(skill.clone());
                }
            }
        }
        for skill in init_skills {
            if seen_skills.insert(skill.name.to_ascii_lowercase()) {
                skills.push(skill);
            }
        }

        let (mcp_servers, supports_mcp_inspection, fetched_at) = match snapshot {
            Some(snap) => (snap.mcp_servers, snap.has_mcp_data, snap.observed_at),
            None => (Vec::new(), false, now_epoch_ms()),
        };

        Ok(ProviderInventory {
            provider_id: self.id(),
            skills,
            mcp_servers,
            commands,
            supports_mcp_inspection,
            fetched_at,
        })
    }

    fn supports_external_sessions(&self) -> bool {
        !self.config().is_remote()
    }

    async fn list_external_sessions(&self, cwd: Option<&Path>) -> Result<Vec<ExternalSessionInfo>> {
        let cfg = self.config();
        if cfg.is_remote() {
            return Ok(Vec::new());
        }
        let provider_id = self.id();
        let env = cfg.env;
        let cwd_owned = cwd.map(Path::to_path_buf);
        tokio::task::spawn_blocking(move || {
            history::list_source_sessions_for_env(&provider_id, &env, cwd_owned.as_deref())
        })
        .await
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("扫描 Claude Code 历史会话失败：{err}"),
            )
        })?
    }

    async fn load_external_history(
        &self,
        provider_session_id: &str,
        _cwd: &Path,
    ) -> Result<ExternalHistory> {
        let cfg = self.config();
        if cfg.is_remote() {
            return Err(BraidError::not_implemented("external history"));
        }
        let env = cfg.env;
        let session_id = provider_session_id.to_string();
        tokio::task::spawn_blocking(move || {
            history::load_external_history_for_env(&env, &session_id)
        })
        .await
        .map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("读取 Claude Code 历史会话失败：{err}"),
            )
        })?
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(self.cached_usage())
    }

    async fn drain_for_update(&self) {
        self.shutdown_all().await;
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        let result = probe::update_claude(&self.config()).await;
        self.clear_caches();
        result
    }

    fn auth_source(&self) -> Option<String> {
        self.auth_source.read().clone()
    }

    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        let result = probe::logout_claude(&self.config()).await;
        self.clear_caches();
        *self.auth_source.write() = None;
        result
    }

    async fn fork_session(
        &self,
        _spec: &SessionSpec,
        provider_session_id: &str,
    ) -> Result<Option<String>> {
        let trimmed = provider_session_id.trim();
        let base_id = trimmed
            .strip_prefix(FORK_SESSION_PREFIX)
            .unwrap_or(trimmed)
            .trim();
        if base_id.is_empty() {
            return Ok(None);
        }

        let cfg = self.config();
        let Some(executable) = cfg.resolved_executable() else {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                INSTALL_GUIDANCE,
            ));
        };
        let cli_caps = self.resolve_cli_capabilities(&executable, &cfg).await;
        if !cli_caps.fork_session {
            return Err(BraidError::new(
                BraidError::NOT_IMPLEMENTED,
                "当前 Claude Code CLI 版本不支持 `--fork-session` 原生分叉，请升级 Claude Code 后重试。",
            ));
        }

        // Claude Code materializes `--fork-session` when the forked conversation resumes.
        // Return a deferred `fork:<source_session_id>` token so `resume()` passes
        // `--resume <source_session_id> --fork-session` on launch and then persists the
        // newly minted session UUID via `SessionStarted`.
        Ok(Some(format!("{FORK_SESSION_PREFIX}{base_id}")))
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let session_id = generate_uuid_v4();
        self.launch_session(spec, ResumeMode::Fresh { session_id }, sink)
            .await
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let trimmed = provider_session_id.trim();
        let mode = if let Some(source) = trimmed.strip_prefix(FORK_SESSION_PREFIX) {
            let source = source.trim();
            if source.is_empty() {
                ResumeMode::Fresh {
                    session_id: generate_uuid_v4(),
                }
            } else {
                ResumeMode::Fork {
                    source_session_id: source.to_string(),
                }
            }
        } else if !trimmed.is_empty() {
            ResumeMode::Resume {
                session_id: trimmed.to_string(),
            }
        } else {
            ResumeMode::Fresh {
                session_id: generate_uuid_v4(),
            }
        };

        self.launch_session(spec, mode, sink).await
    }
}

struct LiveTransportSlot {
    transport: Mutex<Option<ClaudeTransport>>,
}

impl LiveTransportSlot {
    fn new() -> Self {
        Self {
            transport: Mutex::new(None),
        }
    }

    fn current(&self) -> Option<ClaudeTransport> {
        self.transport.lock().clone()
    }

    fn set(&self, next: Option<ClaudeTransport>) {
        *self.transport.lock() = next;
    }
}

struct SessionSharedState {
    sink: EventSink,
    mapper: ClaudeMapper,
    active_turn_id: Option<TurnId>,
    turn_started_at: Option<Instant>,
    cancel_requested: bool,
    buffering_startup: bool,
    startup_buffer: Vec<(Option<TurnId>, TaskEvent)>,
    pending_permissions: HashMap<String, PendingPermission>,
    pending_questions: HashMap<String, PendingQuestion>,
    emitted_session_id: String,
    known_models: Vec<ModelInfo>,
    current_model: Option<String>,
    current_mode: String,
    commands_emitted: bool,
}

impl SessionSharedState {
    fn new(sink: EventSink, initial_mode: String) -> Self {
        Self {
            sink,
            mapper: ClaudeMapper::new(),
            active_turn_id: None,
            turn_started_at: None,
            cancel_requested: false,
            buffering_startup: true,
            startup_buffer: Vec::new(),
            pending_permissions: HashMap::new(),
            pending_questions: HashMap::new(),
            emitted_session_id: String::new(),
            known_models: Vec::new(),
            current_model: None,
            current_mode: initial_mode,
            commands_emitted: false,
        }
    }

    fn emit(&mut self, turn_id: Option<TurnId>, event: TaskEvent) {
        if self.buffering_startup {
            self.startup_buffer.push((turn_id, event));
        } else {
            self.sink.emit(turn_id, event);
        }
    }

    fn flush_startup(
        &mut self,
        provider_session_id: String,
        models: Vec<ModelInfo>,
        current_model: Option<String>,
        commands: Vec<SlashCommand>,
    ) {
        self.buffering_startup = false;
        self.emitted_session_id = provider_session_id.clone();
        self.known_models = models.clone();
        self.current_model = current_model.clone();
        self.sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id,
                models,
                modes: default_claude_modes(),
                current_model,
                current_mode: Some(self.current_mode.clone()),
            },
        );
        if !commands.is_empty() {
            self.commands_emitted = true;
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
    cached_usage: Arc<Mutex<Option<ProviderUsage>>>,
    cached_inventory: Arc<Mutex<CachedSystemInventory>>,
    cwd_key: String,
    is_remote: bool,
}

impl ClaudeTransportHandler for SessionTransportHandler {
    fn on_control_request(&self, request: ClaudeInboundControlRequest) {
        debug!(
            request_id = %request.request_id,
            subtype = %request.request.subtype,
            tool = ?request.request.tool_name,
            "Received Claude inbound control_request"
        );

        if request.request.subtype != "can_use_tool" {
            if !request.request_id.is_empty()
                && let Some(transport) = self.transport_slot.current()
                && let Err(err) = transport.send_control_response_error(
                    &request.request_id,
                    &format!(
                        "Unsupported inbound control_request subtype: {}",
                        request.request.subtype
                    ),
                )
            {
                warn!(error = %err, "Failed to reject unsupported Claude control_request");
            }
            return;
        }

        let mut state = self.shared.lock();
        let turn_id = state.active_turn_id.clone();
        match state.mapper.map_can_use_tool(&request) {
            CanUseToolOutcome::Permission {
                request_id,
                pending,
                events,
            } => {
                state.pending_permissions.insert(request_id, pending);
                for ev in events {
                    state.emit(turn_id.clone(), ev);
                }
            }
            CanUseToolOutcome::Question {
                request_id,
                pending,
                events,
            } => {
                state.pending_questions.insert(request_id, pending);
                for ev in events {
                    state.emit(turn_id.clone(), ev);
                }
            }
        }
    }

    fn on_frame(&self, frame_type: &str, raw: Value) {
        if frame_type == "system" && raw.get("subtype").and_then(Value::as_str) == Some("init") {
            let mut state = self.shared.lock();
            let mapped = state.mapper.map_system_init(&raw);
            let turn_id = state.active_turn_id.clone();
            for ev in mapped.events {
                state.emit(turn_id.clone(), ev);
            }

            let init_commands = convert_slash_command_names(&mapped.init.slash_commands);
            let mcp_servers = map_claude_mcp_servers(&mapped.init.mcp_servers);
            let skills = map_claude_system_skills(&mapped.init.skills);
            let has_mcp_data = raw.get("mcp_servers").is_some()
                || raw.get("mcpServers").is_some()
                || !mcp_servers.is_empty();
            let snapshot = CachedInitSnapshot {
                mcp_servers,
                skills,
                commands: init_commands.clone(),
                has_mcp_data,
                observed_at: now_epoch_ms(),
            };
            {
                let mut inv = self.cached_inventory.lock();
                inv.by_cwd.insert(self.cwd_key.clone(), snapshot.clone());
                if let Some(frame_cwd) = mapped
                    .init
                    .cwd
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let norm = normalize_cache_path_for(Path::new(frame_cwd), self.is_remote);
                    inv.by_cwd.insert(norm, snapshot.clone());
                }
                inv.latest = Some(snapshot);
            }

            // If a real session_id arrives (notably after `--fork-session` materializes
            // a brand-new UUID on the first turn), emit `SessionStarted` so EventBus
            // persists the real UUID to SQLite and updates frontend session state.
            if let Some(new_sid) = mapped
                .init
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && !state.buffering_startup
                && new_sid != state.emitted_session_id
            {
                state.emitted_session_id = new_sid.to_string();
                if let Some(model) = mapped
                    .init
                    .model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    && state.current_model.is_none()
                {
                    state.current_model = Some(model.to_string());
                }
                let ev = TaskEvent::SessionStarted {
                    provider_session_id: new_sid.to_string(),
                    models: state.known_models.clone(),
                    modes: default_claude_modes(),
                    current_model: state.current_model.clone(),
                    current_mode: Some(state.current_mode.clone()),
                };
                state.emit(None, ev);
            }

            if !state.commands_emitted && !init_commands.is_empty() {
                state.commands_emitted = true;
                state.emit(
                    None,
                    TaskEvent::CommandsAvailable {
                        commands: init_commands,
                    },
                );
            }
            return;
        }

        if frame_type == "result" {
            let mut state = self.shared.lock();
            let Some(turn_id) = state.active_turn_id.take() else {
                // Ignore spurious result frames outside an active turn.
                return;
            };
            let elapsed_ms = state
                .turn_started_at
                .take()
                .map(|started| started.elapsed().as_millis() as u64)
                .unwrap_or(0);
            let cancel_requested = state.cancel_requested;
            state.cancel_requested = false;
            state.pending_permissions.clear();
            state.pending_questions.clear();

            let events =
                state
                    .mapper
                    .finalize_result(turn_id.clone(), &raw, cancel_requested, elapsed_ms);
            for ev in events {
                state.emit(Some(turn_id.clone()), ev);
            }
            return;
        }

        let mut state = self.shared.lock();
        let turn_id = state.active_turn_id.clone();
        let events = state.mapper.map_frame(frame_type, &raw);
        for ev in events {
            match ev {
                TaskEvent::UsageUpdated { usage } => {
                    let merged = {
                        let mut guard = self.cached_usage.lock();
                        let next = merge_provider_usage(guard.as_ref(), &usage);
                        *guard = Some(next.clone());
                        next
                    };
                    state.emit(turn_id.clone(), TaskEvent::UsageUpdated { usage: merged });
                }
                other => state.emit(turn_id.clone(), other),
            }
        }
    }

    fn on_unmatched_control_response(&self, response: ClaudeControlResponseBody) {
        if !response.is_success()
            && let Some(err_msg) = response.error
        {
            let mut state = self.shared.lock();
            let turn_id = state.active_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::Notice {
                    level: NoticeLevel::Warning,
                    message: format!("Claude Code 控制请求异常：{err_msg}"),
                },
            );
        }
    }

    fn on_closed(&self, reason: String, intentional: bool) {
        let mut state = self.shared.lock();
        state.pending_permissions.clear();
        state.pending_questions.clear();

        if let Some(turn_id) = state.active_turn_id.take() {
            let duration_ms = state
                .turn_started_at
                .take()
                .map(|started| started.elapsed().as_millis() as u64)
                .unwrap_or(0);
            let cancel_requested = state.cancel_requested;
            state.cancel_requested = false;

            let closing = state.mapper.finish_open_streams();
            for ev in closing {
                state.emit(Some(turn_id.clone()), ev);
            }
            if !intentional && !cancel_requested {
                state.emit(
                    Some(turn_id.clone()),
                    TaskEvent::Error {
                        message: format!("Claude Code 进程意外退出：{reason}"),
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
                    message: format!("Claude Code 会话已断开：{reason}"),
                    recoverable: true,
                    raw: None,
                },
            );
        }
    }
}

struct InitializedSessionData {
    provider_session_id: String,
    active_model_id: Option<String>,
    active_effort: Option<Effort>,
}

#[allow(clippy::too_many_arguments)]
async fn initialize_live_session(
    transport: &ClaudeTransport,
    config: &ClaudeConfig,
    spec: &SessionSpec,
    initial_mode: &str,
    resume_mode: &ResumeMode,
    shared: &Arc<Mutex<SessionSharedState>>,
    cached_models: &Mutex<Option<CachedModels>>,
    cached_commands: &Mutex<HashMap<String, CachedCommands>>,
    cached_inventory: &Mutex<CachedSystemInventory>,
) -> Result<InitializedSessionData> {
    let init_val = transport
        .control_request("initialize", Map::new(), Some(CONTROL_TIMEOUT))
        .await
        .map_err(BraidError::from)?;

    let init_resp: ClaudeInitializeResponse = init_val
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();

    let resolved_default_model = init_resp
        .models
        .iter()
        .find(|m| m.value.eq_ignore_ascii_case("default"))
        .and_then(|m| m.resolved_model.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let active_for_catalog = init_resp
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(resolved_default_model);

    let merged_env = crate::launch::merge_env(&config.env, &spec.env);
    let models = build_claude_models(&init_resp.models, active_for_catalog, &merged_env, true);
    if !models.is_empty() {
        *cached_models.lock() = Some(CachedModels {
            models: models.clone(),
            fetched_at: Instant::now(),
        });
    }

    let commands = convert_claude_commands(&init_resp.commands);
    let cwd_cache_key = normalize_cache_path_for(&spec.cwd, config.is_remote());
    if !commands.is_empty() {
        cached_commands.lock().insert(
            cwd_cache_key.clone(),
            CachedCommands {
                commands: commands.clone(),
                fetched_at: Instant::now(),
            },
        );
    }
    let non_builtin_skills: Vec<SkillItem> = init_resp
        .commands
        .iter()
        .filter(|entry| !entry.builtin)
        .filter_map(|entry| {
            let name = entry.name.trim().trim_start_matches('/');
            if name.is_empty() || name.starts_with("__") {
                return None;
            }
            let description = entry
                .menu_description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    entry
                        .description
                        .as_deref()
                        .and_then(|d| d.lines().map(str::trim).find(|l| !l.is_empty()))
                })
                .map(ToString::to_string);
            let input_hint = entry
                .argument_hint
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            Some(SkillItem {
                name: name.to_string(),
                description,
                source: Some("project".to_string()),
                enabled: true,
                input_hint,
            })
        })
        .collect();
    if !non_builtin_skills.is_empty() {
        let mut inv = cached_inventory.lock();
        inv.init_skills_by_cwd
            .insert(cwd_cache_key, non_builtin_skills.clone());
        inv.latest_init_skills = non_builtin_skills;
    }

    let active_model_id = spec
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| models.iter().find(|m| m.is_default).map(|m| m.id.clone()))
        .or_else(|| active_for_catalog.map(ToString::to_string));

    let provider_session_id = init_resp
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| match resume_mode {
            ResumeMode::Fresh { session_id } => session_id.clone(),
            ResumeMode::Resume { session_id } => session_id.clone(),
            ResumeMode::Fork { source_session_id } => {
                format!("{FORK_SESSION_PREFIX}{source_session_id}")
            }
        });

    {
        let mut guard = shared.lock();
        guard.current_mode = initial_mode.to_string();
        guard
            .mapper
            .set_active_model(active_for_catalog.or(active_model_id.as_deref()));
        guard.flush_startup(
            provider_session_id.clone(),
            models,
            active_model_id.clone(),
            commands,
        );
    }

    Ok(InitializedSessionData {
        provider_session_id,
        active_model_id,
        active_effort: spec.effort.clone(),
    })
}

struct ClaudeSessionRuntime {
    mode: String,
    model_id: Option<String>,
    effort: Option<Effort>,
}

/// Active Braid [`ProviderSession`] backed by a dedicated Claude Code `stream-json` subprocess.
pub struct ClaudeSession {
    session_id: String,
    spec: SessionSpec,
    transport_slot: Arc<LiveTransportSlot>,
    shared: Arc<Mutex<SessionSharedState>>,
    runtime: Mutex<ClaudeSessionRuntime>,
}

impl ClaudeSession {
    fn active_transport(&self) -> Result<ClaudeTransport> {
        let transport = self.transport_slot.current().ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!(
                    "Claude Code session `{}` has already shut down",
                    self.session_id
                ),
            )
        })?;
        if transport.is_closed() {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!(
                    "Claude Code process backing session `{}` is closed",
                    self.session_id
                ),
            ));
        }
        Ok(transport)
    }

    fn deny_all_pending_permissions(&self, transport: &ClaudeTransport, reason: &str) {
        let (pending_perms, pending_qs): (Vec<PendingPermission>, Vec<PendingQuestion>) = {
            let mut state = self.shared.lock();
            let perms = state.pending_permissions.drain().map(|(_, v)| v).collect();
            let qs = state.pending_questions.drain().map(|(_, v)| v).collect();
            (perms, qs)
        };
        for item in pending_perms {
            let _ = transport.send_raw(item.build_deny_reply(reason));
        }
        for item in pending_qs {
            let _ = transport.send_raw(item.build_deny_reply(reason));
        }
    }
}

#[async_trait]
impl ProviderSession for ClaudeSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let transport = self.active_transport()?;
        let claude_content = content_blocks_to_claude_content(&content);

        {
            let mut state = self.shared.lock();
            if state.active_turn_id.is_some() {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!(
                        "Claude Code session `{}` already has an active turn",
                        self.session_id
                    ),
                ));
            }
            state.active_turn_id = Some(turn_id.clone());
            state.turn_started_at = Some(Instant::now());
            state.cancel_requested = false;
            state.mapper.begin_turn();
            state.emit(
                Some(turn_id.clone()),
                TaskEvent::TurnStarted {
                    turn_id: turn_id.clone(),
                    content,
                },
            );
        }

        if let Err(err) = transport.send_user_message(claude_content) {
            let mut state = self.shared.lock();
            if state.active_turn_id.as_deref() == Some(turn_id.as_str()) {
                state.active_turn_id = None;
                state.turn_started_at = None;
                state.cancel_requested = false;
            }
            return Err(BraidError::from(err));
        }

        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        let transport = self.active_transport()?;
        {
            let mut state = self.shared.lock();
            state.cancel_requested = true;
        }
        self.deny_all_pending_permissions(&transport, "用户取消了当前回合。");

        match transport
            .control_request("interrupt", Map::new(), Some(INTERRUPT_TIMEOUT))
            .await
        {
            Ok(_) => Ok(()),
            Err(err) => {
                warn!(
                    session_id = %self.session_id,
                    error = %err,
                    "Claude `interrupt` control request failed or timed out; terminating subprocess cleanly"
                );
                self.transport_slot.set(None);
                transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
                Ok(())
            }
        }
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
        let mut fields = Map::new();
        if trimmed.eq_ignore_ascii_case("default") {
            fields.insert("model".into(), Value::Null);
        } else {
            fields.insert("model".into(), Value::String(trimmed.to_string()));
        }

        let resp_val = match transport
            .control_request("set_model", fields, Some(CONTROL_TIMEOUT))
            .await
        {
            Ok(val) => val,
            Err(err) => {
                let braid_err = BraidError::from(err);
                let mut state = self.shared.lock();
                let turn_id = state.active_turn_id.clone();
                state.emit(
                    turn_id,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: format!(
                            "设置 Claude Code 模型 `{trimmed}` 失败，已保持当前模型：{braid_err}"
                        ),
                    },
                );
                return Err(braid_err);
            }
        };

        let resolved_model = resp_val
            .as_ref()
            .and_then(|v| {
                v.get("model")
                    .or_else(|| v.get("resolvedModel"))
                    .or_else(|| v.get("resolved_model"))
            })
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(trimmed)
            .to_owned();

        self.runtime.lock().model_id = Some(resolved_model.clone());
        {
            let mut state = self.shared.lock();
            state.current_model = Some(resolved_model.clone());
            state.mapper.set_active_model(Some(&resolved_model));
            let turn_id = state.active_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::ModelChanged {
                    model: resolved_model,
                },
            );
        }

        Ok(())
    }

    async fn set_mode(&self, mode: &str) -> Result<()> {
        let target_mode = normalize_mode(Some(mode)).to_string();
        if self.runtime.lock().mode == target_mode {
            return Ok(());
        }

        let transport = self.active_transport()?;
        let wire_mode = claude_permission_mode(Some(&target_mode), &self.spec.approval_policy);
        let mut fields = Map::new();
        fields.insert("mode".into(), Value::String(wire_mode.to_string()));

        let resp_val = match transport
            .control_request("set_permission_mode", fields, Some(CONTROL_TIMEOUT))
            .await
        {
            Ok(val) => val,
            Err(err) => {
                let braid_err = BraidError::from(err);
                let mut state = self.shared.lock();
                let turn_id = state.active_turn_id.clone();
                state.emit(
                    turn_id,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: format!(
                            "设置 Claude Code 模式 `{target_mode}` 失败，已保持当前模式：{braid_err}"
                        ),
                    },
                );
                return Err(braid_err);
            }
        };

        let confirmed_mode = resp_val
            .as_ref()
            .and_then(|v| v.get("mode"))
            .and_then(Value::as_str)
            .map(|m| normalize_mode(Some(m)).to_string())
            .unwrap_or(target_mode);

        self.runtime.lock().mode = confirmed_mode.clone();
        {
            let mut state = self.shared.lock();
            state.current_mode = confirmed_mode.clone();
            let turn_id = state.active_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::ModeChanged {
                    mode: confirmed_mode,
                },
            );
        }

        Ok(())
    }

    async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
        let transport = self.active_transport()?;
        let mut fields = Map::new();
        let requested = effort.as_ref().map_or("default", effort_to_claude_flag);
        let budget = Value::from(effort.as_ref().map(effort_to_max_thinking_tokens));
        fields.insert("max_thinking_tokens".into(), budget.clone());
        let resp_val = match transport
            .control_request("set_max_thinking_tokens", fields, Some(CONTROL_TIMEOUT))
            .await
        {
            Ok(val) => val,
            Err(err) => {
                let braid_err = BraidError::from(err);
                let mut state = self.shared.lock();
                let turn_id = state.active_turn_id.clone();
                state.emit(
                    turn_id,
                    TaskEvent::Notice {
                        level: NoticeLevel::Warning,
                        message: format!(
                            "设置 Claude Code 思考强度 `{requested}` 失败，已保持当前强度：{braid_err}"
                        ),
                    },
                );
                return Err(braid_err);
            }
        };

        let confirmed_budget = resp_val
            .as_ref()
            .and_then(|v| v.get("max_thinking_tokens"))
            .cloned()
            .unwrap_or(budget);

        // Live changes adjust a token budget, whereas a new session gets --effort.
        // Acknowledge the mapping only after Claude accepts the control request.
        self.runtime.lock().effort = effort;
        let mut state = self.shared.lock();
        let turn_id = state.active_turn_id.clone();
        state.emit(
            turn_id,
            TaskEvent::Notice {
                level: NoticeLevel::Info,
                message: format!(
                    "Claude Code · effort {requested} → max_thinking_tokens={confirmed_budget}"
                ),
            },
        );
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        let transport = self.active_transport()?;
        let pending = self
            .shared
            .lock()
            .pending_permissions
            .remove(request_id)
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Pending Claude permission request `{request_id}` not found"),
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
                    format!("Pending Claude question request `{request_id}` not found"),
                )
            })?;

        let reply = pending.build_reply(&answers, dismissed);
        transport.send_raw(reply).map_err(BraidError::from)?;
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        if let Some(transport) = self.transport_slot.current() {
            self.deny_all_pending_permissions(&transport, "会话正在关闭。");
            self.transport_slot.set(None);
            transport.shutdown(SESSION_SHUTDOWN_GRACE).await;
        }
        Ok(())
    }
}
