//! OpenCode CLI (`opencode acp`) provider built on [`braid_acp::AcpProvider`].
//!
//! Implements [`OpenCodeFlavor`] to connect Braid to `opencode acp` (verified on
//! `opencode v2.4.5`) with:
//! - Executable discovery (`opencode.cmd` / `opencode.exe` / `opencode.bat` and
//!   custom paths, with Windows npm shim unwrapping), `--version`, and
//!   `opencode models` probing without creating empty sessions
//! - Short-TTL model catalog caching enriched from live ACP `configOptions`
//! - Process-level `opencode acp` launch compatible with ADR-001 shared process pooling
//! - Session configuration and live switching for `model`, `effort` (`thought_level`:
//!   `low`/`high`/`max`/`default`), and `mode` (`build`/`plan`) with graceful Notice
//!   degradation
//! - Native `session/fork` and local external session history import (`session/list` +
//!   `session/load`)

mod context;
pub mod history;
pub mod launch;
pub mod models;
pub mod probe;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use braid_acp::provider::ExternalSessionSource;
use braid_acp::types::SessionConfigOption;
use braid_acp::{
    AcpConnection, AcpError, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProcessPool, AcpProvider,
    JSONRPC_QUOTA_EXHAUSTED, QUOTA_EXHAUSTED_CODE,
};
use braid_core::error::{BraidError, Result};
use braid_core::provider::SessionSpec;
use braid_core::ssh::Ssh;
use braid_protocol::{
    Effort, ModeInfo, ModelInfo, NoticeLevel, ProviderId, ProviderInfo, SlashCommand, TaskEvent,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use tracing::{debug, warn};

use crate::launch::build_launch;
use crate::models::{
    effort_to_opencode_value, find_effort_config_option, find_mode_config_option,
    map_compaction_update, modes_from_config_options, parse_opencode_effort,
    sync_models_with_config_options,
};
use crate::probe::{fetch_opencode_models, find_opencode_executable, probe_opencode};

/// Stable Braid provider identifier for OpenCode CLI.
pub const PROVIDER_ID: &str = "opencode";

/// User-facing display name for OpenCode CLI.
pub const DISPLAY_NAME: &str = "OpenCode";

/// Default OpenCode ACP session mode (standard build agent).
pub const MODE_BUILD: &str = "build";

/// OpenCode ACP planning mode (read-only exploration and planning).
pub const MODE_PLAN: &str = "plan";

/// Default config option ID used by OpenCode for reasoning effort (`category = "thought_level"`).
const DEFAULT_EFFORT_CONFIG_ID: &str = "effort";

/// Short TTL for cached `opencode models` results before refreshing from CLI.
const MODEL_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

/// TTL for cached slash commands collected from live `available_commands_update` events.
const COMMAND_CACHE_TTL: Duration = Duration::from_secs(10 * 60);

/// Convenience alias for an [`AcpProvider`] configured with [`OpenCodeFlavor`].
pub type OpenCodeProvider = AcpProvider<OpenCodeFlavor>;

/// Configuration options for [`OpenCodeFlavor`].
#[derive(Debug, Clone, Default)]
pub struct OpenCodeConfig {
    /// Optional explicit path (or command name) to the `opencode` executable.
    pub executable: Option<PathBuf>,
    remote: Option<Ssh>,
    /// Additional process-level CLI arguments appended to `opencode acp`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `opencode`.
    pub env: Vec<(String, String)>,
}

impl OpenCodeConfig {
    /// Creates an [`OpenCodeConfig`] using auto-discovery and default settings.
    pub fn new() -> Self {
        Self::default()
    }

    /// Configures this adapter to execute `opencode` over the specified SSH transport.
    pub fn with_ssh(mut self, ssh: Ssh) -> Self {
        self.remote = Some(ssh);
        self
    }

    /// Returns the configured SSH transport when running in remote mode.
    pub fn remote(&self) -> Option<&Ssh> {
        self.remote.as_ref()
    }

    /// Returns `true` when this configuration targets a remote SSH host.
    pub fn is_remote(&self) -> bool {
        self.remote.is_some()
    }

    /// Returns the remote `opencode` CLI command name or POSIX absolute path.
    pub fn ssh_program(&self) -> Option<&str> {
        self.remote
            .as_ref()
            .map(|ssh| ssh.host().opencode_command.as_deref().unwrap_or("opencode"))
    }

    /// Returns the Braid provider ID (`ssh:<host_id>:opencode`) when configured for SSH.
    pub fn remote_id(&self) -> Option<String> {
        self.remote
            .as_ref()
            .map(|ssh| format!("ssh:{}:opencode", ssh.host().id))
    }

    /// Returns the user-facing provider display name (`"OpenCode"` or `"OpenCode · <host_name>"`).
    pub fn display_name(&self) -> String {
        self.remote
            .as_ref()
            .map(|ssh| format!("{DISPLAY_NAME} · {}", ssh.host().name))
            .unwrap_or_else(|| DISPLAY_NAME.to_string())
    }

    /// Sets an explicit `opencode` executable path (or command name).
    pub fn with_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        self.executable = Some(executable.into());
        self
    }

    /// Sets extra process-level arguments appended to `opencode acp`.
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    /// Sets extra environment variables passed to `opencode`.
    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    pub(crate) fn resolved_executable(&self) -> Option<PathBuf> {
        self.ssh_program()
            .map(PathBuf::from)
            .or_else(|| find_opencode_executable(self.executable.as_deref()))
    }
}

