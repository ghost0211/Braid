//! Desktop application state, startup assembly, provider configuration injection,
//! diagnostics export, and graceful shutdown coordination.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use braid_acp::{
    AcpPoolConfig, GenericAcpConfig, GenericAcpProvider, ProcessMode, generic_acp_provider,
    validate_custom_acp_config, validate_custom_acp_id,
};
use braid_core::BraidCore;
use braid_core::error::{BraidError, Result};
use braid_core::provider::Provider;
use braid_core::ssh::{Ssh, map_ssh_error};
use braid_git::Git;
use braid_protocol::{
    CustomAcpProviderConfig, DiagnosticsDirTarget, DiagnosticsPaths, ProviderConfig,
    ProviderEnvEntry, ProviderProcessMode, ProviderUpdateResult, SshHostConfig,
};
use braid_provider_agy::{
    AgyConfig, AgyProvider, PROVIDER_ID as AGY_PROVIDER_ID, agy_provider_with_config,
};
use braid_provider_claude::{
    ClaudeConfig, ClaudeProvider, PROVIDER_ID as CLAUDE_PROVIDER_ID, claude_provider_with_config,
};
use braid_provider_codex::pool::{CodexPoolConfig, ProcessMode as CodexProcessMode};
use braid_provider_codex::{
    CodexConfig, CodexProvider, PROVIDER_ID as CODEX_PROVIDER_ID, codex_provider_with_config,
};
use braid_provider_mock::MockProvider;
use braid_provider_opencode::{
    OpenCodeConfig, OpenCodeProvider, PROVIDER_ID as OPENCODE_PROVIDER_ID,
    opencode_provider_with_config,
};
use braid_provider_pi::{
    PROVIDER_ID as PI_PROVIDER_ID, PiConfig, PiProvider, pi_provider_with_config,
};
use braid_pty::PtyManager;
use braid_store::Store;
use serde_json::{Value, json};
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
    claude_provider: Arc<ClaudeProvider>,
    opencode_provider: Arc<OpenCodeProvider>,
    pi_provider: Arc<PiProvider>,
    provider_config_write: Mutex<()>,
    ssh_routing: RwLock<()>,
    ssh_providers: Mutex<HashMap<String, RemoteProviders>>,
    custom_acp_providers: Mutex<HashMap<String, Arc<GenericAcpProvider>>>,
    pty: PtyManager,
    shutdown_started: AtomicBool,
    shutdown_completed: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteProviderKind {
    Agy,
    Codex,
    Pi,
}

fn parse_remote_provider_id(provider_id: &str) -> Option<(&str, RemoteProviderKind)> {
    let rest = provider_id.strip_prefix("ssh:")?;
    let (host_id, kind) = rest.split_once(':')?;
    if host_id.is_empty() {
        return None;
    }
    let kind = match kind {
        "agy" => RemoteProviderKind::Agy,
        "codex" => RemoteProviderKind::Codex,
        "pi" => RemoteProviderKind::Pi,
        _ => return None,
    };
    Some((host_id, kind))
}

fn remote_ssh_for_agent(
    host: &SshHostConfig,
    kind: RemoteProviderKind,
    agent_config: &ProviderConfig,
) -> Result<Ssh> {
    let mut effective_host = host.clone();
    if let Some(custom_cmd) = &agent_config.executable {
        match kind {
            RemoteProviderKind::Agy => effective_host.agy_command = Some(custom_cmd.clone()),
            RemoteProviderKind::Codex => effective_host.codex_command = Some(custom_cmd.clone()),
            RemoteProviderKind::Pi => effective_host.pi_command = Some(custom_cmd.clone()),
        }
    }
    Ssh::new(effective_host).map_err(map_ssh_error)
}

struct RemoteProviders {
    host: SshHostConfig,
    agy: Arc<AgyProvider>,
    codex: Arc<CodexProvider>,
    pi: Arc<PiProvider>,
}

