//! Desktop application state, startup assembly, provider configuration injection,
//! diagnostics export, and graceful shutdown coordination.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use braid_acp::{AcpPoolConfig, ProcessMode};
use braid_core::BraidCore;
use braid_core::error::{BraidError, Result};
use braid_core::provider::Provider;
use braid_core::ssh::{Ssh, map_ssh_error};
use braid_git::Git;
use braid_protocol::{
    DiagnosticsDirTarget, DiagnosticsPaths, ProviderConfig, ProviderEnvEntry, ProviderProcessMode,
    SshHostConfig,
};
use braid_provider_agy::{
    AgyConfig, AgyProvider, PROVIDER_ID as AGY_PROVIDER_ID, agy_provider_with_config,
};
use braid_provider_codex::pool::{CodexPoolConfig, ProcessMode as CodexProcessMode};
use braid_provider_codex::{
    CodexConfig, CodexProvider, PROVIDER_ID as CODEX_PROVIDER_ID, codex_provider_with_config,
};
use braid_provider_mock::MockProvider;
use braid_store::Store;
use serde_json::json;
use tokio::sync::{Mutex, RwLock, RwLockReadGuard};
use tracing::{info, warn};

use crate::logging::{utc_timestamp_compact, utc_timestamp_iso};

/// Budget for shutting down active sessions and flushing EventBus on app exit.
const CORE_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(1_800);
/// Budget for draining and terminating pooled ACP child processes on app exit.
const POOL_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(1_200);

/// Managed desktop application state shared across all Tauri commands and lifecycle hooks.
pub(crate) struct AppState {
    core: Arc<BraidCore>,
    agy_provider: Arc<AgyProvider>,
    codex_provider: Arc<CodexProvider>,
    provider_config_write: Mutex<()>,
    ssh_routing: RwLock<()>,
    ssh_providers: Mutex<HashMap<String, RemoteProviders>>,
    shutdown_started: AtomicBool,
    shutdown_completed: AtomicBool,
}

struct RemoteProviders {
    agy: Arc<AgyProvider>,
    codex: Arc<CodexProvider>,
}

impl RemoteProviders {
    fn register(core: &BraidCore, ssh: Ssh) -> Self {
        let enabled = ssh.host().enabled;
        let agy = Arc::new(agy_provider_with_config(
            AgyConfig::new()
                .with_ssh(ssh.clone())
                .with_log_dir(core.store().paths().logs()),
            AcpPoolConfig::default(),
        ));
        let codex = Arc::new(codex_provider_with_config(
            CodexConfig::new().with_ssh(ssh),
            CodexPoolConfig::default(),
        ));
        core.register_provider(Arc::clone(&agy) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex) as Arc<dyn Provider>);
        let providers = Self { agy, codex };
        providers.set_enabled(core, enabled);
        providers
    }

    fn set_enabled(&self, core: &BraidCore, enabled: bool) {
        core.set_provider_enabled(&self.agy.id(), enabled);
        core.set_provider_enabled(&self.codex.id(), enabled);
    }

    async fn shutdown(&self) {
        tokio::join!(self.agy.shutdown_pool(), self.codex.shutdown_pool());
    }
}

