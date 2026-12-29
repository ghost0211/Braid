//! Antigravity CLI (`agy`) provider built on [`braid_acp::AcpProvider`].
//!
//! Implements [`AgyFlavor`] to connect Braid to `agy acp` (verified on `agy`
//! 1.5.24) with:
//! - Executable discovery, `--version`, and `agy models` login probing with
//!   model-family aggregation and caching
//! - Process-level launch parameters (`acp`, `--dangerously-skip-permissions`
//!   for [`ApprovalPolicy::FullAuto`], `--log-file` with automatic parent dir
//!   creation) compatible with ADR-001 shared process pooling
//! - Host environment sanitization stripping `AGY_*`, `ANTIGRAVITY_*`, and
//!   `JETSKI_*`
//! - Post-setup session configuration (`model`, `thought_level`, `mode`) with
//!   graceful degradation to [`TaskEvent::Notice`]
//! - Vendor-specific mapping of `update_steps` tool calls into
//!   [`TaskEvent::PlanUpdated`]

pub mod history;
pub mod launch;
pub mod mapping;
pub mod models;
pub mod probe;
mod usage;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use braid_acp::provider::{ExternalSessionSource, ResolvedAcpSession};
use braid_acp::types::SessionConfigOption;
use braid_acp::{
    AcpConnection, AcpError, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProcessPool, AcpProvider,
    JSONRPC_RESOURCE_NOT_FOUND,
};
use braid_core::error::{BraidError, Result};
use braid_core::provider::SessionSpec;
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, Effort, ModelInfo, NoticeLevel, ProviderId, ProviderInfo, ProviderUsage,
    SlashCommand, TaskEvent,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use tracing::{debug, warn};

use crate::launch::{
    build_launch, build_launch_with_app_data_dir, collect_host_env_remove, default_braid_log_dir,
};
use crate::mapping::map_extra_update;
use crate::models::{effort_to_agy_value, split_model_and_effort};
use crate::probe::{fetch_agy_models, find_agy_executable, probe_agy};
use crate::usage::fetch_agy_usage;

/// Stable Braid provider identifier for Antigravity CLI.
pub const PROVIDER_ID: &str = "agy";

/// User-facing display name for Antigravity CLI.
pub const DISPLAY_NAME: &str = "Antigravity";

/// Default ACP mode used for [`ApprovalPolicy::Ask`] and [`ApprovalPolicy::FullAuto`].
pub const MODE_DEFAULT: &str = "default";

/// ACP mode used for [`ApprovalPolicy::AutoEdit`].
pub const MODE_ACCEPT_EDITS: &str = "accept-edits";

/// ACP mode for planning before execution.
pub const MODE_PLAN: &str = "plan";

/// Maximum time to wait for `available_commands_update` during a cold token-free probe.
const COMMAND_PROBE_TIMEOUT: Duration = Duration::from_millis(2200);

/// TTL for cached `agy` slash commands before a cold probe is allowed to re-run.
const COMMAND_CACHE_TTL: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Default)]
struct AgyCommandCache {
    by_cwd: HashMap<String, (Vec<SlashCommand>, Instant)>,
    latest: Option<(Vec<SlashCommand>, Instant)>,
}

fn cwd_cache_key(cwd: Option<&Path>, remote: bool) -> String {
    match cwd {
        None => "__global__".to_owned(),
        Some(path) => {
            let trimmed = path
                .to_string_lossy()
                .trim_end_matches(|ch| ch == '/' || (!remote && ch == '\\'))
                .to_owned();
            if cfg!(windows) && !remote {
                trimmed.to_ascii_lowercase()
            } else {
                trimmed
            }
        }
    }
}

/// Convenience alias for an [`AcpProvider`] configured with [`AgyFlavor`].
pub type AgyProvider = AcpProvider<AgyFlavor>;

/// Configuration options for [`AgyFlavor`].
#[derive(Debug, Clone, Default)]
pub struct AgyConfig {
    /// Optional explicit path (or command name) to the `agy` executable.
    pub executable: Option<PathBuf>,
    remote: Option<Ssh>,
    /// Optional directory where `agy acp --log-file` logs are written.
    /// Defaults to Braid's log directory (`%APPDATA%\Braid\logs` on Windows).
    pub log_dir: Option<PathBuf>,
    /// Additional process-level CLI arguments appended to `agy acp`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `agy`.
    pub env: Vec<(String, String)>,
    /// Optional override for Antigravity Desktop `--app-data-dir` discovery.
    ///
    /// - `None`: auto-detect `~/.gemini/antigravity` (or `BRAID_AGY_DESKTOP_APP_DATA_DIR`).
    /// - `Some("")`: disable Antigravity Desktop external session discovery.
    /// - `Some(value)`: enable with `--app-data-dir <value>` (absolute paths must exist).
    pub desktop_app_data_dir: Option<String>,
}

