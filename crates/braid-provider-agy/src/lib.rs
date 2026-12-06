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

pub mod launch;
pub mod mapping;
pub mod models;
pub mod probe;
mod usage;

use std::path::PathBuf;

use async_trait::async_trait;
use braid_acp::{AcpConnection, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProcessPool, AcpProvider};
use braid_core::error::Result;
use braid_core::provider::SessionSpec;
use braid_protocol::{
    ApprovalPolicy, Effort, ModelInfo, NoticeLevel, ProviderId, ProviderInfo, ProviderUsage,
    TaskEvent,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use tracing::{debug, warn};

use crate::launch::{build_launch, collect_host_env_remove};
use crate::mapping::map_extra_update;
use crate::models::{effort_to_agy_value, split_model_and_effort};
use crate::probe::{fetch_agy_models, probe_agy};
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

/// Convenience alias for an [`AcpProvider`] configured with [`AgyFlavor`].
pub type AgyProvider = AcpProvider<AgyFlavor>;

/// Configuration options for [`AgyFlavor`].
#[derive(Debug, Clone, Default)]
pub struct AgyConfig {
    /// Optional explicit path (or command name) to the `agy` executable.
    pub executable: Option<PathBuf>,
    /// Optional directory where `agy acp --log-file` logs are written.
    /// Defaults to Braid's log directory (`%APPDATA%\Braid\logs` on Windows).
    pub log_dir: Option<PathBuf>,
    /// Additional process-level CLI arguments appended to `agy acp`.
    pub extra_args: Vec<String>,
    /// Additional environment variables applied when probing or spawning `agy`.
    pub env: Vec<(String, String)>,
}

impl AgyConfig {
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
}

/// [`AcpFlavor`] implementation for Antigravity CLI (`agy`).
pub struct AgyFlavor {
    config: RwLock<AgyConfig>,
    cached_models: Mutex<Option<Vec<ModelInfo>>>,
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
            config: RwLock::new(config),
            cached_models: Mutex::new(None),
        }
    }

    /// Returns a snapshot of this flavor's current configuration.
    pub fn config(&self) -> AgyConfig {
        self.config.read().clone()
    }

    /// Replaces this flavor's runtime configuration and clears cached models.
    pub fn set_config(&self, config: AgyConfig) {
        *self.config.write() = config;
        self.clear_model_cache();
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

#[async_trait]
impl AcpFlavor for AgyFlavor {
    fn id(&self) -> ProviderId {
        PROVIDER_ID.to_string()
    }

    fn display_name(&self) -> &str {
        DISPLAY_NAME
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
        outcome.info.capabilities.usage = true;
        outcome.info
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        if let Some(cached) = self.cached_models.lock().clone() {
            return Ok(cached);
        }
        self.refresh_models().await
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        fetch_agy_usage(&self.config()).await.map(Some)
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
            if let Err(err) = conn
                .set_config_option(session_id, "thought_level", level)
                .await
            {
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
                    conn.set_config_option(session_id, "thought_level", level)
                        .await?;
                }
                Ok(())
            }
            Err(_) => conn.set_model(session_id, trimmed).await,
        }
    }

    async fn set_mode(&self, conn: &AcpConnection, session_id: &str, mode: &str) -> Result<()> {
        let trimmed = mode.trim();
        match conn.set_mode(session_id, trimmed).await {
            Ok(()) => Ok(()),
            Err(_) => conn
                .set_config_option(session_id, "mode", trimmed)
                .await
                .map(|_| ()),
        }
    }

    async fn set_effort(
        &self,
        conn: &AcpConnection,
        session_id: &str,
        effort: Option<Effort>,
    ) -> Result<()> {
        let Some(effort) = effort else {
            return Ok(());
        };
        let level = effort_to_agy_value(&effort);
        debug!(
            session_id = %session_id,
            thought_level = %level,
            "Updating agy session thought_level"
        );
        conn.set_config_option(session_id, "thought_level", level)
            .await
            .map(|_| ())
    }

    fn extra_mapping(&self, update: &Value) -> Vec<TaskEvent> {
        map_extra_update(update)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec_with(policy: ApprovalPolicy, mode: Option<&str>) -> SessionSpec {
        SessionSpec {
            task_id: "task-1".into(),
            cwd: PathBuf::from("."),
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
        assert_eq!(launch.env, vec![("BRAID_TEST".into(), "1".into())]);
    }
}