#[derive(Debug, Clone)]
struct CachedModels {
    models: Vec<ModelInfo>,
    fetched_at: Instant,
}

#[derive(Debug, Default)]
struct OpenCodeCommandCache {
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

/// [`AcpFlavor`] implementation for OpenCode CLI (`opencode acp`).
pub struct OpenCodeFlavor {
    id: String,
    display_name: String,
    config: RwLock<OpenCodeConfig>,
    cached_models: Mutex<Option<CachedModels>>,
    cached_modes: Mutex<Option<Vec<ModeInfo>>>,
    cached_commands: Mutex<OpenCodeCommandCache>,
}

impl Default for OpenCodeFlavor {
    fn default() -> Self {
        Self::new()
    }
}

impl OpenCodeFlavor {
    /// Creates an [`OpenCodeFlavor`] with default auto-discovery configuration.
    pub fn new() -> Self {
        Self::with_config(OpenCodeConfig::default())
    }

    /// Creates an [`OpenCodeFlavor`] with custom [`OpenCodeConfig`].
    pub fn with_config(config: OpenCodeConfig) -> Self {
        Self {
            id: config.remote_id().unwrap_or_else(|| PROVIDER_ID.into()),
            display_name: config.display_name(),
            config: RwLock::new(config),
            cached_models: Mutex::new(None),
            cached_modes: Mutex::new(None),
            cached_commands: Mutex::new(OpenCodeCommandCache::default()),
        }
    }

    /// Returns a snapshot of this flavor's current configuration.
    pub fn config(&self) -> OpenCodeConfig {
        self.config.read().clone()
    }

    /// Replaces this flavor's runtime configuration and clears cached models, modes, and commands.
    pub fn set_config(&self, config: OpenCodeConfig) {
        *self.config.write() = config;
        self.clear_model_cache();
        self.clear_mode_cache();
        self.clear_command_cache();
    }

    /// Returns cached models if present and within [`MODEL_CACHE_TTL`].
    pub fn cached_models(&self) -> Option<Vec<ModelInfo>> {
        let guard = self.cached_models.lock();
        guard
            .as_ref()
            .filter(|entry| entry.fetched_at.elapsed() < MODEL_CACHE_TTL)
            .map(|entry| entry.models.clone())
    }

    /// Returns the most recently observed ACP modes (including project-custom agents),
    /// or `None` before any live session has advertised modes.
    pub fn cached_modes(&self) -> Option<Vec<ModeInfo>> {
        self.cached_modes.lock().clone()
    }

    /// Clears the in-memory model cache so the next `list_models` re-queries `opencode models`.
    pub fn clear_model_cache(&self) {
        *self.cached_models.lock() = None;
    }

    /// Clears the in-memory mode cache.
    pub fn clear_mode_cache(&self) {
        *self.cached_modes.lock() = None;
    }