impl AgyConfig {
    /// Returns `true` when this configuration targets a remote SSH host.
    pub fn is_remote(&self) -> bool {
        self.remote.is_some()
    }

    /// Configures this adapter to run using the specified SSH transport.
    pub fn with_ssh(mut self, ssh: Ssh) -> Self {
        self.remote = Some(ssh);
        self
    }

    fn ssh_program(&self) -> Option<&str> {
        self.remote
            .as_ref()
            .map(|ssh| ssh.host().agy_command.as_deref().unwrap_or("agy"))
    }

    fn resolved_executable(&self) -> Option<PathBuf> {
        self.ssh_program()
            .map(PathBuf::from)
            .or_else(|| find_agy_executable(self.executable.as_deref()))
    }

    /// Creates an [`AgyConfig`] using auto-discovery and default Braid log paths.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets an explicit `agy` executable path (or command name).
    pub fn with_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        self.executable = Some(executable.into());
        self
    }

    /// Sets the directory for `agy acp --log-file` output.
    pub fn with_log_dir(mut self, log_dir: impl Into<PathBuf>) -> Self {
        self.log_dir = Some(log_dir.into());
        self
    }

    /// Sets extra process-level arguments appended to `agy acp`.
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    /// Sets extra environment variables passed to `agy`.
    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    /// Overrides Antigravity Desktop `--app-data-dir` discovery (pass `""` to disable).
    pub fn with_desktop_app_data_dir(mut self, dir: impl Into<String>) -> Self {
        self.desktop_app_data_dir = Some(dir.into());
        self
    }
}

/// [`AcpFlavor`] implementation for Antigravity CLI (`agy`).
pub struct AgyFlavor {
    id: String,
    display_name: String,
    config: RwLock<AgyConfig>,
    cached_models: Mutex<Option<Vec<ModelInfo>>>,
    cached_commands: Mutex<AgyCommandCache>,
    auth_source: RwLock<Option<String>>,
    command_probe_lock: tokio::sync::Mutex<()>,
}

impl Default for AgyFlavor {
    fn default() -> Self {
        Self::new()
    }
}

impl AgyFlavor {
    /// Creates an [`AgyFlavor`] with default auto-discovery configuration.
    pub fn new() -> Self {
        Self::with_config(AgyConfig::default())
    }

