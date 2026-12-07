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
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_core::ssh::Ssh;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ModelInfo, NoticeLevel, ProviderId, ProviderInfo,
    ProviderUsage, SlashCommand, StopReason, TaskEvent, TurnId,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};
use tracing::{debug, warn};

use crate::models::{
    CodexPolicyMapping, MODE_ACCEPT_EDITS, MODE_DEFAULT, MODE_PLAN, MODE_READ_ONLY,
    default_codex_modes, effort_to_codex_value, normalize_initial_mode, parse_codex_effort,
};
use crate::pool::{
    CodexLaunch, CodexPoolConfig, CodexProcessPool, ConnectionLease, ProcessMode,
    ThreadSessionState, UsageCallback,
};
use crate::probe::{fetch_codex_models, fetch_codex_usage, find_codex_executable, probe_codex};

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
#[derive(Debug, Clone, Default)]
pub struct CodexConfig {
    /// Optional explicit path (or command name) to the `codex` executable.
    pub executable: Option<PathBuf>,
    remote: Option<Ssh>,
    /// Additional process-level CLI arguments appended to `codex app-server --stdio`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `codex`.
    pub env: Vec<(String, String)>,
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
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        return CodexLaunch {
            program: ssh.executable().to_path_buf(),
            args: ssh.agent_argv(program, &args),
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
        }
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
        if let Some(conn) = self.pool.any_live_connection()
            && let Ok(models) = conn.list_models().await
            && !models.is_empty()
        {
            *self.cached_models.lock() = Some(models.clone());
            return Ok(models);
        }
        let cfg = self.config();
        let models = fetch_codex_models(&cfg).await?;
        *self.cached_models.lock() = Some(models.clone());
        Ok(models)
    }

    async fn resolve_session_models(&self, conn: &crate::pool::CodexConnection) -> Vec<ModelInfo> {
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
    model: Option<String>,
    effort: Option<Effort>,
    mode: String,
    base_policy: CodexPolicyMapping,
    active_policy: CodexPolicyMapping,
    /// Set when switching into or out of `plan` collaboration mode so `turn/start`
    /// sends an explicit `collaborationMode` payload.
    collaboration_mode_dirty: bool,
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

        let resp = match conn.review_start(&self.thread_id, target).await {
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
        rt.active_policy.sandbox_policy_json(),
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
        rt.active_policy.sandbox_policy_json(),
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
