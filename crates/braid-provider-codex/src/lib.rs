//! OpenAI Codex CLI (`codex app-server`) provider for Braid.
//!
//! Directly implements [`braid_core::provider::Provider`] and
//! [`braid_core::provider::ProviderSession`] over `codex app-server --stdio`
//! (verified on `codex-cli 0.173.0`, minimum supported version `0.173.0`) with:
//! - Credential-file-free discovery, semver version gate (`>= 0.173.0`), login
//!   and model/usage probing via `account/read`, `model/list`, and
//!   `account/rateLimits/read`
//! - ADR-001 shared process pool (`ProcessMode::Shared` | `ProcessMode::PerTask`)
//!   built on [`braid_core::process`] (Windows `CREATE_NO_WINDOW` + Job Object
//!   process-tree containment)
//! - Runtime configuration updates via [`CodexProvider::set_config`] and
//!   [`CodexProvider::set_process_mode`]
//! - Full thread/turn/item lifecycle, approval round-trips, cancellation,
//!   cross-process `thread/resume`, per-turn token delta accounting, and
//!   rate-limit quota reporting via `TaskEvent::UsageUpdated` & `Provider::usage()`

pub mod auth;
pub mod error;
pub mod mapper;
pub mod models;
pub mod path;
pub mod pool;
pub mod probe;
pub mod raw_log;
pub mod transport;
pub mod types;
pub mod usage;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{
    EventSink, ExternalHistory, Provider, ProviderSession, SessionSpec, external_cwd_matches,
};
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ExternalSessionInfo, ModelInfo, NoticeLevel, ProviderId,
    ProviderInfo, ProviderInventory, ProviderUsage, QuestionAnswer, SlashCommand, StopReason,
    TaskEvent, TurnId,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};
use tracing::{debug, warn};

use crate::models::{
    CodexPolicyMapping, MODE_ACCEPT_EDITS, MODE_DEFAULT, MODE_PLAN, MODE_READ_ONLY,
    build_custom_codex_models, default_codex_modes, effort_to_codex_value, normalize_initial_mode,
    parse_codex_effort,
};
use crate::pool::{
    CodexLaunch, CodexPoolConfig, CodexProcessPool, ConnectionLease, ProcessMode,
    ThreadSessionState, UsageCallback,
};
use crate::probe::{fetch_codex_models, fetch_codex_usage, find_codex_executable, probe_codex};
use crate::types::ThreadForkParams;

/// Stable Braid provider identifier for OpenAI Codex CLI.
pub const PROVIDER_ID: &str = "codex";

/// User-facing display name for OpenAI Codex CLI.
pub const DISPLAY_NAME: &str = "Codex";

/// Watchdog delay before completing a `/compact` turn when a server responds `{}`
/// synchronously without emitting an async `turn/started` lifecycle.
const COMPACT_SYNC_FALLBACK_DELAY: Duration = Duration::from_millis(400);

/// Built-in slash commands natively intercepted by [`CodexSession::prompt`] and
/// dispatched onto Codex `app-server` RPCs.
pub fn builtin_codex_commands() -> Vec<SlashCommand> {
    vec![
        SlashCommand {
            name: "compact".into(),
            description: "压缩当前会话上下文，释放上下文窗口".into(),
            input_hint: None,
        },
        SlashCommand {
            name: "review".into(),
            description: "审阅当前未提交改动，或指定 branch:<分支名> / 自定义审阅说明".into(),
            input_hint: Some("[branch:<分支名> | 审阅说明]".into()),
        },
        SlashCommand {
            name: "plan".into(),
            description: "切换为规划模式（可附带任务描述直接开始规划）".into(),
            input_hint: Some("[任务描述]".into()),
        },
        SlashCommand {
            name: "default".into(),
            description: "切回默认执行模式（可附带任务描述继续执行）".into(),
            input_hint: Some("[任务描述]".into()),
        },
        SlashCommand {
            name: "goal".into(),
            description: "设置当前会话目标（/goal <目标> 或 /goal clear 清除）".into(),
            input_hint: Some("<目标> | clear".into()),
        },
    ]
}

/// Merges [`builtin_codex_commands`] with enabled Codex skills, preserving built-in
/// entries first and deduplicating by case-insensitive command name.
pub fn merge_builtin_and_skill_commands(skills: Vec<SlashCommand>) -> Vec<SlashCommand> {
    let mut merged = builtin_codex_commands();
    let mut seen: HashSet<String> = merged
        .iter()
        .map(|cmd| cmd.name.to_ascii_lowercase())
        .collect();
    for skill in skills {
        let key = skill.name.trim().to_ascii_lowercase();
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        merged.push(skill);
    }
    merged
}

/// Configuration options for [`CodexProvider`].
#[derive(Clone, Default)]
pub struct CodexConfig {
    /// Optional explicit path (or command name) to the `codex` executable.
    pub executable: Option<PathBuf>,
    remote: Option<Ssh>,
    /// Additional process-level CLI arguments appended to `codex app-server --stdio`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `codex`.
    pub env: Vec<(String, String)>,
    /// Custom models declared/fetched on an active Braid third-party endpoint profile.
    pub custom_models: Vec<String>,
    /// Non-secret display label of an active Braid third-party endpoint profile.
    pub endpoint_label: Option<String>,
}

impl std::fmt::Debug for CodexConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let env_keys: Vec<&str> = self.env.iter().map(|(k, _)| k.as_str()).collect();
        f.debug_struct("CodexConfig")
            .field("executable", &self.executable)
            .field("is_remote", &self.remote.is_some())
            .field("extra_args_len", &self.extra_args.len())
            .field("env_keys", &env_keys)
            .field("custom_models", &self.custom_models)
            .field("endpoint_label", &self.endpoint_label)
            .finish()
    }
}

impl CodexConfig {
    /// Configures this adapter to run using the specified SSH transport.
    pub fn with_ssh(mut self, ssh: Ssh) -> Self {
        self.remote = Some(ssh);
        self
    }

    fn ssh_program(&self) -> Option<&str> {
        self.remote
            .as_ref()
            .map(|ssh| ssh.host().codex_command.as_deref().unwrap_or("codex"))
    }

    fn resolved_executable(&self) -> Option<PathBuf> {
        self.ssh_program()
            .map(PathBuf::from)
            .or_else(|| find_codex_executable(self.executable.as_deref()))
    }

    /// Creates a [`CodexConfig`] using automatic executable discovery.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets an explicit `codex` executable path (or command name).
    pub fn with_executable(mut self, executable: impl Into<PathBuf>) -> Self {
        self.executable = Some(executable.into());
        self
    }

    /// Sets extra process-level arguments appended to `codex app-server --stdio`.
    pub fn with_extra_args(mut self, extra_args: Vec<String>) -> Self {
        self.extra_args = extra_args;
        self
    }

    /// Sets extra environment variables passed to `codex`.
    pub fn with_env(mut self, env: Vec<(String, String)>) -> Self {
        self.env = env;
        self
    }

    /// Sets custom model IDs declared by an active third-party endpoint profile.
    pub fn with_custom_models(mut self, custom_models: Vec<String>) -> Self {
        self.custom_models = custom_models;
        self
    }

    /// Sets the non-secret display label of an active third-party endpoint profile.
    pub fn with_endpoint_label(mut self, label: impl Into<String>) -> Self {
        let trimmed = label.into().trim().to_string();
        if !trimmed.is_empty() {
            self.endpoint_label = Some(trimmed);
        }
        self
    }
}

/// Validates a POSIX shell environment variable identifier (`[A-Za-z_][A-Za-z0-9_]*`).
fn is_valid_posix_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Builds safe POSIX `export KEY='val'` prelude lines for remote SSH Codex spawns.
pub(crate) fn build_remote_env_setup(env: &[(String, String)]) -> String {
    let mut lines = Vec::new();
    for (key, value) in env {
        if is_valid_posix_env_name(key) {
            lines.push(format!(
                "export {key}={}",
                braid_core::ssh::posix_quote(value)
            ));
        }
    }
    lines.join("\n")
}

/// Builds the process-level [`CodexLaunch`] for a [`SessionSpec`].
///
/// [`ApprovalPolicy::FullAuto`] appends `-c approval_policy="never" -c sandbox_mode="danger-full-access"`
/// so FullAuto tasks automatically isolate into a dedicated pooled process (ADR-001).
pub fn build_launch(config: &CodexConfig, spec: &SessionSpec) -> CodexLaunch {
    let program = config.resolved_executable().unwrap_or_else(|| {
        config
            .executable
            .clone()
            .unwrap_or_else(|| PathBuf::from(default_executable_name()))
    });

    let mut args = vec!["app-server".to_string(), "--stdio".to_string()];
    if spec.approval_policy == ApprovalPolicy::FullAuto {
        args.push("-c".to_string());
        args.push("approval_policy=\"never\"".to_string());
        args.push("-c".to_string());
        args.push("sandbox_mode=\"danger-full-access\"".to_string());
    }

    args.extend(config.extra_args.iter().cloned());
    args.extend(spec.extra_args.iter().cloned());

    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let env = merge_env(&config.env, &spec.env);
        let setup = build_remote_env_setup(&env);
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        let ssh_argv = if setup.is_empty() {
            ssh.agent_argv(program, &args)
        } else {
            ssh.agent_argv_with_setup(program, &args, &setup)
        };
        return CodexLaunch {
            program: ssh.executable().to_path_buf(),
            args: ssh_argv,
            env: Vec::new(),
        };
    }

    let env = merge_env(&config.env, &spec.env);

    CodexLaunch { program, args, env }
}

fn default_executable_name() -> &'static str {
    if cfg!(windows) { "codex.exe" } else { "codex" }
}