    /// Creates an [`AgyFlavor`] with custom [`AgyConfig`].
    pub fn with_config(config: AgyConfig) -> Self {
        Self {
            id: config
                .remote
                .as_ref()
                .map(|ssh| format!("ssh:{}:agy", ssh.host().id))
                .unwrap_or_else(|| PROVIDER_ID.into()),
            display_name: config
                .remote
                .as_ref()
                .map(|ssh| format!("{DISPLAY_NAME} · {}", ssh.host().name))
                .unwrap_or_else(|| DISPLAY_NAME.into()),
            config: RwLock::new(config),
            cached_models: Mutex::new(None),
            cached_commands: Mutex::new(AgyCommandCache::default()),
            auth_source: RwLock::new(None),
            command_probe_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// Returns a snapshot of this flavor's current configuration.
    pub fn config(&self) -> AgyConfig {
        self.config.read().clone()
    }

    /// Replaces this flavor's runtime configuration and clears cached models and commands.
    pub fn set_config(&self, config: AgyConfig) {
        *self.config.write() = config;
        self.clear_model_cache();
        self.clear_command_cache();
    }

    /// Returns cached models populated by a previous [`Self::probe`] or
    /// [`Self::list_models`] call, if any.
    pub fn cached_models(&self) -> Option<Vec<ModelInfo>> {
        self.cached_models.lock().clone()
    }

    /// Clears the in-memory model cache so the next `list_models` re-queries `agy models`.
    pub fn clear_model_cache(&self) {
        *self.cached_models.lock() = None;
    }

    /// Clears the in-memory slash command cache.
    pub fn clear_command_cache(&self) {
        let mut cache = self.cached_commands.lock();
        cache.by_cwd.clear();
        cache.latest = None;
    }

    fn lookup_cached_commands(&self, cwd: Option<&Path>) -> Option<Vec<SlashCommand>> {
        let key = cwd_cache_key(cwd, self.config.read().remote.is_some());
        let cache = self.cached_commands.lock();
        if let Some((cmds, at)) = cache.by_cwd.get(&key)
            && at.elapsed() < COMMAND_CACHE_TTL
            && !cmds.is_empty()
        {
            return Some(cmds.clone());
        }
        if let Some((cmds, at)) = cache.latest.as_ref()
            && at.elapsed() < COMMAND_CACHE_TTL
            && !cmds.is_empty()
        {
            return Some(cmds.clone());
        }
        None
    }

    fn store_cached_commands(&self, cwd: Option<&Path>, commands: &[SlashCommand]) {
        if commands.is_empty() {
            return;
        }
        let now = Instant::now();
        let owned = commands.to_vec();
        let mut cache = self.cached_commands.lock();
        cache.by_cwd.insert(
            cwd_cache_key(cwd, self.config.read().remote.is_some()),
            (owned.clone(), now),
        );
        cache.latest = Some((owned, now));
    }

    /// Bypasses cache, runs `agy models`, and updates the in-memory model cache.
    pub async fn refresh_models(&self) -> Result<Vec<ModelInfo>> {
        let config = self.config();
        let models = fetch_agy_models(&config).await?;
        *self.cached_models.lock() = Some(models.clone());
        Ok(models)
    }
}

/// Creates a default [`AgyProvider`] using auto-discovery and default shared pool settings.
pub fn agy_provider() -> AgyProvider {
    AcpProvider::new(AgyFlavor::new())
}

/// Creates an [`AgyProvider`] with custom [`AgyConfig`] and [`AcpPoolConfig`].
pub fn agy_provider_with_config(config: AgyConfig, pool_config: AcpPoolConfig) -> AgyProvider {
    AcpProvider::with_pool_config(AgyFlavor::with_config(config), pool_config)
}

/// Creates an [`AgyProvider`] backed by a shared external [`AcpProcessPool`].
pub fn agy_provider_with_pool(config: AgyConfig, pool: AcpProcessPool) -> AgyProvider {
    AcpProvider::with_pool(AgyFlavor::with_config(config), pool)
}

/// Resolves the ACP mode that should be applied in `configure_session` for a [`SessionSpec`].
///
/// Mapping:
/// - [`ApprovalPolicy::Ask`]: uses `spec.mode` when explicitly provided (e.g. `"plan"`),
///   otherwise `"default"`.
/// - [`ApprovalPolicy::AutoEdit`]: maps to `"accept-edits"` unless `spec.mode` explicitly
///   requests `"plan"`.
/// - [`ApprovalPolicy::FullAuto`]: permission skipping is handled by `--dangerously-skip-permissions`
///   at process launch; uses `spec.mode` when provided, otherwise `"default"`.
pub fn target_mode_for_spec(spec: &SessionSpec) -> &str {
    let explicit_mode = spec
        .mode
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());

    match spec.approval_policy {
        ApprovalPolicy::Ask => explicit_mode.unwrap_or(MODE_DEFAULT),
        ApprovalPolicy::AutoEdit => match explicit_mode {
            Some(MODE_PLAN) => MODE_PLAN,
            _ => MODE_ACCEPT_EDITS,
        },
        ApprovalPolicy::FullAuto => explicit_mode.unwrap_or(MODE_DEFAULT),
    }
}

/// Emits a structured info notice when `agy` accepts a `thought_level` update
/// but reports a different active value in `configOptions` (e.g. silent clamping).
fn report_agy_effort_mapping(
    conn: &AcpConnection,
    session_id: &str,
    requested: &str,
    response: &[SessionConfigOption],
) {
    let observed = response
        .iter()
        .find(|option| option.effective_category() == "thought_level")
        .and_then(SessionConfigOption::current_value_str)
        .filter(|value| !value.is_empty());
    if let Some(observed) = observed
        && !requested.eq_ignore_ascii_case(observed)
    {
        conn.emit_notice(
            session_id,
            NoticeLevel::Info,
            format!("agy · effort {requested} → {observed}"),
        );
    }
}

#[async_trait]
impl AcpFlavor for AgyFlavor {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn supports_external_sessions(&self) -> bool {
        self.config().remote.is_none()
    }