    /// Clears the in-memory slash command cache.
    pub fn clear_command_cache(&self) {
        let mut cache = self.cached_commands.lock();
        cache.by_cwd.clear();
        cache.latest = None;
    }

    fn store_cached_models(&self, models: Vec<ModelInfo>) {
        *self.cached_models.lock() = Some(CachedModels {
            models,
            fetched_at: Instant::now(),
        });
    }

    /// Enriches the cached model list and observed custom modes from live ACP
    /// `session/new`, `session/set_config_option`, or `config_option_update` payloads.
    pub fn enrich_models_from_config_options(&self, config_options: &[SessionConfigOption]) {
        self.sync_from_config_options(config_options, None);
    }

    /// Synchronizes cached models (including the active model's dynamic effort tiers)
    /// and cached modes (including project-custom agents) from live ACP `configOptions`.
    pub fn sync_from_config_options(
        &self,
        config_options: &[SessionConfigOption],
        active_model_hint: Option<&str>,
    ) {
        if let Some(modes) = modes_from_config_options(config_options) {
            *self.cached_modes.lock() = Some(modes);
        }
        let mut guard = self.cached_models.lock();
        let existing = guard.as_ref().map(|entry| entry.models.as_slice());
        if let Some(merged) =
            sync_models_with_config_options(existing, config_options, active_model_hint)
        {
            *guard = Some(CachedModels {
                models: merged,
                fetched_at: Instant::now(),
            });
        }
    }

    fn lookup_cached_commands(&self, cwd: Option<&Path>) -> Option<Vec<SlashCommand>> {
        let key = cwd_cache_key(cwd, self.config.read().is_remote());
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
            cwd_cache_key(cwd, self.config.read().is_remote()),
            (owned.clone(), now),
        );
        cache.latest = Some((owned, now));
    }

    /// Bypasses cache, runs `opencode models`, and updates the in-memory model cache.
    pub async fn refresh_models(&self) -> Result<Vec<ModelInfo>> {
        let config = self.config();
        let models = fetch_opencode_models(&config).await?;
        self.store_cached_models(models.clone());
        Ok(models)
    }
}

/// Creates a default [`OpenCodeProvider`] using auto-discovery and default shared pool settings.
pub fn opencode_provider() -> OpenCodeProvider {
    AcpProvider::new(OpenCodeFlavor::new())
}

/// Creates an [`OpenCodeProvider`] with custom [`OpenCodeConfig`] and [`AcpPoolConfig`].
pub fn opencode_provider_with_config(
    config: OpenCodeConfig,
    pool_config: AcpPoolConfig,
) -> OpenCodeProvider {
    AcpProvider::with_pool_config(OpenCodeFlavor::with_config(config), pool_config)
}

/// Creates an [`OpenCodeProvider`] backed by a shared external [`AcpProcessPool`].
pub fn opencode_provider_with_pool(
    config: OpenCodeConfig,
    pool: AcpProcessPool,
) -> OpenCodeProvider {
    AcpProvider::with_pool(OpenCodeFlavor::with_config(config), pool)
}

/// Default built-in OpenCode slash commands returned on cold start before any
/// live ACP session pushes `available_commands_update`.
pub fn default_builtin_commands() -> Vec<SlashCommand> {
    vec![
        SlashCommand {
            name: "init".into(),
            description: "初始化项目指南 (AGENTS.md)".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "review".into(),
            description: "审查当前代码改动".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "compact".into(),
            description: "压缩当前会话上下文".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "goal".into(),
            description: "设定或推进阶段性目标".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "automation".into(),
            description: "管理自动化任务流程".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "opencode".into(),
            description: "查看或配置 OpenCode".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "report".into(),
            description: "生成任务执行报告".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "browser".into(),
            description: "启动或切换浏览器辅助".into(),
            input_hint: None,
        },
    ]
}

/// Resolves the OpenCode ACP mode that should be applied for a [`SessionSpec`].
///
/// Defaults to `"build"` and preserves explicit modes such as `"plan"`.
pub fn target_mode_for_spec(spec: &SessionSpec) -> &str {
    spec.mode
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or(MODE_BUILD)
}