fn merge_env(base: &[(String, String)], overrides: &[(String, String)]) -> Vec<(String, String)> {
    let mut out = base.to_vec();
    for (k, v) in overrides {
        let same_key = |existing: &(String, String)| {
            if cfg!(windows) {
                existing.0.eq_ignore_ascii_case(k)
            } else {
                existing.0 == *k
            }
        };
        if let Some(entry) = out.iter_mut().find(|e| same_key(e)) {
            entry.1 = v.clone();
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

/// Braid [`Provider`] backed by `codex app-server` and an ADR-001 [`CodexProcessPool`].
pub struct CodexProvider {
    id: String,
    display_name: String,
    config: RwLock<CodexConfig>,
    pool: CodexProcessPool,
    cached_models: Mutex<Option<Vec<ModelInfo>>>,
    cached_usage: Arc<Mutex<Option<ProviderUsage>>>,
    auth_source: RwLock<Option<String>>,
}

impl Default for CodexProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl CodexProvider {
    /// Creates a [`CodexProvider`] using auto-discovery and default shared pool settings.
    pub fn new() -> Self {
        Self::with_config(CodexConfig::default(), CodexPoolConfig::default())
    }

    /// Creates a [`CodexProvider`] with custom [`CodexConfig`] and [`CodexPoolConfig`].
    pub fn with_config(config: CodexConfig, pool_config: CodexPoolConfig) -> Self {
        let cached_usage = Arc::new(Mutex::new(None));
        let usage_sink = Arc::clone(&cached_usage);
        let callback: UsageCallback = Arc::new(move |usage: ProviderUsage| {
            *usage_sink.lock() = Some(usage);
        });
        let pool = CodexProcessPool::with_usage_callback(pool_config, Some(callback));
        Self {
            id: config
                .remote
                .as_ref()
                .map(|ssh| format!("ssh:{}:codex", ssh.host().id))
                .unwrap_or_else(|| PROVIDER_ID.into()),
            display_name: config
                .remote
                .as_ref()
                .map(|ssh| format!("{DISPLAY_NAME} · {}", ssh.host().name))
                .unwrap_or_else(|| DISPLAY_NAME.into()),
            config: RwLock::new(config),
            pool,
            cached_models: Mutex::new(None),
            cached_usage,
            auth_source: RwLock::new(None),
        }
    }

    /// Starts a native `codex app-server` browser OAuth or device-code login flow.
    pub async fn start_native_login(
        &self,
        use_device_code: bool,
    ) -> Result<(
        auth::CodexNativeLoginChallenge,
        auth::CodexNativeLoginHandle,
    )> {
        let cfg = self.config();
        auth::start_codex_native_login(&cfg, use_device_code).await
    }

    /// Returns a snapshot of this provider's current [`CodexConfig`].
    pub fn config(&self) -> CodexConfig {
        self.config.read().clone()
    }

    /// Replaces this provider's runtime configuration and clears cached models and usage.
    pub fn set_config(&self, config: CodexConfig) {
        *self.config.write() = config;
        self.clear_model_cache();
        *self.cached_usage.lock() = None;
    }

    /// Returns a reference to the underlying [`CodexProcessPool`].
    pub fn pool(&self) -> &CodexProcessPool {
        &self.pool
    }

    /// Switches process pooling mode (`shared` <-> `perTask`) for subsequent sessions.
    pub fn set_process_mode(&self, mode: ProcessMode) {
        self.pool.set_process_mode(mode);
    }

    /// Returns the number of live pooled `codex app-server` child processes.
    pub fn active_process_count(&self) -> usize {
        self.pool.active_process_count()
    }

    /// Gracefully shuts down all pooled `codex app-server` child processes and their trees.
    pub async fn shutdown_pool(&self) {
        self.pool.shutdown_all().await;
    }

    /// Returns cached models populated by a prior `probe` or `list_models`, if any.
    pub fn cached_models(&self) -> Option<Vec<ModelInfo>> {
        self.cached_models.lock().clone()
    }

    /// Clears the in-memory model cache so the next `list_models` re-queries Codex.
    pub fn clear_model_cache(&self) {
        *self.cached_models.lock() = None;
    }

    /// Returns the most recently observed [`ProviderUsage`] snapshot, if any.
    pub fn cached_usage(&self) -> Option<ProviderUsage> {
        self.cached_usage.lock().clone()
    }

    /// Bypasses cache, queries Codex `model/list`, and refreshes the model cache.
    pub async fn refresh_models(&self) -> Result<Vec<ModelInfo>> {
        let cfg = self.config();
        if !cfg.custom_models.is_empty() {
            let models = build_custom_codex_models(&cfg.custom_models);
            *self.cached_models.lock() = Some(models.clone());
            return Ok(models);
        }
        if let Some(conn) = self.pool.any_live_connection()
            && let Ok(models) = conn.list_models().await
            && !models.is_empty()
        {
            *self.cached_models.lock() = Some(models.clone());
            return Ok(models);
        }
        let models = fetch_codex_models(&cfg).await?;
        *self.cached_models.lock() = Some(models.clone());
        Ok(models)
    }

    async fn history_connection(&self) -> Result<ConnectionLease> {
        let temp = std::env::temp_dir();
        let cfg = self.config();
        if cfg.remote.is_some() {
            return Err(BraidError::not_implemented("remote Codex history"));
        }
        let spec = SessionSpec {
            task_id: "__codex_history__".into(),
            cwd: temp.clone(),
            additional_dirs: Vec::new(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: Vec::new(),
            env: Vec::new(),
            raw_log_path: temp.join("braid-codex-logs").join("history.jsonl"),
        };
        let launch = build_launch(&cfg, &spec);
        self.pool
            .acquire(&self.id, &launch, &spec.task_id, &spec.raw_log_path)
            .await
    }

    async fn resolve_session_models(&self, conn: &crate::pool::CodexConnection) -> Vec<ModelInfo> {
        let cfg = self.config();
        if !cfg.custom_models.is_empty() {
            let models = build_custom_codex_models(&cfg.custom_models);
            *self.cached_models.lock() = Some(models.clone());
            return models;
        }
        if let Some(cached) = self.cached_models.lock().clone() {
            return cached;
        }
        if let Ok(models) = conn.list_models().await
            && !models.is_empty()
        {
            *self.cached_models.lock() = Some(models.clone());
            return models;
        }
        Vec::new()
    }
}

/// Convenience constructor matching `braid_provider_agy::agy_provider`.
pub fn codex_provider() -> CodexProvider {
    CodexProvider::new()
}

/// Convenience constructor matching `braid_provider_agy::agy_provider_with_config`.
pub fn codex_provider_with_config(
    config: CodexConfig,
    pool_config: CodexPoolConfig,
) -> CodexProvider {
    CodexProvider::with_config(config, pool_config)
}

#[async_trait]
impl Provider for CodexProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    async fn probe(&self) -> ProviderInfo {
        let cfg = self.config();
        let mut outcome = probe_codex(&cfg).await;
        if let Some(models) = outcome.models {
            *self.cached_models.lock() = Some(models);
        }
        if let Some(usage) = outcome.usage {
            *self.cached_usage.lock() = Some(usage);
        }
        *self.auth_source.write() = outcome.auth_source;
        outcome.info.id = self.id();
        outcome.info.display_name = self.display_name.clone();
        if cfg.remote.is_some() {
            use braid_protocol::ProviderStatus;
            match outcome.info.status {
                ProviderStatus::NotLoggedIn => {
                    outcome.info.status_detail =
                        Some("请在远端终端运行 codex login 后重试。".into())
                }
                ProviderStatus::NotInstalled => {
                    outcome.info.status_detail =
                        Some("请在远端安装 codex，或在 SSH 主机设置中填写 CLI 的绝对路径。".into())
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

    async fn drain_for_update(&self) {
        self.shutdown_pool().await;
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        let result = probe::update_codex(&self.config()).await;
        self.clear_model_cache();
        *self.cached_usage.lock() = None;
        result
    }

    fn auth_source(&self) -> Option<String> {
        self.auth_source.read().clone()
    }

    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        let result = auth::logout_codex(&self.config()).await;
        self.clear_model_cache();
        *self.cached_usage.lock() = None;
        *self.auth_source.write() = None;
        result
    }

    async fn list_commands(&self, cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        if let Some(conn) = self.pool.any_live_connection() {
            let skills = conn.list_skills_as_commands_opt(cwd).await;
            return Ok(merge_builtin_and_skill_commands(skills));
        }

        let cfg = self.config();
        if cfg.resolved_executable().is_some() {
            let probe_cwd = cwd
                .filter(|dir| cfg.remote.is_some() || dir.exists())
                .map(Path::to_path_buf)
                .unwrap_or_else(std::env::temp_dir);
            let probe_log_path = std::env::temp_dir()
                .join("braid-codex-logs")
                .join("skills-probe.jsonl");
            let spec = SessionSpec {
                task_id: "__codex_command_probe__".into(),
                cwd: probe_cwd,
                additional_dirs: Vec::new(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                extra_args: Vec::new(),
                env: Vec::new(),
                raw_log_path: probe_log_path.clone(),
            };
            let launch = build_launch(&cfg, &spec);
            match self
                .pool
                .acquire(&self.id, &launch, &spec.task_id, &probe_log_path)
                .await
            {
                Ok(lease) => {
                    let skills = lease.connection().list_skills_as_commands_opt(cwd).await;
                    lease.release();
                    return Ok(merge_builtin_and_skill_commands(skills));
                }
                Err(err) => {
                    debug!(
                        error = %err,
                        "Failed to acquire pooled codex process for skills/list; returning built-in commands"
                    );
                }
            }
        }

        Ok(builtin_codex_commands())
    }

    async fn inventory(&self, cwd: Option<&Path>) -> Result<ProviderInventory> {
        let fetched_at = crate::usage::now_epoch_ms();
        if let Some(conn) = self.pool.any_live_connection() {
            let (skills, skill_commands) = conn.list_skills_detailed(cwd).await;
            let (mcp_servers, supports_mcp_inspection) = conn.list_mcp_server_statuses().await;
            return Ok(ProviderInventory {
                provider_id: self.id(),
                skills,
                mcp_servers,
                commands: merge_builtin_and_skill_commands(skill_commands),
                supports_mcp_inspection,
                fetched_at,
            });
        }

        let cfg = self.config();
        if cfg.resolved_executable().is_some() {
            let probe_cwd = cwd
                .filter(|dir| cfg.remote.is_some() || dir.exists())
                .map(Path::to_path_buf)
                .unwrap_or_else(std::env::temp_dir);
            let probe_log_path = std::env::temp_dir()
                .join("braid-codex-logs")
                .join("inventory-probe.jsonl");
            let spec = SessionSpec {
                task_id: "__codex_inventory_probe__".into(),
                cwd: probe_cwd,
                additional_dirs: Vec::new(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                extra_args: Vec::new(),
                env: Vec::new(),
                raw_log_path: probe_log_path.clone(),
            };
            let launch = build_launch(&cfg, &spec);
            match self
                .pool
                .acquire(&self.id, &launch, &spec.task_id, &probe_log_path)
                .await
            {
                Ok(lease) => {
                    let conn = lease.connection();
                    let (skills, skill_commands) = conn.list_skills_detailed(cwd).await;
                    let (mcp_servers, supports_mcp_inspection) =
                        conn.list_mcp_server_statuses().await;
                    lease.release();
                    return Ok(ProviderInventory {
                        provider_id: self.id(),
                        skills,
                        mcp_servers,
                        commands: merge_builtin_and_skill_commands(skill_commands),
                        supports_mcp_inspection,
                        fetched_at,
                    });
                }
                Err(err) => {
                    debug!(
                        error = %err,
                        "Failed to acquire pooled codex process for inventory; returning built-in commands"
                    );
                }
            }
        }

        Ok(ProviderInventory {
            provider_id: self.id(),
            skills: Vec::new(),
            mcp_servers: Vec::new(),
            commands: builtin_codex_commands(),
            supports_mcp_inspection: false,
            fetched_at,
        })
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        if let Some(conn) = self.pool.any_live_connection() {
            match conn.read_rate_limits().await {
                Ok(Some(usage)) => {
                    *self.cached_usage.lock() = Some(usage.clone());
                    return Ok(Some(usage));
                }
                Ok(None) => return Ok(self.cached_usage()),
                Err(err) => {
                    debug!(error = %err, "Live connection rateLimits read failed; falling back");
                }
            }
        }

        let cfg = self.config();
        match fetch_codex_usage(&cfg).await {
            Ok(Some(usage)) => {
                *self.cached_usage.lock() = Some(usage.clone());
                Ok(Some(usage))
            }
            Ok(None) => Ok(self.cached_usage()),
            Err(err) => {
                if let Some(cached) = self.cached_usage() {
                    Ok(Some(cached))
                } else {
                    Err(err)
                }
            }
        }
    }

    fn supports_external_sessions(&self) -> bool {
        self.config().remote.is_none()
    }

    async fn list_external_sessions(
        &self,
        filter: Option<&Path>,
    ) -> Result<Vec<ExternalSessionInfo>> {
        if !self.supports_external_sessions() {
            return Ok(Vec::new());
        }
        let lease = self.history_connection().await?;
        let threads = lease.connection().list_threads().await?;
        Ok(threads
            .into_iter()
            .filter_map(|thread| {
                let cwd = crate::path::normalize_codex_path_for(&thread.info.cwd, false);
                if filter
                    .is_some_and(|filter| !external_cwd_matches(&cwd, &filter.to_string_lossy()))
                {
                    return None;
                }
                Some(ExternalSessionInfo {
                    title: thread.title().unwrap_or_else(|| "Codex 历史会话".into()),
                    provider: self.id(),
                    provider_session_id: thread.info.id,
                    cwd: (!cwd.is_empty()).then_some(cwd),
                    updated_at: thread
                        .updated_at
                        .and_then(|seconds| seconds.checked_mul(1000)),
                    model: thread.info.model,
                    already_imported_task_id: None,
                    matched_workspace_id: None,
                    source: Some("codex".into()),
                })
            })
            .collect())
    }

    async fn load_external_history(&self, id: &str, cwd: &Path) -> Result<ExternalHistory> {
        let lease = self.history_connection().await?;
        let thread = lease.connection().read_thread(id).await?;
        let native_cwd = crate::path::normalize_codex_path_for(&thread.info.cwd, false);
        let native_cwd = (!native_cwd.is_empty()).then_some(native_cwd);
        let mapper_cwd = native_cwd.as_deref().map_or(cwd, Path::new);
        let title = thread.title();
        let events = mapper::map_external_history(id, mapper_cwd, thread.turns, &thread.preview);
        Ok(ExternalHistory {
            model: thread.info.model,
            title,
            cwd: native_cwd,
            events,
        })
    }

    async fn revert_thread_to_turn_index(
        &self,
        spec: &SessionSpec,
        provider_session_id: &str,
        turn_index: usize,
        local_turn_count: usize,
    ) -> Result<bool> {
        let launch = build_launch(&self.config(), spec);
        let lease = self
            .pool
            .acquire(&self.id, &launch, &spec.task_id, &spec.raw_log_path)
            .await?;
        lease
            .connection()
            .revert_thread_to_turn_index(
                provider_session_id,
                &spec.cwd,
                turn_index,
                local_turn_count,
            )
            .await
    }

    async fn fork_session(
        &self,
        spec: &SessionSpec,
        provider_session_id: &str,
    ) -> Result<Option<String>> {
        let source_thread_id = provider_session_id.trim();
        if source_thread_id.is_empty() {
            return Ok(None);
        }

        let cfg = self.config();
        let launch = build_launch(&cfg, spec);
        let lease = self
            .pool
            .acquire(&self.id, &launch, &spec.task_id, &spec.raw_log_path)
            .await?;
        let conn = lease.connection();

        let policy_map = CodexPolicyMapping::from_braid(&spec.approval_policy);
        let initial_mode = normalize_initial_mode(spec.mode.as_deref());
        let effective_policy = effective_policy_for_mode(policy_map, &initial_mode);

        let params = ThreadForkParams {
            thread_id: source_thread_id.to_string(),
            cwd: Some(spec.cwd.to_string_lossy().into_owned()),
            model: trimmed_non_empty(spec.model.as_deref()).map(ToString::to_string),
            approval_policy: Some(effective_policy.approval_policy.to_string()),
            approvals_reviewer: Some("user".to_string()),
            sandbox: Some(effective_policy.sandbox_mode.to_string()),
            ephemeral: false,
            exclude_turns: true,
        };

        let Some(resp) = conn
            .thread_fork(&params, &spec.raw_log_path)
            .await
            .map_err(BraidError::from)?
        else {
            debug!(
                source_thread_id = %source_thread_id,
                "Codex CLI does not support thread/fork; falling back to summary fork"
            );
            return Ok(None);
        };

        let forked_id = resp.thread.id.trim().to_string();
        if forked_id.is_empty() || forked_id == source_thread_id {
            warn!(
                source_thread_id = %source_thread_id,
                forked_id = %forked_id,
                "Codex thread/fork returned an empty or identical thread.id; falling back"
            );
            return Ok(None);
        }

        // Unsubscribe immediately so the newly forked persistent thread does not stay live
        // until the user actually resumes the forked task.
        let _ = conn.thread_unsubscribe(&forked_id).await;
        Ok(Some(forked_id))
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let cfg = self.config();
        let launch = build_launch(&cfg, &spec);
        let lease = self
            .pool
            .acquire(&self.id, &launch, &spec.task_id, &spec.raw_log_path)
            .await?;
        let conn = lease.connection();

        let policy_map = CodexPolicyMapping::from_braid(&spec.approval_policy);
        let initial_mode = normalize_initial_mode(spec.mode.as_deref());
        let effective_policy = effective_policy_for_mode(policy_map, &initial_mode);

        let mut start_params = Map::new();
        start_params.insert(
            "cwd".to_string(),
            Value::String(spec.cwd.to_string_lossy().into_owned()),
        );
        start_params.insert(
            "approvalPolicy".to_string(),
            Value::String(effective_policy.approval_policy.to_string()),
        );
        start_params.insert(
            "approvalsReviewer".to_string(),
            Value::String("user".to_string()),
        );
        start_params.insert(
            "sandbox".to_string(),
            Value::String(effective_policy.sandbox_mode.to_string()),
        );
        // Always persist threads so `Provider::resume` works across process restarts.
        start_params.insert("ephemeral".to_string(), Value::Bool(false));
        start_params.insert("historyMode".to_string(), Value::String("paginated".into()));
        if let Some(model) = trimmed_non_empty(spec.model.as_deref()) {
            start_params.insert("model".to_string(), Value::String(model.to_string()));
        }

        let setup = conn
            .thread_start(Value::Object(start_params), &spec.raw_log_path)
            .await
            .map_err(BraidError::from)?;
        let thread_id = setup.thread.id.clone();
        if thread_id.is_empty() {
            return Err(BraidError::new(
                BraidError::INTERNAL,
                "Codex `thread/start` returned an empty thread.id",
            ));
        }

        let active_model = trimmed_non_empty(spec.model.as_deref())
            .map(ToString::to_string)
            .or_else(|| trimmed_non_empty(Some(&setup.model)).map(ToString::to_string))
            .or_else(|| trimmed_non_empty(setup.thread.model.as_deref()).map(ToString::to_string));
        let active_effort = spec.effort.clone().or_else(|| {
            setup
                .reasoning_effort
                .as_deref()
                .or(setup.thread.reasoning_effort.as_deref())
                .and_then(parse_codex_effort)
        });

        let mut state = ThreadSessionState::new(sink, spec.cwd.clone(), cfg.remote.is_some());
        state
            .mapper
            .seed_initial_settings(active_model.clone(), Some(initial_mode.clone()));
        let session_arc = conn.register_thread(&thread_id, spec.raw_log_path.clone(), state);

        let models = self.resolve_session_models(conn).await;
        let commands =
            merge_builtin_and_skill_commands(conn.list_skills_as_commands(&spec.cwd).await);
        let session_started = TaskEvent::SessionStarted {
            provider_session_id: thread_id.clone(),
            models,
            modes: default_codex_modes(),
            current_model: active_model.clone(),
            current_mode: Some(initial_mode.clone()),
        };

        {
            let mut guard = session_arc.lock();
            guard.flush_startup_with_session_started(session_started);
            if !commands.is_empty() {
                guard.emit(None, TaskEvent::CommandsAvailable { commands });
            }
        }

        let runtime = SessionRuntimeSettings {
            cwd: spec.cwd,
            additional_dirs: normalize_additional_dirs(&spec.additional_dirs),
            model: active_model,
            effort: active_effort,
            mode: initial_mode.clone(),
            base_policy: policy_map,
            active_policy: effective_policy,
            collaboration_mode_dirty: initial_mode == MODE_PLAN,
        };

        Ok(Box::new(CodexSession {
            thread_id,
            lease: Mutex::new(Some(lease)),
            runtime: Mutex::new(runtime),
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        let cfg = self.config();
        let launch = build_launch(&cfg, &spec);
        let lease = self
            .pool
            .acquire(&self.id, &launch, &spec.task_id, &spec.raw_log_path)
            .await?;
        let conn = lease.connection();

        let policy_map = CodexPolicyMapping::from_braid(&spec.approval_policy);
        let initial_mode = normalize_initial_mode(spec.mode.as_deref());
        let effective_policy = effective_policy_for_mode(policy_map, &initial_mode);

        let mut state = ThreadSessionState::new(sink, spec.cwd.clone(), cfg.remote.is_some());
        state.mapper.seed_initial_settings(
            trimmed_non_empty(spec.model.as_deref()).map(ToString::to_string),
            Some(initial_mode.clone()),
        );
        let session_arc =
            conn.register_thread(provider_session_id, spec.raw_log_path.clone(), state);

        let mut resume_params = Map::new();
        resume_params.insert(
            "threadId".to_string(),
            Value::String(provider_session_id.to_string()),
        );
        resume_params.insert(
            "cwd".to_string(),
            Value::String(spec.cwd.to_string_lossy().into_owned()),
        );
        resume_params.insert(
            "approvalPolicy".to_string(),
            Value::String(effective_policy.approval_policy.to_string()),
        );
        resume_params.insert(
            "approvalsReviewer".to_string(),
            Value::String("user".to_string()),
        );
        resume_params.insert(
            "sandbox".to_string(),
            Value::String(effective_policy.sandbox_mode.to_string()),
        );
        // Avoid downloading full historical turns; Braid already persists events in SQLite.
        resume_params.insert("excludeTurns".to_string(), Value::Bool(true));
        if let Some(model) = trimmed_non_empty(spec.model.as_deref()) {
            resume_params.insert("model".to_string(), Value::String(model.to_string()));
        }

        let setup = match conn
            .thread_resume(provider_session_id, Value::Object(resume_params))
            .await
        {
            Ok(setup) => setup,
            Err(err) => {
                conn.unregister_thread(provider_session_id);
                return Err(BraidError::from(err));
            }
        };

        let thread_id = if setup.thread.id.is_empty() {
            provider_session_id.to_string()
        } else {
            setup.thread.id.clone()
        };

        let active_model = trimmed_non_empty(spec.model.as_deref())
            .map(ToString::to_string)
            .or_else(|| trimmed_non_empty(Some(&setup.model)).map(ToString::to_string))
            .or_else(|| trimmed_non_empty(setup.thread.model.as_deref()).map(ToString::to_string));
        let active_effort = spec.effort.clone().or_else(|| {
            setup
                .reasoning_effort
                .as_deref()
                .or(setup.thread.reasoning_effort.as_deref())
                .and_then(parse_codex_effort)
        });

        let models = self.resolve_session_models(conn).await;
        let commands =
            merge_builtin_and_skill_commands(conn.list_skills_as_commands(&spec.cwd).await);
        let session_started = TaskEvent::SessionStarted {
            provider_session_id: thread_id.clone(),
            models,
            modes: default_codex_modes(),
            current_model: active_model.clone(),
            current_mode: Some(initial_mode.clone()),
        };

        {
            let mut guard = session_arc.lock();
            guard
                .mapper
                .seed_initial_settings(active_model.clone(), Some(initial_mode.clone()));
            guard.flush_startup_with_session_started(session_started);
            if !commands.is_empty() {
                guard.emit(None, TaskEvent::CommandsAvailable { commands });
            }
        }

        let runtime = SessionRuntimeSettings {
            cwd: spec.cwd,
            additional_dirs: normalize_additional_dirs(&spec.additional_dirs),
            model: active_model,
            effort: active_effort,
            mode: initial_mode.clone(),
            base_policy: policy_map,
            active_policy: effective_policy,
            collaboration_mode_dirty: initial_mode == MODE_PLAN,
        };

        // Re-apply effort / collaboration mode onto the resumed thread best-effort.
        let update_params = build_settings_update_params(&thread_id, &runtime);
        if let Err(err) = conn.thread_settings_update(&thread_id, update_params).await {
            debug!(thread_id = %thread_id, error = %err, "Best-effort thread/settings/update after resume ignored");
        }

        Ok(Box::new(CodexSession {
            thread_id,
            lease: Mutex::new(Some(lease)),
            runtime: Mutex::new(runtime),
        }))
    }
}

#[derive(Debug, Clone)]
struct SessionRuntimeSettings {
    cwd: PathBuf,
    additional_dirs: Vec<String>,
    model: Option<String>,
    effort: Option<Effort>,
    mode: String,
    base_policy: CodexPolicyMapping,
    active_policy: CodexPolicyMapping,
    /// Set when switching into or out of `plan` collaboration mode so `turn/start`
    /// sends an explicit `collaborationMode` payload.
    collaboration_mode_dirty: bool,
}

fn normalize_additional_dirs(dirs: &[PathBuf]) -> Vec<String> {
    let mut out = Vec::new();
    for dir in dirs {
        let value = dir.to_string_lossy();
        let trimmed = value.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// Active Braid [`ProviderSession`] backed by a Codex `app-server` thread.
pub struct CodexSession {
    thread_id: String,
    lease: Mutex<Option<ConnectionLease>>,
    runtime: Mutex<SessionRuntimeSettings>,
}

impl CodexSession {
    fn connection(&self) -> Result<Arc<crate::pool::CodexConnection>> {
        let guard = self.lease.lock();
        let lease = guard.as_ref().ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Codex session `{}` has already shut down", self.thread_id),
            )
        })?;
        let conn = Arc::clone(lease.connection());
        if conn.is_closed() {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!(
                    "Codex process backing thread `{}` is closed",
                    self.thread_id
                ),
            ));
        }
        Ok(conn)
    }

    /// Updates the reasoning effort used on subsequent turns for this session
    /// (`None` clears the override back to the model default).
    pub async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
        let conn = self.connection()?;
        let update_params = {
            let mut rt = self.runtime.lock();
            rt.effort = effort;
            build_settings_update_params(&self.thread_id, &rt)
        };
        if let Err(err) = conn
            .thread_settings_update(&self.thread_id, update_params)
            .await
        {
            debug!(thread_id = %self.thread_id, error = %err, "Best-effort effort sync ignored; will apply on turn/start");
        }
        Ok(())
    }

    fn steering_ids(&self) -> Option<(TurnId, String)> {
        let session = self.connection().ok()?.get_thread(&self.thread_id)?;
        let state = session.lock();
        if state.cancel_requested
            || state.compact_turn_active
            || state.review_turn_active
            || !state.pending_approvals.is_empty()
            || !state.pending_questions.is_empty()
        {
            return None;
        }
        Some((
            state.active_braid_turn_id.clone()?,
            state
                .active_codex_turn_id
                .clone()
                .filter(|id| !id.is_empty())?,
        ))
    }

    fn begin_turn_state(
        &self,
        session_arc: &Arc<Mutex<ThreadSessionState>>,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        is_compact: bool,
    ) -> Result<()> {
        let mut state = session_arc.lock();
        if state.active_braid_turn_id.is_some() {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                format!(
                    "Codex thread `{}` already has a turn in progress",
                    self.thread_id
                ),
            ));
        }
        state.active_braid_turn_id = Some(turn_id.clone());
        state.active_codex_turn_id = None;
        state.turn_started_at = Some(Instant::now());
        state.cancel_requested = false;
        state.compact_turn_active = is_compact;
        state.review_turn_active = false;
        state.compact_notice_emitted = false;
        state.compact_saw_async_turn = false;
        state.mapper.begin_turn();
        state.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnStarted { turn_id, content },
        );
        Ok(())
    }

    fn abort_turn_state(session_arc: &Arc<Mutex<ThreadSessionState>>) {
        let mut state = session_arc.lock();
        state.active_braid_turn_id = None;
        state.active_codex_turn_id = None;
        state.turn_started_at = None;
        state.cancel_requested = false;
        state.compact_turn_active = false;
        state.review_turn_active = false;
        state.compact_notice_emitted = false;
        state.compact_saw_async_turn = false;
    }

    fn finish_instant_turn(
        session_arc: &Arc<Mutex<ThreadSessionState>>,
        level: NoticeLevel,
        message: String,
    ) {
        let mut state = session_arc.lock();
        let Some(turn_id) = state.active_braid_turn_id.take() else {
            return;
        };
        let duration_ms = state
            .turn_started_at
            .take()
            .map(|started| started.elapsed().as_millis() as u64)
            .unwrap_or(0);
        state.active_codex_turn_id = None;
        state.cancel_requested = false;
        state.compact_turn_active = false;
        state.review_turn_active = false;
        state.compact_notice_emitted = false;
        state.compact_saw_async_turn = false;
        state.emit(Some(turn_id.clone()), TaskEvent::Notice { level, message });
        state.emit(
            Some(turn_id.clone()),
            TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms,
            },
        );
    }

    async fn dispatch_turn_start(
        &self,
        conn: Arc<crate::pool::CodexConnection>,
        session_arc: Arc<Mutex<ThreadSessionState>>,
        turn_id: TurnId,
        display_content: Vec<ContentBlock>,
        rpc_content: &[ContentBlock],
    ) -> Result<()> {
        let codex_input = content_blocks_to_codex_input(rpc_content);
        self.begin_turn_state(&session_arc, turn_id, display_content, false)?;

        let turn_params = {
            let mut rt = self.runtime.lock();
            let params = build_turn_start_params(&self.thread_id, &rt, codex_input);
            // After explicitly resetting `collaborationMode` back to `default`, we can stop
            // sending the experimental field on subsequent regular turns.
            if rt.mode != MODE_PLAN {
                rt.collaboration_mode_dirty = false;
            }
            params
        };

        let start_resp = match conn.turn_start(&self.thread_id, turn_params).await {
            Ok(resp) => resp,
            Err(err) => {
                Self::abort_turn_state(&session_arc);
                return Err(BraidError::from(err));
            }
        };

        self.attach_codex_turn_id(conn, session_arc, start_resp.turn.id)
            .await;
        Ok(())
    }

    async fn attach_codex_turn_id(
        &self,
        conn: Arc<crate::pool::CodexConnection>,
        session_arc: Arc<Mutex<ThreadSessionState>>,
        codex_turn_id: String,
    ) {
        let should_interrupt = {
            let mut state = session_arc.lock();
            if state.active_braid_turn_id.is_some() {
                state.active_codex_turn_id = Some(codex_turn_id.clone());
                state.cancel_requested
            } else {
                false
            }
        };

        if should_interrupt
            && !codex_turn_id.is_empty()
            && let Err(err) = conn.turn_interrupt(&self.thread_id, &codex_turn_id).await
        {
            warn!(
                thread_id = %self.thread_id,
                codex_turn_id = %codex_turn_id,
                error = %err,
                "Deferred turn/interrupt after cancel race failed"
            );
        }
    }

    async fn handle_compact_command(
        &self,
        conn: Arc<crate::pool::CodexConnection>,
        session_arc: Arc<Mutex<ThreadSessionState>>,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
    ) -> Result<()> {
        self.begin_turn_state(&session_arc, turn_id.clone(), content, true)?;

        if let Err(err) = conn.thread_compact_start(&self.thread_id).await {
            Self::abort_turn_state(&session_arc);
            return Err(BraidError::from(err));
        }

        // Real Codex emits async `turn/started` -> `item/completed(contextCompaction)` ->
        // `thread/compacted` -> `turn/completed`, whereas minimal servers may only return `{}`
        // or `thread/compacted` without a turn lifecycle. Complete safely after a short delay
        // if no async turn started, using `active_braid_turn_id.take()` to guarantee at most
        // one `TurnCompleted`.
        let session_watchdog = Arc::clone(&session_arc);
        let expected_turn_id = turn_id;
        tokio::spawn(async move {
            tokio::time::sleep(COMPACT_SYNC_FALLBACK_DELAY).await;
            let mut state = session_watchdog.lock();
            if state.active_braid_turn_id.as_deref() != Some(expected_turn_id.as_str())
                || !state.compact_turn_active
                || state.compact_saw_async_turn
            {
                return;
            }
            let Some(braid_turn_id) = state.active_braid_turn_id.take() else {
                return;
            };
            let duration_ms = state
                .turn_started_at
                .take()
                .map(|started| started.elapsed().as_millis() as u64)
                .unwrap_or(0);
            let need_notice = !state.compact_notice_emitted;
            state.active_codex_turn_id = None;
            state.cancel_requested = false;
            state.compact_turn_active = false;
            state.compact_notice_emitted = false;
            state.compact_saw_async_turn = false;
            if need_notice {
                state.emit(
                    Some(braid_turn_id.clone()),
                    TaskEvent::Notice {
                        level: NoticeLevel::Info,
                        message: "上下文已压缩".into(),
                    },
                );
            }
            state.emit(
                Some(braid_turn_id.clone()),
                TaskEvent::TurnCompleted {
                    turn_id: braid_turn_id,
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms,
                },
            );
        });

        Ok(())
    }

    async fn handle_review_command(
        &self,
        conn: Arc<crate::pool::CodexConnection>,
        session_arc: Arc<Mutex<ThreadSessionState>>,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        target: Value,
    ) -> Result<()> {
        self.begin_turn_state(&session_arc, turn_id, content, false)?;
        session_arc.lock().review_turn_active = true;
        let effort = self.runtime.lock().effort.clone();

        let resp = match conn
            .review_start(&self.thread_id, target, effort.as_ref())
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                Self::abort_turn_state(&session_arc);
                return Err(BraidError::from(err));
            }
        };

        self.attach_codex_turn_id(conn, session_arc, resp.turn.id)
            .await;
        Ok(())
    }

    async fn handle_mode_only_command(
        &self,
        session_arc: Arc<Mutex<ThreadSessionState>>,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        mode: &'static str,
    ) -> Result<()> {
        self.begin_turn_state(&session_arc, turn_id, content, false)?;

        if let Err(err) = self.set_mode(mode).await {
            Self::abort_turn_state(&session_arc);
            return Err(err);
        }

        let notice = if mode == MODE_PLAN {
            "已切换为规划模式"
        } else {
            "已切回默认模式"
        };
        Self::finish_instant_turn(&session_arc, NoticeLevel::Info, notice.to_string());
        Ok(())
    }

    async fn handle_goal_command(
        &self,
        conn: Arc<crate::pool::CodexConnection>,
        session_arc: Arc<Mutex<ThreadSessionState>>,
        turn_id: TurnId,
        content: Vec<ContentBlock>,
        arg: String,
    ) -> Result<()> {
        self.begin_turn_state(&session_arc, turn_id, content, false)?;

        let trimmed = arg.trim();
        if trimmed.is_empty() {
            Self::finish_instant_turn(
                &session_arc,
                NoticeLevel::Warning,
                "用法：/goal <目标描述> 或 /goal clear".to_string(),
            );
            return Ok(());
        }

        if trimmed.eq_ignore_ascii_case("clear") {
            if let Err(err) = conn.thread_goal_clear(&self.thread_id).await {
                Self::abort_turn_state(&session_arc);
                return Err(BraidError::from(err));
            }
            Self::finish_instant_turn(
                &session_arc,
                NoticeLevel::Info,
                "已清除当前会话目标".to_string(),
            );
            return Ok(());
        }

        if let Err(err) = conn.thread_goal_set(&self.thread_id, trimmed).await {
            Self::abort_turn_state(&session_arc);
            return Err(BraidError::from(err));
        }
        Self::finish_instant_turn(
            &session_arc,
            NoticeLevel::Info,
            format!("已设置当前会话目标：{trimmed}"),
        );
        Ok(())
    }
}

#[async_trait]
impl ProviderSession for CodexSession {
    fn provider_session_id(&self) -> &str {
        &self.thread_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let conn = self.connection()?;
        let session_arc = conn.get_thread(&self.thread_id).ok_or_else(|| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Codex thread `{}` is not registered", self.thread_id),
            )
        })?;

        if let Some(cmd) = parse_builtin_slash_command(&content) {
            match cmd {
                CodexSlashCommand::Compact => {
                    return self
                        .handle_compact_command(conn, session_arc, turn_id, content)
                        .await;
                }
                CodexSlashCommand::Review { target } => {
                    return self
                        .handle_review_command(conn, session_arc, turn_id, content, target)
                        .await;
                }
                CodexSlashCommand::SwitchMode { mode, rest } => {
                    if rest.is_empty() {
                        return self
                            .handle_mode_only_command(session_arc, turn_id, content, mode)
                            .await;
                    }
                    self.set_mode(mode).await?;
                    let rewritten = replace_first_text_block(&content, rest);
                    return self
                        .dispatch_turn_start(conn, session_arc, turn_id, content, &rewritten)
                        .await;
                }
                CodexSlashCommand::Goal { arg } => {
                    return self
                        .handle_goal_command(conn, session_arc, turn_id, content, arg)
                        .await;
                }
            }
        }

        self.dispatch_turn_start(conn, session_arc, turn_id, content.clone(), &content)
            .await
    }

    fn steering_turn(&self) -> Option<TurnId> {
        self.steering_ids().map(|(id, _)| id)
    }

    async fn steer(&self, turn_id: &str, text: &str) -> Result<()> {
        let (_, expected_id) = self
            .steering_ids()
            .filter(|(id, _)| id == turn_id)
            .ok_or_else(|| BraidError::new(BraidError::CONFLICT, "Codex turn is unavailable"))?;
        let input = content_blocks_to_codex_input(&[ContentBlock::Text { text: text.into() }]);
        self.connection()?
            .turn_steer(&self.thread_id, &expected_id, input)
            .await?;
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        let conn = self.connection()?;
        let codex_turn_id = {
            let Some(session_arc) = conn.get_thread(&self.thread_id) else {
                return Ok(());
            };
            let mut state = session_arc.lock();
            state.cancel_requested = true;
            state.active_codex_turn_id.clone()
        };

        conn.cancel_all_pending_approvals(&self.thread_id);

        if let Some(cid) = codex_turn_id
            && !cid.is_empty()
        {
            conn.turn_interrupt(&self.thread_id, &cid)
                .await
                .map_err(BraidError::from)?;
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

        let conn = self.connection()?;
        let update_params = {
            let mut rt = self.runtime.lock();
            rt.model = Some(trimmed.to_string());
            build_settings_update_params(&self.thread_id, &rt)
        };

        if let Err(err) = conn
            .thread_settings_update(&self.thread_id, update_params)
            .await
        {
            debug!(
                thread_id = %self.thread_id,
                model = %trimmed,
                error = %err,
                "Best-effort thread/settings/update for model ignored; will apply on next turn/start"
            );
        }

        if let Some(session_arc) = conn.get_thread(&self.thread_id) {
            let mut state = session_arc.lock();
            let current_mode = self.runtime.lock().mode.clone();
            state
                .mapper
                .seed_initial_settings(Some(trimmed.to_string()), Some(current_mode));
            let turn_id = state.active_braid_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::ModelChanged {
                    model: trimmed.to_string(),
                },
            );
        }

        Ok(())
    }

    async fn set_mode(&self, mode: &str) -> Result<()> {
        let trimmed = mode.trim();
        let canonical = match trimmed.to_ascii_lowercase().as_str() {
            MODE_DEFAULT => MODE_DEFAULT,
            MODE_PLAN => MODE_PLAN,
            MODE_ACCEPT_EDITS => MODE_ACCEPT_EDITS,
            MODE_READ_ONLY => MODE_READ_ONLY,
            _ => {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("Unsupported Codex mode `{trimmed}` (expected `default` or `plan`)"),
                ));
            }
        };

        let conn = self.connection()?;
        let update_params = {
            let mut rt = self.runtime.lock();
            let was_plan = rt.mode == MODE_PLAN;
            rt.mode = canonical.to_string();
            rt.active_policy = effective_policy_for_mode(rt.base_policy, canonical);
            if canonical == MODE_PLAN || was_plan {
                rt.collaboration_mode_dirty = true;
            }
            build_settings_update_params(&self.thread_id, &rt)
        };

        if let Err(err) = conn
            .thread_settings_update(&self.thread_id, update_params)
            .await
        {
            debug!(
                thread_id = %self.thread_id,
                mode = %canonical,
                error = %err,
                "Best-effort thread/settings/update for mode ignored; will apply on next turn/start"
            );
        }

        if let Some(session_arc) = conn.get_thread(&self.thread_id) {
            let mut state = session_arc.lock();
            let current_model = self.runtime.lock().model.clone();
            state
                .mapper
                .seed_initial_settings(current_model, Some(canonical.to_string()));
            let turn_id = state.active_braid_turn_id.clone();
            state.emit(
                turn_id,
                TaskEvent::ModeChanged {
                    mode: canonical.to_string(),
                },
            );
        }

        Ok(())
    }

    async fn set_effort(&self, effort: Option<Effort>) -> Result<()> {
        CodexSession::set_effort(self, effort).await
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        let conn = self.connection()?;
        conn.respond_approval(&self.thread_id, request_id, option_id)
    }

    async fn respond_question(
        &self,
        request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        let conn = self.connection()?;
        conn.respond_question(&self.thread_id, request_id, &answers, dismissed)
    }

    async fn shutdown(&self) -> Result<()> {
        let lease = self.lease.lock().take();
        let Some(lease) = lease else {
            return Ok(());
        };
        let conn = lease.connection();

        conn.cancel_all_pending_approvals(&self.thread_id);
        let active_codex_turn = conn
            .get_thread(&self.thread_id)
            .and_then(|s| s.lock().active_codex_turn_id.clone());
        if let Some(cid) = active_codex_turn
            && !cid.is_empty()
        {
            let _ = conn.turn_interrupt(&self.thread_id, &cid).await;
        }
        if let Err(err) = conn.thread_unsubscribe(&self.thread_id).await {
            debug!(thread_id = %self.thread_id, error = %err, "thread/unsubscribe returned error during shutdown");
        }
        conn.unregister_thread(&self.thread_id);
        conn.flush_raw_logs().await;
        lease.release();
        Ok(())
    }
}