    fn external_session_timestamp(&self, timestamp: &str) -> Option<i64> {
        history::timestamp_ms(timestamp)
    }

    fn external_session_sources(&self, spec: &SessionSpec) -> Vec<ExternalSessionSource> {
        let config = self.config();
        if config.remote.is_some() {
            return Vec::new();
        }
        let env_remove = collect_host_env_remove();
        let mut sources = vec![ExternalSessionSource {
            source_id: Some(history::SOURCE_ANTIGRAVITY_CLI.to_string()),
            pool_key_suffix: "history".to_string(),
            session_id_prefix: None,
            launch: build_launch(&config, spec),
            env_remove: env_remove.clone(),
        }];
        if let Some(desktop_dir) = history::detect_desktop_app_data_dir(&config, &spec.extra_args) {
            sources.push(ExternalSessionSource {
                source_id: Some(history::SOURCE_ANTIGRAVITY_DESKTOP.to_string()),
                pool_key_suffix: "history:desktop".to_string(),
                session_id_prefix: Some(history::DESKTOP_SESSION_PREFIX.to_string()),
                launch: build_launch_with_app_data_dir(&config, spec, &desktop_dir),
                env_remove,
            });
        }
        sources
    }

    fn resolve_session(
        &self,
        spec: &SessionSpec,
        provider_session_id: &str,
    ) -> Result<ResolvedAcpSession> {
        let config = self.config();
        let env_remove = collect_host_env_remove();
        if config.remote.is_none()
            && let Some(raw_id) = history::strip_desktop_session_prefix(provider_session_id)
        {
            if raw_id.trim().is_empty() {
                return Err(BraidError::new("invalid_input", "桌面版会话 ID 不能为空"));
            }
            let desktop_dir = history::desktop_app_data_dir_for_session(&config);
            return Ok(ResolvedAcpSession {
                wire_session_id: raw_id.to_string(),
                id_prefix: Some(history::DESKTOP_SESSION_PREFIX.to_string()),
                live_pool_suffix: Some("desktop".to_string()),
                history_pool_suffix: "history:desktop".to_string(),
                launch: build_launch_with_app_data_dir(&config, spec, &desktop_dir),
                env_remove,
            });
        }
        Ok(ResolvedAcpSession {
            wire_session_id: provider_session_id.to_string(),
            id_prefix: None,
            live_pool_suffix: None,
            history_pool_suffix: "history".to_string(),
            launch: build_launch(&config, spec),
            env_remove,
        })
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        let config = self.config();
        build_launch(&config, spec)
    }

    fn env_remove(&self, _spec: &SessionSpec) -> Vec<String> {
        collect_host_env_remove()
    }

    async fn probe(&self) -> ProviderInfo {
        let config = self.config();
        let mut outcome = probe_agy(&config).await;
        if let Some(models) = outcome.models {
            *self.cached_models.lock() = Some(models);
        }
        *self.auth_source.write() = if outcome.info.status == braid_protocol::ProviderStatus::Ready
        {
            Some("Antigravity 账号".to_owned())
        } else {
            None
        };
        outcome.info.capabilities.usage = true;
        outcome.info.id = self.id();
        outcome.info.display_name = self.display_name.clone();
        if config.remote.is_some() {
            use braid_protocol::ProviderStatus;
            match outcome.info.status {
                ProviderStatus::NotLoggedIn => {
                    outcome.info.status_detail = Some("请在远端终端完成 agy 登录后重试。".into())
                }
                ProviderStatus::NotInstalled => {
                    outcome.info.status_detail =
                        Some("请在远端安装 agy，或在 SSH 主机设置中填写 CLI 的绝对路径。".into())
                }
                _ => {}
            }
        }
        outcome.info
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        if let Some(cached) = self.cached_models.lock().clone() {
            return Ok(cached);
        }
        self.refresh_models().await
    }

    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.refresh_models().await
    }