impl RemoteProviders {
    fn register(
        core: &BraidCore,
        host: &SshHostConfig,
        agy_config: &ProviderConfig,
        codex_config: &ProviderConfig,
        pi_config: &ProviderConfig,
    ) -> Result<Self> {
        let base_ssh = Ssh::new(host.clone()).map_err(map_ssh_error)?;
        let agy_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Agy, agy_config)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote agy executable override is invalid; falling back to SSH host command"
                );
                base_ssh.clone()
            });
        let codex_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Codex, codex_config)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote codex executable override is invalid; falling back to SSH host command"
                );
                base_ssh.clone()
            });
        let pi_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Pi, pi_config)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote pi executable override is invalid; falling back to SSH host command"
                );
                base_ssh
            });

        let (agy_cfg, agy_mode) =
            to_remote_agy_settings(agy_config, agy_ssh, &core.store().paths().logs());
        let agy = Arc::new(agy_provider_with_config(
            agy_cfg,
            AcpPoolConfig {
                process_mode: agy_mode,
                ..AcpPoolConfig::default()
            },
        ));
        let (codex_cfg, codex_mode) = to_remote_codex_settings(codex_config, codex_ssh);
        let codex = Arc::new(codex_provider_with_config(
            codex_cfg,
            CodexPoolConfig {
                process_mode: codex_mode,
                ..CodexPoolConfig::default()
            },
        ));
        let pi = Arc::new(pi_provider_with_config(to_remote_pi_settings(
            pi_config, pi_ssh,
        )));
        core.register_provider(Arc::clone(&agy) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&pi) as Arc<dyn Provider>);
        let providers = Self {
            host: host.clone(),
            agy,
            codex,
            pi,
        };
        providers.apply_enabled(
            core,
            agy_config.enabled,
            codex_config.enabled,
            pi_config.enabled,
        );
        Ok(providers)
    }

    fn apply_enabled(
        &self,
        core: &BraidCore,
        agy_enabled: bool,
        codex_enabled: bool,
        pi_enabled: bool,
    ) {
        core.set_provider_enabled(&self.agy.id(), self.host.enabled && agy_enabled);
        core.set_provider_enabled(&self.codex.id(), self.host.enabled && codex_enabled);
        core.set_provider_enabled(&self.pi.id(), self.host.enabled && pi_enabled);
    }

    async fn shutdown(&self) {
        tokio::join!(
            self.agy.shutdown_pool(),
            self.codex.shutdown_pool(),
            self.pi.shutdown_all()
        );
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

        let opencode_config = load_provider_config(&store, OPENCODE_PROVIDER_ID).await?;
        let (opencode_cfg, opencode_pool_mode) = to_opencode_settings(&opencode_config);
        let opencode_pool_cfg = AcpPoolConfig {
            process_mode: opencode_pool_mode,
            ..AcpPoolConfig::default()
        };
        let opencode_provider = Arc::new(opencode_provider_with_config(
            opencode_cfg,
            opencode_pool_cfg,
        ));

        let pi_config = load_provider_config(&store, PI_PROVIDER_ID).await?;
        let pi_provider = Arc::new(pi_provider_with_config(to_pi_settings(&pi_config)));

        let claude_config = load_provider_config(&store, CLAUDE_PROVIDER_ID).await?;
        let claude_provider = Arc::new(claude_provider_with_config(to_claude_settings(
            &claude_config,
        )));

        let core = Arc::new(BraidCore::with_git(store.clone(), git));
        core.register_provider(Arc::clone(&agy_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&claude_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&opencode_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&pi_provider) as Arc<dyn Provider>);
        core.set_provider_enabled(AGY_PROVIDER_ID, agy_config.enabled);
        core.set_provider_enabled(CODEX_PROVIDER_ID, codex_config.enabled);
        core.set_provider_enabled(CLAUDE_PROVIDER_ID, claude_config.enabled);
        core.set_provider_enabled(OPENCODE_PROVIDER_ID, opencode_config.enabled);
        core.set_provider_enabled(PI_PROVIDER_ID, pi_config.enabled);

        let mut registered_providers = vec![
            AGY_PROVIDER_ID,
            CODEX_PROVIDER_ID,
            CLAUDE_PROVIDER_ID,
            OPENCODE_PROVIDER_ID,
            PI_PROVIDER_ID,
        ];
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
            let agy_cfg = load_provider_config(&store, &format!("ssh:{id}:agy")).await?;
            let codex_cfg = load_provider_config(&store, &format!("ssh:{id}:codex")).await?;
            let pi_cfg = load_provider_config(&store, &format!("ssh:{id}:pi")).await?;
            match RemoteProviders::register(&core, &host, &agy_cfg, &codex_cfg, &pi_cfg) {
                Ok(remote) => {
                    ssh_providers.insert(id, remote);
                }
                Err(error) => warn!(host_id = %id, %error, "Could not register saved SSH host"),
            }
        }

        let mut custom_acp_providers = HashMap::new();
        for definition in store
            .custom_acp_providers()
            .list()
            .await
            .map_err(ssh_store_error)?
        {
            let id = format!("acp:{}", definition.id);
            let overrides = load_provider_config(&store, &id).await?;
            match custom_acp_launch(&definition, &overrides).try_into() {
                Ok(config) => {
                    let provider = Arc::new(generic_acp_provider(config));
                    core.register_provider(provider.clone());
                    core.set_provider_enabled(&id, definition.enabled);
                    custom_acp_providers.insert(id, provider);
                }
                Err(_) => warn!("Could not register an invalid saved custom ACP configuration"),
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
            opencode_process_mode = ?opencode_config.process_mode,
            "Braid desktop state initialized"
        );

        Ok(Self {
            core,
            agy_provider,
            codex_provider,
            claude_provider,
            opencode_provider,
            pi_provider,
            provider_config_write: Mutex::new(()),
            ssh_routing: RwLock::new(()),
            ssh_providers: Mutex::new(ssh_providers),
            custom_acp_providers: Mutex::new(custom_acp_providers),
            pty: PtyManager::new(),
            shutdown_started: AtomicBool::new(false),
            shutdown_completed: AtomicBool::new(false),
        })
    }

    /// Returns the underlying [`BraidCore`] facade.
    pub(crate) fn core(&self) -> &Arc<BraidCore> {
        &self.core
    }

    /// Returns the integrated-terminal manager shared by all terminal commands.
    pub(crate) fn pty(&self) -> &PtyManager {
        &self.pty
    }

    pub(crate) async fn lock_ssh_routing(&self) -> RwLockReadGuard<'_, ()> {
        self.ssh_routing.read().await
    }

    pub(crate) async fn ssh_host_save(&self, host: SshHostConfig) -> Result<SshHostConfig> {
        Ssh::new(host.clone()).map_err(map_ssh_error)?;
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
        let agy_cfg =
            load_provider_config(self.core.store(), &format!("ssh:{}:agy", host.id)).await?;
        let codex_cfg =
            load_provider_config(self.core.store(), &format!("ssh:{}:codex", host.id)).await?;
        let pi_cfg =
            load_provider_config(self.core.store(), &format!("ssh:{}:pi", host.id)).await?;
        if let Some(current) = providers.get_mut(&host.id).filter(|_| toggle_only) {
            current.host = host.clone();
            current.apply_enabled(
                &self.core,
                agy_cfg.enabled,
                codex_cfg.enabled,
                pi_cfg.enabled,
            );
        } else {
            let new = RemoteProviders::register(&self.core, &host, &agy_cfg, &codex_cfg, &pi_cfg)?;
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
            self.core.registry().unregister(&old.pi.id());
            old.shutdown().await;
        }
        Ok(())
    }

    async fn ensure_host_idle(&self, id: &str) -> Result<()> {
        for kind in ["agy", "codex", "pi"] {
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
        let mut config = load_provider_config(self.core.store(), id).await?;
        if let Some(slug) = id.strip_prefix("acp:")
            && let Some(definition) = self
                .core
                .store()
                .custom_acp_providers()
                .get(slug)
                .await
                .map_err(ssh_store_error)?
        {
            config.enabled = definition.enabled;
            config.process_mode = definition.process_mode;
        }
        Ok(config)
    }

    /// Updates the selected CLI while keeping its SSH routing stable.
    pub(crate) async fn provider_update(&self, provider_id: &str) -> Result<ProviderUpdateResult> {
        let id = normalize_provider_id(provider_id)?;
        let _route = if parse_remote_provider_id(id).is_some() {
            Some(self.ssh_routing.try_read().map_err(|_| {
                BraidError::new(BraidError::CONFLICT, "SSH 主机配置正在修改，请稍候。")
            })?)
        } else {
            None
        };
        self.core.provider_update(id).await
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
        if let Some(slug) = id.strip_prefix("acp:") {
            let definitions = self.core.store().custom_acp_providers();
            let previous = definitions
                .get(slug)
                .await
                .map_err(ssh_store_error)?
                .ok_or_else(|| {
                    BraidError::new(BraidError::NOT_FOUND, "自定义 ACP Agent 不存在。")
                })?;
            let (raw, current) = self.custom_acp_overrides(id).await?;
            let mut updated = sanitized;
            updated.executable = None;
            let definition = CustomAcpProviderConfig {
                enabled: updated.enabled,
                process_mode: updated.process_mode,
                ..previous.clone()
            };
            let reprobe = self
                .apply_custom_acp_config(
                    &definition,
                    Some(&previous),
                    &raw,
                    &current,
                    &updated,
                    false,
                )
                .await?;
            drop(_write);
            if reprobe {
                let _ = self.core.provider_probe(id).await;
            }
            return Ok(updated);
        }

        enum LiveTarget {
            LocalAgy,
            LocalCodex,
            LocalClaude,
            LocalOpenCode,
            LocalPi,
            RemoteAgy {
                provider: Arc<AgyProvider>,
                ssh: Ssh,
                host_enabled: bool,
            },
            RemoteCodex {
                provider: Arc<CodexProvider>,
                ssh: Ssh,
                host_enabled: bool,
            },
            RemotePi {
                provider: Arc<PiProvider>,
                ssh: Ssh,
                host_enabled: bool,
            },
            Other,
        }

        let _route_guard = if parse_remote_provider_id(id).is_some() {
            Some(self.ssh_routing.read().await)
        } else {
            None
        };
        let _activity = self.core.provider_activity(id)?;

        let target = if id == AGY_PROVIDER_ID {
            LiveTarget::LocalAgy
        } else if id == CODEX_PROVIDER_ID {
            LiveTarget::LocalCodex
        } else if id == CLAUDE_PROVIDER_ID {
            LiveTarget::LocalClaude
        } else if id == OPENCODE_PROVIDER_ID {
            LiveTarget::LocalOpenCode
        } else if id == PI_PROVIDER_ID {
            LiveTarget::LocalPi
        } else if let Some((host_id, kind)) = parse_remote_provider_id(id) {
            let remote_entry = {
                let providers = self.ssh_providers.lock().await;
                providers.get(host_id).map(|entry| {
                    (
                        entry.host.clone(),
                        Arc::clone(&entry.agy),
                        Arc::clone(&entry.codex),
                        Arc::clone(&entry.pi),
                    )
                })
            };
            if let Some((host, agy, codex, pi)) = remote_entry {
                let ssh = remote_ssh_for_agent(&host, kind, &sanitized)?;
                match kind {
                    RemoteProviderKind::Agy => LiveTarget::RemoteAgy {
                        provider: agy,
                        ssh,
                        host_enabled: host.enabled,
                    },
                    RemoteProviderKind::Codex => LiveTarget::RemoteCodex {
                        provider: codex,
                        ssh,
                        host_enabled: host.enabled,
                    },
                    RemoteProviderKind::Pi => LiveTarget::RemotePi {
                        provider: pi,
                        ssh,
                        host_enabled: host.enabled,
                    },
                }
            } else {
                LiveTarget::Other
            }
        } else {
            LiveTarget::Other
        };

        let mut value = serde_json::to_value(&sanitized).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to serialize provider config: {err}"),
            )
        })?;

        // Preserve optional extension keys stored in `provider_configs.config_json`
        // (such as `maxConcurrentTasks`) when updating standard ProviderConfig fields.
        let existing_raw = self
            .core
            .store()
            .provider_configs()
            .get(id)
            .await
            .ok()
            .flatten();
        let previous_config = existing_raw
            .as_ref()
            .and_then(|raw| serde_json::from_value::<ProviderConfig>(raw.clone()).ok())
            .map(sanitize_provider_config)
            .unwrap_or_default();

        if let Some(serde_json::Value::Object(mut existing)) = existing_raw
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

        let runtime_settings_changed = previous_config.process_mode != sanitized.process_mode
            || previous_config.executable != sanitized.executable
            || previous_config.extra_args != sanitized.extra_args
            || previous_config.env != sanitized.env;
        let effective_enabled = match &target {
            LiveTarget::RemoteAgy { host_enabled, .. }
            | LiveTarget::RemoteCodex { host_enabled, .. }
            | LiveTarget::RemotePi { host_enabled, .. } => *host_enabled && sanitized.enabled,
            _ => sanitized.enabled,
        };

        let was_enabled = self.core.is_provider_enabled(id);
        if !effective_enabled {
            self.core.set_provider_enabled(id, false);
        }

        if runtime_settings_changed {
            match &target {
                LiveTarget::LocalAgy => {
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
                }
                LiveTarget::LocalCodex => {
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
                LiveTarget::LocalClaude => {
                    self.claude_provider
                        .set_config(to_claude_settings(&sanitized));
                    self.core
                        .register_provider(Arc::clone(&self.claude_provider) as Arc<dyn Provider>);
                    info!(
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to ClaudeProvider"
                    );
                }
                LiveTarget::LocalOpenCode => {
                    let (opencode_cfg, pool_mode) = to_opencode_settings(&sanitized);
                    self.opencode_provider.flavor().set_config(opencode_cfg);
                    self.opencode_provider.set_process_mode(pool_mode);
                    self.core
                        .register_provider(Arc::clone(&self.opencode_provider) as Arc<dyn Provider>);
                    info!(
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to OpenCodeProvider"
                    );
                }
                LiveTarget::LocalPi => {
                    self.pi_provider.set_config(to_pi_settings(&sanitized));
                    self.core
                        .register_provider(Arc::clone(&self.pi_provider) as Arc<dyn Provider>);
                    info!(
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to PiProvider"
                    );
                }
                LiveTarget::RemoteAgy { provider, ssh, .. } => {
                    let (flavor_cfg, pool_mode) = to_remote_agy_settings(
                        &sanitized,
                        ssh.clone(),
                        &self.core.store().paths().logs(),
                    );
                    provider.flavor().set_config(flavor_cfg);
                    provider.set_process_mode(pool_mode);
                    self.core
                        .register_provider(Arc::clone(provider) as Arc<dyn Provider>);
                    info!(
                        provider_id = id,
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to remote AgyProvider"
                    );
                }
                LiveTarget::RemoteCodex { provider, ssh, .. } => {
                    let (codex_cfg, pool_mode) = to_remote_codex_settings(&sanitized, ssh.clone());
                    provider.set_config(codex_cfg);
                    provider.set_process_mode(pool_mode);
                    self.core
                        .register_provider(Arc::clone(provider) as Arc<dyn Provider>);
                    info!(
                        provider_id = id,
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to remote CodexProvider"
                    );
                }
                LiveTarget::RemotePi { provider, ssh, .. } => {
                    provider.set_config(to_remote_pi_settings(&sanitized, ssh.clone()));
                    self.core
                        .register_provider(Arc::clone(provider) as Arc<dyn Provider>);
                    info!(
                        provider_id = id,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to remote PiProvider"
                    );
                }
                LiveTarget::Other => {}
            }
        }

        if effective_enabled {
            self.core.set_provider_enabled(id, true);
        } else if was_enabled {
            // The pool API drains all connections. When a task still owns one, leave it
            // running and let each unleased connection use the pool's normal idle timeout.
            match &target {
                LiveTarget::LocalAgy => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.agy_provider.shutdown_pool().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether provider pool is idle")
                    }
                },
                LiveTarget::LocalCodex => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.codex_provider.shutdown_pool().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether provider pool is idle")
                    }
                },
                LiveTarget::LocalClaude => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.claude_provider.shutdown_all().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether Claude provider is idle")
                    }
                },
                LiveTarget::LocalOpenCode => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.opencode_provider.shutdown_pool().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether provider pool is idle")
                    }
                },
                LiveTarget::LocalPi => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.pi_provider.shutdown_all().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether Pi provider is idle")
                    }
                },
                LiveTarget::RemoteAgy { provider, .. } => {
                    match self.core.has_live_provider_tasks(id).await {
                        Ok(false) => provider.shutdown_pool().await,
                        Ok(true) => {}
                        Err(err) => {
                            warn!(provider_id = id, error = %err, "Could not check whether remote provider pool is idle")
                        }
                    }
                }
                LiveTarget::RemoteCodex { provider, .. } => {
                    match self.core.has_live_provider_tasks(id).await {
                        Ok(false) => provider.shutdown_pool().await,
                        Ok(true) => {}
                        Err(err) => {
                            warn!(provider_id = id, error = %err, "Could not check whether remote provider pool is idle")
                        }
                    }
                }
                LiveTarget::RemotePi { provider, .. } => {
                    match self.core.has_live_provider_tasks(id).await {
                        Ok(false) => provider.shutdown_all().await,
                        Ok(true) => {}
                        Err(err) => {
                            warn!(provider_id = id, error = %err, "Could not check whether remote Pi provider is idle")
                        }
                    }
                }
                LiveTarget::Other => {}
            }
        }

        Ok(sanitized)
    }

    /// Lists custom ACP definitions in settings order.
    pub(crate) async fn custom_acp_provider_list(&self) -> Result<Vec<CustomAcpProviderConfig>> {
        self.core
            .store()
            .custom_acp_providers()
            .list()
            .await
            .map_err(ssh_store_error)
    }

    /// Saves and applies a custom ACP definition, then probes the enabled adapter.
    pub(crate) async fn custom_acp_provider_save(
        &self,
        config: CustomAcpProviderConfig,
    ) -> Result<CustomAcpProviderConfig> {
        let definition = validate_custom_acp_config(config)?;
        let id = format!("acp:{}", definition.id);
        let write = self.provider_config_write.lock().await;
        let previous = self
            .core
            .store()
            .custom_acp_providers()
            .get(&definition.id)
            .await
            .map_err(ssh_store_error)?;
        let (raw, current) = self.custom_acp_overrides(&id).await?;
        let updated = ProviderConfig {
            enabled: definition.enabled,
            process_mode: definition.process_mode,
            ..current.clone()
        };
        self.apply_custom_acp_config(
            &definition,
            previous.as_ref(),
            &raw,
            &current,
            &updated,
            true,
        )
        .await?;
        drop(write);
        if definition.enabled {
            let _ = self.core.provider_probe(&id).await;
        }
        Ok(definition)
    }

    async fn custom_acp_overrides(&self, id: &str) -> Result<(Value, ProviderConfig)> {
        let raw = self
            .core
            .store()
            .provider_configs()
            .get(id)
            .await
            .map_err(ssh_store_error)?
            .unwrap_or_default();
        let config = serde_json::from_value::<ProviderConfig>(raw.clone())
            .map(sanitize_provider_config)
            .unwrap_or_default();
        Ok((raw, config))
    }

    // Called with provider_config_write held across the database and runtime update.
    async fn apply_custom_acp_config(
        &self,
        definition: &CustomAcpProviderConfig,
        previous: Option<&CustomAcpProviderConfig>,
        raw: &Value,
        current: &ProviderConfig,
        updated: &ProviderConfig,
        reload_idle_pool: bool,
    ) -> Result<bool> {
        let id = format!("acp:{}", definition.id);
        let desired = custom_acp_launch(definition, updated);
        let config = GenericAcpConfig::try_from(desired.clone())?;
        let launch_changed = previous.is_none_or(|old| {
            let old = custom_acp_launch(old, current);
            old.command != desired.command
                || old.args != desired.args
                || old.env != desired.env
                || old.process_mode != desired.process_mode
        });
        let name_changed = previous.is_some_and(|old| old.display_name != definition.display_name);
        let was_enabled = self.core.is_provider_enabled(&id);
        let _exclusive = self.core.registry().lock_for_replacement(&id).await;
        self.ensure_custom_acp_writable()?;
        let replace_pool = if previous.is_some() && (launch_changed || reload_idle_pool) {
            self.prepare_custom_acp_replacement(&id, launch_changed.then_some("修改启动配置"))
                .await?
        } else {
            launch_changed
        };

        let mut value = raw.as_object().cloned().unwrap_or_default();
        if let Value::Object(fields) = serde_json::to_value(updated)
            .map_err(|_| BraidError::new(BraidError::INTERNAL, "无法保存 ACP Provider 设置。"))?
        {
            value.extend(fields);
        }
        self.core
            .store()
            .custom_acp_providers()
            .upsert_with_provider_settings(definition, &Value::Object(value))
            .await
            .map_err(ssh_store_error)?;

        let mut providers = self.custom_acp_providers.lock().await;
        if replace_pool || !providers.contains_key(&id) {
            if let Some(old) = providers.remove(&id) {
                old.shutdown_pool().await;
            }
            let provider = Arc::new(generic_acp_provider(config));
            self.core.register_provider(provider.clone());
            providers.insert(id.clone(), provider);
        } else if name_changed && let Some(old) = providers.get(&id) {
            // A display-name edit can keep live sessions and their process pool.
            let provider = Arc::new(GenericAcpProvider::with_config_and_pool(
                config,
                old.pool().clone(),
            ));
            self.core.register_provider(provider.clone());
            providers.insert(id.clone(), provider);
        }
        self.core.set_provider_enabled(&id, definition.enabled);
        self.core.notify_limits_changed();
        Ok(definition.enabled && (replace_pool || name_changed || !was_enabled))
    }

    /// Removes a custom adapter after checking that its tasks and pool can be disconnected.
    pub(crate) async fn custom_acp_provider_delete(&self, slug: &str) -> Result<()> {
        let slug = validate_custom_acp_id(slug)?;
        let id = format!("acp:{slug}");
        let _write = self.provider_config_write.lock().await;
        let _exclusive = self.core.registry().lock_for_replacement(&id).await;
        self.ensure_custom_acp_writable()?;
        if self
            .core
            .store()
            .custom_acp_providers()
            .get(slug)
            .await
            .map_err(ssh_store_error)?
            .is_none()
        {
            return Ok(());
        }
        self.prepare_custom_acp_replacement(&id, Some("删除该自定义 Agent"))
            .await?;
        self.core
            .store()
            .custom_acp_providers()
            .delete(slug)
            .await
            .map_err(ssh_store_error)?;
        if let Some(provider) = self.custom_acp_providers.lock().await.remove(&id) {
            provider.shutdown_pool().await;
        }
        self.core.registry().unregister(&id);
        self.core.notify_limits_changed();
        Ok(())
    }

    fn ensure_custom_acp_writable(&self) -> Result<()> {
        if self.shutdown_started.load(Ordering::Acquire) {
            return Err(BraidError::new(BraidError::CONFLICT, "Braid 正在退出。"));
        }
        Ok(())
    }

    async fn prepare_custom_acp_replacement(
        &self,
        id: &str,
        active_conflict: Option<&str>,
    ) -> Result<bool> {
        if self.core.has_active_running_provider_tasks(id).await? {
            if let Some(action) = active_conflict {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    format!("存在运行中的任务，请先停止后再{action}。"),
                ));
            }
            return Ok(false);
        }
        self.core.hibernate_idle_provider_sessions(id).await?;
        Ok(true)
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
        let claude_cfg = self.provider_config_get(CLAUDE_PROVIDER_ID).await?;
        let opencode_cfg = self.provider_config_get(OPENCODE_PROVIDER_ID).await?;
        let pi_cfg = self.provider_config_get(PI_PROVIDER_ID).await?;
        let mut custom_acp_summary = Vec::new();
        for definition in self.custom_acp_provider_list().await? {
            let id = format!("acp:{}", definition.id);
            let overrides = load_provider_config(self.core.store(), &id).await?;
            let env_keys: std::collections::BTreeSet<_> = definition
                .env
                .iter()
                .chain(&overrides.env)
                .map(|entry| &entry.key)
                .collect();
            custom_acp_summary.push(json!({
                "id": id,
                "command": definition.command,
                "envKeys": env_keys,
            }));
        }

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
            "providers": providers.iter().filter(|p| !p.id.starts_with("acp:")).map(|p| json!({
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
            "claudeConfigSummary": {
                "processMode": claude_cfg.process_mode,
                "hasCustomExecutable": claude_cfg.executable.is_some(),
                "extraArgCount": claude_cfg.extra_args.len(),
                "envEntryCount": claude_cfg.env.len(),
            },
            "opencodeConfigSummary": {
                "processMode": opencode_cfg.process_mode,
                "hasCustomExecutable": opencode_cfg.executable.is_some(),
                "extraArgCount": opencode_cfg.extra_args.len(),
                "envEntryCount": opencode_cfg.env.len(),
            },
            "piConfigSummary": {
                "processMode": pi_cfg.process_mode,
                "hasCustomExecutable": pi_cfg.executable.is_some(),
                "extraArgCount": pi_cfg.extra_args.len(),
                "envEntryCount": pi_cfg.env.len(),
            },
            "customAcpProviders": custom_acp_summary,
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

        let pty = self.pty.clone();
        let (closed_terminals, core_shutdown) = tokio::join!(
            tokio::task::spawn_blocking(move || pty.close_all()),
            tokio::time::timeout(CORE_SHUTDOWN_TIMEOUT, self.core.shutdown()),
        );
        let closed_terminals = closed_terminals.unwrap_or(0);
        if closed_terminals > 0 {
            info!(count = closed_terminals, "Closed PTY terminals on shutdown");
        }

        if core_shutdown.is_err() {
            warn!(
                timeout_ms = CORE_SHUTDOWN_TIMEOUT.as_millis() as u64,
                "BraidCore::shutdown timed out; continuing to provider pool teardown"
            );
        }

        if tokio::time::timeout(POOL_SHUTDOWN_TIMEOUT, async {
            tokio::join!(
                self.agy_provider.shutdown_pool(),
                self.codex_provider.shutdown_pool(),
                self.claude_provider.shutdown_all(),
                self.opencode_provider.shutdown_pool(),
                self.pi_provider.shutdown_all(),
                async {
                    let providers = self.custom_acp_providers.lock().await;
                    let mut drains = tokio::task::JoinSet::new();
                    for provider in providers.values() {
                        let provider = Arc::clone(provider);
                        drains.spawn(async move { provider.shutdown_pool().await });
                    }
                    while drains.join_next().await.is_some() {}
                },
                async {
                    let providers = self.ssh_providers.lock().await;
                    let mut drains = tokio::task::JoinSet::new();
                    for provider in providers.values() {
                        let agy = Arc::clone(&provider.agy);
                        let codex = Arc::clone(&provider.codex);
                        let pi = Arc::clone(&provider.pi);
                        drains.spawn(async move {
                            tokio::join!(
                                agy.shutdown_pool(),
                                codex.shutdown_pool(),
                                pi.shutdown_all()
                            );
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

fn custom_acp_launch(
    definition: &CustomAcpProviderConfig,
    overrides: &ProviderConfig,
) -> CustomAcpProviderConfig {
    let mut effective = definition.clone();
    effective.args.extend(overrides.extra_args.iter().cloned());
    effective.env.extend(overrides.env.iter().cloned());
    effective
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

    let mut seen_disabled = HashSet::new();
    let disabled_models = config
        .disabled_models
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && seen_disabled.insert(s.clone()))
        .collect();

    ProviderConfig {
        process_mode: config.process_mode,
        executable,
        extra_args,
        env,
        enabled: config.enabled,
        disabled_models,
    }
}

/// Converts persisted [`ProviderConfig`] into remote [`AgyConfig`] and [`ProcessMode`].
pub(crate) fn to_remote_agy_settings(
    config: &ProviderConfig,
    ssh: Ssh,
    logs_dir: &Path,
) -> (AgyConfig, ProcessMode) {
    let (agy, mode) = to_agy_settings(config, logs_dir);
    (agy.with_ssh(ssh), mode)
}

/// Converts persisted [`ProviderConfig`] into remote [`CodexConfig`] and [`CodexProcessMode`].
pub(crate) fn to_remote_codex_settings(
    config: &ProviderConfig,
    ssh: Ssh,
) -> (CodexConfig, CodexProcessMode) {
    let (codex, mode) = to_codex_settings(config);
    (codex.with_ssh(ssh), mode)
}

/// Converts persisted [`ProviderConfig`] into remote [`PiConfig`].
pub(crate) fn to_remote_pi_settings(config: &ProviderConfig, ssh: Ssh) -> PiConfig {
    to_pi_settings(config).with_ssh(ssh)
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

/// Converts persisted [`ProviderConfig`] into [`OpenCodeConfig`] and [`ProcessMode`].
pub(crate) fn to_opencode_settings(config: &ProviderConfig) -> (OpenCodeConfig, ProcessMode) {
    let mut opencode = OpenCodeConfig::new();
    if let Some(exe) = &config.executable {
        opencode = opencode.with_executable(PathBuf::from(exe));
    }
    if !config.extra_args.is_empty() {
        opencode = opencode.with_extra_args(config.extra_args.clone());
    }
    if !config.env.is_empty() {
        opencode = opencode.with_env(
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
    (opencode, mode)
}

/// Converts persisted [`ProviderConfig`] into [`ClaudeConfig`].
pub(crate) fn to_claude_settings(config: &ProviderConfig) -> ClaudeConfig {
    let mut claude = ClaudeConfig::new();
    if let Some(exe) = &config.executable {
        claude = claude.with_executable(PathBuf::from(exe));
    }
    if !config.extra_args.is_empty() {
        claude = claude.with_extra_args(config.extra_args.clone());
    }
    if !config.env.is_empty() {
        claude = claude.with_env(
            config
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        );
    }
    claude
}

/// Converts persisted [`ProviderConfig`] into [`PiConfig`].
pub(crate) fn to_pi_settings(config: &ProviderConfig) -> PiConfig {
    let mut pi = PiConfig::new();
    if let Some(exe) = &config.executable {
        pi = pi.with_executable(PathBuf::from(exe));
    }
    if !config.extra_args.is_empty() {
        pi = pi.with_extra_args(config.extra_args.clone());
    }
    if !config.env.is_empty() {
        pi = pi.with_env(
            config
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        );
    }
    pi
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

    fn custom_acp_fixture() -> CustomAcpProviderConfig {
        CustomAcpProviderConfig {
            id: "local-test".into(),
            display_name: "Local Test ACP".into(),
            command: "braid-wp77-unavailable-test-agent".into(),
            args: vec!["acp".into()],
            env: vec![],
            process_mode: ProviderProcessMode::Shared,
            enabled: true,
        }
    }

    #[tokio::test]
    async fn custom_acp_hot_reload_broadcasts_and_persists_provider_settings() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();
        let mut config = custom_acp_fixture();
        let id = "acp:local-test";
        let mut events = state.core.subscribe();
        state
            .custom_acp_provider_save(config.clone())
            .await
            .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(event, braid_core::CoreEvent::ProviderUpdated(info)
            if info.id == id && info.status == ProviderStatus::NotInstalled));

        let old = state.custom_acp_providers.lock().await[id].clone();
        config.display_name = "Edited ACP".into();
        config.command.push_str("-updated");
        state
            .custom_acp_provider_save(config.clone())
            .await
            .unwrap();
        let updated = state.custom_acp_providers.lock().await[id].clone();
        assert!(!Arc::ptr_eq(&old, &updated));
        assert_eq!(old.pool().active_process_count().await, 0);
        assert_eq!(
            state.core.registry().get(id).unwrap().display_name(),
            "Edited ACP"
        );

        let mut overrides = state.provider_config_get(id).await.unwrap();
        overrides.enabled = false;
        overrides.process_mode = ProviderProcessMode::PerTask;
        overrides.disabled_models = vec!["disabled-model".into()];
        overrides.extra_args = vec!["--extra-flag".into()];
        state
            .provider_config_set(id, overrides.clone())
            .await
            .unwrap();
        config.enabled = false;
        config.process_mode = ProviderProcessMode::PerTask;
        assert!(!state.core.is_provider_enabled(id));
        assert_eq!(
            state.custom_acp_provider_list().await.unwrap(),
            [config.clone()]
        );

        config.display_name = "Persisted ACP".into();
        state
            .custom_acp_provider_save(config.clone())
            .await
            .unwrap();
        assert_eq!(state.provider_config_get(id).await.unwrap(), overrides);
        state.run_shutdown().await;
        let restarted = AppState::initialize(store).await.unwrap();
        assert_eq!(
            restarted.custom_acp_provider_list().await.unwrap(),
            [config]
        );
        assert_eq!(
            restarted.custom_acp_providers.lock().await[id]
                .pool()
                .config()
                .process_mode,
            ProcessMode::PerTask
        );
        assert_eq!(restarted.provider_config_get(id).await.unwrap(), overrides);
        assert!(!restarted.core.is_provider_enabled(id));
        restarted.run_shutdown().await;
    }

    #[tokio::test]
    async fn custom_acp_active_tasks_block_removal_and_launch_changes_but_keep_history() {
        use braid_protocol::{DiffStats, Task, TaskStatus};
        use braid_store::TaskRuntimePatch;

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();
        let config = custom_acp_fixture();
        state
            .custom_acp_provider_save(config.clone())
            .await
            .unwrap();
        let workspace = state
            .core
            .workspace_add(dir.path().to_str().unwrap())
            .await
            .unwrap();
        let task = Task {
            id: "custom-acp-history".into(),
            workspace_id: workspace.id,
            title: "Custom ACP history".into(),
            provider: "acp:local-test".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Starting,
            unread: false,
            cwd: workspace.path,
            worktree: None,
            provider_session_id: None,
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 0,
            updated_at: 0,
            last_event_seq: 0,
            parent: None,
        };
        store.tasks().insert(&task).await.unwrap();
        for status in [
            TaskStatus::Starting,
            TaskStatus::Running,
            TaskStatus::AwaitingApproval,
        ] {
            store
                .tasks()
                .update_runtime(
                    &task.id,
                    TaskRuntimePatch {
                        status: Some(status),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            let error = state
                .custom_acp_provider_delete(&config.id)
                .await
                .unwrap_err();
            assert_eq!(error.code, BraidError::CONFLICT);
            let mut changed = config.clone();
            changed.args.push("--new".into());
            assert_eq!(
                state
                    .custom_acp_provider_save(changed)
                    .await
                    .unwrap_err()
                    .code,
                BraidError::CONFLICT
            );
            assert_eq!(
                state.custom_acp_provider_list().await.unwrap().as_slice(),
                std::slice::from_ref(&config)
            );
        }
        let mut renamed = config.clone();
        renamed.display_name = "Renamed while active".into();
        state.custom_acp_provider_save(renamed).await.unwrap();
        store
            .tasks()
            .update_runtime(
                &task.id,
                TaskRuntimePatch {
                    status: Some(TaskStatus::Idle),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        state.custom_acp_provider_delete(&config.id).await.unwrap();
        assert!(state.custom_acp_provider_list().await.unwrap().is_empty());
        assert!(state.core.registry().get(&task.provider).is_err());
        assert!(store.tasks().get(&task.id).await.unwrap().is_some());
        state.run_shutdown().await;
    }

    #[tokio::test]
    async fn custom_acp_diagnostics_list_environment_keys_without_values() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let state = AppState::initialize(store).await.unwrap();
        for id in [
            AGY_PROVIDER_ID,
            CODEX_PROVIDER_ID,
            CLAUDE_PROVIDER_ID,
            OPENCODE_PROVIDER_ID,
            PI_PROVIDER_ID,
        ] {
            state.core.set_provider_enabled(id, false);
        }
        let mut config = custom_acp_fixture();
        config.args.push("--private-launch-argument".into());
        config.env.push(ProviderEnvEntry {
            key: "FIXTURE_LOCALE".into(),
            value: "test-value-from-definition".into(),
        });
        state.custom_acp_provider_save(config).await.unwrap();
        let id = "acp:local-test";
        let mut overrides = state.provider_config_get(id).await.unwrap();
        overrides.env.push(ProviderEnvEntry {
            key: "FIXTURE_COLOR".into(),
            value: "test-value-from-override".into(),
        });
        state.provider_config_set(id, overrides).await.unwrap();
        let report = fs::read_to_string(state.diagnostics_export().await.unwrap()).unwrap();
        assert!(!report.contains("test-value-from-"));
        assert!(!report.contains("--private-launch-argument"));
        let payload: Value = serde_json::from_str(&report).unwrap();
        assert_eq!(
            payload["customAcpProviders"],
            json!([{
                "id": id,
                "command": "braid-wp77-unavailable-test-agent",
                "envKeys": ["FIXTURE_COLOR", "FIXTURE_LOCALE"]
            }])
        );
        state.run_shutdown().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn explicit_agy_update_clears_opt_out_and_broadcasts_the_reprobed_version() {
        let directory = tempfile::tempdir().unwrap();
        let launcher = directory.path().join("fake agy 更新.cmd");
        let script = [
            "@echo off",
            r#"if "%~1"=="update" goto update"#,
            r#"if not "%AGY_CLI_DISABLE_AUTO_UPDATE%"=="true" exit /b 61"#,
            r#"if "%~1"=="models" goto models"#,
            r#"if not "%~1"=="--version" exit /b 62"#,
            r#"if exist "%~dp0agy-updated" (echo 1.5.28) else (echo 1.5.27)"#,
            "exit /b 0",
            ":models",
            "echo fake-model\tFake Model",
            "exit /b 0",
            ":update",
            "if defined AGY_CLI_DISABLE_AUTO_UPDATE exit /b 63",
            r#"echo updated>"%~dp0agy-updated""#,
            "echo Update complete",
            "exit /b 0",
        ]
        .join("\r\n");
        fs::write(&launcher, script).unwrap();
        let store = Store::open_in(&directory.path().join("data"))
            .await
            .unwrap();
        let state = AppState::initialize(store).await.unwrap();
        let config = ProviderConfig {
            executable: Some(launcher.to_string_lossy().into_owned()),
            env: vec![ProviderEnvEntry {
                key: "AGY_CLI_DISABLE_AUTO_UPDATE".into(),
                value: "true".into(),
            }],
            ..Default::default()
        };
        state.provider_config_set("agy", config).await.unwrap();

        let before = state.core().provider_probe("agy").await.unwrap();
        assert_eq!(before.status, ProviderStatus::Ready, "{before:?}");
        assert_eq!(before.version.as_deref(), Some("1.5.27"));
        let mut events = state.core().subscribe();
        let result = state.provider_update("agy").await.unwrap();
        assert_eq!(result.previous_version, before.version);
        assert_eq!(result.new_version.as_deref(), Some("1.5.28"));
        assert_eq!(result.output.as_deref(), Some("Update complete"));
        assert!(
            matches!(events.try_recv().unwrap(), braid_core::CoreEvent::ProviderUpdated(info)
            if info.version.as_deref() == Some("1.5.28"))
        );
        state.run_shutdown().await;
    }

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
        assert!(state.core().registry().get("ssh:offline:pi").is_ok());
        host.name = "Build host".into();
        host.enabled = false;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(!state.core().is_provider_enabled("ssh:offline:agy"));
        assert!(!state.core().is_provider_enabled("ssh:offline:pi"));

        let restarted = AppState::initialize(store).await.unwrap();
        assert_eq!(
            restarted.core().store().ssh_hosts().list().await.unwrap(),
            [host.clone()]
        );
        assert!(!restarted.core().is_provider_enabled("ssh:offline:codex"));
        assert!(!restarted.core().is_provider_enabled("ssh:offline:pi"));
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
        assert_eq!(
            restarted
                .core()
                .registry()
                .get("ssh:offline:pi")
                .unwrap()
                .display_name(),
            "Pi · Build host"
        );
        restarted.ssh_host_delete("offline").await.unwrap();
        assert!(restarted.core().registry().get("ssh:offline:agy").is_err());
        assert!(restarted.core().registry().get("ssh:offline:pi").is_err());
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
                    disabled_models: vec![],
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
        assert!(parsed["piConfigSummary"].is_object());
        assert!(state.core().registry().get(PI_PROVIDER_ID).is_ok());

        // Verify PiProvider hot-updates runtime configuration via provider_config_set.
        let fake_pi_exe = data_dir.path().join("missing-pi").join("pi.cmd");
        let saved_pi = state
            .provider_config_set(
                PI_PROVIDER_ID,
                ProviderConfig {
                    executable: Some(format!("  {}  ", fake_pi_exe.display())),
                    extra_args: vec!["--offline".into()],
                    env: vec![ProviderEnvEntry {
                        key: "PI_TEST_FLAG".into(),
                        value: "1".into(),
                    }],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            saved_pi.executable.as_deref(),
            Some(fake_pi_exe.to_string_lossy().as_ref())
        );
        let live_pi_cfg = state.pi_provider.config();
        assert_eq!(live_pi_cfg.executable, Some(fake_pi_exe));
        assert_eq!(live_pi_cfg.extra_args, vec!["--offline"]);
        assert_eq!(live_pi_cfg.env, vec![("PI_TEST_FLAG".into(), "1".into())]);
        let pi_probe = state.core().provider_probe(PI_PROVIDER_ID).await.unwrap();
        assert_eq!(pi_probe.status, ProviderStatus::NotInstalled);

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
                disabled_models: vec!["gemini-pro-orchestrator".into()],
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
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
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
                parent: None,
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
                    disabled_models: vec![],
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

    #[tokio::test]
    async fn remote_providers_support_independent_configs_host_toggle_memory_and_disabled_models() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open_in(directory.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        let mut host: SshHostConfig = serde_json::from_value(json!({
            "id": "devbox",
            "name": "DevBox",
            "host": "devbox.invalid",
            "agyCommand": "/usr/local/bin/agy",
            "codexCommand": "/usr/local/bin/codex",
            "piCommand": "/home/dev/.bun/bin/pi"
        }))
        .unwrap();
        state.ssh_host_save(host.clone()).await.unwrap();

        let agy_id = "ssh:devbox:agy";
        let codex_id = "ssh:devbox:codex";
        let pi_id = "ssh:devbox:pi";
        assert!(state.core().is_provider_enabled(agy_id));
        assert!(state.core().is_provider_enabled(codex_id));
        assert!(state.core().is_provider_enabled(pi_id));
        assert_eq!(
            state.core().registry().get(pi_id).unwrap().display_name(),
            "Pi · DevBox"
        );

        // 1. Independently disable remote codex; remote agy stays enabled.
        let codex_saved = state
            .provider_config_set(
                codex_id,
                ProviderConfig {
                    enabled: false,
                    disabled_models: vec![
                        " gpt-5.2-codex ".into(),
                        "".into(),
                        "gpt-5.2-codex".into(),
                    ],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert!(!codex_saved.enabled);
        assert_eq!(codex_saved.disabled_models, vec!["gpt-5.2-codex"]);
        assert!(state.core().is_provider_enabled(agy_id));
        assert!(!state.core().is_provider_enabled(codex_id));

        // 2. Customize remote agy process mode, executable override, extra args, env, and disabled_models.
        let agy_saved = state
            .provider_config_set(
                agy_id,
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: Some(" /opt/agy-nightly/bin/agy ".into()),
                    extra_args: vec![" --verbose ".into(), "".into()],
                    env: vec![ProviderEnvEntry {
                        key: " REMOTE_FLAG ".into(),
                        value: "1".into(),
                    }],
                    enabled: true,
                    disabled_models: vec![
                        " gemini-pro-orchestrator ".into(),
                        "claude-sonnet-5-5".into(),
                        "gemini-pro-orchestrator".into(),
                        "   ".into(),
                    ],
                },
            )
            .await
            .unwrap();
        assert_eq!(
            agy_saved.executable.as_deref(),
            Some("/opt/agy-nightly/bin/agy")
        );
        assert_eq!(
            agy_saved.disabled_models,
            vec!["gemini-pro-orchestrator", "claude-sonnet-5-5"]
        );
        {
            let map = state.ssh_providers.lock().await;
            let remote = map.get("devbox").unwrap();
            assert_eq!(
                remote.agy.pool().config().process_mode,
                ProcessMode::PerTask
            );
            assert_eq!(
                remote.codex.pool().config().process_mode,
                CodexProcessMode::Shared
            );
            let agy_cfg = remote.agy.flavor().config();
            assert_eq!(agy_cfg.extra_args, vec!["--verbose"]);
            assert_eq!(agy_cfg.env, vec![("REMOTE_FLAG".into(), "1".into())]);
            // Verify SSH transport is preserved and remote command override takes effect.
            let launch = braid_provider_agy::launch::build_launch(
                &agy_cfg,
                &braid_core::provider::SessionSpec {
                    task_id: "t-remote".into(),
                    cwd: PathBuf::from("/home/dev/repo"),
                    model: None,
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    extra_args: vec![],
                    env: vec![],
                    raw_log_path: directory.path().join("raw.jsonl"),
                },
            );
            assert!(
                launch
                    .args
                    .iter()
                    .any(|arg| arg.contains("/opt/agy-nightly/bin/agy")),
                "remote launch should invoke overridden remote agy command via ssh: {:?}",
                launch.args
            );
            assert!(
                launch.args.iter().any(|arg| arg.contains("--verbose")),
                "remote launch should forward extra_args via ssh: {:?}",
                launch.args
            );
        }

        // 3. Invalid remote executable override is rejected before persistence.
        let invalid_err = state
            .provider_config_set(
                agy_id,
                ProviderConfig {
                    executable: Some("--bad-flag".into()),
                    ..agy_saved.clone()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(invalid_err.code, BraidError::INVALID_PATH);
        assert_eq!(
            state
                .provider_config_get(agy_id)
                .await
                .unwrap()
                .executable
                .as_deref(),
            Some("/opt/agy-nightly/bin/agy")
        );

        // 4. Toggling host master switch OFF then ON remembers remote codex is still individually disabled.
        host.enabled = false;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(!state.core().is_provider_enabled(agy_id));
        assert!(!state.core().is_provider_enabled(codex_id));

        host.enabled = true;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(state.core().is_provider_enabled(agy_id));
        assert!(
            !state.core().is_provider_enabled(codex_id),
            "re-enabling SSH host must not override individually disabled remote agent"
        );

        // 5. Persists across restart (`AppState::initialize`).
        state.run_shutdown().await;
        let restarted = AppState::initialize(store).await.unwrap();
        assert!(restarted.core().is_provider_enabled(agy_id));
        assert!(!restarted.core().is_provider_enabled(codex_id));
        let reloaded_agy = restarted.provider_config_get(agy_id).await.unwrap();
        assert_eq!(reloaded_agy.process_mode, ProviderProcessMode::PerTask);
        assert_eq!(
            reloaded_agy.executable.as_deref(),
            Some("/opt/agy-nightly/bin/agy")
        );
        assert_eq!(
            reloaded_agy.disabled_models,
            vec!["gemini-pro-orchestrator", "claude-sonnet-5-5"]
        );
        assert_eq!(
            restarted
                .provider_config_get(codex_id)
                .await
                .unwrap()
                .disabled_models,
            vec!["gpt-5.2-codex"]
        );
        {
            let map = restarted.ssh_providers.lock().await;
            let remote = map.get("devbox").unwrap();
            assert_eq!(
                remote.agy.pool().config().process_mode,
                ProcessMode::PerTask
            );
            assert_eq!(remote.agy.flavor().config().extra_args, vec!["--verbose"]);
        }

        // 6. Re-enabling remote codex works cleanly without affecting agy.
        restarted
            .provider_config_set(
                codex_id,
                ProviderConfig {
                    enabled: true,
                    ..restarted.provider_config_get(codex_id).await.unwrap()
                },
            )
            .await
            .unwrap();
        assert!(restarted.core().is_provider_enabled(codex_id));
        assert!(restarted.core().is_provider_enabled(agy_id));
        assert!(restarted.core().is_provider_enabled(pi_id));

        // 7. Remote Pi supports hot-reload of executable override, extra_args, env, and independent toggle.
        let pi_saved = restarted
            .provider_config_set(
                pi_id,
                ProviderConfig {
                    executable: Some(" /opt/pi-custom/bin/pi ".into()),
                    extra_args: vec!["--offline".into()],
                    env: vec![ProviderEnvEntry {
                        key: "PI_REMOTE_FLAG".into(),
                        value: "enabled".into(),
                    }],
                    enabled: true,
                    disabled_models: vec!["local/llama-fast".into()],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            pi_saved.executable.as_deref(),
            Some("/opt/pi-custom/bin/pi")
        );
        {
            let map = restarted.ssh_providers.lock().await;
            let remote = map.get("devbox").unwrap();
            let pi_cfg = remote.pi.config();
            assert_eq!(pi_cfg.ssh_program(), Some("/opt/pi-custom/bin/pi"));
            assert_eq!(pi_cfg.extra_args, vec!["--offline"]);
            assert_eq!(
                pi_cfg.env,
                vec![("PI_REMOTE_FLAG".into(), "enabled".into())]
            );
            let spawn = braid_provider_pi::launch::build_session_spawn_options(
                Path::new("/opt/pi-custom/bin/pi"),
                &pi_cfg,
                &braid_core::provider::SessionSpec {
                    task_id: "t-remote-pi".into(),
                    cwd: PathBuf::from("/home/dev/repo"),
                    model: None,
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    extra_args: vec![],
                    env: vec![],
                    raw_log_path: directory.path().join("raw-pi.jsonl"),
                },
                "default",
                None,
            )
            .unwrap();
            assert!(
                spawn.cwd.is_dir(),
                "remote pi ssh spawn must use local existing cwd"
            );
            assert!(
                spawn
                    .args
                    .iter()
                    .any(|arg| arg.contains("/opt/pi-custom/bin/pi")
                        && arg.contains("PI_REMOTE_FLAG")),
                "remote pi spawn should carry overridden executable and env: {:?}",
                spawn.args
            );
        }

        // Invalid remote Pi executable override is rejected before persistence.
        let bad_pi_err = restarted
            .provider_config_set(
                pi_id,
                ProviderConfig {
                    executable: Some("--not-a-command".into()),
                    ..pi_saved.clone()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(bad_pi_err.code, BraidError::INVALID_PATH);

        // Disabling remote Pi independently does not disable agy or codex.
        restarted
            .provider_config_set(
                pi_id,
                ProviderConfig {
                    enabled: false,
                    ..pi_saved
                },
            )
            .await
            .unwrap();
        assert!(!restarted.core().is_provider_enabled(pi_id));
        assert!(restarted.core().is_provider_enabled(agy_id));
        assert!(restarted.core().is_provider_enabled(codex_id));

        // Deleting the SSH host unregisters ssh:devbox:pi cleanly.
        restarted.ssh_host_delete("devbox").await.unwrap();
        assert!(restarted.core().registry().get(pi_id).is_err());

        restarted.run_shutdown().await;
    }

    #[test]
    fn window_config_sets_frameless_min_size_and_enables_native_file_drop() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let win = &parsed["app"]["windows"][0];
        assert_eq!(win["label"], "main");
        assert_eq!(win["decorations"], false);
        assert_eq!(win["dragDropEnabled"], true);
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
        let entries = parsed["permissions"].as_array().unwrap();
        let perms: Vec<&str> = entries
            .iter()
            .filter_map(|value| value.as_str().or_else(|| value["identifier"].as_str()))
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

        // The opener may only launch web links, never arbitrary paths.
        let opener = entries
            .iter()
            .find(|value| value["identifier"].as_str() == Some("opener:allow-open-url"))
            .expect("missing scoped opener:allow-open-url permission");
        let allowed_urls: Vec<&str> = opener["allow"]
            .as_array()
            .expect("opener URL scope")
            .iter()
            .filter_map(|entry| entry["url"].as_str())
            .collect();
        assert_eq!(allowed_urls, ["http://*", "https://*"]);
        assert!(opener["deny"].is_null(), "opener deny scope is unexpected");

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

    #[tokio::test]
    async fn opencode_provider_registers_persists_hot_reloads_and_exports_sanitized_diagnostics() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        assert!(state.core().registry().get(OPENCODE_PROVIDER_ID).is_ok());
        assert!(state.core().is_provider_enabled(OPENCODE_PROVIDER_ID));

        let fake_exe = data_dir
            .path()
            .join("missing-opencode")
            .join("opencode.cmd");
        let saved = state
            .provider_config_set(
                OPENCODE_PROVIDER_ID,
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: Some(format!("  {}  ", fake_exe.display())),
                    extra_args: vec![" --log-level ".into(), " warn ".into()],
                    enabled: true,
                    env: vec![ProviderEnvEntry {
                        key: " OPENCODE_SECRET_TOKEN ".into(),
                        value: "secret-opencode-val-999".into(),
                    }],
                    disabled_models: vec!["opencode/big-pickle".into()],
                },
            )
            .await
            .unwrap();
        assert_eq!(saved.process_mode, ProviderProcessMode::PerTask);
        assert_eq!(
            state.opencode_provider.pool().config().process_mode,
            ProcessMode::PerTask
        );
        let live_cfg = state.opencode_provider.flavor().config();
        assert_eq!(live_cfg.executable, Some(fake_exe));
        assert_eq!(live_cfg.extra_args, vec!["--log-level", "warn"]);
        assert_eq!(
            live_cfg.env,
            vec![(
                "OPENCODE_SECRET_TOKEN".into(),
                "secret-opencode-val-999".into()
            )]
        );

        let probe = state
            .core()
            .provider_probe(OPENCODE_PROVIDER_ID)
            .await
            .unwrap();
        assert_eq!(probe.status, ProviderStatus::NotInstalled);

        let export_path = state.diagnostics_export().await.unwrap();
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(!exported.contains("secret-opencode-val-999"));
        assert!(!exported.contains("OPENCODE_SECRET_TOKEN"));
        let parsed: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(parsed["opencodeConfigSummary"]["processMode"], "perTask");
        assert_eq!(parsed["opencodeConfigSummary"]["hasCustomExecutable"], true);
        assert_eq!(parsed["opencodeConfigSummary"]["envEntryCount"], 1);

        // Disable opencode and verify persistence across restart.
        state
            .provider_config_set(
                OPENCODE_PROVIDER_ID,
                ProviderConfig {
                    enabled: false,
                    ..saved
                },
            )
            .await
            .unwrap();
        assert!(!state.core().is_provider_enabled(OPENCODE_PROVIDER_ID));
        state.run_shutdown().await;

        let restarted = AppState::initialize(store).await.unwrap();
        assert!(!restarted.core().is_provider_enabled(OPENCODE_PROVIDER_ID));
        assert_eq!(
            restarted.opencode_provider.pool().config().process_mode,
            ProcessMode::PerTask
        );
        restarted.run_shutdown().await;
    }

    #[tokio::test]
    async fn claude_provider_registers_persists_hot_reloads_and_exports_sanitized_diagnostics() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        assert!(state.core().registry().get(CLAUDE_PROVIDER_ID).is_ok());
        assert!(state.core().is_provider_enabled(CLAUDE_PROVIDER_ID));

        for other in [
            AGY_PROVIDER_ID,
            CODEX_PROVIDER_ID,
            OPENCODE_PROVIDER_ID,
            PI_PROVIDER_ID,
        ] {
            state.core().set_provider_enabled(other, false);
        }

        let fake_exe = data_dir.path().join("missing-claude").join("claude.exe");
        let saved = state
            .provider_config_set(
                CLAUDE_PROVIDER_ID,
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: Some(format!("  {}  ", fake_exe.display())),
                    extra_args: vec![" --strict-mcp-config ".into(), " ".into()],
                    enabled: true,
                    env: vec![
                        ProviderEnvEntry {
                            key: " ANTHROPIC_API_KEY ".into(),
                            value: "sk-ant-secret-must-never-leak".into(),
                        },
                        ProviderEnvEntry {
                            key: "ANTHROPIC_AUTH_TOKEN".into(),
                            value: "tok-deepseek-secret-must-never-leak".into(),
                        },
                        ProviderEnvEntry {
                            key: "ANTHROPIC_BASE_URL".into(),
                            value: "https://api.deepseek.com/anthropic".into(),
                        },
                    ],
                    disabled_models: vec!["haiku".into()],
                },
            )
            .await
            .unwrap();

        let live_cfg = state.claude_provider.config();
        assert_eq!(live_cfg.executable, Some(fake_exe));
        assert_eq!(live_cfg.extra_args, vec!["--strict-mcp-config"]);
        assert_eq!(live_cfg.env.len(), 3);

        let probe = state
            .core()
            .provider_probe(CLAUDE_PROVIDER_ID)
            .await
            .unwrap();
        assert_eq!(probe.status, ProviderStatus::NotInstalled);

        let export_path = state.diagnostics_export().await.unwrap();
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(!exported.contains("sk-ant-secret-must-never-leak"));
        assert!(!exported.contains("tok-deepseek-secret-must-never-leak"));
        assert!(!exported.contains("ANTHROPIC_API_KEY"));
        assert!(!exported.contains("ANTHROPIC_AUTH_TOKEN"));
        let parsed: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(parsed["claudeConfigSummary"]["hasCustomExecutable"], true);
        assert_eq!(parsed["claudeConfigSummary"]["extraArgCount"], 1);
        assert_eq!(parsed["claudeConfigSummary"]["envEntryCount"], 3);

        // Disable claude and verify persistence across restart.
        state
            .provider_config_set(
                CLAUDE_PROVIDER_ID,
                ProviderConfig {
                    enabled: false,
                    ..saved
                },
            )
            .await
            .unwrap();
        assert!(!state.core().is_provider_enabled(CLAUDE_PROVIDER_ID));
        assert_eq!(
            state
                .core()
                .provider_probe(CLAUDE_PROVIDER_ID)
                .await
                .unwrap()
                .status_detail
                .as_deref(),
            Some("已停用")
        );
        state.run_shutdown().await;

        let restarted = AppState::initialize(store).await.unwrap();
        assert!(!restarted.core().is_provider_enabled(CLAUDE_PROVIDER_ID));
        assert_eq!(
            restarted.claude_provider.config().extra_args,
            vec!["--strict-mcp-config"]
        );
        restarted.run_shutdown().await;
    }
}