impl Drop for CodexSession {
    fn drop(&mut self) {
        if let Some(lease) = self.lease.lock().take() {
            let conn = lease.connection();
            conn.cancel_all_pending_approvals(&self.thread_id);
            conn.unregister_thread(&self.thread_id);
            lease.release();
        }
    }
}

#[derive(Debug, PartialEq)]
enum CodexSlashCommand {
    Compact,
    Review { target: Value },
    SwitchMode { mode: &'static str, rest: String },
    Goal { arg: String },
}

/// Parses a built-in Codex slash command when the prompt has no image attachments
/// and its first block is plain text starting with a supported `/command`.
fn parse_builtin_slash_command(content: &[ContentBlock]) -> Option<CodexSlashCommand> {
    if content
        .iter()
        .any(|block| matches!(block, ContentBlock::Image { .. }))
    {
        return None;
    }
    let first_text = match content.first()? {
        ContentBlock::Text { text } => text.trim(),
        _ => return None,
    };
    if !first_text.starts_with('/') {
        return None;
    }

    let (cmd_token, rest_raw) = match first_text.find(char::is_whitespace) {
        Some(idx) => (&first_text[..idx], first_text[idx..].trim()),
        None => (first_text, ""),
    };

    match cmd_token.to_ascii_lowercase().as_str() {
        "/compact" => {
            if rest_raw.is_empty() {
                Some(CodexSlashCommand::Compact)
            } else {
                None
            }
        }
        "/review" => {
            let target = if rest_raw.is_empty() {
                json!({ "type": "uncommittedChanges" })
            } else if let Some(branch) = rest_raw
                .strip_prefix("branch:")
                .map(str::trim)
                .filter(|b| !b.is_empty())
            {
                json!({ "type": "baseBranch", "branch": branch })
            } else {
                json!({ "type": "custom", "instructions": rest_raw })
            };
            Some(CodexSlashCommand::Review { target })
        }
        "/plan" => Some(CodexSlashCommand::SwitchMode {
            mode: MODE_PLAN,
            rest: rest_raw.to_string(),
        }),
        "/default" => Some(CodexSlashCommand::SwitchMode {
            mode: MODE_DEFAULT,
            rest: rest_raw.to_string(),
        }),
        "/goal" => Some(CodexSlashCommand::Goal {
            arg: rest_raw.to_string(),
        }),
        _ => None,
    }
}

fn replace_first_text_block(content: &[ContentBlock], next_text: String) -> Vec<ContentBlock> {
    let mut out = content.to_vec();
    if let Some(ContentBlock::Text { text }) = out.first_mut() {
        *text = next_text;
    }
    out
}

fn trimmed_non_empty(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

fn effective_policy_for_mode(base: CodexPolicyMapping, mode: &str) -> CodexPolicyMapping {
    match mode {
        MODE_ACCEPT_EDITS => CodexPolicyMapping {
            approval_policy: "on-request",
            sandbox_mode: "workspace-write",
        },
        MODE_READ_ONLY => CodexPolicyMapping {
            approval_policy: base.approval_policy,
            sandbox_mode: "read-only",
        },
        _ => base,
    }
}

fn build_collaboration_mode_json(rt: &SessionRuntimeSettings) -> Option<Value> {
    if !rt.collaboration_mode_dirty && rt.mode != MODE_PLAN {
        return None;
    }
    let model = rt.model.as_deref()?;
    let mode_kind = if rt.mode == MODE_PLAN {
        MODE_PLAN
    } else {
        MODE_DEFAULT
    };
    let effort_val = rt
        .effort
        .as_ref()
        .map(|e| Value::String(effort_to_codex_value(e).to_string()))
        .unwrap_or(Value::Null);

    Some(json!({
        "mode": mode_kind,
        "settings": {
            "model": model,
            "reasoning_effort": effort_val,
            "developer_instructions": Value::Null,
        }
    }))
}

fn build_settings_update_params(thread_id: &str, rt: &SessionRuntimeSettings) -> Value {
    let mut map = Map::new();
    map.insert("threadId".to_string(), Value::String(thread_id.to_string()));
    map.insert(
        "approvalPolicy".to_string(),
        Value::String(rt.active_policy.approval_policy.to_string()),
    );
    map.insert(
        "approvalsReviewer".to_string(),
        Value::String("user".to_string()),
    );
    map.insert(
        "sandboxPolicy".to_string(),
        rt.active_policy
            .sandbox_policy_json_with_roots(&rt.additional_dirs),
    );
    if let Some(model) = &rt.model {
        map.insert("model".to_string(), Value::String(model.clone()));
    }
    if let Some(effort) = &rt.effort {
        map.insert(
            "effort".to_string(),
            Value::String(effort_to_codex_value(effort).to_string()),
        );
    } else {
        map.insert("effort".to_string(), Value::Null);
    }
    if let Some(collab) = build_collaboration_mode_json(rt) {
        map.insert("collaborationMode".to_string(), collab);
    }
    Value::Object(map)
}

fn build_turn_start_params(
    thread_id: &str,
    rt: &SessionRuntimeSettings,
    input: Vec<Value>,
) -> Value {
    let mut map = Map::new();
    map.insert("threadId".to_string(), Value::String(thread_id.to_string()));
    map.insert("input".to_string(), Value::Array(input));
    map.insert(
        "cwd".to_string(),
        Value::String(rt.cwd.to_string_lossy().into_owned()),
    );
    map.insert(
        "approvalPolicy".to_string(),
        Value::String(rt.active_policy.approval_policy.to_string()),
    );
    map.insert(
        "approvalsReviewer".to_string(),
        Value::String("user".to_string()),
    );
    map.insert(
        "sandboxPolicy".to_string(),
        rt.active_policy
            .sandbox_policy_json_with_roots(&rt.additional_dirs),
    );
    if let Some(model) = &rt.model {
        map.insert("model".to_string(), Value::String(model.clone()));
    }
    if let Some(effort) = &rt.effort {
        map.insert(
            "effort".to_string(),
            Value::String(effort_to_codex_value(effort).to_string()),
        );
    }
    if let Some(collab) = build_collaboration_mode_json(rt) {
        map.insert("collaborationMode".to_string(), collab);
    }
    Value::Object(map)
}

/// Converts Braid [`ContentBlock`] items into Codex `turn/start` `UserInput` JSON items.
pub fn content_blocks_to_codex_input(content: &[ContentBlock]) -> Vec<Value> {
    let mut out = Vec::with_capacity(content.len().max(1));
    for block in content {
        match block {
            ContentBlock::Text { text } => {
                out.push(json!({
                    "type": "text",
                    "text": text,
                }));
            }
            ContentBlock::Image {
                mime_type,
                data_base64,
            } => {
                let mime = if mime_type.trim().is_empty() {
                    "image/png"
                } else {
                    mime_type.trim()
                };
                out.push(json!({
                    "type": "image",
                    "url": format!("data:{mime};base64,{data_base64}"),
                }));
            }
            ContentBlock::FileRef { path, range } => {
                let reference = match range {
                    Some((start, end)) => format!("@{path}:{start}-{end}"),
                    None => format!("@{path}"),
                };
                out.push(json!({
                    "type": "text",
                    "text": reference,
                }));
            }
        }
    }
    if out.is_empty() {
        out.push(json!({ "type": "text", "text": "" }));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec_with(policy: ApprovalPolicy) -> SessionSpec {
        SessionSpec {
            task_id: "task-1".into(),
            cwd: PathBuf::from(r"C:\repo"),
            additional_dirs: Vec::new(),
            model: Some("codex/gpt-6-luna".into()),
            mode: None,
            effort: Some(Effort::Low),
            approval_policy: policy,
            extra_args: vec![],
            env: vec![],
            raw_log_path: PathBuf::from("raw.jsonl"),
        }
    }

    #[test]
    fn build_launch_isolates_full_auto_and_shares_ask_and_auto_edit() {
        let cfg = CodexConfig::new().with_executable(r"C:\fake\codex.exe");
        let ask = build_launch(&cfg, &spec_with(ApprovalPolicy::Ask));
        let auto_edit = build_launch(&cfg, &spec_with(ApprovalPolicy::AutoEdit));
        let full_auto = build_launch(&cfg, &spec_with(ApprovalPolicy::FullAuto));

        assert_eq!(ask.args, vec!["app-server", "--stdio"]);
        assert_eq!(ask, auto_edit);
        assert!(full_auto.args.iter().any(|a| a.contains("never")));
        assert!(
            full_auto
                .args
                .iter()
                .any(|a| a.contains("danger-full-access"))
        );
    }

    #[test]
    fn converts_all_content_blocks_to_codex_user_inputs() {
        let inputs = content_blocks_to_codex_input(&[
            ContentBlock::Text {
                text: "check this".into(),
            },
            ContentBlock::Image {
                mime_type: "image/png".into(),
                data_base64: "AAAA".into(),
            },
            ContentBlock::FileRef {
                path: "src/lib.rs".into(),
                range: Some((10, 25)),
            },
        ]);

        assert_eq!(inputs.len(), 3);
        assert_eq!(inputs[0], json!({"type": "text", "text": "check this"}));
        assert_eq!(
            inputs[1],
            json!({"type": "image", "url": "data:image/png;base64,AAAA"})
        );
        assert_eq!(
            inputs[2],
            json!({"type": "text", "text": "@src/lib.rs:10-25"})
        );
    }

    #[test]
    fn set_config_clears_caches_and_updates_runtime_config() {
        let provider = codex_provider();
        *provider.cached_models.lock() = Some(vec![ModelInfo {
            id: "codex/gpt-6-luna".into(),
            display_name: "GPT-6-Luna".into(),
            efforts: vec![Effort::Low],
            is_default: true,
        }]);
        *provider.cached_usage.lock() = Some(ProviderUsage {
            items: vec![],
            fetched_at: 100,
        });

        provider.set_config(
            CodexConfig::new()
                .with_executable(r"C:\custom\codex.exe")
                .with_extra_args(vec!["-c".into(), "foo=bar".into()]),
        );
        provider.set_process_mode(ProcessMode::PerTask);

        assert!(provider.cached_models().is_none());
        assert!(provider.cached_usage().is_none());
        assert_eq!(provider.pool().config().process_mode, ProcessMode::PerTask);
        assert_eq!(
            provider.config().executable,
            Some(PathBuf::from(r"C:\custom\codex.exe"))
        );
    }
}

#[cfg(test)]
mod external_history_tests {
    use std::fs::{self, OpenOptions};
    use std::io::{self, BufRead, Write};
    use std::process::Command;

    use braid_core::BraidCore;
    use braid_protocol::{ImportExternalSessionInput, TaskEvent, TaskStatus};
    use braid_provider_agy::{AgyConfig, agy_provider_with_config};
    use serde_json::{Value, json};

    use super::*;

    const FAKE_PROVIDER: &str = "BRAID_WP49_TEST_PROVIDER";
    const FAKE_PROJECT: &str = "BRAID_WP49_TEST_PROJECT";
    const FAKE_LOG: &str = "BRAID_WP49_TEST_LOG";
    const FAKE_HARNESS: &str = "BRAID_WP49_TEST_HARNESS";
    const FAKE_APP_DATA_DIR: &str = "BRAID_WP49_TEST_APP_DATA_DIR";
    const FAKE_FAIL_SOURCE: &str = "BRAID_WP49_TEST_FAIL_SOURCE";
    const ACP_ID: &str = "agy-external-project";
    const ACP_DESKTOP_RAW_ID: &str = "agy-desktop-project";
    const ACP_DESKTOP_ID: &str = "desktop:agy-desktop-project";
    const CODEX_ID: &str = "codex-external-project";

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn imports_history_and_resumes_fake_acp_and_codex() {
        let temp = tempfile::tempdir().unwrap();
        let raw_project = temp.path().join("项目 Space");
        fs::create_dir(&raw_project).unwrap();
        let canonical = fs::canonicalize(&raw_project).unwrap();
        let project = canonical
            .to_str()
            .and_then(|value| value.strip_prefix(r"\\?\"))
            .map(PathBuf::from)
            .unwrap_or(canonical);
        let cwd = project.to_str().unwrap();
        let launcher = build_fake_launcher(temp.path());
        let log = temp.path().join("requests.jsonl");
        let test_exe = std::env::current_exe().unwrap();
        let env = |provider: &str| {
            vec![
                (FAKE_PROVIDER.to_owned(), provider.to_owned()),
                (FAKE_PROJECT.to_owned(), cwd.to_owned()),
                (FAKE_LOG.to_owned(), log.to_str().unwrap().to_owned()),
                (
                    FAKE_HARNESS.to_owned(),
                    test_exe.to_str().unwrap().to_owned(),
                ),
            ]
        };

        let store_dir = temp.path().join("store");
        let core = BraidCore::open_in(&store_dir).await.unwrap();
        let agy = Arc::new(agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&launcher)
                .with_log_dir(temp.path().join("agy-logs"))
                .with_desktop_app_data_dir("")
                .with_env(env("agy")),
            Default::default(),
        ));
        let codex = Arc::new(codex_provider_with_config(
            CodexConfig::new()
                .with_executable(&launcher)
                .with_env(env("codex")),
            Default::default(),
        ));
        core.register_provider(agy.clone());
        core.register_provider(codex.clone());
        let workspace = core.workspace_add(cwd).await.unwrap();

        let all = core
            .provider_list_external_sessions(None, None)
            .await
            .unwrap();
        assert_eq!(all.len(), 4);
        assert_eq!(all[0].updated_at, Some(1_800_000_000_000));
        assert_eq!(all[0].source.as_deref(), Some("codex"));
        let encoded = all
            .iter()
            .find(|entry| entry.provider_session_id == "agy-encoded")
            .unwrap();
        assert_eq!(encoded.source.as_deref(), Some("antigravity-cli"));
        assert!(encoded.title.ends_with('�'));
        assert_eq!(
            encoded
                .cwd
                .as_deref()
                .unwrap()
                .replace('\\', "/")
                .to_lowercase(),
            "d:/work space/项目"
        );
        assert_eq!(encoded.updated_at, Some(1_700_000_000_123));
        let encoded_filter = agy
            .list_external_sessions(Some(Path::new("D:/WORK SPACE/项目/")))
            .await
            .unwrap();
        assert_eq!(encoded_filter.len(), 1);
        assert_eq!(encoded_filter[0].provider_session_id, "agy-encoded");
        let matched = core
            .provider_list_external_sessions(None, Some(&workspace.id))
            .await
            .unwrap();
        assert_eq!(matched.len(), 2);
        assert!(
            matched
                .iter()
                .all(|row| row.matched_workspace_id.as_deref() == Some(&workspace.id))
        );

        for (provider, id, load, resume, prompt) in [
            (
                "agy",
                ACP_ID,
                "session/load",
                "session/resume",
                "session/prompt",
            ),
            (
                "codex",
                CODEX_ID,
                "thread/read",
                "thread/resume",
                "turn/start",
            ),
        ] {
            let entry = matched.iter().find(|row| row.provider == provider).unwrap();
            let input = ImportExternalSessionInput {
                provider: provider.into(),
                provider_session_id: id.into(),
                workspace_id: None,
                title: None,
                // Exercise native metadata lookup when the caller supplies only the ID.
                cwd: None,
                auto_add_workspace: false,
            };
            let (imported, duplicate) = tokio::join!(
                core.task_import_external_session(input.clone()),
                core.task_import_external_session(input),
            );
            let task = imported.unwrap();
            assert_eq!(duplicate.unwrap().id, task.id);
            assert_eq!(task.status, TaskStatus::Disconnected);
            assert_eq!(task.provider_session_id.as_deref(), Some(id));
            assert_eq!(task.workspace_id, workspace.id);
            assert_eq!(task.title, entry.title);
            assert_eq!(task.model.as_deref(), Some("history-model"));

            // Open a second Store to assert replay is committed to SQLite.
            let reopened = BraidCore::open_in(&store_dir).await.unwrap();
            let store = reopened.store();
            let events = store.events().after(&task.id, 0, 100).await.unwrap();
            assert_eq!(events.len() as u64, task.last_event_seq);
            assert!(events.iter().any(|e| matches!(&e.event,
                TaskEvent::TurnStarted { content, .. } if content == &[ContentBlock::Text { text: "历史问题".into() }])));
            assert!(events.iter().any(|e| matches!(&e.event,
                TaskEvent::ReasoningDelta { text, .. } if text == "历史思考")));
            assert!(events.iter().any(|e| matches!(&e.event,
                TaskEvent::MessageDelta { text, .. } if text == "历史回答")));
            assert!(
                events
                    .iter()
                    .any(|e| matches!(&e.event, TaskEvent::MessageDone { .. }))
            );
            assert!(
                events
                    .iter()
                    .any(|e| matches!(&e.event, TaskEvent::ToolCallStarted { .. }))
            );
            assert!(
                events
                    .iter()
                    .any(|e| matches!(&e.event, TaskEvent::ToolCallUpdated { .. }))
            );
            assert!(
                matches!(&events.last().unwrap().event, TaskEvent::Notice { message, .. } if message.contains("可直接继续对话"))
            );
            assert_eq!(store.turns().list_by_task(&task.id).await.unwrap().len(), 1);
            assert!(
                core.provider_list_external_sessions(Some(provider), Some(&workspace.id))
                    .await
                    .unwrap()
                    .iter()
                    .any(|row| row.already_imported_task_id.as_deref() == Some(&task.id))
            );

            let requests = fake_requests(&log);
            assert_eq!(
                requests
                    .iter()
                    .filter(|request| request["method"] == load)
                    .count(),
                1
            );
            assert!(
                requests
                    .iter()
                    .all(|request| request["method"] != prompt && request["method"] != resume)
            );
            if provider == "agy" {
                let index = requests
                    .iter()
                    .position(|request| request["method"] == load)
                    .unwrap();
                assert_eq!(requests[index]["params"]["sessionId"], id);
                assert_eq!(requests[index + 1]["method"], "session/close");
                assert_eq!(requests[index + 1]["params"]["sessionId"], id);
                assert!(events.iter().any(|e| matches!(
                    &e.event,
                    TaskEvent::ContextUpdated {
                        used_tokens: 31,
                        ..
                    }
                )));
            } else {
                assert!(requests.iter().any(|request| request["method"] == load
                    && request["params"]["includeTurns"] == true));
                assert!(
                    requests
                        .iter()
                        .any(|request| request["method"] == "thread/list"
                            && request["params"]["cursor"] == "next-page")
                );
            }

            let turn = core
                .task_prompt(
                    &task.id,
                    vec![ContentBlock::Text {
                        text: "继续".into(),
                    }],
                )
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(12), async {
                loop {
                    let events = core.task_events(&task.id, task.last_event_seq, 100).await.unwrap();
                    if events.iter().any(|event| matches!(&event.event,
                        TaskEvent::TurnCompleted { turn_id, .. } if turn_id == &turn))
                    {
                        assert!(events.iter().any(|event| matches!(&event.event, TaskEvent::MessageDelta { text, .. } if text.contains("原上下文已恢复"))));
                        assert!(events.iter().all(|event| !matches!(&event.event, TaskEvent::MessageDelta { text, .. } if text.contains("历史回答"))));
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }).await.expect("resumed turn did not finish");
            let requests = fake_requests(&log);
            let index = requests
                .iter()
                .position(|request| request["method"] == resume)
                .unwrap();
            let field = if provider == "agy" {
                "sessionId"
            } else {
                "threadId"
            };
            assert_eq!(requests[index]["params"][field], id);
            assert!(
                requests[index + 1..]
                    .iter()
                    .any(|request| request["method"] == prompt && request["params"][field] == id)
            );
        }
        assert_eq!(core.task_list(None).await.unwrap().len(), 2);
        core.shutdown().await;
        agy.shutdown_pool().await;
        codex.shutdown_pool().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn imports_agy_desktop_and_cli_sources_and_resumes_across_restarts() {
        let temp = tempfile::tempdir().unwrap();
        let raw_project = temp.path().join("桌面项目 Space");
        fs::create_dir(&raw_project).unwrap();
        let canonical = fs::canonicalize(&raw_project).unwrap();
        let project = canonical
            .to_str()
            .and_then(|value| value.strip_prefix(r"\\?\"))
            .map(PathBuf::from)
            .unwrap_or(canonical);
        let cwd = project.to_str().unwrap();
        let launcher = build_fake_launcher(temp.path());
        let log = temp.path().join("desktop-requests.jsonl");
        let test_exe = std::env::current_exe().unwrap();
        let base_env = |fail_source: Option<&str>| {
            let mut vars = vec![
                (FAKE_PROVIDER.to_owned(), "agy".to_owned()),
                (FAKE_PROJECT.to_owned(), cwd.to_owned()),
                (FAKE_LOG.to_owned(), log.to_str().unwrap().to_owned()),
                (
                    FAKE_HARNESS.to_owned(),
                    test_exe.to_str().unwrap().to_owned(),
                ),
            ];
            if let Some(target) = fail_source {
                vars.push((FAKE_FAIL_SOURCE.to_owned(), target.to_owned()));
            }
            vars
        };

        // 1. Single-source degradation: desktop fails -> CLI still succeeds; CLI fails -> desktop
        // still succeeds; both fail -> returns Err.
        let desktop_fails = agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&launcher)
                .with_log_dir(temp.path().join("agy-logs-fail-desktop"))
                .with_desktop_app_data_dir("antigravity")
                .with_env(base_env(Some("antigravity"))),
            Default::default(),
        );
        let cli_only = desktop_fails.list_external_sessions(None).await.unwrap();
        assert!(!cli_only.is_empty());
        assert!(
            cli_only
                .iter()
                .all(|entry| entry.source.as_deref() == Some("antigravity-cli"))
        );
        desktop_fails.shutdown_pool().await;

        let cli_fails = agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&launcher)
                .with_log_dir(temp.path().join("agy-logs-fail-cli"))
                .with_desktop_app_data_dir("antigravity")
                .with_env(base_env(Some("default"))),
            Default::default(),
        );
        let desktop_only = cli_fails.list_external_sessions(None).await.unwrap();
        assert_eq!(desktop_only.len(), 1);
        assert_eq!(
            desktop_only[0].source.as_deref(),
            Some("antigravity-desktop")
        );
        assert_eq!(desktop_only[0].provider_session_id, ACP_DESKTOP_ID);
        cli_fails.shutdown_pool().await;

        let both_fail = agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&launcher)
                .with_log_dir(temp.path().join("agy-logs-fail-both"))
                .with_desktop_app_data_dir("antigravity")
                .with_env(base_env(Some("all"))),
            Default::default(),
        );
        assert!(both_fail.list_external_sessions(None).await.is_err());
        both_fail.shutdown_pool().await;

        // Clear log before running the full scan -> import -> resume -> restart -> resume flow.
        let _ = fs::remove_file(&log);

        let store_dir = temp.path().join("desktop-store");
        let core = BraidCore::open_in(&store_dir).await.unwrap();
        let agy = Arc::new(agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&launcher)
                .with_log_dir(temp.path().join("agy-logs-dual"))
                .with_desktop_app_data_dir("antigravity")
                .with_env(base_env(None)),
            Default::default(),
        ));
        core.register_provider(agy.clone());
        let workspace = core.workspace_add(cwd).await.unwrap();