impl AppState {
    /// Runs the WP-14 startup assembly sequence against an opened [`Store`]:
    ///
    /// 1. Ensure log directories exist & apply best-effort raw log retention cleanup.
    /// 2. Detect the system Git executable.
    /// 3. Load persisted `agy` configuration (`provider_configs.config_json`) and build `AgyProvider`.
    /// 4. Construct `BraidCore` and register `agy` (plus `mock` in debug builds or when enabled).
    /// 5. Recover any tasks interrupted before the previous exit (`Starting`/`Running`/`AwaitingApproval` -> `Disconnected`).
    pub(crate) async fn initialize(store: Store) -> Result<Self> {
        let paths = store.paths().clone();
        ensure_dir(&paths.logs()).await?;
        ensure_dir(&paths.raw_logs()).await?;

        cleanup_expired_raw_logs(&store).await;

        let git = match Git::detect().await {
            Ok(git) => {
                info!("Git detected for desktop runtime");
                Some(git)
            }
            Err(err) => {
                warn!(error = %err, "Git executable not detected; Git features will be unavailable");
                None
            }
        };

        let agy_config = load_provider_config(&store, AGY_PROVIDER_ID).await?;
        let (flavor_cfg, pool_mode) = to_agy_settings(&agy_config, &paths.logs());
        let pool_cfg = AcpPoolConfig {
            process_mode: pool_mode,
            ..AcpPoolConfig::default()
        };
        let agy_provider = Arc::new(agy_provider_with_config(flavor_cfg, pool_cfg));

        let codex_config = load_provider_config(&store, CODEX_PROVIDER_ID).await?;
        let (codex_cfg, codex_pool_mode) = to_codex_settings(&codex_config);
        let codex_pool_cfg = CodexPoolConfig {
            process_mode: codex_pool_mode,
            ..CodexPoolConfig::default()
        };
        let codex_provider = Arc::new(codex_provider_with_config(codex_cfg, codex_pool_cfg));

        let core = Arc::new(BraidCore::with_git(store.clone(), git));
        core.register_provider(Arc::clone(&agy_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex_provider) as Arc<dyn Provider>);
        core.set_provider_enabled(AGY_PROVIDER_ID, agy_config.enabled);
        core.set_provider_enabled(CODEX_PROVIDER_ID, codex_config.enabled);

        let mut registered_providers = vec![AGY_PROVIDER_ID, CODEX_PROVIDER_ID];
        if should_register_mock(&store).await {
            let mock = Arc::new(MockProvider::new());
            core.register_provider(mock as Arc<dyn Provider>);
            let id = braid_provider_mock::PROVIDER_ID;
            core.set_provider_enabled(id, load_provider_config(&store, id).await?.enabled);
            registered_providers.push(id);
        }

        let mut ssh_providers = HashMap::new();
        for host in store.ssh_hosts().list().await.map_err(ssh_store_error)? {
            let id = host.id.clone();
            match Ssh::new(host) {
                Ok(ssh) => {
                    ssh_providers.insert(id, RemoteProviders::register(&core, ssh));
                }
                Err(error) => warn!(host_id = %id, %error, "Could not register saved SSH host"),
            }
        }

        match core.recover_interrupted_tasks().await {
            Ok(recovered) if !recovered.is_empty() => {
                info!(
                    count = recovered.len(),
                    "Recovered interrupted tasks from previous session as Disconnected"
                );
            }
            Ok(_) => {}
            Err(err) => {
                warn!(error = %err, "Failed to recover interrupted tasks during startup");
            }
        }

        info!(
            data_dir = %paths.data_dir().display(),
            providers = ?registered_providers,
            agy_process_mode = ?agy_config.process_mode,
            codex_process_mode = ?codex_config.process_mode,
            "Braid desktop state initialized"
        );

        Ok(Self {
            core,
            agy_provider,
            codex_provider,
            provider_config_write: Mutex::new(()),
            ssh_routing: RwLock::new(()),
            ssh_providers: Mutex::new(ssh_providers),
            shutdown_started: AtomicBool::new(false),
            shutdown_completed: AtomicBool::new(false),
        })
    }

    /// Returns the underlying [`BraidCore`] facade.
    pub(crate) fn core(&self) -> &Arc<BraidCore> {
        &self.core
    }