fn find_config_option<'a>(
    options: &'a [SessionConfigOption],
    category: &str,
) -> Option<&'a SessionConfigOption> {
    options
        .iter()
        .find(|opt| opt.effective_category() == category)
}

fn effort_option_metadata(
    options: &[SessionConfigOption],
) -> (String, Option<String>, Option<Vec<String>>) {
    match find_effort_config_option(options) {
        Some(opt) => {
            let values: Vec<String> = opt
                .flat_options()
                .into_iter()
                .map(|choice| choice.value.clone())
                .collect();
            (
                opt.id.clone(),
                opt.current_value_str().map(str::to_owned),
                (!values.is_empty()).then_some(values),
            )
        }
        None => (DEFAULT_EFFORT_CONFIG_ID.to_string(), None, None),
    }
}

// Keep the requested tier as the task preference. Show the actual translation,
// favoring the ACP response over the submitted value when available.
fn report_effort_mapping(
    conn: &AcpConnection,
    session_id: &str,
    effort: Option<&Effort>,
    submitted: &str,
    response: &[SessionConfigOption],
) {
    let requested = match effort {
        Some(Effort::Medium) => "medium",
        Some(Effort::XHigh) => "xhigh",
        _ => effort_to_opencode_value(effort, None),
    };
    let observed = find_effort_config_option(response)
        .and_then(SessionConfigOption::current_value_str)
        .filter(|v| !v.is_empty())
        .unwrap_or(submitted);
    if !requested.eq_ignore_ascii_case(observed) {
        conn.emit_notice(
            session_id,
            NoticeLevel::Info,
            format!("OpenCode · effort {requested} → {observed}"),
        );
    }
}

fn report_effort_degradation_after_model_switch(
    conn: &AcpConnection,
    session_id: &str,
    previous_effort: Option<&str>,
    response: &[SessionConfigOption],
) {
    let Some(prev) = previous_effort
        .map(str::trim)
        .filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case("default"))
    else {
        return;
    };

    let Some(next_opt) = find_effort_config_option(response) else {
        conn.emit_notice(
            session_id,
            NoticeLevel::Info,
            format!("OpenCode · effort {prev} → default"),
        );
        return;
    };

    let available: Vec<String> = next_opt
        .flat_options()
        .into_iter()
        .map(|choice| choice.value.clone())
        .collect();
    let observed = next_opt
        .current_value_str()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let still_supported = available.iter().any(|v| v.eq_ignore_ascii_case(prev));

    if !still_supported || observed.is_some_and(|obs| !obs.eq_ignore_ascii_case(prev)) {
        let degraded = observed
            .filter(|obs| !obs.eq_ignore_ascii_case(prev))
            .unwrap_or_else(|| {
                effort_to_opencode_value(parse_opencode_effort(prev).as_ref(), Some(&available))
            });
        if !prev.eq_ignore_ascii_case(degraded) {
            conn.emit_notice(
                session_id,
                NoticeLevel::Info,
                format!("OpenCode · effort {prev} → {degraded}"),
            );
        }
    }
}

#[async_trait]
impl AcpFlavor for OpenCodeFlavor {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn supports_external_sessions(&self) -> bool {
        !self.config().is_remote()
    }

    fn polls_prompt_context(&self) -> bool {
        !self.config().is_remote()
    }

    async fn read_prompt_context(
        &self,
        session_id: &str,
        since_ms: i64,
    ) -> Option<(u64, braid_protocol::TokenUsage)> {
        let config = self.config();
        if config.is_remote() {
            return None;
        }
        let path = context::database_path(&config.env)?;
        let session_id = session_id.to_owned();
        tokio::task::spawn_blocking(move || context::latest_tokens(&path, &session_id, since_ms))
            .await
            .ok()
            .flatten()
    }

    fn external_session_timestamp(&self, timestamp: &str) -> Option<i64> {
        history::timestamp_ms(timestamp)
    }

    fn external_session_sources(&self, spec: &SessionSpec) -> Vec<ExternalSessionSource> {
        if self.config().is_remote() {
            return Vec::new();
        }
        vec![ExternalSessionSource {
            source_id: Some(history::SOURCE_OPENCODE.to_string()),
            pool_key_suffix: "history".to_string(),
            session_id_prefix: None,
            launch: self.launch(spec),
            env_remove: self.env_remove(spec),
        }]
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        let config = self.config();
        build_launch(&config, spec)
    }