        // 2. Dual-source scan returns both CLI and Desktop entries sorted by updated_at descending.
        let listed = core
            .provider_list_external_sessions(Some("agy"), None)
            .await
            .unwrap();
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[0].provider_session_id, ACP_DESKTOP_ID);
        assert_eq!(listed[0].source.as_deref(), Some("antigravity-desktop"));
        assert_eq!(
            listed[0].matched_workspace_id.as_deref(),
            Some(workspace.id.as_str())
        );
        assert_eq!(listed[1].provider_session_id, ACP_ID);
        assert_eq!(listed[1].source.as_deref(), Some("antigravity-cli"));
        assert!(listed[0].updated_at > listed[1].updated_at);
        assert!(listed[1].updated_at > listed[2].updated_at);

        // 3. Import the desktop session concurrently -> idempotent dedup, zero prompt, bare wire ID
        // on --app-data-dir antigravity, followed immediately by session/close.
        let input = ImportExternalSessionInput {
            provider: "agy".into(),
            provider_session_id: ACP_DESKTOP_ID.into(),
            workspace_id: None,
            title: None,
            cwd: None,
            auto_add_workspace: false,
        };
        let (first, second) = tokio::join!(
            core.task_import_external_session(input.clone()),
            core.task_import_external_session(input),
        );
        let task = first.unwrap();
        assert_eq!(second.unwrap().id, task.id);
        assert_eq!(task.status, TaskStatus::Disconnected);
        assert_eq!(task.provider_session_id.as_deref(), Some(ACP_DESKTOP_ID));
        assert_eq!(task.workspace_id, workspace.id);
        assert_eq!(task.title, "Antigravity 桌面版会话");

        let events = core.task_events(&task.id, 0, 100).await.unwrap();
        assert!(events.iter().any(|e| matches!(&e.event,
            TaskEvent::TurnStarted { content, .. } if content == &[ContentBlock::Text { text: "桌面版历史问题".into() }])));
        assert!(events.iter().any(|e| matches!(&e.event,
            TaskEvent::MessageDelta { text, .. } if text == "桌面版历史回答")));

        let after_import_requests = fake_requests(&log);
        let load_idx = after_import_requests
            .iter()
            .position(|req| req["method"] == "session/load")
            .unwrap();
        assert_eq!(
            after_import_requests[load_idx]["_appDataDir"],
            "antigravity"
        );
        assert_eq!(
            after_import_requests[load_idx]["params"]["sessionId"],
            ACP_DESKTOP_RAW_ID
        );
        assert_eq!(
            after_import_requests[load_idx + 1]["method"],
            "session/close"
        );
        assert_eq!(
            after_import_requests[load_idx + 1]["_appDataDir"],
            "antigravity"
        );
        assert_eq!(
            after_import_requests[load_idx + 1]["params"]["sessionId"],
            ACP_DESKTOP_RAW_ID
        );
        assert!(
            after_import_requests
                .iter()
                .all(|req| req["method"] != "session/prompt" && req["method"] != "session/resume")
        );

        let rescanned = core
            .provider_list_external_sessions(Some("agy"), Some(&workspace.id))
            .await
            .unwrap();
        assert!(rescanned.iter().any(|row| {
            row.provider_session_id == ACP_DESKTOP_ID
                && row.source.as_deref() == Some("antigravity-desktop")
                && row.already_imported_task_id.as_deref() == Some(task.id.as_str())
        }));

        // 4. First lazy resume: sends session/resume + session/prompt with bare wire ID to
        // --app-data-dir antigravity, and preserves `desktop:` prefix in SQLite & SessionStarted.
        let turn1 = core
            .task_prompt(
                &task.id,
                vec![ContentBlock::Text {
                    text: "第一次续聊".into(),
                }],
            )
            .await
            .unwrap();
        let after_seq_1 = task.last_event_seq;
        let last_seq_1 = tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let events = core.task_events(&task.id, after_seq_1, 100).await.unwrap();
                if events.iter().any(|ev| {
                    matches!(&ev.event, TaskEvent::TurnCompleted { turn_id, .. } if turn_id == &turn1)
                }) {
                    assert!(events.iter().any(|ev| matches!(
                        &ev.event,
                        TaskEvent::SessionStarted { provider_session_id, .. }
                            if provider_session_id == ACP_DESKTOP_ID
                    )));
                    assert!(events.iter().any(|ev| matches!(
                        &ev.event,
                        TaskEvent::MessageDelta { text, .. } if text.contains("桌面版上下文已恢复")
                    )));
                    break events.last().unwrap().seq;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("first desktop resumed turn did not finish");

        let persisted_after_first = core.task_get(&task.id).await.unwrap();
        assert_eq!(
            persisted_after_first.provider_session_id.as_deref(),
            Some(ACP_DESKTOP_ID)
        );

        let requests_after_first = fake_requests(&log);
        let resume1_idx = requests_after_first
            .iter()
            .position(|req| req["method"] == "session/resume")
            .unwrap();
        assert_eq!(
            requests_after_first[resume1_idx]["_appDataDir"],
            "antigravity"
        );
        assert_eq!(
            requests_after_first[resume1_idx]["params"]["sessionId"],
            ACP_DESKTOP_RAW_ID
        );
        assert!(requests_after_first[resume1_idx + 1..].iter().any(|req| {
            req["method"] == "session/prompt"
                && req["_appDataDir"] == "antigravity"
                && req["params"]["sessionId"] == ACP_DESKTOP_RAW_ID
        }));

        // 5. Simulate disconnect/app restart by shutting down Core + pool and reopening SQLite,
        // then sending a second turn to confirm routing still targets --app-data-dir antigravity.
        core.shutdown().await;
        agy.shutdown_pool().await;

        let reopened_core = BraidCore::open_in(&store_dir).await.unwrap();
        let agy2 = Arc::new(agy_provider_with_config(
            AgyConfig::new()
                .with_executable(&launcher)
                .with_log_dir(temp.path().join("agy-logs-dual-restart"))
                .with_desktop_app_data_dir("antigravity")
                .with_env(base_env(None)),
            Default::default(),
        ));
        reopened_core.register_provider(agy2.clone());

        let persisted_before_second = reopened_core.task_get(&task.id).await.unwrap();
        assert_eq!(
            persisted_before_second.provider_session_id.as_deref(),
            Some(ACP_DESKTOP_ID)
        );

        let before_second_count = fake_requests(&log).len();
        let turn2 = reopened_core
            .task_prompt(
                &task.id,
                vec![ContentBlock::Text {
                    text: "重启后二次续聊".into(),
                }],
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let events = reopened_core
                    .task_events(&task.id, last_seq_1, 100)
                    .await
                    .unwrap();
                if events.iter().any(|ev| {
                    matches!(&ev.event, TaskEvent::TurnCompleted { turn_id, .. } if turn_id == &turn2)
                }) {
                    assert!(events.iter().any(|ev| matches!(
                        &ev.event,
                        TaskEvent::SessionStarted { provider_session_id, .. }
                            if provider_session_id == ACP_DESKTOP_ID
                    )));
                    assert!(events.iter().any(|ev| matches!(
                        &ev.event,
                        TaskEvent::MessageDelta { text, .. } if text.contains("桌面版上下文已恢复")
                    )));
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("second desktop resumed turn after restart did not finish");

        let second_requests = &fake_requests(&log)[before_second_count..];
        let resume2_idx = second_requests
            .iter()
            .position(|req| req["method"] == "session/resume")
            .unwrap();
        assert_eq!(second_requests[resume2_idx]["_appDataDir"], "antigravity");
        assert_eq!(
            second_requests[resume2_idx]["params"]["sessionId"],
            ACP_DESKTOP_RAW_ID
        );
        assert!(second_requests[resume2_idx + 1..].iter().any(|req| {
            req["method"] == "session/prompt"
                && req["_appDataDir"] == "antigravity"
                && req["params"]["sessionId"] == ACP_DESKTOP_RAW_ID
        }));
        assert_eq!(
            reopened_core
                .task_get(&task.id)
                .await
                .unwrap()
                .provider_session_id
                .as_deref(),
            Some(ACP_DESKTOP_ID)
        );

        reopened_core.shutdown().await;
        agy2.shutdown_pool().await;
    }

    fn fake_requests(log: &Path) -> Vec<Value> {
        fs::read_to_string(log)
            .unwrap()
            .lines()
            .map(|entry| serde_json::from_str(entry).unwrap())
            .collect()
    }

    fn build_fake_launcher(dir: &Path) -> PathBuf {
        let source = dir.join("launch.rs");
        let binary = dir.join(format!("wp49-fake{}", std::env::consts::EXE_SUFFIX));
        // A tiny native launcher accepts CLI-specific argv on Windows and Unix while
        // the ignored child test supplies the fake protocol with existing serde dependencies.
        fs::write(&source, r#"
fn main() {
    let mode = std::env::var("BRAID_WP49_TEST_PROVIDER").unwrap();
    let args: Vec<String> = std::env::args().collect();
    let mut app_data_dir = "default".to_string();
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        if arg == "--app-data-dir" || arg == "--app_data_dir" {
            if let Some(val) = iter.next() {
                app_data_dir = val.clone();
            }
        } else if let Some(val) = arg.strip_prefix("--app-data-dir=").or_else(|| arg.strip_prefix("--app_data_dir=")) {
            app_data_dir = val.to_string();
        }
    }
    match args.get(1).map(String::as_str) {
        Some("--version") if mode == "agy" => println!("agy 1.5.24"),
        Some("--version") => println!("codex-cli 0.173.1"),
        Some("models") if mode == "agy" => println!("history-model\tHistory Model"),
        Some("acp" | "app-server") => {
            let child = std::process::Command::new(std::env::var_os("BRAID_WP49_TEST_HARNESS").unwrap())
                .env("BRAID_WP49_TEST_APP_DATA_DIR", app_data_dir)
                .args(["--exact", "external_history_tests::fake_protocol_child", "--ignored", "--nocapture"])
                .status().unwrap();
            std::process::exit(child.code().unwrap_or(1));
        }
        other => panic!("Unexpected fake CLI arguments: {other:?}"),
    }
}
"#).unwrap();
        let result = Command::new("rustc")
            .arg(source)
            .arg("-o")
            .arg(&binary)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        binary
    }

    #[test]
    #[ignore = "JSON-RPC fixture invoked only by the offline integration test"]
    fn fake_protocol_child() {
        let provider = std::env::var(FAKE_PROVIDER).unwrap();
        let cwd = std::env::var(FAKE_PROJECT).unwrap();
        let app_data_dir =
            std::env::var(FAKE_APP_DATA_DIR).unwrap_or_else(|_| "default".to_owned());
        let fail_source = std::env::var(FAKE_FAIL_SOURCE).ok();
        let is_desktop = app_data_dir == "antigravity";
        let active_acp_id = if is_desktop {
            ACP_DESKTOP_RAW_ID
        } else {
            ACP_ID
        };
        let mut log = OpenOptions::new()
            .create(true)
            .append(true)
            .open(std::env::var_os(FAKE_LOG).unwrap())
            .unwrap();
        let mut output = io::stdout().lock();
        // Keep the libtest progress prefix out of the first JSON-RPC message.
        writeln!(output).unwrap();
        let mut send = |message: Value| {
            writeln!(output, "{message}").unwrap();
            output.flush().unwrap();
        };
        let acp_setup = json!({
            "sessionId": active_acp_id, "models": { "currentModelId": "history-model", "availableModels": [] },
        });
        let codex_info = json!({ "id": CODEX_ID, "name": "Codex 项目历史", "cwd": cwd,
            "model": "history-model", "updatedAt": 1_800_000_000_i64, "preview": "历史问题" });
        let acp_update = |update| {
            json!({
                "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": active_acp_id, "update": update }
            })
        };
        for line in io::stdin().lock().lines() {
            let line = line.unwrap();
            let mut request: Value = serde_json::from_str(&line).unwrap();
            if let Some(obj) = request.as_object_mut() {
                obj.insert(
                    "_appDataDir".to_owned(),
                    Value::String(app_data_dir.clone()),
                );
            }
            log.write_all(format!("{request}\n").as_bytes()).unwrap();
            let Some(id) = request.get("id") else {
                continue;
            };
            let params = &request["params"];
            let method = request["method"].as_str().unwrap();
            if method == "session/list"
                && fail_source
                    .as_deref()
                    .is_some_and(|target| target == "all" || target == app_data_dir)
            {
                send(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": format!("simulated failure for {app_data_dir}") }
                }));
                continue;
            }
            let result = match method {
                "initialize" if provider == "agy" => json!({
                    "protocolVersion": 1,
                    "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "list": {}, "resume": {}, "close": {} } }
                }),
                "initialize" => {
                    json!({ "userAgent": "fake", "codexHome": cwd, "platformFamily": "test", "platformOs": "test" })
                }
                "account/read" => {
                    json!({ "account": { "type": "apiKey" }, "requiresOpenaiAuth": false })
                }
                "account/rateLimits/read" => {
                    json!({ "rateLimits": { "limitId": "codex", "primary": null } })
                }
                "model/list" => {
                    json!({ "data": [{ "id": "history-model", "model": "history-model", "displayName": "History Model" }] })
                }
                "skills/list" => json!({ "data": [] }),
                "session/list" if is_desktop => json!({ "sessions": [
                    { "sessionId": ACP_DESKTOP_RAW_ID, "cwd": cwd.replace('\\', "/"), "title": "Antigravity 桌面版会话", "updatedAt": "2024-09-15T12:00:00Z" }
                ] }),
                "session/list" => json!({ "sessions": [
                    { "sessionId": ACP_ID, "cwd": cwd.replace('\\', "/"), "title": "Antigravity 项目历史", "updatedAt": "2024-08-01T12:00:00Z" },
                    { "sessionId": "agy-encoded", "cwd": "/d%3A/Work%20Space/%E9%A1%B9%E7%9B%AE", "title": "路径容错�", "updatedAt": "2023-11-15T06:13:20.12345+08:00" }
                ] }),
                "session/load" => {
                    assert_eq!(params["sessionId"], active_acp_id);
                    let (q1, q2, answer) = if is_desktop {
                        ("桌面版", "历史问题", "桌面版历史回答")
                    } else {
                        ("历史", "问题", "历史回答")
                    };
                    for update in [
                        json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": q1 } }),
                        json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": q2 } }),
                        json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "历史思考" } }),
                        json!({ "sessionUpdate": "tool_call", "toolCallId": "read", "title": "读取说明", "kind": "read", "status": "pending" }),
                        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "read", "status": "completed", "rawOutput": "说明内容" }),
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": answer } }),
                        json!({ "sessionUpdate": "usage_update", "used": 31, "size": 1024 }),
                    ] {
                        send(acp_update(update));
                    }
                    acp_setup.clone()
                }
                "session/resume" => {
                    assert_eq!(params["sessionId"], active_acp_id);
                    acp_setup.clone()
                }
                "session/prompt" => {
                    assert_eq!(params["sessionId"], active_acp_id);
                    let reply = if is_desktop {
                        "桌面版上下文已恢复"
                    } else {
                        "原上下文已恢复"
                    };
                    send(acp_update(
                        json!({"sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": reply }}),
                    ));
                    json!({ "stopReason": "end_turn" })
                }
                "thread/list" if params["archived"] == true => json!({ "data": [] }),
                "thread/list" if params["cursor"] == "next-page" => json!({ "data": [
                    { "id": "codex-other", "cwd": "C:\\Other", "name": null, "preview": "目录外会话", "updatedAt": 10 }
                ] }),
                "thread/list" => {
                    assert_eq!(params["sortKey"], "updated_at");
                    json!({ "data": [codex_info], "nextCursor": "next-page" })
                }
                "thread/read" => {
                    assert_eq!(params["threadId"], CODEX_ID);
                    assert_eq!(params["includeTurns"], true);
                    let mut thread = codex_info.clone();
                    thread["turns"] = json!([{ "id": "historical-turn", "status": "completed", "items": [
                        { "type": "userMessage", "id": "user", "content": [{ "type": "text", "text": "历史问题" }] },
                        { "type": "reasoning", "id": "think", "summary": ["历史思考"], "content": [] },
                        { "type": "commandExecution", "id": "exec", "command": "git status", "cwd": cwd,
                          "status": "completed", "exitCode": 0, "aggregatedOutput": "clean" },
                        { "type": "agentMessage", "id": "agent", "text": "历史回答" }
                    ] }]);
                    json!({ "thread": thread })
                }
                "thread/resume" => {
                    assert_eq!(params["threadId"], CODEX_ID);
                    assert_eq!(params["excludeTurns"], true);
                    json!({ "thread": codex_info, "cwd": cwd, "model": "history-model" })
                }
                "turn/start" => {
                    assert_eq!(params["threadId"], CODEX_ID);
                    send(
                        json!({ "id": id, "result": { "turn": { "id": "next-turn", "status": "inProgress" } } }),
                    );
                    send(
                        json!({ "method": "item/completed", "params": { "threadId": CODEX_ID, "turnId": "next-turn",
                        "item": { "id": "next-item", "type": "agentMessage", "text": "原上下文已恢复" } } }),
                    );
                    send(
                        json!({ "method": "turn/completed", "params": { "threadId": CODEX_ID,
                        "turn": { "id": "next-turn", "status": "completed" } } }),
                    );
                    continue;
                }
                "session/close"
                | "session/set_config_option"
                | "session/set_mode"
                | "thread/settings/update"
                | "thread/unsubscribe" => json!({}),
                other => panic!("Unexpected fake protocol method: {other}"),
            };
            send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        }
    }
}