    pub(crate) async fn lock_ssh_routing(&self) -> RwLockReadGuard<'_, ()> {
        self.ssh_routing.read().await
    }

    pub(crate) async fn ssh_host_save(&self, host: SshHostConfig) -> Result<SshHostConfig> {
        let ssh = Ssh::new(host.clone()).map_err(map_ssh_error)?;
        let _route = self.ssh_routing.write().await;
        let mut providers = self.ssh_providers.lock().await;
        let hosts = self.core.store().ssh_hosts();
        let existing = hosts.get(&host.id).await.map_err(ssh_store_error)?;
        let toggle_only = existing.is_some_and(|mut old| {
            old.enabled = host.enabled;
            old == host
        }) && providers.contains_key(&host.id);
        if !toggle_only {
            self.ensure_host_idle(&host.id).await?;
        }
        hosts.save(&host).await.map_err(ssh_store_error)?;
        if let Some(current) = providers.get(&host.id).filter(|_| toggle_only) {
            current.set_enabled(&self.core, host.enabled);
        } else {
            let new = RemoteProviders::register(&self.core, ssh);
            if let Some(old) = providers.insert(host.id.clone(), new) {
                old.shutdown().await;
            }
        }
        Ok(host)
    }

    pub(crate) async fn ssh_host_delete(&self, host_id: &str) -> Result<()> {
        let _route = self.ssh_routing.write().await;
        let mut providers = self.ssh_providers.lock().await;
        self.ensure_host_idle(host_id).await?;
        if !self
            .core
            .store()
            .ssh_hosts()
            .delete(host_id)
            .await
            .map_err(ssh_store_error)?
        {
            return Err(BraidError::new(BraidError::NOT_FOUND, "SSH 主机不存在。"));
        }
        if let Some(old) = providers.remove(host_id) {
            self.core.registry().unregister(&old.agy.id());
            self.core.registry().unregister(&old.codex.id());
            old.shutdown().await;
        }
        Ok(())
    }

    async fn ensure_host_idle(&self, id: &str) -> Result<()> {
        for kind in ["agy", "codex"] {
            if self
                .core
                .has_live_provider_tasks(&format!("ssh:{id}:{kind}"))
                .await?
            {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "此 SSH 主机仍有活跃会话，请先结束会话后再编辑连接或移除主机。",
                ));
            }
        }
        Ok(())
    }

    /// Reads persisted per-provider configuration (`provider_configs.config_json`).
    pub(crate) async fn provider_config_get(&self, provider_id: &str) -> Result<ProviderConfig> {
        let id = normalize_provider_id(provider_id)?;
        load_provider_config(self.core.store(), id).await
    }

    /// Saves per-provider configuration to SQLite and applies runtime updates to live providers.
    pub(crate) async fn provider_config_set(
        &self,
        provider_id: &str,
        config: ProviderConfig,
    ) -> Result<ProviderConfig> {
        let id = normalize_provider_id(provider_id)?;
        let _write = self.provider_config_write.lock().await;
        let sanitized = sanitize_provider_config(config);
        let mut value = serde_json::to_value(&sanitized).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to serialize provider config: {err}"),
            )
        })?;

        // Preserve optional extension keys stored in `provider_configs.config_json`
        // (such as `maxConcurrentTasks`) when updating standard ProviderConfig fields.
        if let Ok(Some(serde_json::Value::Object(mut existing))) =
            self.core.store().provider_configs().get(id).await
            && let serde_json::Value::Object(updated_fields) = value
        {
            for (k, v) in updated_fields {
                existing.insert(k, v);
            }
            value = serde_json::Value::Object(existing);
        }

        self.core
            .store()
            .provider_configs()
            .set(id, &value)
            .await
            .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        self.core.notify_limits_changed();
        let was_enabled = self.core.is_provider_enabled(id);
        if !sanitized.enabled {
            self.core.set_provider_enabled(id, false);
        }

        if id == AGY_PROVIDER_ID {
            let (flavor_cfg, pool_mode) =
                to_agy_settings(&sanitized, &self.core.store().paths().logs());
            self.agy_provider.flavor().set_config(flavor_cfg);
            self.agy_provider.set_process_mode(pool_mode);
            // Re-registering in-place clears stale probe/model caches in ProviderRegistry.
            self.core
                .register_provider(Arc::clone(&self.agy_provider) as Arc<dyn Provider>);
            info!(
                process_mode = ?sanitized.process_mode,
                has_custom_executable = sanitized.executable.is_some(),
                extra_arg_count = sanitized.extra_args.len(),
                env_count = sanitized.env.len(),
                "Applied updated provider_configs to AgyProvider"
            );
        } else if id == CODEX_PROVIDER_ID {
            let (codex_cfg, pool_mode) = to_codex_settings(&sanitized);
            self.codex_provider.set_config(codex_cfg);
            self.codex_provider.set_process_mode(pool_mode);
            self.core
                .register_provider(Arc::clone(&self.codex_provider) as Arc<dyn Provider>);
            info!(
                process_mode = ?sanitized.process_mode,
                has_custom_executable = sanitized.executable.is_some(),
                extra_arg_count = sanitized.extra_args.len(),
                env_count = sanitized.env.len(),
                "Applied updated provider_configs to CodexProvider"
            );
        }

        if sanitized.enabled {
            self.core.set_provider_enabled(id, true);
        } else if was_enabled && matches!(id, AGY_PROVIDER_ID | CODEX_PROVIDER_ID) {
            // The pool API drains all connections. When a task still owns one, leave it
            // running and let each unleased connection use the pool's normal idle timeout.
            match self.core.has_live_provider_tasks(id).await {
                Ok(false) if id == AGY_PROVIDER_ID => self.agy_provider.shutdown_pool().await,
                Ok(false) => self.codex_provider.shutdown_pool().await,
                Ok(true) => {}
                Err(err) => {
                    warn!(provider_id = id, error = %err, "Could not check whether provider pool is idle")
                }
            }
        }

        Ok(sanitized)
    }

    /// Returns real platform data, logs, and raw protocol log paths.
    pub(crate) fn diagnostics_paths(&self) -> DiagnosticsPaths {
        let paths = self.core.store().paths();
        DiagnosticsPaths {
            data_dir: paths.data_dir().to_string_lossy().into_owned(),
            logs_dir: paths.logs().to_string_lossy().into_owned(),
            raw_logs_dir: paths.raw_logs().to_string_lossy().into_owned(),
        }
    }

    /// Resolves the absolute directory path for [`DiagnosticsDirTarget`].
    pub(crate) fn diagnostics_dir_path(&self, target: DiagnosticsDirTarget) -> PathBuf {
        let paths = self.core.store().paths();
        match target {
            DiagnosticsDirTarget::Data => paths.data_dir().to_path_buf(),
            DiagnosticsDirTarget::Logs => paths.logs(),
        }
    }

    /// Writes a sanitized diagnostic summary JSON file inside `<logs_dir>` and returns its path.
    ///
    /// Strictly excludes credentials, environment variable values, and user prompt transcripts.
    pub(crate) async fn diagnostics_export(&self) -> Result<String> {
        let paths = self.diagnostics_paths();
        let logs_dir = self.core.store().paths().logs();
        ensure_dir(&logs_dir).await?;

        let settings = self.core.settings_get().await?;
        let workspaces = self.core.workspace_list().await?;
        let tasks = self.core.task_list(None).await?;
        let providers = self.core.provider_list().await?;
        let agy_cfg = self.provider_config_get(AGY_PROVIDER_ID).await?;
        let codex_cfg = self.provider_config_get(CODEX_PROVIDER_ID).await?;

        let log_files = list_log_filenames(&logs_dir);
        let now = SystemTime::now();
        let filename = format!("diagnostics-{}.json", utc_timestamp_compact(now));
        let export_path = logs_dir.join(filename);

        let payload = json!({
            "exportedAt": utc_timestamp_iso(now),
            "appVersion": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "paths": paths,
            "settings": settings,
            "workspaceCount": workspaces.len(),
            "taskCount": tasks.len(),
            "providers": providers.iter().map(|p| json!({
                "id": p.id,
                "displayName": p.display_name,
                "status": p.status,
                "version": p.version,
                "executable": p.executable,
                "capabilities": p.capabilities,
                "statusDetail": p.status_detail,
            })).collect::<Vec<_>>(),
            "agyConfigSummary": {
                "processMode": agy_cfg.process_mode,
                "hasCustomExecutable": agy_cfg.executable.is_some(),
                "extraArgCount": agy_cfg.extra_args.len(),
                "envEntryCount": agy_cfg.env.len(),
            },
            "codexConfigSummary": {
                "processMode": codex_cfg.process_mode,
                "hasCustomExecutable": codex_cfg.executable.is_some(),
                "extraArgCount": codex_cfg.extra_args.len(),
                "envEntryCount": codex_cfg.env.len(),
            },
            "logFiles": log_files,
        });

        let formatted = serde_json::to_string_pretty(&payload).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to format diagnostics report: {err}"),
            )
        })?;

        tokio::fs::write(&export_path, formatted)
            .await
            .map_err(|err| {
                BraidError::new(
                    BraidError::INTERNAL,
                    format!(
                        "Failed to write diagnostics report '{}': {err}",
                        export_path.display()
                    ),
                )
            })?;

        let path_str = export_path.to_string_lossy().into_owned();
        info!(path = %path_str, "Exported sanitized diagnostics summary");
        Ok(path_str)
    }

    /// Marks shutdown as started, returning `true` only for the first caller.
    pub(crate) fn try_begin_shutdown(&self) -> bool {
        !self.shutdown_started.swap(true, Ordering::AcqRel)
    }

    /// Returns `true` once shutdown has completed.
    pub(crate) fn is_shutdown_completed(&self) -> bool {
        self.shutdown_completed.load(Ordering::Acquire)
    }

    /// Gracefully shuts down active sessions (`core.shutdown()`) and then drains the
    /// `AgyProvider` process pool (`agy_provider.shutdown_pool()`) within a combined 3s cap.
    pub(crate) async fn run_shutdown(&self) {
        info!("Shutting down Braid desktop runtime (3s cap)");

        if tokio::time::timeout(CORE_SHUTDOWN_TIMEOUT, self.core.shutdown())
            .await
            .is_err()
        {
            warn!(
                timeout_ms = CORE_SHUTDOWN_TIMEOUT.as_millis() as u64,
                "BraidCore::shutdown timed out; continuing to provider pool teardown"
            );
        }

        if tokio::time::timeout(POOL_SHUTDOWN_TIMEOUT, async {
            tokio::join!(
                self.agy_provider.shutdown_pool(),
                self.codex_provider.shutdown_pool(),
                async {
                    let providers = self.ssh_providers.lock().await;
                    let mut drains = tokio::task::JoinSet::new();
                    for provider in providers.values() {
                        let agy = Arc::clone(&provider.agy);
                        let codex = Arc::clone(&provider.codex);
                        drains.spawn(async move {
                            tokio::join!(agy.shutdown_pool(), codex.shutdown_pool());
                        });
                    }
                    while drains.join_next().await.is_some() {}
                },
            );
        })
        .await
        .is_err()
        {
            warn!(
                timeout_ms = POOL_SHUTDOWN_TIMEOUT.as_millis() as u64,
                "Provider pool shutdown timed out"
            );
        }

        self.shutdown_completed.store(true, Ordering::Release);
        info!("Braid desktop shutdown complete");
    }
}