    async fn probe(&self) -> ProviderInfo {
        let config = self.config();
        let mut outcome = probe_opencode(&config).await;
        if let Some(models) = outcome.models {
            self.store_cached_models(models);
        }
        outcome.info.id = self.id();
        outcome.info.display_name = self.display_name.clone();
        outcome.info
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        if let Some(cached) = self.cached_models() {
            return Ok(cached);
        }
        self.refresh_models().await
    }

    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.refresh_models().await
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        let result = probe::update_opencode(&self.config()).await;
        self.clear_model_cache();
        self.clear_command_cache();
        result
    }

    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        let result = probe::logout_opencode(&self.config()).await;
        self.clear_model_cache();
        self.clear_command_cache();
        result
    }

    async fn list_commands(
        &self,
        _pool: &AcpProcessPool,
        cwd: Option<&Path>,
    ) -> Result<Vec<SlashCommand>> {
        // Return commands captured from live sessions without spawning an extra
        // `session/new` probe that would leave an empty session in OpenCode history.
        // Fall back to OpenCode's built-in commands on cold start until a live
        // session pushes `available_commands_update`.
        Ok(self
            .lookup_cached_commands(cwd)
            .unwrap_or_else(default_builtin_commands))
    }

    fn on_commands_available(&self, cwd: Option<&Path>, commands: &[SlashCommand]) {
        self.store_cached_commands(cwd, commands);
    }

    async fn configure_session(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        spec: &SessionSpec,
    ) -> Result<()> {
        let mut config_options = conn.session_config_options(session_id);
        self.sync_from_config_options(&config_options, None);

        // 1. Model selection.
        if let Some(model) = spec
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            let model_config_id = find_config_option(&config_options, "model")
                .map(|opt| opt.id.clone())
                .unwrap_or_else(|| "model".to_string());
            debug!(
                session_id = %session_id,
                config_id = %model_config_id,
                model = %model,
                "Configuring OpenCode session model"
            );
            match conn
                .set_config_option(session_id, &model_config_id, model)
                .await
            {
                Ok(res) => {
                    if !res.config_options.is_empty() {
                        self.sync_from_config_options(&res.config_options, Some(model));
                        config_options = res.config_options;
                    }
                }
                Err(err) => {
                    if let Err(fallback_err) = conn.set_model(session_id, model).await {
                        warn!(
                            session_id = %session_id,
                            model = %model,
                            error = %err,
                            fallback_error = %fallback_err,
                            "Failed to configure OpenCode model; degrading to Notice"
                        );
                        conn.emit_notice(
                            session_id,
                            NoticeLevel::Warning,
                            format!("设置 OpenCode 模型 `{model}` 失败，已保持默认模型：{err}"),
                        );
                    }
                }
            }
        }

        // 2. Reasoning effort (`thought_level` / `variant` / `effort`).
        let (effort_config_id, current_effort, available_efforts) =
            effort_option_metadata(&config_options);
        let has_effort_option = find_effort_config_option(&config_options).is_some();
        let target_effort =
            effort_to_opencode_value(spec.effort.as_ref(), available_efforts.as_deref());
        let should_apply_effort = if !has_effort_option && !config_options.is_empty() {
            if spec.effort.is_some() {
                report_effort_mapping(conn, session_id, spec.effort.as_ref(), "default", &[]);
            }
            false
        } else {
            spec.effort.is_some() || current_effort.as_deref() != Some(target_effort)
        };
        if should_apply_effort {
            debug!(
                session_id = %session_id,
                config_id = %effort_config_id,
                effort = %target_effort,
                "Configuring OpenCode session effort"
            );
            match conn
                .set_config_option(session_id, &effort_config_id, target_effort)
                .await
            {
                Ok(res) => {
                    report_effort_mapping(
                        conn,
                        session_id,
                        spec.effort.as_ref(),
                        target_effort,
                        &res.config_options,
                    );
                    if !res.config_options.is_empty() {
                        self.sync_from_config_options(&res.config_options, spec.model.as_deref());
                        config_options = res.config_options;
                    }
                }
                Err(err) => {
                    warn!(
                        session_id = %session_id,
                        config_id = %effort_config_id,
                        effort = %target_effort,
                        error = %err,
                        "Failed to configure OpenCode effort; degrading to Notice"
                    );
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!(
                            "设置 OpenCode 思考强度 `{target_effort}` 失败，已保持当前强度：{err}"
                        ),
                    );
                }
            }
        }

        // 3. Session mode / custom project agent (`build` / `plan` / custom agents).
        let target_mode = target_mode_for_spec(spec);
        let mode_opt = find_mode_config_option(&config_options);
        let mode_config_id = mode_opt
            .map(|opt| opt.id.clone())
            .unwrap_or_else(|| "mode".to_string());
        let current_mode = mode_opt
            .and_then(|opt| opt.current_value_str())
            .map(str::trim)
            .filter(|m| !m.is_empty());
        // Preserve any non-empty server/project default mode when `spec.mode` is omitted;
        // always apply explicit modes (including project-custom agents) verbatim.
        let should_apply_mode = spec.mode.is_some() || current_mode.is_none();
        if should_apply_mode {
            debug!(
                session_id = %session_id,
                config_id = %mode_config_id,
                mode = %target_mode,
                "Configuring OpenCode session mode"
            );
            match conn
                .set_config_option(session_id, &mode_config_id, target_mode)
                .await
            {
                Ok(res) => {
                    if !res.config_options.is_empty() {
                        self.sync_from_config_options(&res.config_options, None);
                    }
                }
                Err(err) => {
                    if let Err(fallback_err) = conn.set_mode(session_id, target_mode).await {
                        warn!(
                            session_id = %session_id,
                            mode = %target_mode,
                            error = %err,
                            fallback_error = %fallback_err,
                            "Failed to configure OpenCode mode; degrading to Notice"
                        );
                        conn.emit_notice(
                            session_id,
                            NoticeLevel::Warning,
                            format!(
                                "设置 OpenCode 模式 `{target_mode}` 失败，已保持默认模式：{fallback_err}"
                            ),
                        );
                    }
                }
            }
        }

        Ok(())
    }

    async fn set_model(&self, conn: &AcpConnection, session_id: &str, model: &str) -> Result<()> {
        let trimmed = model.trim();
        let config_options = conn.session_config_options(session_id);
        let previous_effort = find_effort_config_option(&config_options)
            .and_then(SessionConfigOption::current_value_str)
            .map(str::to_owned);
        let model_config_id = find_config_option(&config_options, "model")
            .map(|opt| opt.id.clone())
            .unwrap_or_else(|| "model".to_string());

        match conn
            .set_config_option(session_id, &model_config_id, trimmed)
            .await
        {
            Ok(res) => {
                if !res.config_options.is_empty() {
                    self.sync_from_config_options(&res.config_options, Some(trimmed));
                    report_effort_degradation_after_model_switch(
                        conn,
                        session_id,
                        previous_effort.as_deref(),
                        &res.config_options,
                    );
                }
                Ok(())
            }
            Err(_) => {
                if let Err(err) = conn.set_model(session_id, trimmed).await {
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!("设置 OpenCode 模型 `{trimmed}` 失败，已保持当前模型：{err}"),
                    );
                    return Err(err);
                }
                Ok(())
            }
        }
    }

    async fn set_mode(&self, conn: &AcpConnection, session_id: &str, mode: &str) -> Result<()> {
        let trimmed = mode.trim();
        let config_options = conn.session_config_options(session_id);
        let mode_config_id = find_mode_config_option(&config_options)
            .map(|opt| opt.id.clone())
            .unwrap_or_else(|| "mode".to_string());

        match conn
            .set_config_option(session_id, &mode_config_id, trimmed)
            .await
        {
            Ok(res) => {
                if !res.config_options.is_empty() {
                    self.sync_from_config_options(&res.config_options, None);
                }
                Ok(())
            }
            Err(_) => {
                if let Err(err) = conn.set_mode(session_id, trimmed).await {
                    conn.emit_notice(
                        session_id,
                        NoticeLevel::Warning,
                        format!("设置 OpenCode 模式 `{trimmed}` 失败，已保持当前模式：{err}"),
                    );
                    return Err(err);
                }
                Ok(())
            }
        }
    }

    async fn set_effort(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        effort: Option<Effort>,
    ) -> Result<()> {
        let config_options = conn.session_config_options(session_id);
        let (effort_config_id, _, available_efforts) = effort_option_metadata(&config_options);
        if find_effort_config_option(&config_options).is_none() && !config_options.is_empty() {
            if effort.is_some() {
                report_effort_mapping(conn, session_id, effort.as_ref(), "default", &[]);
            }
            return Ok(());
        }
        let value = effort_to_opencode_value(effort.as_ref(), available_efforts.as_deref());
        debug!(
            session_id = %session_id,
            config_id = %effort_config_id,
            effort = %value,
            "Updating OpenCode session effort"
        );
        let response = match conn
            .set_config_option(session_id, &effort_config_id, value)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                conn.emit_notice(
                    session_id,
                    NoticeLevel::Warning,
                    format!("设置 OpenCode 思考强度 `{value}` 失败，已保持当前强度：{err}"),
                );
                return Err(err);
            }
        };
        if !response.config_options.is_empty() {
            self.sync_from_config_options(&response.config_options, None);
        }
        report_effort_mapping(
            conn,
            session_id,
            effort.as_ref(),
            value,
            &response.config_options,
        );
        Ok(())
    }

    fn extra_mapping(&self, update: &Value) -> Vec<TaskEvent> {
        let mut events = Vec::new();
        if update.get("sessionUpdate").and_then(Value::as_str) == Some("config_option_update")
            && let Some(raw_opts) = update.get("configOptions")
            && let Ok(opts) = serde_json::from_value::<Vec<SessionConfigOption>>(raw_opts.clone())
        {
            self.sync_from_config_options(&opts, None);
            if let Some(mode_opt) = find_mode_config_option(&opts)
                && !mode_opt.effective_category().eq_ignore_ascii_case("mode")
                && let Some(mode) = mode_opt
                    .current_value_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                events.push(TaskEvent::ModeChanged {
                    mode: mode.to_string(),
                });
            }
        }
        events.extend(map_compaction_update(update));
        events
    }

    fn map_acp_error(&self, _operation: &str, err: AcpError) -> BraidError {
        if let AcpError::Rpc {
            code: JSONRPC_QUOTA_EXHAUSTED,
            message,
            data,
        } = &err
        {
            let detail = match data {
                Some(d) => format!(
                    "OpenCode 配额/额度已耗尽（quota exhausted, -32003）：{message}（{d}）。请检查 OpenCode 账户额度、等待重置，或切换其他 Agent/模型继续。"
                ),
                None => format!(
                    "OpenCode 配额/额度已耗尽（quota exhausted, -32003）：{message}。请检查 OpenCode 账户额度、等待重置，或切换其他 Agent/模型继续。"
                ),
            };
            return BraidError::new(QUOTA_EXHAUSTED_CODE, detail);
        }
        BraidError::from(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::ApprovalPolicy;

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
    fn maps_default_build_and_explicit_plan_modes() {
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::Ask, None)),
            MODE_BUILD
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::Ask, Some("plan"))),
            MODE_PLAN
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::AutoEdit, None)),
            MODE_BUILD
        );
        assert_eq!(
            target_mode_for_spec(&spec_with(ApprovalPolicy::FullAuto, Some("  plan  "))),
            MODE_PLAN
        );
    }

    #[test]
    fn set_config_updates_launch_and_clears_caches() {
        let provider = opencode_provider();
        provider.flavor().store_cached_models(vec![ModelInfo {
            id: "opencode/big-pickle".into(),
            display_name: "OpenCode / Big Pickle".into(),
            efforts: vec![Effort::Low, Effort::High, Effort::Max],
            is_default: true,
        }]);
        provider.flavor().on_commands_available(
            None,
            &[SlashCommand {
                name: "review".into(),
                description: "Review changes".into(),
                input_hint: None,
            }],
        );

        let dir = tempfile::tempdir().unwrap();
        let custom_exe = dir.path().join("custom-opencode.exe");
        std::fs::write(&custom_exe, b"").unwrap();
        provider.flavor().set_config(
            OpenCodeConfig::new()
                .with_executable(&custom_exe)
                .with_extra_args(vec!["--log-level".into(), "debug".into()])
                .with_env(vec![("BRAID_TEST".into(), "1".into())]),
        );

        assert!(provider.flavor().cached_models().is_none());
        let launch = provider
            .flavor()
            .launch(&spec_with(ApprovalPolicy::Ask, None));
        assert_eq!(launch.program, custom_exe);
        assert_eq!(launch.args, vec!["acp", "--log-level", "debug"]);
        assert_eq!(launch.env, vec![("BRAID_TEST".into(), "1".into())]);
    }

    #[test]
    fn external_session_source_uses_opencode_tag() {
        let flavor = OpenCodeFlavor::new();
        assert!(flavor.supports_external_sessions());
        let sources = flavor.external_session_sources(&spec_with(ApprovalPolicy::Ask, None));
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].source_id.as_deref(), Some("opencode"));
        assert_eq!(sources[0].session_id_prefix, None);
    }

    #[tokio::test]
    async fn cold_list_commands_returns_builtin_defaults_and_hot_overrides_from_live_session() {
        use braid_core::provider::Provider;

        let provider = opencode_provider();
        let dir = tempfile::tempdir().unwrap();

        let cold = provider.list_commands(Some(dir.path())).await.unwrap();
        let cold_names: Vec<&str> = cold.iter().map(|c| c.name.as_str()).collect();
        for expected in [
            "init",
            "review",
            "compact",
            "goal",
            "automation",
            "opencode",
            "report",
            "browser",
        ] {
            assert!(
                cold_names.contains(&expected),
                "cold OpenCode commands missing `{expected}`: {cold_names:?}"
            );
        }

        provider.flavor().on_commands_available(
            Some(dir.path()),
            &[
                SlashCommand {
                    name: "review".into(),
                    description: "Review changes".into(),
                    input_hint: None,
                },
                SlashCommand {
                    name: "local-skill".into(),
                    description: "Workspace skill".into(),
                    input_hint: None,
                },
            ],
        );

        let warm = provider.list_commands(Some(dir.path())).await.unwrap();
        let warm_names: Vec<&str> = warm.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(warm_names, vec!["review", "local-skill"]);
    }

    #[tokio::test]
    #[ignore = "requires a locally installed opencode CLI"]
    async fn real_opencode_acp_handshake_advertises_elicitation_form_without_error() {
        let provider = opencode_provider();
        let dir = tempfile::tempdir().unwrap();
        let spec = spec_with(ApprovalPolicy::Ask, None);
        let launch = provider.flavor().launch(&spec);
        let lease = provider
            .pool()
            .acquire(
                PROVIDER_ID,
                &launch,
                &[],
                "__smoke__",
                dir.path(),
                Path::new(""),
            )
            .await
            .expect("real opencode acp initialize should succeed with elicitation.form");
        let init = lease.connection().initialize_result();
        assert!(init.agent_info.is_some());
        lease.release();
        provider.shutdown_pool().await;
    }

    #[test]
    fn maps_opencode_32003_quota_exhausted_to_structured_error() {
        let flavor = OpenCodeFlavor::new();
        let err = flavor.map_acp_error(
            "session/prompt",
            AcpError::Rpc {
                code: JSONRPC_QUOTA_EXHAUSTED,
                message: "daily usage limit reached".into(),
                data: Some(serde_json::json!({ "remaining": 0 })),
            },
        );
        assert_eq!(err.code, QUOTA_EXHAUSTED_CODE);
        assert!(err.message.contains("OpenCode"));
        assert!(err.message.contains("额度已耗尽"));
        assert!(err.message.contains("quota exhausted"));
        assert!(err.message.contains("-32003"));
        assert!(err.message.contains("daily usage limit reached"));

        let err_no_data = flavor.map_acp_error(
            "session/prompt",
            AcpError::Rpc {
                code: JSONRPC_QUOTA_EXHAUSTED,
                message: "quota exceeded".into(),
                data: None,
            },
        );
        assert_eq!(err_no_data.code, QUOTA_EXHAUSTED_CODE);
        assert!(err_no_data.message.contains("quota exceeded"));
    }
}