    async fn list_commands(
        &self,
        pool: &AcpProcessPool,
        cwd: Option<&Path>,
    ) -> Result<Vec<SlashCommand>> {
        if let Some(cached) = self.lookup_cached_commands(cwd) {
            return Ok(cached);
        }

        // Serialize cold probes so concurrent requests share a single `session/new`.
        let _probe_guard = self.command_probe_lock.lock().await;
        if let Some(cached) = self.lookup_cached_commands(cwd) {
            return Ok(cached);
        }

        let config = self.config();
        if config.resolved_executable().is_none() {
            debug!("Skipping agy slash-command probe because agy executable was not found");
            return Ok(Vec::new());
        }

        let probe_cwd = cwd
            .filter(|dir| config.remote.is_some() || dir.exists())
            .map(Path::to_path_buf);
        let probe_cwd = match (probe_cwd, config.remote.as_ref()) {
            (Some(cwd), _) => cwd,
            (None, Some(ssh)) => match ssh.test().await.remote_home {
                Some(home) => PathBuf::from(home),
                None => return Ok(Vec::new()),
            },
            (None, None) => std::env::temp_dir(),
        };

        let lease = if let Some(existing) = pool.try_acquire_any_live(&self.id).await {
            existing
        } else {
            let log_dir = config.log_dir.clone().unwrap_or_else(default_braid_log_dir);
            let probe_log_path = log_dir.join("agy-command-probe.jsonl");
            let spec = SessionSpec {
                task_id: "__agy_command_probe__".into(),
                cwd: probe_cwd.clone(),
                additional_dirs: Vec::new(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                extra_args: Vec::new(),
                env: Vec::new(),
                raw_log_path: probe_log_path.clone(),
            };
            let launch = build_launch(&config, &spec);
            let env_remove = collect_host_env_remove();
            let spawn_cwd = std::env::temp_dir();
            match pool
                .acquire(
                    &self.id,
                    &launch,
                    &env_remove,
                    &spec.task_id,
                    &spawn_cwd,
                    &probe_log_path,
                )
                .await
            {
                Ok(lease) => lease,
                Err(err) => {
                    warn!(error = %err, "Failed to acquire pooled agy process for command probe");
                    return Ok(Vec::new());
                }
            }
        };

        let result = lease
            .connection()
            .probe_available_commands(&probe_cwd, COMMAND_PROBE_TIMEOUT)
            .await;
        lease.release();

        match result {
            Ok(commands) => {
                self.store_cached_commands(cwd, &commands);
                Ok(commands)
            }
            Err(err) => {
                warn!(error = %err, "agy lightweight command probe failed");
                Ok(Vec::new())
            }
        }
    }

    fn on_commands_available(&self, cwd: Option<&Path>, commands: &[SlashCommand]) {
        self.store_cached_commands(cwd, commands);
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        fetch_agy_usage(&self.config()).await.map(Some)
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        let result = probe::update_agy(&self.config()).await;
        self.clear_model_cache();
        self.clear_command_cache();
        result
    }

    fn auth_source(&self) -> Option<String> {
        self.auth_source.read().clone()
    }

    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        let result = probe::logout_agy(&self.config()).await;
        self.clear_model_cache();
        self.clear_command_cache();
        *self.auth_source.write() = None;
        result
    }

    async fn configure_session(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        spec: &SessionSpec,
    ) -> Result<()> {
        // 1. Model (accepts both family IDs like `gemini-4-hydrogen` and flat IDs like `gemini-4-hydrogen-low`).
        let (raw_model, model_family, embedded_effort) = match spec
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            Some(raw) => {
                let (family, eff) = split_model_and_effort(raw);
                (Some(raw), Some(family), eff)
            }
            None => (None, None, None),
        };
        let effective_effort = spec.effort.clone().or(embedded_effort);