fn ssh_store_error(error: braid_store::StoreError) -> BraidError {
    BraidError::new(BraidError::INTERNAL, error.to_string())
}

fn normalize_provider_id(provider_id: &str) -> Result<&str> {
    let trimmed = provider_id.trim();
    if trimmed.is_empty() {
        return Err(BraidError::new(
            BraidError::INVALID_PATH,
            "Provider ID cannot be empty",
        ));
    }
    Ok(trimmed)
}

/// Normalizes user-provided [`ProviderConfig`] fields before persisting or applying.
pub(crate) fn sanitize_provider_config(config: ProviderConfig) -> ProviderConfig {
    let executable = config
        .executable
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let extra_args = config
        .extra_args
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let env = config
        .env
        .into_iter()
        .filter_map(|entry| {
            let key = entry.key.trim().to_owned();
            if key.is_empty() {
                None
            } else {
                Some(ProviderEnvEntry {
                    key,
                    value: entry.value,
                })
            }
        })
        .collect();

    ProviderConfig {
        process_mode: config.process_mode,
        executable,
        extra_args,
        env,
        enabled: config.enabled,
    }
}

/// Converts persisted [`ProviderConfig`] into [`AgyConfig`] and [`ProcessMode`].
pub(crate) fn to_agy_settings(
    config: &ProviderConfig,
    logs_dir: &Path,
) -> (AgyConfig, ProcessMode) {
    let mut agy = AgyConfig::new().with_log_dir(logs_dir.to_path_buf());
    if let Some(exe) = &config.executable {
        agy = agy.with_executable(PathBuf::from(exe));
    }
    if !config.extra_args.is_empty() {
        agy = agy.with_extra_args(config.extra_args.clone());
    }
    if !config.env.is_empty() {
        agy = agy.with_env(
            config
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        );
    }

    let mode = match config.process_mode {
        ProviderProcessMode::Shared => ProcessMode::Shared,
        ProviderProcessMode::PerTask => ProcessMode::PerTask,
    };
    (agy, mode)
}

/// Converts persisted [`ProviderConfig`] into [`CodexConfig`] and [`CodexProcessMode`].
pub(crate) fn to_codex_settings(config: &ProviderConfig) -> (CodexConfig, CodexProcessMode) {
    let mut codex = CodexConfig::new();
    if let Some(exe) = &config.executable {
        codex = codex.with_executable(PathBuf::from(exe));
    }
    if !config.extra_args.is_empty() {
        codex = codex.with_extra_args(config.extra_args.clone());
    }
    if !config.env.is_empty() {
        codex = codex.with_env(
            config
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        );
    }

    let mode = match config.process_mode {
        ProviderProcessMode::Shared => CodexProcessMode::Shared,
        ProviderProcessMode::PerTask => CodexProcessMode::PerTask,
    };
    (codex, mode)
}

async fn load_provider_config(store: &Store, provider_id: &str) -> Result<ProviderConfig> {
    let raw = store
        .provider_configs()
        .get(provider_id)
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;

    let Some(value) = raw else {
        return Ok(ProviderConfig::default());
    };

    match serde_json::from_value::<ProviderConfig>(value) {
        Ok(parsed) => Ok(sanitize_provider_config(parsed)),
        Err(err) => {
            warn!(
                provider_id = %provider_id,
                error = %err,
                "Stored provider_configs.config_json had unexpected shape; falling back to defaults"
            );
            Ok(ProviderConfig::default())
        }
    }
}

async fn should_register_mock(store: &Store) -> bool {
    if env_flag_enabled("BRAID_DISABLE_MOCK") {
        return false;
    }
    if cfg!(debug_assertions) || env_flag_enabled("BRAID_ENABLE_MOCK") {
        return true;
    }
    matches!(
        store
            .provider_configs()
            .get(braid_provider_mock::PROVIDER_ID)
            .await
            .ok()
            .flatten()
            .and_then(|val| val.get("enabled").and_then(|v| v.as_bool())),
        Some(true)
    )
}

fn env_flag_enabled(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| {
        let trimmed = value.trim();
        trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
    })
}

async fn ensure_dir(dir: &Path) -> Result<()> {
    tokio::fs::create_dir_all(dir).await.map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!("Failed to create directory '{}': {err}", dir.display()),
        )
    })
}

async fn cleanup_expired_raw_logs(store: &Store) {
    let retention_days = match store.settings().get().await {
        Ok(settings) => settings.raw_log_retention_days,
        Err(_) => return,
    };
    if retention_days == 0 {
        return;
    }

    let raw_dir = store.paths().raw_logs();
    let max_age = Duration::from_secs(u64::from(retention_days) * 86_400);
    let now = SystemTime::now();

    let Ok(entries) = fs::read_dir(&raw_dir) else {
        return;
    };

    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age > max_age)
            && fs::remove_file(&path).is_ok()
        {
            removed += 1;
        }
    }
    if removed > 0 {
        info!(
            removed,
            retention_days, "Cleaned up expired raw protocol logs"
        );
    }
}