        if let Some(family) = model_family {
            debug!(session_id = %session_id, model = %family, "Configuring agy session model");
            if let Err(err) = conn.set_config_option(session_id, "model", family).await {
                let fallback_id = raw_model.unwrap_or(family);
                if let Err(fallback_err) = conn.set_model(session_id, fallback_id).await {
                    warn!(
                        session_id = %session_id,
                        model = %fallback_id,
                        error = %err,
                        fallback_error = %fallback_err,
                        "Failed to configure agy model; degrading to Notice"
                    );
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!("设置 agy 模型 `{fallback_id}` 失败，已保持默认模型：{err}"),
                    );
                }
            }
        }

        // 2. Thought level / reasoning effort.
        if let Some(effort) = effective_effort {
            let level = effort_to_agy_value(&effort);
            debug!(
                session_id = %session_id,
                thought_level = %level,
                "Configuring agy session thought_level"
            );
            match conn
                .set_config_option(session_id, "thought_level", level)
                .await
            {
                Ok(res) => report_agy_effort_mapping(conn, session_id, level, &res.config_options),
                Err(err) => {
                    warn!(
                        session_id = %session_id,
                        thought_level = %level,
                        error = %err,
                        "Failed to configure agy thought_level; degrading to Notice"
                    );
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!("设置 agy 思考强度 `{level}` 失败，已保持当前强度：{err}"),
                    );
                }
            }
        }

        // 3. Mode & approval policy mapping.
        // Prefer `session/set_config_option("mode", ...)` because agy synchronously returns the
        // updated `configOptions` in the RPC response (so `SessionStarted.current_mode` reflects
        // the configured mode immediately), falling back to `session/set_mode`.
        let target_mode = target_mode_for_spec(spec);
        debug!(
            session_id = %session_id,
            mode = %target_mode,
            policy = ?spec.approval_policy,
            "Configuring agy session mode"
        );
        if let Err(err) = conn
            .set_config_option(session_id, "mode", target_mode)
            .await
            && let Err(fallback_err) = conn.set_mode(session_id, target_mode).await
        {
            warn!(
                session_id = %session_id,
                mode = %target_mode,
                error = %err,
                fallback_error = %fallback_err,
                "Failed to configure agy mode; degrading to Notice"
            );
            conn.emit_notice(
                session_id,
                NoticeLevel::Warning,
                format!("设置 agy 模式 `{target_mode}` 失败，已保持默认模式：{fallback_err}"),
            );
        }

        Ok(())
    }

    async fn set_model(&self, conn: &AcpConnection, session_id: &str, model: &str) -> Result<()> {
        let trimmed = model.trim();
        let (family, embedded_effort) = split_model_and_effort(trimmed);

        // Prefer `session/set_config_option("model", family)` + optional `thought_level`,
        // falling back to legacy `session/set_model(trimmed)` if needed.
        match conn.set_config_option(session_id, "model", family).await {
            Ok(_) => {
                if let Some(effort) = embedded_effort {
                    let level = effort_to_agy_value(&effort);
                    match conn
                        .set_config_option(session_id, "thought_level", level)
                        .await
                    {
                        Ok(res) => {
                            report_agy_effort_mapping(conn, session_id, level, &res.config_options);
                        }
                        Err(err) => {
                            conn.emit_notice(
                                session_id,
                                NoticeLevel::Warning,
                                format!("设置 agy 思考强度 `{level}` 失败，已保持当前强度：{err}"),
                            );
                            return Err(err);
                        }
                    }
                }
                Ok(())
            }
            Err(_) => {
                if let Err(err) = conn.set_model(session_id, trimmed).await {
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!("设置 agy 模型 `{trimmed}` 失败，已保持当前模型：{err}"),
                    );
                    return Err(err);
                }
                Ok(())
            }
        }
    }

    async fn set_mode(&self, conn: &AcpConnection, session_id: &str, mode: &str) -> Result<()> {
        let trimmed = mode.trim();
        match conn.set_mode(session_id, trimmed).await {
            Ok(()) => Ok(()),
            Err(_) => match conn.set_config_option(session_id, "mode", trimmed).await {
                Ok(_) => Ok(()),
                Err(err) => {
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!("设置 agy 模式 `{trimmed}` 失败，已保持当前模式：{err}"),
                    );
                    Err(err)
                }
            },
        }
    }

    async fn set_effort(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        effort: Option<Effort>,
    ) -> Result<()> {
        let config_options = conn.session_config_options(session_id);
        let effort_opt = config_options
            .iter()
            .find(|option| option.effective_category() == "thought_level");
        let effort_config_id = effort_opt
            .map(|option| option.id.as_str())
            .unwrap_or("thought_level");
        let level = if let Some(effort) = &effort {
            effort_to_agy_value(effort)
        } else if effort_opt.is_some_and(|option| {
            option
                .flat_options()
                .iter()
                .any(|item| item.value.eq_ignore_ascii_case("default"))
        }) {
            "default"
        } else {
            // Preserve the preference for the next launch without sending an unsupported value.
            conn.emit_notice(
                session_id,
                NoticeLevel::Warning,
                "agy · effort default → unchanged",
            );
            return Ok(());
        };
        debug!(
            session_id = %session_id,
            config_id = %effort_config_id,
            thought_level = %level,
            "Updating agy session thought_level"
        );
        match conn
            .set_config_option(session_id, effort_config_id, level)
            .await
        {
            Ok(res) => {
                report_agy_effort_mapping(conn, session_id, level, &res.config_options);
                Ok(())
            }
            Err(err) => {
                conn.emit_notice(
                    session_id,
                    NoticeLevel::Warning,
                    format!("设置 agy 思考强度 `{level}` 失败，已保持当前强度：{err}"),
                );
                Err(err)
            }
        }
    }

    fn extra_mapping(&self, update: &Value) -> Vec<TaskEvent> {
        map_extra_update(update)
    }

    fn map_acp_error(&self, operation: &str, err: AcpError) -> BraidError {
        if matches!(
            operation,
            "session/load" | "session/resume" | "session/fork"
        ) && let AcpError::Rpc {
            code: JSONRPC_RESOURCE_NOT_FOUND,
            message,
            ..
        } = &err
        {
            return BraidError::new(
                BraidError::NOT_FOUND,
                format!(
                    "无法加载此 Antigravity 会话（-32002）：该会话可能来自其他端（如 Antigravity 桌面端）或不同的 `--app-data-dir` 目录。请新建会话，或在启动参数中指定对应的 `--app-data-dir` 后导入重试。原始信息：{message}"
                ),
            );
        }
        BraidError::from(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec_with(policy: ApprovalPolicy, mode: Option<&str>) -> SessionSpec {
        SessionSpec {
            task_id: "task-1".into(),
            cwd: PathBuf::from("."),
            additional_dirs: Vec::new(),
            model: None,
            mode: mode.map(ToString::to_string),
            effort: None,
            approval_policy: policy,
            extra_args: vec![],
            env: vec![],
            raw_log_path: PathBuf::from("raw.jsonl"),
        }
    }

    #[test]
    fn maps_approval_policies_and_explicit_modes() {
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::Ask, None)),
            MODE_DEFAULT
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::Ask, Some("plan"))),
            MODE_PLAN
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::AutoEdit, None)),
            MODE_ACCEPT_EDITS
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::AutoEdit, Some("default"))),
            MODE_ACCEPT_EDITS
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::AutoEdit, Some("plan"))),
            MODE_PLAN
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::FullAuto, None)),
            MODE_DEFAULT
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::FullAuto, Some("plan"))),
            MODE_PLAN
        );
    }

    #[test]
    fn set_config_updates_launch_and_clears_model_cache() {
        let flavor = AgyFlavor::new();
        *flavor.cached_models.lock() = Some(vec![ModelInfo {
            id: "test-model".into(),
            display_name: "Test".into(),
            efforts: vec![],
            is_default: true,
        }]);

        let dir = tempfile::tempdir().unwrap();
        let custom_exe = dir.path().join("custom-agy.exe");
        flavor.set_config(
            AgyConfig::new()
                .with_executable(&custom_exe)
                .with_log_dir(dir.path())
                .with_extra_args(vec!["--verbose".into()])
                .with_env(vec![("BRAID_TEST".into(), "1".into())]),
        );

        assert!(flavor.cached_models().is_none());
        let launch = flavor.launch(&spec_with(ApprovalPolicy::Ask, None));
        assert_eq!(launch.program, custom_exe);
        assert!(launch.args.iter().any(|arg| arg == "--verbose"));
        assert_eq!(
            launch.env,
            vec![
                ("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()),
                ("BRAID_TEST".into(), "1".into()),
            ]
        );
    }

    #[test]
    fn resolves_cli_and_desktop_sources_and_session_routes() {
        let dir = tempfile::tempdir().unwrap();
        let flavor = AgyFlavor::with_config(
            AgyConfig::new()
                .with_executable(dir.path().join("fake-agy.exe"))
                .with_log_dir(dir.path())
                .with_desktop_app_data_dir("antigravity"),
        );
        let spec = spec_with(ApprovalPolicy::Ask, None);

        let sources = flavor.external_session_sources(&spec);
        assert_eq!(sources.len(), 2);
        assert_eq!(
            sources[0].source_id.as_deref(),
            Some(history::SOURCE_ANTIGRAVITY_CLI)
        );
        assert_eq!(sources[0].session_id_prefix, None);
        assert!(
            !sources[0]
                .launch
                .args
                .iter()
                .any(|arg| arg == "--app-data-dir")
        );

        assert_eq!(
            sources[1].source_id.as_deref(),
            Some(history::SOURCE_ANTIGRAVITY_DESKTOP)
        );
        assert_eq!(
            sources[1].session_id_prefix.as_deref(),
            Some(history::DESKTOP_SESSION_PREFIX)
        );
        assert!(
            sources[1]
                .launch
                .args
                .windows(2)
                .any(|w| w == ["--app-data-dir", "antigravity"])
        );

        let desktop_route = flavor
            .resolve_session(&spec, "desktop:raw-uuid-42")
            .unwrap();
        assert_eq!(desktop_route.wire_session_id, "raw-uuid-42");
        assert_eq!(
            desktop_route.encode_provider_session_id("raw-uuid-42"),
            "desktop:raw-uuid-42"
        );
        assert_eq!(desktop_route.live_pool_suffix.as_deref(), Some("desktop"));
        assert_eq!(desktop_route.history_pool_suffix, "history:desktop");
        assert!(
            desktop_route
                .launch
                .args
                .windows(2)
                .any(|w| w == ["--app-data-dir", "antigravity"])
        );

        let cli_route = flavor.resolve_session(&spec, "cli-uuid-99").unwrap();
        assert_eq!(cli_route.wire_session_id, "cli-uuid-99");
        assert_eq!(
            cli_route.encode_provider_session_id("cli-uuid-99"),
            "cli-uuid-99"
        );
        assert_eq!(cli_route.live_pool_suffix, None);
        assert_eq!(cli_route.history_pool_suffix, "history");
        assert!(
            !cli_route
                .launch
                .args
                .iter()
                .any(|arg| arg == "--app-data-dir")
        );

        assert!(flavor.resolve_session(&spec, "desktop:").is_err());
    }

    #[tokio::test]
    async fn list_models_fresh_bypasses_cached_models() {
        use braid_core::provider::Provider;

        let dir = tempfile::tempdir().unwrap();
        let data_file = dir.path().join("models.tsv");
        std::fs::write(
            &data_file,
            "gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n",
        )
        .unwrap();

        #[cfg(windows)]
        let fake_exe = {
            let script = dir.path().join("fake-agy.cmd");
            std::fs::write(
                &script,
                format!(
                    "@echo off\r\nif \"%1\"==\"models\" type \"{}\"\r\n",
                    data_file.display()
                ),
            )
            .unwrap();
            script
        };

        #[cfg(not(windows))]
        let fake_exe = {
            use std::os::unix::fs::PermissionsExt;
            let script = dir.path().join("fake-agy.sh");
            std::fs::write(
                &script,
                format!(
                    "#!/bin/sh\nif [ \"$1\" = \"models\" ]; then cat \"{}\"; fi\n",
                    data_file.display()
                ),
            )
            .unwrap();
            let mut perms = std::fs::metadata(&script).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&script, perms).unwrap();
            script
        };

        let provider = agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&fake_exe)
                .with_log_dir(dir.path()),
            AcpPoolConfig::default(),
        );

        let initial = provider.list_models().await.unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].id, "gemini-4-neon");

        // Update TSV on disk: cached `list_models()` still returns old snapshot.
        std::fs::write(
            &data_file,
            "claude-opus-5-5-high\tClaude Opus 5.5 (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n",
        )
        .unwrap();
        let cached = provider.list_models().await.unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].id, "gemini-4-neon");

        // `list_models_fresh()` bypasses internal cache and updates it with new models.
        let fresh = provider.list_models_fresh().await.unwrap();
        assert_eq!(fresh.len(), 2);
        assert_eq!(fresh[0].id, "claude-opus-5-5");
        assert_eq!(fresh[1].id, "gemini-pro-orchestrator");

        let after = provider.list_models().await.unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].id, "claude-opus-5-5");
    }

    #[test]
    fn maps_agy_32002_cross_surface_session_error_to_friendly_message() {
        let flavor = AgyFlavor::new();
        for op in ["session/load", "session/resume", "session/fork"] {
            let err = flavor.map_acp_error(
                op,
                AcpError::Rpc {
                    code: JSONRPC_RESOURCE_NOT_FOUND,
                    message: "session belongs to desktop surface".into(),
                    data: None,
                },
            );
            assert_eq!(err.code, BraidError::NOT_FOUND);
            assert!(err.message.contains("-32002"));
            assert!(err.message.contains("桌面端"));
            assert!(err.message.contains("--app-data-dir"));
            assert!(err.message.contains("session belongs to desktop surface"));
        }

        let other = flavor.map_acp_error(
            "session/load",
            AcpError::Rpc {
                code: -32603,
                message: "internal boom".into(),
                data: None,
            },
        );
        assert_eq!(other.code, BraidError::INTERNAL);
        assert!(other.message.contains("internal boom"));
    }
}