fn list_log_filenames(logs_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(logs_dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".log") {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    names.sort();
    names
}

#[cfg(test)]
mod tests {
    use braid_protocol::{ApprovalPolicy, CreateTaskInput, ProviderStatus};

    use super::*;

    #[tokio::test]
    async fn ssh_host_changes_register_both_providers_and_persist_across_startup() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open_in(directory.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();
        let mut host: SshHostConfig = serde_json::from_value(json!({
            "id": "offline", "name": "Development", "host": "offline.invalid"
        }))
        .unwrap();
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(state.core().registry().get("ssh:offline:agy").is_ok());
        assert!(state.core().registry().get("ssh:offline:codex").is_ok());
        host.name = "Build host".into();
        host.enabled = false;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(!state.core().is_provider_enabled("ssh:offline:agy"));

        let restarted = AppState::initialize(store).await.unwrap();
        assert_eq!(
            restarted.core().store().ssh_hosts().list().await.unwrap(),
            [host.clone()]
        );
        assert!(!restarted.core().is_provider_enabled("ssh:offline:codex"));
        host.enabled = true;
        restarted.ssh_host_save(host).await.unwrap();
        assert_eq!(
            restarted
                .core()
                .registry()
                .get("ssh:offline:codex")
                .unwrap()
                .display_name(),
            "Codex · Build host"
        );
        restarted.ssh_host_delete("offline").await.unwrap();
        assert!(restarted.core().registry().get("ssh:offline:agy").is_err());
        assert!(
            restarted
                .core()
                .store()
                .ssh_hosts()
                .list()
                .await
                .unwrap()
                .is_empty()
        );
        state.core().shutdown().await;
        restarted.core().shutdown().await;
    }

    #[tokio::test]
    async fn provider_enabled_loads_legacy_config_and_persists_across_startup() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let fake_exe = data_dir.path().join("missing-agy.exe");
        store
            .provider_configs()
            .set("agy", &json!({ "executable": fake_exe }))
            .await
            .unwrap();

        let state = AppState::initialize(store.clone()).await.unwrap();
        let config = state.provider_config_get("agy").await.unwrap();
        assert!(config.enabled);
        assert!(ProviderConfig::default().enabled);
        assert!(state.core().is_provider_enabled("agy"));

        state
            .provider_config_set(
                "agy",
                ProviderConfig {
                    enabled: false,
                    ..config
                },
            )
            .await
            .unwrap();
        assert!(!state.provider_config_get("agy").await.unwrap().enabled);
        assert!(!state.core().is_provider_enabled("agy"));
        assert_eq!(
            state
                .core()
                .provider_probe("agy")
                .await
                .unwrap()
                .status_detail
                .as_deref(),
            Some("已停用")
        );
        assert!(state.core().provider_usage("agy").await.unwrap().is_none());
        state.run_shutdown().await;

        let restarted = AppState::initialize(store).await.unwrap();
        assert!(!restarted.core().is_provider_enabled("agy"));
        let config = restarted.provider_config_get("agy").await.unwrap();
        restarted
            .provider_config_set(
                "agy",
                ProviderConfig {
                    enabled: true,
                    ..config
                },
            )
            .await
            .unwrap();
        assert!(restarted.core().is_provider_enabled("agy"));
        let detected = restarted.core().provider_probe("agy").await.unwrap();
        assert_eq!(detected.status, ProviderStatus::NotInstalled);
        assert_ne!(detected.status_detail.as_deref(), Some("已停用"));
        assert!(restarted.provider_config_get("agy").await.unwrap().enabled);
        restarted.run_shutdown().await;
    }

    #[tokio::test]
    async fn initializes_injects_provider_config_and_exports_sanitized_diagnostics() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();

        let state = AppState::initialize(store).await.unwrap();

        // Default agy config is shared with no overrides.
        let initial = state.provider_config_get("agy").await.unwrap();
        assert_eq!(initial, ProviderConfig::default());

        // Update agy config with a nonexistent executable, perTask mode, extra args, and secret env.
        let fake_exe = data_dir.path().join("missing-agy").join("agy.exe");
        let saved = state
            .provider_config_set(
                "agy",
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: Some(format!("  {}  ", fake_exe.display())),
                    extra_args: vec![" --verbose ".into(), "".into()],
                    enabled: true,
                    env: vec![
                        ProviderEnvEntry {
                            key: " SUPER_SECRET_KEY ".into(),
                            value: "top-secret-value-123".into(),
                        },
                        ProviderEnvEntry {
                            key: "   ".into(),
                            value: "ignored".into(),
                        },
                    ],
                },
            )
            .await
            .unwrap();

        assert_eq!(saved.process_mode, ProviderProcessMode::PerTask);
        assert_eq!(
            saved.executable.as_deref(),
            Some(fake_exe.to_string_lossy().as_ref())
        );
        assert_eq!(saved.extra_args, vec!["--verbose"]);
        assert_eq!(
            saved.env,
            vec![ProviderEnvEntry {
                key: "SUPER_SECRET_KEY".into(),
                value: "top-secret-value-123".into(),
            }]
        );

        // Verify AgyProvider immediately received the new config & pool mode.
        assert_eq!(
            state.agy_provider.pool().config().process_mode,
            ProcessMode::PerTask
        );
        let live_cfg = state.agy_provider.flavor().config();
        assert_eq!(live_cfg.executable, Some(fake_exe.clone()));
        assert_eq!(live_cfg.extra_args, vec!["--verbose"]);
        assert_eq!(
            live_cfg.env,
            vec![("SUPER_SECRET_KEY".into(), "top-secret-value-123".into())]
        );

        // Probing agy with the overridden nonexistent executable reports NotInstalled.
        let probe = state.core().provider_probe("agy").await.unwrap();
        assert_eq!(probe.status, ProviderStatus::NotInstalled);

        // Diagnostics paths match the overridden store directory.
        let diag_paths = state.diagnostics_paths();
        assert_eq!(PathBuf::from(&diag_paths.data_dir), data_dir.path());
        assert_eq!(
            PathBuf::from(&diag_paths.logs_dir),
            data_dir.path().join("logs")
        );
        assert_eq!(
            PathBuf::from(&diag_paths.raw_logs_dir),
            data_dir.path().join("logs").join("raw")
        );

        // Exported diagnostics must NEVER leak env values or keys.
        let export_path = state.diagnostics_export().await.unwrap();
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(!exported.contains("top-secret-value-123"));
        assert!(!exported.contains("SUPER_SECRET_KEY"));
        let parsed: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(parsed["agyConfigSummary"]["processMode"], "perTask");
        assert_eq!(parsed["agyConfigSummary"]["hasCustomExecutable"], true);
        assert_eq!(parsed["agyConfigSummary"]["envEntryCount"], 1);

        // Verify MockProvider is registered in debug builds and works through BraidCore.
        if cfg!(debug_assertions) {
            let ws_dir = tempfile::tempdir().unwrap();
            let ws = state
                .core()
                .workspace_add(&ws_dir.path().to_string_lossy())
                .await
                .unwrap();
            let task = state
                .core()
                .task_create(CreateTaskInput {
                    workspace_id: ws.id,
                    provider: "mock".into(),
                    model: None,
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    use_worktree: false,
                    base_branch: None,
                    title: Some("Bridge Smoke".into()),
                    initial_prompt: vec![],
                })
                .await
                .unwrap();
            assert_eq!(task.provider, "mock");
        }

        // Shutdown completes cleanly and idempotently.
        assert!(state.try_begin_shutdown());
        assert!(!state.try_begin_shutdown());
        state.run_shutdown().await;
        assert!(state.is_shutdown_completed());
    }

    #[tokio::test]
    async fn startup_loads_persisted_provider_config_and_recovers_interrupted_tasks() {
        let data_dir = tempfile::tempdir().unwrap();
        let ws_dir = tempfile::tempdir().unwrap();
        let fake_exe = data_dir.path().join("bin").join("custom-agy.exe");

        // Seed store before desktop startup.
        {
            let store = Store::open_in(data_dir.path()).await.unwrap();
            let persisted = ProviderConfig {
                process_mode: ProviderProcessMode::PerTask,
                executable: Some(fake_exe.to_string_lossy().into_owned()),
                extra_args: vec!["--flag=1".into()],
                enabled: true,
                env: vec![ProviderEnvEntry {
                    key: "CUSTOM_VAR".into(),
                    value: "ok".into(),
                }],
            };
            store
                .provider_configs()
                .set("agy", &serde_json::to_value(&persisted).unwrap())
                .await
                .unwrap();

            let ws = braid_protocol::Workspace {
                id: "ws-1".into(),
                name: "demo".into(),
                path: ws_dir.path().to_string_lossy().into_owned(),
                ssh_host_id: None,
                is_git: false,
                default_provider: Some("agy".into()),
                pinned: false,
                archived: false,
                created_at: 1_700_000_000_000,
            };
            store.workspaces().insert(&ws).await.unwrap();

            let running_task = braid_protocol::Task {
                id: "task-interrupted".into(),
                workspace_id: ws.id,
                title: "Running before crash".into(),
                provider: "agy".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                status: braid_protocol::TaskStatus::Running,
                unread: false,
                cwd: ws.path,
                worktree: None,
                provider_session_id: Some("sess-1".into()),
                diff_stats: braid_protocol::DiffStats {
                    files: 0,
                    additions: 0,
                    deletions: 0,
                },
                pinned: false,
                archived: false,
                created_at: 1_700_000_000_000,
                updated_at: 1_700_000_000_000,
                last_event_seq: 0,
            };
            store.tasks().insert(&running_task).await.unwrap();
        }

        // Reopen and initialize AppState as if restarting the desktop app.
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store).await.unwrap();

        assert_eq!(
            state.agy_provider.pool().config().process_mode,
            ProcessMode::PerTask
        );
        let agy_cfg = state.agy_provider.flavor().config();
        assert_eq!(agy_cfg.executable, Some(fake_exe));
        assert_eq!(agy_cfg.extra_args, vec!["--flag=1"]);
        assert_eq!(agy_cfg.env, vec![("CUSTOM_VAR".into(), "ok".into())]);

        let recovered = state.core().task_get("task-interrupted").await.unwrap();
        assert_eq!(recovered.status, braid_protocol::TaskStatus::Disconnected);
        let recovered_events = state
            .core()
            .task_events("task-interrupted", 0, 20)
            .await
            .unwrap();
        assert!(recovered_events.iter().any(|env| matches!(
            &env.event,
            braid_protocol::TaskEvent::Notice { message, .. }
                if message == braid_core::lifecycle::INTERRUPTED_RECOVERY_NOTICE
        )));

        state.run_shutdown().await;
    }

    #[tokio::test]
    async fn provider_config_set_preserves_per_provider_concurrency_limit() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        store
            .provider_configs()
            .set(
                "agy",
                &json!({
                    "processMode": "shared",
                    "maxConcurrentTasks": 2
                }),
            )
            .await
            .unwrap();

        let state = AppState::initialize(store).await.unwrap();
        state
            .provider_config_set(
                "agy",
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: None,
                    extra_args: vec!["--flag".into()],
                    env: vec![],
                    enabled: true,
                },
            )
            .await
            .unwrap();

        let raw = state
            .core()
            .store()
            .provider_configs()
            .get("agy")
            .await
            .unwrap()
            .expect("agy config exists");
        assert_eq!(raw["processMode"], "perTask");
        assert_eq!(raw["maxConcurrentTasks"], 2);

        state.run_shutdown().await;
    }

    #[test]
    fn window_config_sets_frameless_min_size_and_disables_native_drag_intercept() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let win = &parsed["app"]["windows"][0];
        assert_eq!(win["label"], "main");
        assert_eq!(win["decorations"], false);
        assert_eq!(win["dragDropEnabled"], false);
        assert_eq!(win["minWidth"], 720);
        assert_eq!(win["minHeight"], 520);
    }

    #[test]
    fn bundle_config_enables_current_user_nsis_and_complete_icon_set() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let bundle = &parsed["bundle"];
        assert_eq!(bundle["active"], true);

        let targets: Vec<&str> = bundle["targets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(targets, vec!["nsis"]);

        for meta_key in ["publisher", "shortDescription", "copyright"] {
            assert!(
                bundle[meta_key]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty()),
                "bundle.{meta_key} must be a non-empty string"
            );
        }

        let icons: Vec<&str> = bundle["icon"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        for required_icon in [
            "icons/32x32.png",
            "icons/128x128.png",
            "icons/128x128@2x.png",
            "icons/icon.ico",
            "icons/icon.png",
        ] {
            assert!(
                icons.contains(&required_icon),
                "missing required bundle icon: {required_icon}"
            );
            let icon_path = manifest_dir.join(required_icon);
            let meta = fs::metadata(&icon_path)
                .unwrap_or_else(|err| panic!("missing icon file {}: {err}", icon_path.display()));
            assert!(
                meta.len() > 0,
                "icon file must not be empty: {}",
                icon_path.display()
            );
        }

        let nsis = &bundle["windows"]["nsis"];
        assert_eq!(nsis["installMode"], "currentUser");
        assert_eq!(nsis["displayLanguageSelector"], false);
    }

    #[test]
    fn capabilities_follow_least_privilege_without_shell_or_fs() {
        let raw = include_str!("../capabilities/main.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let perms: Vec<&str> = parsed["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();

        // Required permissions must be present.
        for required in [
            "core:event:allow-listen",
            "core:event:allow-unlisten",
            "core:window:allow-start-dragging",
            "core:window:allow-minimize",
            "core:window:allow-toggle-maximize",
            "core:window:allow-close",
            "dialog:allow-open",
        ] {
            assert!(
                perms.contains(&required),
                "missing required permission: {required}"
            );
        }

        // Dangerous plugins / unrestricted permissions must never be granted.
        for perm in &perms {
            assert!(
                !perm.starts_with("shell:"),
                "shell plugin permission must not be granted: {perm}"
            );
            assert!(
                !perm.starts_with("fs:"),
                "fs plugin permission must not be granted: {perm}"
            );
            assert_ne!(
                *perm, "opener:allow-open-path",
                "arbitrary opener path permission must not be exposed to frontend"
            );
            assert_ne!(
                *perm, "dialog:allow-save",
                "dialog save permission is unnecessary and must not be granted"
            );
        }
    }
}
