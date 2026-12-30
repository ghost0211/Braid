//! Desktop application state, startup assembly, provider configuration injection,
//! diagnostics export, and graceful shutdown coordination.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use braid_acp::{
    AcpPoolConfig, GenericAcpConfig, GenericAcpProvider, PresetAcpConfig, PresetAcpProvider,
    PresetAcpSpec, ProcessMode, custom_acp_provider_id, generic_acp_provider, kimi as kimi_preset,
    minimax as minimax_preset, preset_acp_provider, validate_custom_acp_config,
    validate_custom_acp_id,
};
use braid_core::BraidCore;
use braid_core::error::{BraidError, Result};
use braid_core::provider::Provider;
#[cfg(test)]
use braid_core::provider_endpoints::MemorySecretStore;
#[cfg(not(test))]
use braid_core::provider_endpoints::OsKeyringSecretStore;
use braid_core::provider_endpoints::{
    CODE_INVALID_ENDPOINT, EndpointSecretStore, active_endpoint, delete_endpoint_secret,
    query_endpoint_secret_statuses, sanitize_provider_endpoints, save_endpoint_secret,
    supports_third_party_endpoints, synthesize_claude_endpoint, synthesize_codex_endpoint,
    test_provider_endpoint_with_origin_guard, validate_endpoint_id,
};
use braid_core::ssh::{Ssh, map_ssh_error};
use braid_git::Git;
use braid_protocol::{
    CustomAcpProviderConfig, DiagnosticsDirTarget, DiagnosticsPaths, GatewayBindMode,
    GatewayDevicePlatform, LocalMcpStatus, ProviderAuthInfo, ProviderAuthLoginEvent,
    ProviderAuthLoginMethod, ProviderAuthLoginStartResult, ProviderAuthLogoutResult,
    ProviderConfig, ProviderEndpointKeySource, ProviderEndpointProfile,
    ProviderEndpointSecretStatus, ProviderEndpointTestRequest, ProviderEndpointTestResult,
    ProviderEndpointWireApi, ProviderEnvEntry, ProviderProcessMode, ProviderStatus,
    ProviderUpdateResult, RemoteGatewayConfig, RemoteGatewayDevice, RemoteGatewayPairingTicket,
    RemoteGatewayStatus, SshHostConfig,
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
use braid_pty::{PtyCommandSpec, PtyManager};
use braid_server::{
    BindMode, DevicePlatform, GatewayConfig, GatewayError, GatewayRuntimeStatus,
    PairedDeviceSummary, RemoteGateway,
};
use braid_store::Store;
use serde_json::{Value, json};
use tokio::sync::{Mutex, RwLock, RwLockReadGuard};
use tracing::{info, warn};

use crate::logging::{utc_timestamp_compact, utc_timestamp_iso};

/// Budget for gracefully stopping the embedded remote gateway before core teardown.
const GATEWAY_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(1_500);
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
    kimi_provider: Arc<PresetAcpProvider>,
    minimax_provider: Arc<PresetAcpProvider>,
    provider_config_write: Mutex<()>,
    ssh_routing: RwLock<()>,
    ssh_providers: Mutex<HashMap<String, RemoteProviders>>,
    custom_acp_providers: Mutex<HashMap<String, Arc<GenericAcpProvider>>>,
    pty: PtyManager,
    secret_store: Arc<dyn EndpointSecretStore>,
    auth_sessions: Arc<Mutex<HashMap<String, ActiveAuthSession>>>,
    auth_in_flight: Arc<Mutex<HashSet<String>>>,
    auth_session_seq: AtomicU64,
    gateway: Arc<RemoteGateway>,
    gateway_control: Mutex<()>,
    shutdown_started: AtomicBool,
    shutdown_completed: AtomicBool,
}

struct ActiveAuthSession {
    provider_id: String,
    kind: ActiveAuthSessionKind,
}

enum ActiveAuthSessionKind {
    CodexNative(braid_provider_codex::auth::CodexNativeLoginCancel),
    PtyStarting { exited: bool },
    Pty(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteProviderKind {
    Agy,
    Codex,
    Claude,
    OpenCode,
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
        "claude" => RemoteProviderKind::Claude,
        "opencode" => RemoteProviderKind::OpenCode,
        "pi" => RemoteProviderKind::Pi,
        _ => return None,
    };
    Some((host_id, kind))
}

fn parse_custom_acp_provider_id(provider_id: &str) -> Option<(Option<&str>, &str)> {
    if let Some(slug) = provider_id.strip_prefix("acp:") {
        return braid_core::ssh::is_valid_custom_acp_slug(slug).then_some((None, slug));
    }
    let rest = provider_id.strip_prefix("ssh:")?;
    let (host_id, tail) = rest.split_once(':')?;
    if host_id.is_empty() {
        return None;
    }
    let slug = tail.strip_prefix("acp:")?;
    braid_core::ssh::is_valid_custom_acp_slug(slug).then_some((Some(host_id), slug))
}

fn custom_acp_registered_id(definition: &CustomAcpProviderConfig) -> String {
    custom_acp_provider_id(&definition.id, definition.ssh_host_id.as_deref())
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
            RemoteProviderKind::Claude => effective_host.claude_command = Some(custom_cmd.clone()),
            RemoteProviderKind::OpenCode => {
                effective_host.opencode_command = Some(custom_cmd.clone())
            }
            RemoteProviderKind::Pi => effective_host.pi_command = Some(custom_cmd.clone()),
        }
    }
    Ssh::new(effective_host).map_err(map_ssh_error)
}

struct RemoteProviders {
    host: SshHostConfig,
    agy: Arc<AgyProvider>,
    codex: Arc<CodexProvider>,
    claude: Arc<ClaudeProvider>,
    opencode: Arc<OpenCodeProvider>,
    pi: Arc<PiProvider>,
}

struct RemoteProviderConfigs<'a> {
    agy: &'a ProviderConfig,
    codex: &'a ProviderConfig,
    claude: &'a ProviderConfig,
    opencode: &'a ProviderConfig,
    pi: &'a ProviderConfig,
}

impl RemoteProviders {
    async fn register(
        core: &BraidCore,
        host: &SshHostConfig,
        configs: RemoteProviderConfigs<'_>,
        secret_store: &Arc<dyn EndpointSecretStore>,
    ) -> Result<Self> {
        let base_ssh = Ssh::new(host.clone()).map_err(map_ssh_error)?;
        let agy_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Agy, configs.agy)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote agy executable override is invalid; falling back to SSH host command"
                );
                base_ssh.clone()
            });
        let codex_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Codex, configs.codex)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote codex executable override is invalid; falling back to SSH host command"
                );
                base_ssh.clone()
            });
        let claude_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Claude, configs.claude)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote claude executable override is invalid; falling back to SSH host command"
                );
                base_ssh.clone()
            });
        let opencode_ssh =
            remote_ssh_for_agent(host, RemoteProviderKind::OpenCode, configs.opencode)
                .unwrap_or_else(|error| {
                    warn!(
                        host_id = %host.id,
                        %error,
                        "Stored remote opencode executable override is invalid; falling back to SSH host command"
                    );
                    base_ssh.clone()
                });
        let pi_ssh = remote_ssh_for_agent(host, RemoteProviderKind::Pi, configs.pi)
            .unwrap_or_else(|error| {
                warn!(
                    host_id = %host.id,
                    %error,
                    "Stored remote pi executable override is invalid; falling back to SSH host command"
                );
                base_ssh
            });

        let (agy_cfg, agy_mode) =
            to_remote_agy_settings(configs.agy, agy_ssh, &core.store().paths().logs());
        let agy = Arc::new(agy_provider_with_config(
            agy_cfg,
            AcpPoolConfig {
                process_mode: agy_mode,
                ..AcpPoolConfig::default()
            },
        ));
        let codex_remote_id = format!("ssh:{}:codex", host.id);
        let (codex_cfg, codex_mode) = resolve_codex_settings(
            &codex_remote_id,
            configs.codex,
            Some(codex_ssh),
            secret_store,
        )
        .await;
        let codex = Arc::new(codex_provider_with_config(
            codex_cfg,
            CodexPoolConfig {
                process_mode: codex_mode,
                ..CodexPoolConfig::default()
            },
        ));
        let claude_remote_id = format!("ssh:{}:claude", host.id);
        let claude = Arc::new(claude_provider_with_config(
            resolve_claude_settings(
                &claude_remote_id,
                configs.claude,
                Some(claude_ssh),
                secret_store,
            )
            .await,
        ));
        let (opencode_cfg, opencode_mode) =
            to_remote_opencode_settings(configs.opencode, opencode_ssh);
        let opencode = Arc::new(opencode_provider_with_config(
            opencode_cfg,
            AcpPoolConfig {
                process_mode: opencode_mode,
                ..AcpPoolConfig::default()
            },
        ));
        let pi = Arc::new(pi_provider_with_config(to_remote_pi_settings(
            configs.pi, pi_ssh,
        )));
        core.register_provider(Arc::clone(&agy) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&claude) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&opencode) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&pi) as Arc<dyn Provider>);
        let providers = Self {
            host: host.clone(),
            agy,
            codex,
            claude,
            opencode,
            pi,
        };
        providers.apply_enabled(
            core,
            configs.agy.enabled,
            configs.codex.enabled,
            configs.claude.enabled,
            configs.opencode.enabled,
            configs.pi.enabled,
        );
        Ok(providers)
    }

    fn apply_enabled(
        &self,
        core: &BraidCore,
        agy_enabled: bool,
        codex_enabled: bool,
        claude_enabled: bool,
        opencode_enabled: bool,
        pi_enabled: bool,
    ) {
        core.set_provider_enabled(&self.agy.id(), self.host.enabled && agy_enabled);
        core.set_provider_enabled(&self.codex.id(), self.host.enabled && codex_enabled);
        core.set_provider_enabled(&self.claude.id(), self.host.enabled && claude_enabled);
        core.set_provider_enabled(&self.opencode.id(), self.host.enabled && opencode_enabled);
        core.set_provider_enabled(&self.pi.id(), self.host.enabled && pi_enabled);
    }

    async fn shutdown(&self) {
        tokio::join!(
            self.agy.shutdown_pool(),
            self.codex.shutdown_pool(),
            self.claude.shutdown_all(),
            self.opencode.shutdown_pool(),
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

        #[cfg(test)]
        let secret_store: Arc<dyn EndpointSecretStore> = Arc::new(MemorySecretStore::new());
        #[cfg(not(test))]
        let secret_store: Arc<dyn EndpointSecretStore> = Arc::new(OsKeyringSecretStore::new());

        let agy_config = load_provider_config(&store, AGY_PROVIDER_ID).await?;
        let (flavor_cfg, pool_mode) = to_agy_settings(&agy_config, &paths.logs());
        let pool_cfg = AcpPoolConfig {
            process_mode: pool_mode,
            ..AcpPoolConfig::default()
        };
        let agy_provider = Arc::new(agy_provider_with_config(flavor_cfg, pool_cfg));

        let codex_config = load_provider_config(&store, CODEX_PROVIDER_ID).await?;
        let (codex_cfg, codex_pool_mode) =
            resolve_codex_settings(CODEX_PROVIDER_ID, &codex_config, None, &secret_store).await;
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

        let kimi_config = load_provider_config(&store, kimi_preset::PROVIDER_ID).await?;
        let kimi_provider = Arc::new(preset_acp_provider(to_preset_settings(
            &kimi_config,
            &kimi_preset::PRESET,
        )));

        let minimax_config = load_provider_config(&store, minimax_preset::PROVIDER_ID).await?;
        let minimax_provider = Arc::new(preset_acp_provider(to_preset_settings(
            &minimax_config,
            &minimax_preset::PRESET,
        )));

        let claude_config = load_provider_config(&store, CLAUDE_PROVIDER_ID).await?;
        let claude_provider = Arc::new(claude_provider_with_config(
            resolve_claude_settings(CLAUDE_PROVIDER_ID, &claude_config, None, &secret_store).await,
        ));

        let core = Arc::new(BraidCore::with_git(store.clone(), git));
        core.register_provider(Arc::clone(&agy_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&claude_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&opencode_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&pi_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&kimi_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&minimax_provider) as Arc<dyn Provider>);
        core.set_provider_enabled(AGY_PROVIDER_ID, agy_config.enabled);
        core.set_provider_enabled(CODEX_PROVIDER_ID, codex_config.enabled);
        core.set_provider_enabled(CLAUDE_PROVIDER_ID, claude_config.enabled);
        core.set_provider_enabled(OPENCODE_PROVIDER_ID, opencode_config.enabled);
        core.set_provider_enabled(PI_PROVIDER_ID, pi_config.enabled);
        core.set_provider_enabled(kimi_preset::PROVIDER_ID, kimi_config.enabled);
        core.set_provider_enabled(minimax_preset::PROVIDER_ID, minimax_config.enabled);

        let mut registered_providers = vec![
            AGY_PROVIDER_ID,
            CODEX_PROVIDER_ID,
            CLAUDE_PROVIDER_ID,
            OPENCODE_PROVIDER_ID,
            PI_PROVIDER_ID,
            kimi_preset::PROVIDER_ID,
            minimax_preset::PROVIDER_ID,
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
            let claude_cfg = load_provider_config(&store, &format!("ssh:{id}:claude")).await?;
            let opencode_cfg = load_provider_config(&store, &format!("ssh:{id}:opencode")).await?;
            let pi_cfg = load_provider_config(&store, &format!("ssh:{id}:pi")).await?;
            match RemoteProviders::register(
                &core,
                &host,
                RemoteProviderConfigs {
                    agy: &agy_cfg,
                    codex: &codex_cfg,
                    claude: &claude_cfg,
                    opencode: &opencode_cfg,
                    pi: &pi_cfg,
                },
                &secret_store,
            )
            .await
            {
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
            let id = custom_acp_registered_id(&definition);
            let overrides = load_provider_config(&store, &id).await?;
            let (host_enabled, remote_ssh) = match definition
                .ssh_host_id
                .as_deref()
                .map(str::trim)
                .filter(|host| !host.is_empty())
            {
                Some(host_id) => match ssh_providers.get(host_id) {
                    Some(remote) => match Ssh::new(remote.host.clone()) {
                        Ok(ssh) => (remote.host.enabled, Some(ssh)),
                        Err(error) => {
                            warn!(
                                host_id = %host_id,
                                %error,
                                "Could not build SSH transport for saved remote custom ACP configuration"
                            );
                            continue;
                        }
                    },
                    None => {
                        warn!(
                            host_id = %host_id,
                            slug = %definition.id,
                            "Skipping saved remote custom ACP configuration because its SSH host is missing"
                        );
                        continue;
                    }
                },
                None => (true, None),
            };
            match build_generic_acp_config(&definition, &overrides, remote_ssh) {
                Ok(config) => {
                    let provider = Arc::new(generic_acp_provider(config));
                    core.register_provider(provider.clone());
                    core.set_provider_enabled(&id, host_enabled && definition.enabled);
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

        // Bot startup recovery strictly runs AFTER `recover_interrupted_tasks()` so stale local
        // running tasks have already transitioned to `Disconnected` with their recovery notice.
        match core.recover_bots_on_startup().await {
            Ok(report) if !report.is_empty() => {
                info!(
                    scanned = report.scanned_runs,
                    preserved_awaiting_plan = report.preserved_awaiting_plan,
                    settled = report.settled_runs,
                    interrupted = report.interrupted_runs,
                    reconciling = report.reconciling_runs,
                    cancelled = report.cancelled_runs,
                    "Recovered active Bot runs after interrupted-task recovery"
                );
            }
            Ok(_) => {}
            Err(err) => {
                warn!(error = %err, "Failed to recover active Bot runs during startup");
            }
        }

        let gateway = Arc::new(
            RemoteGateway::new(Arc::clone(&core), paths.data_dir().to_path_buf()).map_err(
                |err| {
                    BraidError::new(
                        BraidError::INTERNAL,
                        format!("Failed to initialize remote gateway: {err}"),
                    )
                },
            )?,
        );
        if let Err(err) = gateway.restore_local_mcp().await {
            warn!(error = %err, "Failed to restore local MCP");
        }
        if gateway.config().map(|cfg| cfg.enabled).unwrap_or(false) {
            let gateway_bg = Arc::clone(&gateway);
            tokio::spawn(async move {
                if let Err(err) = gateway_bg.start().await {
                    warn!(
                        error = %err,
                        "Failed to auto-start embedded remote gateway on startup"
                    );
                }
            });
        }

        info!(
            data_dir = %paths.data_dir().display(),
            providers = ?registered_providers,
            agy_process_mode = ?agy_config.process_mode,
            codex_process_mode = ?codex_config.process_mode,
            opencode_process_mode = ?opencode_config.process_mode,
            kimi_process_mode = ?kimi_config.process_mode,
            minimax_process_mode = ?minimax_config.process_mode,
            "Braid desktop state initialized"
        );

        // Hold only a weak reference between sweeps so shutdown releases the database.
        let cleanup_core = Arc::downgrade(&core);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
                let Some(core) = cleanup_core.upgrade() else {
                    break;
                };
                cleanup_expired_raw_logs(core.store()).await;
            }
        });

        Ok(Self {
            core,
            agy_provider,
            codex_provider,
            claude_provider,
            opencode_provider,
            pi_provider,
            kimi_provider,
            minimax_provider,
            provider_config_write: Mutex::new(()),
            ssh_routing: RwLock::new(()),
            ssh_providers: Mutex::new(ssh_providers),
            custom_acp_providers: Mutex::new(custom_acp_providers),
            pty: PtyManager::new(),
            secret_store,
            auth_sessions: Arc::new(Mutex::new(HashMap::new())),
            auth_in_flight: Arc::new(Mutex::new(HashSet::new())),
            auth_session_seq: AtomicU64::new(0),
            gateway,
            gateway_control: Mutex::new(()),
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

    /// Returns a live status snapshot for the embedded remote control gateway.
    pub(crate) fn gateway_status(&self) -> RemoteGatewayStatus {
        let enabled = self
            .gateway
            .config()
            .map(|cfg| cfg.enabled)
            .unwrap_or(false);
        to_protocol_gateway_status(self.gateway.status(), enabled)
    }

    pub(crate) fn local_mcp_status(&self) -> Result<LocalMcpStatus> {
        self.gateway.local_mcp_status().map_err(map_gateway_error)
    }

    pub(crate) async fn local_mcp_set_enabled(&self, enabled: bool) -> Result<LocalMcpStatus> {
        let _guard = self.gateway_control.lock().await;
        if self.shutdown_started.load(Ordering::Acquire) {
            return Err(BraidError::new(BraidError::CONFLICT, "Braid 正在退出。"));
        }
        self.gateway
            .set_local_mcp_enabled(enabled)
            .await
            .map_err(map_gateway_error)
    }

    pub(crate) async fn local_mcp_rotate_token(&self) -> Result<LocalMcpStatus> {
        let _guard = self.gateway_control.lock().await;
        self.gateway
            .rotate_local_mcp_token()
            .await
            .map_err(map_gateway_error)
    }

    /// Reads the persisted remote gateway configuration.
    pub(crate) fn gateway_config_get(&self) -> Result<RemoteGatewayConfig> {
        self.gateway
            .config()
            .map(to_protocol_gateway_config)
            .map_err(map_gateway_error)
    }

    /// Validates, persists, and live-applies remote gateway configuration changes.
    pub(crate) async fn gateway_config_set(
        &self,
        config: RemoteGatewayConfig,
    ) -> Result<RemoteGatewayStatus> {
        let port_valid = if cfg!(test) {
            config.port == 0 || config.port >= 1024
        } else {
            config.port >= 1024
        };
        if !port_valid {
            return Err(BraidError::new(
                "invalid_input",
                "监听端口必须位于 1024–65535 之间。",
            ));
        }

        let _guard = self.gateway_control.lock().await;
        if self.shutdown_started.load(Ordering::Acquire) {
            return Err(BraidError::new(BraidError::CONFLICT, "Braid 正在退出。"));
        }

        let prev_cfg = self.gateway.config().map_err(map_gateway_error)?;
        let was_running = self.gateway.status().running;
        let desired = to_server_gateway_config(config);
        let saved = self
            .gateway
            .update_config(desired)
            .await
            .map_err(map_gateway_error)?;

        let network_changed = prev_cfg.bind_mode != saved.bind_mode
            || prev_cfg.custom_bind_ip != saved.custom_bind_ip
            || prev_cfg.port != saved.port
            || prev_cfg.host_name != saved.host_name
            || prev_cfg.allow_lan != saved.allow_lan;

        if !saved.enabled {
            self.gateway.stop().await.map_err(map_gateway_error)?;
        } else if !was_running || network_changed {
            if was_running {
                self.gateway.stop().await.map_err(map_gateway_error)?;
            }
            if let Err(err) = self.gateway.start().await {
                // Roll back to previous config and restore listener if previously active.
                let _ = self.gateway.update_config(prev_cfg.clone()).await;
                if was_running && prev_cfg.enabled {
                    let _ = self.gateway.start().await;
                }
                return Err(map_gateway_error(err));
            }
        }

        Ok(to_protocol_gateway_status(
            self.gateway.status(),
            saved.enabled,
        ))
    }

    /// Issues a one-time pairing ticket with a standard ISO/IEC 18004 QR SVG.
    pub(crate) async fn gateway_create_pairing(
        &self,
        ttl_secs: Option<u64>,
        public_url_override: Option<String>,
    ) -> Result<RemoteGatewayPairingTicket> {
        let _guard = self.gateway_control.lock().await;
        if !self.gateway.status().running {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "远控网关未运行，请先开启远控服务后再生成配对二维码。",
            ));
        }
        let ticket = self
            .gateway
            .create_pairing(ttl_secs, public_url_override.as_deref())
            .map_err(map_gateway_error)?;
        let qr_svg = ticket.render_qr_svg().map_err(map_gateway_error)?;
        Ok(RemoteGatewayPairingTicket {
            pairing_id: ticket.id,
            code: ticket.code,
            uri: ticket.uri,
            qr_svg,
            expires_at: ticket.expires_at,
        })
    }

    /// Lists all paired devices without exposing token hashes.
    pub(crate) fn gateway_device_list(&self) -> Result<Vec<RemoteGatewayDevice>> {
        self.gateway
            .list_devices()
            .map(|list| list.into_iter().map(to_protocol_gateway_device).collect())
            .map_err(map_gateway_error)
    }

    /// Revokes one device (when `device_id` is `Some`) or all active devices (when `None`).
    pub(crate) fn gateway_device_revoke(&self, device_id: Option<String>) -> Result<u32> {
        match device_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => {
                let revoked = self.gateway.revoke_device(id).map_err(map_gateway_error)?;
                Ok(u32::from(revoked))
            }
            None => {
                let count = self
                    .gateway
                    .revoke_all_devices()
                    .map_err(map_gateway_error)?;
                Ok(count.min(u32::MAX as usize) as u32)
            }
        }
    }

    pub(crate) fn gateway_device_delete(&self, device_id: Option<String>) -> Result<u32> {
        match device_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => {
                let removed = self.gateway.delete_device(id).map_err(map_gateway_error)?;
                Ok(u32::from(removed))
            }
            None => {
                let count = self
                    .gateway
                    .clear_revoked_devices()
                    .map_err(map_gateway_error)?;
                Ok(count.min(u32::MAX as usize) as u32)
            }
        }
    }

    pub(crate) async fn lock_ssh_routing(&self) -> RwLockReadGuard<'_, ()> {
        self.ssh_routing.read().await
    }

    pub(crate) async fn ssh_host_save(&self, host: SshHostConfig) -> Result<SshHostConfig> {
        let host_ssh = Ssh::new(host.clone()).map_err(map_ssh_error)?;
        let _write = self.provider_config_write.lock().await;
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
        let claude_cfg =
            load_provider_config(self.core.store(), &format!("ssh:{}:claude", host.id)).await?;
        let opencode_cfg =
            load_provider_config(self.core.store(), &format!("ssh:{}:opencode", host.id)).await?;
        let pi_cfg =
            load_provider_config(self.core.store(), &format!("ssh:{}:pi", host.id)).await?;
        if let Some(current) = providers.get_mut(&host.id).filter(|_| toggle_only) {
            current.host = host.clone();
            current.apply_enabled(
                &self.core,
                agy_cfg.enabled,
                codex_cfg.enabled,
                claude_cfg.enabled,
                opencode_cfg.enabled,
                pi_cfg.enabled,
            );
        } else {
            let new = RemoteProviders::register(
                &self.core,
                &host,
                RemoteProviderConfigs {
                    agy: &agy_cfg,
                    codex: &codex_cfg,
                    claude: &claude_cfg,
                    opencode: &opencode_cfg,
                    pi: &pi_cfg,
                },
                &self.secret_store,
            )
            .await?;
            if let Some(old) = providers.insert(host.id.clone(), new) {
                old.shutdown().await;
            }
        }
        drop(providers);

        // Synchronize remote custom ACP providers bound to this SSH host.
        let definitions = self
            .core
            .store()
            .custom_acp_providers()
            .list()
            .await
            .map_err(ssh_store_error)?;
        for definition in definitions
            .into_iter()
            .filter(|def| def.ssh_host_id.as_deref() == Some(host.id.as_str()))
        {
            let id = custom_acp_registered_id(&definition);
            if toggle_only {
                let effective = host.enabled && definition.enabled;
                self.core.set_provider_enabled(&id, effective);
                if !effective
                    && matches!(self.core.has_live_provider_tasks(&id).await, Ok(false))
                    && let Some(provider) = self.custom_acp_providers.lock().await.get(&id).cloned()
                {
                    provider.shutdown_pool().await;
                }
            } else {
                let overrides = load_provider_config(self.core.store(), &id).await?;
                match build_generic_acp_config(&definition, &overrides, Some(host_ssh.clone())) {
                    Ok(config) => {
                        self.core.hibernate_idle_provider_sessions(&id).await?;
                        let mut custom_map = self.custom_acp_providers.lock().await;
                        if let Some(old) = custom_map.remove(&id) {
                            old.shutdown_pool().await;
                        }
                        let provider = Arc::new(generic_acp_provider(config));
                        self.core.register_provider(provider.clone());
                        custom_map.insert(id.clone(), provider);
                        self.core
                            .set_provider_enabled(&id, host.enabled && definition.enabled);
                    }
                    Err(error) => {
                        warn!(
                            provider_id = %id,
                            %error,
                            "Could not reload remote custom ACP provider after SSH host edit"
                        );
                    }
                }
            }
        }
        Ok(host)
    }

    pub(crate) async fn ssh_host_delete(&self, host_id: &str) -> Result<()> {
        let _write = self.provider_config_write.lock().await;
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
            self.core.registry().unregister(&old.claude.id());
            self.core.registry().unregister(&old.opencode.id());
            self.core.registry().unregister(&old.pi.id());
            old.shutdown().await;
        }
        drop(providers);

        // Unregister and shut down any remote custom ACP providers bound to the removed host,
        // keeping their saved configuration definitions so users can rebind or delete them.
        let prefix = format!("ssh:{host_id}:acp:");
        let removed_custom: Vec<(String, Arc<GenericAcpProvider>)> = {
            let mut custom_map = self.custom_acp_providers.lock().await;
            let keys: Vec<String> = custom_map
                .keys()
                .filter(|id| id.starts_with(&prefix))
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|id| custom_map.remove(&id).map(|provider| (id, provider)))
                .collect()
        };
        for (id, provider) in removed_custom {
            self.core.hibernate_idle_provider_sessions(&id).await?;
            self.core.registry().unregister(&id);
            provider.shutdown_pool().await;
        }
        Ok(())
    }

    async fn ensure_host_idle(&self, id: &str) -> Result<()> {
        for kind in ["agy", "codex", "claude", "opencode", "pi"] {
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
        let definitions = self
            .core
            .store()
            .custom_acp_providers()
            .list()
            .await
            .map_err(ssh_store_error)?;
        for definition in definitions
            .into_iter()
            .filter(|def| def.ssh_host_id.as_deref() == Some(id))
        {
            let provider_id = custom_acp_registered_id(&definition);
            if self.core.has_live_provider_tasks(&provider_id).await? {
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
        if let Some((host_opt, slug)) = parse_custom_acp_provider_id(id)
            && let Some(definition) = self
                .core
                .store()
                .custom_acp_providers()
                .get(slug)
                .await
                .map_err(ssh_store_error)?
            && definition.ssh_host_id.as_deref() == host_opt
        {
            config.enabled = definition.enabled;
            config.process_mode = definition.process_mode;
        }
        Ok(config)
    }

    /// Updates the selected CLI while keeping its SSH routing stable.
    pub(crate) async fn provider_update(&self, provider_id: &str) -> Result<ProviderUpdateResult> {
        let id = normalize_provider_id(provider_id)?;
        let is_remote = parse_remote_provider_id(id).is_some()
            || parse_custom_acp_provider_id(id).is_some_and(|(host, _)| host.is_some());
        let _route = if is_remote {
            Some(self.ssh_routing.try_read().map_err(|_| {
                BraidError::new(BraidError::CONFLICT, "SSH 主机配置正在修改，请稍候。")
            })?)
        } else {
            None
        };
        self.core.provider_update(id).await
    }

    /// Returns non-secret authentication capabilities and active provenance label for `provider_id`.
    pub(crate) async fn provider_auth_info(&self, provider_id: &str) -> Result<ProviderAuthInfo> {
        let id = normalize_provider_id(provider_id)?;
        let ssh_host = if let Some((host_id, _)) = parse_remote_provider_id(id) {
            self.core
                .store()
                .ssh_hosts()
                .get(host_id)
                .await
                .map_err(ssh_store_error)?
        } else {
            None
        };
        let auth_source = self.core.provider_auth_source(id);
        Ok(braid_core::provider_auth::build_provider_auth_info(
            id,
            ssh_host.as_ref(),
            auth_source,
        ))
    }

    /// Executes the provider's official logout command and refreshes its status & caches.
    pub(crate) async fn provider_auth_logout(
        &self,
        provider_id: &str,
        target: Option<String>,
    ) -> Result<ProviderAuthLogoutResult> {
        let id = normalize_provider_id(provider_id)?;
        let is_remote = parse_remote_provider_id(id).is_some()
            || parse_custom_acp_provider_id(id).is_some_and(|(host, _)| host.is_some());
        let _route = if is_remote {
            Some(self.ssh_routing.try_read().map_err(|_| {
                BraidError::new(BraidError::CONFLICT, "SSH 主机配置正在修改，请稍候。")
            })?)
        } else {
            None
        };
        {
            let sessions = self.auth_sessions.lock().await;
            if sessions.values().any(|s| s.provider_id == id) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "当前 Agent 正在执行登录流程，请先取消或等待完成后再退出登录。",
                ));
            }
            let mut in_flight = self.auth_in_flight.lock().await;
            if !in_flight.insert(id.to_owned()) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "当前 Agent 正在执行认证操作，请稍候。",
                ));
            }
        }
        let result = self.core.provider_auth_logout(id, target.as_deref()).await;
        self.auth_in_flight.lock().await.remove(id);
        result
    }

    /// Starts an interactive `/login` flow for `provider_id`, using native Codex RPC
    /// (`account/login/start`) when available or an embedded interactive PTY otherwise.
    pub(crate) async fn provider_auth_login_start(
        &self,
        provider_id: &str,
        method: ProviderAuthLoginMethod,
        target: Option<String>,
        cols: u16,
        rows: u16,
        on_event: Arc<dyn Fn(ProviderAuthLoginEvent) + Send + Sync>,
    ) -> Result<ProviderAuthLoginStartResult> {
        let id = normalize_provider_id(provider_id)?.to_owned();
        let parsed = braid_core::provider_auth::parse_auth_provider(&id).ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_IMPLEMENTED,
                format!("Provider '{id}' 不支持内置登录流程。"),
            )
        })?;
        let is_remote = parsed.ssh_host_id.is_some();
        let _route = if is_remote {
            Some(self.ssh_routing.try_read().map_err(|_| {
                BraidError::new(BraidError::CONFLICT, "SSH 主机配置正在修改，请稍候。")
            })?)
        } else {
            None
        };

        // Single-flight guard: reject concurrent login/logout on the same provider.
        {
            let sessions = self.auth_sessions.lock().await;
            if sessions.values().any(|s| s.provider_id == id) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "当前 Agent 已有进行中的登录会话，请先取消后再重新发起。",
                ));
            }
            let mut in_flight = self.auth_in_flight.lock().await;
            if !in_flight.insert(id.clone()) {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "当前 Agent 正在启动认证流程，请稍候。",
                ));
            }
        }
        let result = self
            .provider_auth_login_start_inner(&id, parsed, method, target, cols, rows, on_event)
            .await;
        self.auth_in_flight.lock().await.remove(&id);
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn provider_auth_login_start_inner(
        &self,
        id: &str,
        parsed: braid_core::provider_auth::ParsedAuthProvider,
        method: ProviderAuthLoginMethod,
        target: Option<String>,
        cols: u16,
        rows: u16,
        on_event: Arc<dyn Fn(ProviderAuthLoginEvent) + Send + Sync>,
    ) -> Result<ProviderAuthLoginStartResult> {
        let is_remote = parsed.ssh_host_id.is_some();
        let info = self.core.prepare_provider_for_auth(id).await?;

        if parsed.kind == braid_core::provider_auth::BuiltinAuthKind::Mock {
            let (refreshed, _) = self.core.refresh_provider_after_auth(id).await?;
            return Ok(ProviderAuthLoginStartResult::Completed {
                provider: refreshed,
                output: Some("Mock Agent 已完成登录。".to_owned()),
            });
        }

        // Native Codex `app-server` structured OAuth / DeviceCode login path.
        if parsed.kind == braid_core::provider_auth::BuiltinAuthKind::Codex
            && method != ProviderAuthLoginMethod::Terminal
        {
            let codex_provider = if let Some(host_id) = parsed.ssh_host_id.as_deref() {
                let guard = self.ssh_providers.lock().await;
                guard
                    .get(host_id)
                    .map(|r| Arc::clone(&r.codex))
                    .ok_or_else(|| {
                        BraidError::new(
                            BraidError::PROVIDER_UNAVAILABLE,
                            format!("未找到 SSH 主机「{host_id}」的 Codex 适配器。"),
                        )
                    })?
            } else {
                Arc::clone(&self.codex_provider)
            };

            let use_device_code = method == ProviderAuthLoginMethod::DeviceCode || is_remote;
            let (challenge, handle) = codex_provider.start_native_login(use_device_code).await?;
            let (cancel, completion_rx) = handle.split();

            let session_id = format!(
                "auth-{}",
                self.auth_session_seq.fetch_add(1, Ordering::Relaxed) + 1
            );
            self.auth_sessions.lock().await.insert(
                session_id.clone(),
                ActiveAuthSession {
                    provider_id: id.to_owned(),
                    kind: ActiveAuthSessionKind::CodexNative(cancel),
                },
            );

            let sessions_ref = Arc::clone(&self.auth_sessions);
            let core_ref = Arc::clone(&self.core);
            let provider_id_bg = id.to_owned();
            let session_id_bg = session_id.clone();
            let on_event_bg = Arc::clone(&on_event);
            tokio::spawn(async move {
                let outcome = completion_rx.await;
                sessions_ref.lock().await.remove(&session_id_bg);
                match outcome {
                    Ok(Ok(())) => match core_ref.refresh_provider_after_auth(&provider_id_bg).await
                    {
                        Ok((refreshed, auth_source)) => {
                            let ok = refreshed.status == ProviderStatus::Ready;
                            on_event_bg(ProviderAuthLoginEvent::Completed {
                                success: ok,
                                error: (!ok).then(|| {
                                    refreshed.status_detail.clone().unwrap_or_else(|| {
                                        "登录完成后状态仍未就绪，请重试。".into()
                                    })
                                }),
                                provider: Some(refreshed),
                                auth_source,
                            });
                        }
                        Err(err) => {
                            on_event_bg(ProviderAuthLoginEvent::Completed {
                                success: false,
                                error: Some(err.message),
                                provider: None,
                                auth_source: None,
                            });
                        }
                    },
                    Ok(Err(err)) => {
                        on_event_bg(ProviderAuthLoginEvent::Completed {
                            success: false,
                            error: Some(err.message),
                            provider: None,
                            auth_source: None,
                        });
                    }
                    Err(_) => {
                        on_event_bg(ProviderAuthLoginEvent::Completed {
                            success: false,
                            error: Some("登录会话意外中断。".into()),
                            provider: None,
                            auth_source: None,
                        });
                    }
                }
            });

            return Ok(match challenge {
                braid_provider_codex::auth::CodexNativeLoginChallenge::OAuth {
                    auth_url, ..
                } => ProviderAuthLoginStartResult::OAuth {
                    session_id,
                    auth_url,
                },
                braid_provider_codex::auth::CodexNativeLoginChallenge::DeviceCode {
                    verification_url,
                    user_code,
                    ..
                } => ProviderAuthLoginStartResult::DeviceCode {
                    session_id,
                    verification_url,
                    user_code,
                },
            });
        }

        // Embedded interactive PTY login path (local CLI or `ssh -tt`).
        let (launch, env) = self
            .resolve_auth_cli_launch(id, method, target.as_deref(), info.executable.as_deref())
            .await?;

        let (pty_program, pty_args) = prepare_pty_program(launch.program, launch.args);
        let spec = PtyCommandSpec {
            program: pty_program,
            args: pty_args,
            cwd: std::env::temp_dir(),
            env,
            env_remove: launch.env_remove,
        };

        let session_id = format!(
            "auth-{}",
            self.auth_session_seq.fetch_add(1, Ordering::Relaxed) + 1
        );
        // Reserve session slot BEFORE opening PTY so a 0ms instant exit cannot race ahead of insert.
        self.auth_sessions.lock().await.insert(
            session_id.clone(),
            ActiveAuthSession {
                provider_id: id.to_owned(),
                kind: ActiveAuthSessionKind::PtyStarting { exited: false },
            },
        );

        let on_output_cb = Arc::clone(&on_event);
        let on_output: Box<dyn Fn(String) + Send + Sync> = Box::new(move |data| {
            on_output_cb(ProviderAuthLoginEvent::Output { data });
        });

        let runtime = tokio::runtime::Handle::current();
        let sessions_ref = Arc::clone(&self.auth_sessions);
        let core_ref = Arc::clone(&self.core);
        let provider_id_bg = id.to_owned();
        let session_id_bg = session_id.clone();
        let on_exit_cb = Arc::clone(&on_event);
        let on_exit: braid_pty::PtyExitCallback = Box::new(move |exit_code, success| {
            on_exit_cb(ProviderAuthLoginEvent::Exited { exit_code, success });
            runtime.spawn(async move {
                {
                    let mut sessions = sessions_ref.lock().await;
                    if let Some(entry) = sessions.get_mut(&session_id_bg) {
                        if let ActiveAuthSessionKind::PtyStarting { exited } = &mut entry.kind {
                            *exited = true;
                        } else {
                            sessions.remove(&session_id_bg);
                        }
                    }
                }
                match core_ref.refresh_provider_after_auth(&provider_id_bg).await {
                    Ok((refreshed, auth_source)) => {
                        let ready = refreshed.status == ProviderStatus::Ready;
                        let ok = success && ready;
                        let error = if ok {
                            None
                        } else if !success {
                            Some(format!(
                                "登录命令已退出（退出码 {}）。",
                                exit_code
                                    .map(|c| c.to_string())
                                    .unwrap_or_else(|| "unknown".into())
                            ))
                        } else {
                            refreshed
                                .status_detail
                                .clone()
                                .or_else(|| Some("命令已结束，但仍未检测到已登录状态。".into()))
                        };
                        on_exit_cb(ProviderAuthLoginEvent::Completed {
                            success: ok,
                            error,
                            provider: Some(refreshed),
                            auth_source,
                        });
                    }
                    Err(err) => {
                        on_exit_cb(ProviderAuthLoginEvent::Completed {
                            success: false,
                            error: Some(err.message),
                            provider: None,
                            auth_source: None,
                        });
                    }
                }
            });
        });

        let pty = self.pty.clone();
        let owner = format!("auth:{id}");
        let open_result = tokio::task::spawn_blocking(move || {
            pty.open_command(
                owner,
                spec,
                cols.max(40),
                rows.max(12),
                on_output,
                Some(on_exit),
            )
        })
        .await;

        let terminal_id = match open_result {
            Ok(Ok(tid)) => tid,
            Ok(Err(err)) => {
                self.auth_sessions.lock().await.remove(&session_id);
                return Err(BraidError::new(
                    BraidError::INTERNAL,
                    format!("无法打开登录终端：{err}"),
                ));
            }
            Err(err) => {
                self.auth_sessions.lock().await.remove(&session_id);
                return Err(BraidError::new(
                    BraidError::INTERNAL,
                    format!("登录终端启动失败：{err}"),
                ));
            }
        };

        let should_close = {
            let mut sessions = self.auth_sessions.lock().await;
            match sessions.get_mut(&session_id) {
                Some(entry) => match entry.kind {
                    ActiveAuthSessionKind::PtyStarting { exited: true } => {
                        sessions.remove(&session_id);
                        false
                    }
                    ActiveAuthSessionKind::PtyStarting { exited: false } => {
                        entry.kind = ActiveAuthSessionKind::Pty(terminal_id.clone());
                        false
                    }
                    _ => false,
                },
                None => true,
            }
        };
        if should_close {
            let pty_close = self.pty.clone();
            let tid_close = terminal_id.clone();
            let _ = tokio::task::spawn_blocking(move || pty_close.close(&tid_close)).await;
        }

        Ok(ProviderAuthLoginStartResult::Pty {
            session_id,
            terminal_id,
            command_display: launch.display_command,
        })
    }

    /// Cancels an active native OAuth/DeviceCode login or closes an active PTY login session.
    pub(crate) async fn provider_auth_login_cancel(&self, session_id: &str) -> Result<()> {
        let entry = self.auth_sessions.lock().await.remove(session_id);
        match entry.map(|s| s.kind) {
            Some(ActiveAuthSessionKind::CodexNative(cancel)) => {
                cancel.cancel_and_wait(Duration::from_secs(3)).await;
            }
            Some(ActiveAuthSessionKind::Pty(terminal_id)) => {
                let pty = self.pty.clone();
                let _ = tokio::task::spawn_blocking(move || pty.close(&terminal_id)).await;
            }
            Some(ActiveAuthSessionKind::PtyStarting { .. }) | None => {}
        }
        Ok(())
    }

    /// Opens the provider's official login command inside a platform external system terminal.
    pub(crate) async fn provider_auth_open_external_terminal(
        &self,
        provider_id: &str,
        target: Option<String>,
    ) -> Result<()> {
        let id = normalize_provider_id(provider_id)?.to_owned();
        let info = self.core.provider_list().await?;
        let detected_exe = info
            .into_iter()
            .find(|p| p.id == id)
            .and_then(|p| p.executable);
        let (launch, env) = self
            .resolve_auth_cli_launch(
                &id,
                ProviderAuthLoginMethod::Terminal,
                target.as_deref(),
                detected_exe.as_deref(),
            )
            .await?;
        let mut argv = Vec::with_capacity(1 + launch.args.len());
        argv.push(launch.program.to_string_lossy().into_owned());
        argv.extend(launch.args);
        let is_remote = launch.is_remote;
        let env_remove = launch.env_remove;
        tokio::task::spawn_blocking(move || {
            braid_core::cli_resume::spawn_external_command_with_env(
                &argv,
                None,
                is_remote,
                &env,
                &env_remove,
            )
        })
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, format!("拉起系统终端失败：{err}")))?
    }

    async fn resolve_auth_cli_launch(
        &self,
        provider_id: &str,
        method: ProviderAuthLoginMethod,
        target: Option<&str>,
        detected_executable: Option<&str>,
    ) -> Result<(
        braid_core::provider_auth::AuthCliLaunch,
        Vec<(String, String)>,
    )> {
        let cfg = load_provider_config(self.core.store(), provider_id).await?;
        let env: Vec<(String, String)> = cfg
            .env
            .iter()
            .map(|e| (e.key.clone(), e.value.clone()))
            .collect();

        if let Some((host_id, remote_kind)) = parse_remote_provider_id(provider_id) {
            let host = self
                .core
                .store()
                .ssh_hosts()
                .get(host_id)
                .await
                .map_err(ssh_store_error)?
                .ok_or_else(|| {
                    BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("SSH 主机「{host_id}」不存在。"),
                    )
                })?;
            let ssh = remote_ssh_for_agent(&host, remote_kind, &cfg)?;
            let remote_env_setup = braid_core::provider_auth::build_remote_env_setup(&env);
            let launch = braid_core::provider_auth::build_provider_auth_launch(
                provider_id,
                method,
                target,
                None,
                Some(&ssh),
                &remote_env_setup,
            )?;
            return Ok((launch, Vec::new()));
        }

        let local_exe = cfg
            .executable
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(detected_executable)
            .map(PathBuf::from);
        let launch = braid_core::provider_auth::build_provider_auth_launch(
            provider_id,
            method,
            target,
            local_exe.as_deref(),
            None,
            "",
        )?;
        Ok((launch, env))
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
        if let Some((host_opt, slug)) = parse_custom_acp_provider_id(id) {
            let _route = if host_opt.is_some() {
                Some(self.ssh_routing.read().await)
            } else {
                None
            };
            let definitions = self.core.store().custom_acp_providers();
            let previous = definitions
                .get(slug)
                .await
                .map_err(ssh_store_error)?
                .filter(|def| def.ssh_host_id.as_deref() == host_opt)
                .ok_or_else(|| {
                    BraidError::new(BraidError::NOT_FOUND, "自定义 ACP Agent 不存在。")
                })?;
            let remote_host = match host_opt {
                Some(host_id) => Some(
                    self.core
                        .store()
                        .ssh_hosts()
                        .get(host_id)
                        .await
                        .map_err(ssh_store_error)?
                        .ok_or_else(|| {
                            BraidError::new(
                                BraidError::NOT_FOUND,
                                format!("SSH 主机「{host_id}」不存在。"),
                            )
                        })?,
                ),
                None => None,
            };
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
                    remote_host.as_ref(),
                    &raw,
                    &current,
                    &updated,
                    false,
                )
                .await?;
            drop(_route);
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
            LocalKimi,
            LocalMinimax,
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
            RemoteClaude {
                provider: Arc<ClaudeProvider>,
                ssh: Ssh,
                host_enabled: bool,
            },
            RemoteOpenCode {
                provider: Arc<OpenCodeProvider>,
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
        } else if id == kimi_preset::PROVIDER_ID {
            LiveTarget::LocalKimi
        } else if id == minimax_preset::PROVIDER_ID {
            LiveTarget::LocalMinimax
        } else if let Some((host_id, kind)) = parse_remote_provider_id(id) {
            let remote_entry = {
                let providers = self.ssh_providers.lock().await;
                providers.get(host_id).map(|entry| {
                    (
                        entry.host.clone(),
                        Arc::clone(&entry.agy),
                        Arc::clone(&entry.codex),
                        Arc::clone(&entry.claude),
                        Arc::clone(&entry.opencode),
                        Arc::clone(&entry.pi),
                    )
                })
            };
            if let Some((host, agy, codex, claude, opencode, pi)) = remote_entry {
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
                    RemoteProviderKind::Claude => LiveTarget::RemoteClaude {
                        provider: claude,
                        ssh,
                        host_enabled: host.enabled,
                    },
                    RemoteProviderKind::OpenCode => LiveTarget::RemoteOpenCode {
                        provider: opencode,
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
            existing.remove(braid_core::core::AUTO_DISABLED_UNINSTALLED_KEY);
            // Explicitly clear skipped-on-empty fields so switching back to official or
            // deleting the last endpoint persists cleanly in SQLite without resurrecting on reload.
            if sanitized.active_endpoint_id.is_none() {
                existing.remove("activeEndpointId");
            }
            if sanitized.endpoints.is_empty() {
                existing.remove("endpoints");
            }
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

        // Clean up orphaned Keychain entries for any endpoint profiles removed in this save.
        let retained_endpoints: HashSet<&str> = sanitized
            .endpoints
            .iter()
            .map(|ep| ep.id.as_str())
            .collect();
        for old_ep in &previous_config.endpoints {
            if !retained_endpoints.contains(old_ep.id.as_str()) {
                let _ = delete_endpoint_secret(
                    Arc::clone(&self.secret_store),
                    id.to_string(),
                    old_ep.id.clone(),
                )
                .await;
            }
        }

        let runtime_settings_changed = previous_config.process_mode != sanitized.process_mode
            || previous_config.executable != sanitized.executable
            || previous_config.extra_args != sanitized.extra_args
            || previous_config.env != sanitized.env
            || previous_config.active_endpoint_id != sanitized.active_endpoint_id
            || previous_config.endpoints != sanitized.endpoints;
        let effective_enabled = match &target {
            LiveTarget::RemoteAgy { host_enabled, .. }
            | LiveTarget::RemoteCodex { host_enabled, .. }
            | LiveTarget::RemoteClaude { host_enabled, .. }
            | LiveTarget::RemoteOpenCode { host_enabled, .. }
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
                    let (codex_cfg, pool_mode) = resolve_codex_settings(
                        CODEX_PROVIDER_ID,
                        &sanitized,
                        None,
                        &self.secret_store,
                    )
                    .await;
                    self.codex_provider.set_config(codex_cfg);
                    self.codex_provider.set_process_mode(pool_mode);
                    if matches!(self.core.has_live_provider_tasks(id).await, Ok(false)) {
                        self.codex_provider.shutdown_pool().await;
                    }
                    self.core
                        .register_provider(Arc::clone(&self.codex_provider) as Arc<dyn Provider>);
                    info!(
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        active_endpoint = sanitized.active_endpoint_id.as_deref().unwrap_or("official"),
                        "Applied updated provider_configs to CodexProvider"
                    );
                }
                LiveTarget::LocalClaude => {
                    self.claude_provider.set_config(
                        resolve_claude_settings(
                            CLAUDE_PROVIDER_ID,
                            &sanitized,
                            None,
                            &self.secret_store,
                        )
                        .await,
                    );
                    if matches!(self.core.has_live_provider_tasks(id).await, Ok(false)) {
                        self.claude_provider.shutdown_all().await;
                    }
                    self.core
                        .register_provider(Arc::clone(&self.claude_provider) as Arc<dyn Provider>);
                    info!(
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        active_endpoint = sanitized
                            .active_endpoint_id
                            .as_deref()
                            .unwrap_or("official"),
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
                LiveTarget::LocalKimi => {
                    let preset = to_preset_settings(&sanitized, &kimi_preset::PRESET);
                    let process_mode = preset.process_mode();
                    self.kimi_provider.flavor().set_config(preset);
                    self.kimi_provider.set_process_mode(process_mode);
                    self.core
                        .register_provider(Arc::clone(&self.kimi_provider) as Arc<dyn Provider>);
                    info!(
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to Kimi Code preset provider"
                    );
                }
                LiveTarget::LocalMinimax => {
                    let preset = to_preset_settings(&sanitized, &minimax_preset::PRESET);
                    let process_mode = preset.process_mode();
                    self.minimax_provider.flavor().set_config(preset);
                    self.minimax_provider.set_process_mode(process_mode);
                    self.core
                        .register_provider(Arc::clone(&self.minimax_provider) as Arc<dyn Provider>);
                    info!(
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to MiniMax Code preset provider"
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
                    let (codex_cfg, pool_mode) = resolve_codex_settings(
                        id,
                        &sanitized,
                        Some(ssh.clone()),
                        &self.secret_store,
                    )
                    .await;
                    provider.set_config(codex_cfg);
                    provider.set_process_mode(pool_mode);
                    if matches!(self.core.has_live_provider_tasks(id).await, Ok(false)) {
                        provider.shutdown_pool().await;
                    }
                    self.core
                        .register_provider(Arc::clone(provider) as Arc<dyn Provider>);
                    info!(
                        provider_id = id,
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        active_endpoint = sanitized.active_endpoint_id.as_deref().unwrap_or("official"),
                        "Applied updated provider_configs to remote CodexProvider"
                    );
                }
                LiveTarget::RemoteClaude { provider, ssh, .. } => {
                    provider.set_config(
                        resolve_claude_settings(
                            id,
                            &sanitized,
                            Some(ssh.clone()),
                            &self.secret_store,
                        )
                        .await,
                    );
                    if matches!(self.core.has_live_provider_tasks(id).await, Ok(false)) {
                        provider.shutdown_all().await;
                    }
                    self.core
                        .register_provider(Arc::clone(provider) as Arc<dyn Provider>);
                    info!(
                        provider_id = id,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        active_endpoint = sanitized
                            .active_endpoint_id
                            .as_deref()
                            .unwrap_or("official"),
                        "Applied updated provider_configs to remote ClaudeProvider"
                    );
                }
                LiveTarget::RemoteOpenCode { provider, ssh, .. } => {
                    let (opencode_cfg, pool_mode) =
                        to_remote_opencode_settings(&sanitized, ssh.clone());
                    provider.flavor().set_config(opencode_cfg);
                    provider.set_process_mode(pool_mode);
                    self.core
                        .register_provider(Arc::clone(provider) as Arc<dyn Provider>);
                    info!(
                        provider_id = id,
                        process_mode = ?sanitized.process_mode,
                        has_custom_executable = sanitized.executable.is_some(),
                        extra_arg_count = sanitized.extra_args.len(),
                        env_count = sanitized.env.len(),
                        "Applied updated provider_configs to remote OpenCodeProvider"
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
                LiveTarget::LocalKimi => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.kimi_provider.shutdown_pool().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether Kimi Code provider pool is idle")
                    }
                },
                LiveTarget::LocalMinimax => match self.core.has_live_provider_tasks(id).await {
                    Ok(false) => self.minimax_provider.shutdown_pool().await,
                    Ok(true) => {}
                    Err(err) => {
                        warn!(provider_id = id, error = %err, "Could not check whether MiniMax Code provider pool is idle")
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
                LiveTarget::RemoteClaude { provider, .. } => {
                    match self.core.has_live_provider_tasks(id).await {
                        Ok(false) => provider.shutdown_all().await,
                        Ok(true) => {}
                        Err(err) => {
                            warn!(provider_id = id, error = %err, "Could not check whether remote Claude provider is idle")
                        }
                    }
                }
                LiveTarget::RemoteOpenCode { provider, .. } => {
                    match self.core.has_live_provider_tasks(id).await {
                        Ok(false) => provider.shutdown_pool().await,
                        Ok(true) => {}
                        Err(err) => {
                            warn!(provider_id = id, error = %err, "Could not check whether remote OpenCode provider pool is idle")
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

    /// Re-applies persisted runtime config to a local Claude/Codex provider after a Keychain secret change.
    async fn refresh_local_endpoint_provider(&self, id: &str, config: &ProviderConfig) {
        match id {
            CODEX_PROVIDER_ID => {
                let (codex_cfg, pool_mode) =
                    resolve_codex_settings(CODEX_PROVIDER_ID, config, None, &self.secret_store)
                        .await;
                self.codex_provider.set_config(codex_cfg);
                self.codex_provider.set_process_mode(pool_mode);
                if matches!(self.core.has_live_provider_tasks(id).await, Ok(false)) {
                    self.codex_provider.shutdown_pool().await;
                }
                self.core
                    .register_provider(Arc::clone(&self.codex_provider) as Arc<dyn Provider>);
            }
            CLAUDE_PROVIDER_ID => {
                self.claude_provider.set_config(
                    resolve_claude_settings(CLAUDE_PROVIDER_ID, config, None, &self.secret_store)
                        .await,
                );
                if matches!(self.core.has_live_provider_tasks(id).await, Ok(false)) {
                    self.claude_provider.shutdown_all().await;
                }
                self.core
                    .register_provider(Arc::clone(&self.claude_provider) as Arc<dyn Provider>);
            }
            _ => {}
        }
    }

    /// Saves or replaces a third-party endpoint API key inside the OS native Keychain.
    pub(crate) async fn provider_endpoint_secret_set(
        &self,
        provider_id: &str,
        endpoint_id: &str,
        secret: String,
    ) -> Result<ProviderEndpointSecretStatus> {
        let id = normalize_provider_id(provider_id)?;
        if !supports_third_party_endpoints(id) {
            return Err(BraidError::new(
                CODE_INVALID_ENDPOINT,
                "当前 Agent 不支持第三方模型网关配置。",
            ));
        }
        if id.starts_with("ssh:") {
            return Err(BraidError::new(
                CODE_INVALID_ENDPOINT,
                "远端 SSH 主机不支持将本地密钥链明文转发至 SSH 命令行，请改用「环境变量引用」模式。",
            ));
        }
        let ep_id = validate_endpoint_id(endpoint_id)?;
        let _write_guard = self.provider_config_write.lock().await;
        save_endpoint_secret(
            Arc::clone(&self.secret_store),
            id.to_string(),
            ep_id.clone(),
            secret,
        )
        .await?;

        let cfg = load_provider_config(self.core.store(), id).await?;
        if cfg.active_endpoint_id.as_deref() == Some(ep_id.as_str()) {
            self.refresh_local_endpoint_provider(id, &cfg).await;
        }

        let target = cfg
            .endpoints
            .into_iter()
            .find(|ep| ep.id == ep_id)
            .unwrap_or_else(|| placeholder_endpoint_profile(&ep_id));
        let statuses = query_endpoint_secret_statuses(
            Arc::clone(&self.secret_store),
            id.to_string(),
            vec![target],
        )
        .await;
        Ok(statuses
            .into_iter()
            .next()
            .unwrap_or(ProviderEndpointSecretStatus {
                endpoint_id: ep_id,
                has_keychain_secret: true,
                env_var_present: false,
            }))
    }

    /// Removes a third-party endpoint API key from the OS native Keychain.
    pub(crate) async fn provider_endpoint_secret_delete(
        &self,
        provider_id: &str,
        endpoint_id: &str,
    ) -> Result<ProviderEndpointSecretStatus> {
        let id = normalize_provider_id(provider_id)?;
        if !supports_third_party_endpoints(id) {
            return Err(BraidError::new(
                CODE_INVALID_ENDPOINT,
                "当前 Agent 不支持第三方模型网关配置。",
            ));
        }
        let ep_id = validate_endpoint_id(endpoint_id)?;
        let _write_guard = self.provider_config_write.lock().await;
        delete_endpoint_secret(
            Arc::clone(&self.secret_store),
            id.to_string(),
            ep_id.clone(),
        )
        .await?;

        let cfg = load_provider_config(self.core.store(), id).await?;
        if cfg.active_endpoint_id.as_deref() == Some(ep_id.as_str()) {
            self.refresh_local_endpoint_provider(id, &cfg).await;
        }

        let target = cfg
            .endpoints
            .into_iter()
            .find(|ep| ep.id == ep_id)
            .unwrap_or_else(|| placeholder_endpoint_profile(&ep_id));
        let statuses = query_endpoint_secret_statuses(
            Arc::clone(&self.secret_store),
            id.to_string(),
            vec![target],
        )
        .await;
        Ok(statuses
            .into_iter()
            .next()
            .unwrap_or(ProviderEndpointSecretStatus {
                endpoint_id: ep_id,
                has_keychain_secret: false,
                env_var_present: false,
            }))
    }

    /// Queries non-secret credential presence for saved (or requested) third-party endpoints.
    pub(crate) async fn provider_endpoint_secret_status(
        &self,
        provider_id: &str,
        endpoint_ids: Option<Vec<String>>,
    ) -> Result<Vec<ProviderEndpointSecretStatus>> {
        let id = normalize_provider_id(provider_id)?;
        if !supports_third_party_endpoints(id) {
            return Ok(Vec::new());
        }
        let cfg = load_provider_config(self.core.store(), id).await?;
        let targets: Vec<ProviderEndpointProfile> = match endpoint_ids {
            Some(ids) if !ids.is_empty() => ids
                .into_iter()
                .filter_map(|raw| validate_endpoint_id(&raw).ok())
                .map(|ep_id| {
                    cfg.endpoints
                        .iter()
                        .find(|ep| ep.id == ep_id)
                        .cloned()
                        .unwrap_or_else(|| placeholder_endpoint_profile(&ep_id))
                })
                .collect(),
            _ => cfg.endpoints,
        };
        Ok(
            query_endpoint_secret_statuses(Arc::clone(&self.secret_store), id.to_string(), targets)
                .await,
        )
    }

    /// Tests third-party gateway connectivity and fetches `/models` without storing or logging secrets.
    pub(crate) async fn provider_endpoint_test(
        &self,
        mut request: ProviderEndpointTestRequest,
    ) -> Result<ProviderEndpointTestResult> {
        let id = normalize_provider_id(&request.provider_id)?.to_owned();
        if !supports_third_party_endpoints(&id) {
            return Err(BraidError::new(
                CODE_INVALID_ENDPOINT,
                "当前 Agent 不支持第三方模型网关测试。",
            ));
        }
        request.provider_id = id.clone();
        let cfg = load_provider_config(self.core.store(), &id).await?;
        let persisted_base_url = cfg
            .endpoints
            .iter()
            .find(|ep| ep.id == request.endpoint.id)
            .map(|ep| ep.base_url.as_str());
        test_provider_endpoint_with_origin_guard(&request, persisted_base_url, &self.secret_store)
            .await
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
        let id = custom_acp_registered_id(&definition);
        let write = self.provider_config_write.lock().await;
        let route = self.ssh_routing.read().await;
        let remote_host = match definition.ssh_host_id.as_deref() {
            Some(host_id) => Some(
                self.core
                    .store()
                    .ssh_hosts()
                    .get(host_id)
                    .await
                    .map_err(ssh_store_error)?
                    .ok_or_else(|| {
                        BraidError::new(
                            BraidError::NOT_FOUND,
                            format!("指定的 SSH 主机「{host_id}」不存在，请先添加 SSH 主机。"),
                        )
                    })?,
            ),
            None => None,
        };
        let previous = self
            .core
            .store()
            .custom_acp_providers()
            .get(&definition.id)
            .await
            .map_err(ssh_store_error)?;
        let overrides_source = previous
            .as_ref()
            .map(custom_acp_registered_id)
            .unwrap_or_else(|| id.clone());
        let (raw, current) = self.custom_acp_overrides(&overrides_source).await?;
        let updated = ProviderConfig {
            enabled: definition.enabled,
            process_mode: definition.process_mode,
            ..current.clone()
        };
        let should_probe = self
            .apply_custom_acp_config(
                &definition,
                previous.as_ref(),
                remote_host.as_ref(),
                &raw,
                &current,
                &updated,
                true,
            )
            .await?;
        drop(route);
        drop(write);
        if should_probe {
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
    #[allow(clippy::too_many_arguments)]
    async fn apply_custom_acp_config(
        &self,
        definition: &CustomAcpProviderConfig,
        previous: Option<&CustomAcpProviderConfig>,
        remote_host: Option<&SshHostConfig>,
        raw: &Value,
        current: &ProviderConfig,
        updated: &ProviderConfig,
        reload_idle_pool: bool,
    ) -> Result<bool> {
        let id = custom_acp_registered_id(definition);
        let old_id = previous.map(custom_acp_registered_id);
        let host_changed = old_id.as_deref().is_some_and(|prev_id| prev_id != id);
        let remote_ssh = match remote_host {
            Some(host) => Some(Ssh::new(host.clone()).map_err(map_ssh_error)?),
            None => None,
        };
        let host_enabled = remote_host.is_none_or(|host| host.enabled);
        let effective_enabled = host_enabled && definition.enabled;

        let desired = custom_acp_launch(definition, updated);
        let config = build_generic_acp_config(definition, updated, remote_ssh)?;
        let launch_changed = host_changed
            || previous.is_none_or(|old| {
                let old = custom_acp_launch(old, current);
                old.command != desired.command
                    || old.args != desired.args
                    || old.env != desired.env
                    || old.process_mode != desired.process_mode
                    || old.ssh_host_id != desired.ssh_host_id
            });
        let name_changed = previous.is_some_and(|old| old.display_name != definition.display_name);
        let was_enabled = self.core.is_provider_enabled(&id);

        // Lock replacement slots in sorted order when migrating across provider IDs.
        let (_lock_a, _lock_b) = if let Some(prev_id) = old_id.as_deref().filter(|p| *p != id) {
            if prev_id < id.as_str() {
                let a = self.core.registry().lock_for_replacement(prev_id).await;
                let b = self.core.registry().lock_for_replacement(&id).await;
                (a, Some(b))
            } else {
                let a = self.core.registry().lock_for_replacement(&id).await;
                let b = self.core.registry().lock_for_replacement(prev_id).await;
                (a, Some(b))
            }
        } else {
            (self.core.registry().lock_for_replacement(&id).await, None)
        };

        self.ensure_custom_acp_writable()?;
        if let Some(prev_id) = old_id.as_deref().filter(|p| *p != id) {
            self.prepare_custom_acp_replacement(prev_id, Some("修改运行位置"))
                .await?;
        }
        let replace_pool = if host_changed {
            true
        } else if previous.is_some() && (launch_changed || reload_idle_pool) {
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
        if let Some(prev_id) = old_id.as_deref().filter(|p| *p != id) {
            if let Some(old) = providers.remove(prev_id) {
                old.shutdown_pool().await;
            }
            self.core.registry().unregister(prev_id);
        }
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
        self.core.set_provider_enabled(&id, effective_enabled);
        self.core.notify_limits_changed();
        Ok(effective_enabled && (replace_pool || name_changed || !was_enabled))
    }

    /// Removes a custom adapter after checking that its tasks and pool can be disconnected.
    pub(crate) async fn custom_acp_provider_delete(&self, slug: &str) -> Result<()> {
        let slug = validate_custom_acp_id(slug)?;
        let _write = self.provider_config_write.lock().await;
        let _route = self.ssh_routing.read().await;
        self.ensure_custom_acp_writable()?;
        let Some(existing) = self
            .core
            .store()
            .custom_acp_providers()
            .get(slug)
            .await
            .map_err(ssh_store_error)?
        else {
            return Ok(());
        };
        let id = custom_acp_registered_id(&existing);
        let _exclusive = self.core.registry().lock_for_replacement(&id).await;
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

    /// Resolves `$BRAID_DATA_DIR/themes` where portable custom skins are installed.
    pub(crate) fn themes_dir(&self) -> PathBuf {
        braid_core::skins::themes_dir_for_store(self.core.store())
    }

    /// Returns whether `BRAID_SAFE_SKIN` safe startup fallback is active.
    pub(crate) fn is_safe_skin_mode(&self) -> bool {
        braid_core::skins::is_safe_skin_mode()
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
        let kimi_cfg = self.provider_config_get(kimi_preset::PROVIDER_ID).await?;
        let minimax_cfg = self
            .provider_config_get(minimax_preset::PROVIDER_ID)
            .await?;
        let mut custom_acp_summary = Vec::new();
        for definition in self.custom_acp_provider_list().await? {
            let id = custom_acp_registered_id(&definition);
            let overrides = load_provider_config(self.core.store(), &id).await?;
            let env_keys: std::collections::BTreeSet<_> = definition
                .env
                .iter()
                .chain(&overrides.env)
                .map(|entry| &entry.key)
                .collect();
            let mut entry = serde_json::Map::new();
            entry.insert("id".into(), json!(id));
            if let Some(host_id) = &definition.ssh_host_id {
                entry.insert("sshHostId".into(), json!(host_id));
            }
            entry.insert("command".into(), json!(definition.command));
            entry.insert("envKeys".into(), json!(env_keys));
            custom_acp_summary.push(Value::Object(entry));
        }

        let gateway_status = self.gateway_status();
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
            "providers": providers.iter().filter(|p| parse_custom_acp_provider_id(&p.id).is_none()).map(|p| json!({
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
            "kimiConfigSummary": {
                "processMode": kimi_cfg.process_mode,
                "hasCustomExecutable": kimi_cfg.executable.is_some(),
                "extraArgCount": kimi_cfg.extra_args.len(),
                "envEntryCount": kimi_cfg.env.len(),
            },
            "minimaxConfigSummary": {
                "processMode": minimax_cfg.process_mode,
                "hasCustomExecutable": minimax_cfg.executable.is_some(),
                "extraArgCount": minimax_cfg.extra_args.len(),
                "envEntryCount": minimax_cfg.env.len(),
            },
            "customAcpProviders": custom_acp_summary,
            "gateway": {
                "running": gateway_status.running,
                "enabled": gateway_status.enabled,
                "bindMode": gateway_status.bind_mode,
                "fallbackToLoopback": gateway_status.fallback_to_loopback,
                "pairedDeviceCount": gateway_status.paired_device_count,
                "activeWsConnections": gateway_status.active_ws_connections,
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

    /// Gracefully stops Bot dispatches, the embedded remote gateway, active sessions (`core.shutdown()`),
    /// and drains all provider process pools before exit.
    pub(crate) async fn run_shutdown(&self) {
        info!("Shutting down Braid desktop runtime (3s cap)");
        // Close new Bot dispatches and signal active Bot watchers immediately before teardown.
        self.core.bots().signal_shutdown();

        {
            let _guard = self.gateway_control.lock().await;
            if let Err(err) = self.gateway.stop_local_mcp().await {
                warn!(error = %err, "Failed to remove local MCP file");
            }
        }
        if tokio::time::timeout(GATEWAY_SHUTDOWN_TIMEOUT, self.gateway.stop())
            .await
            .is_err()
        {
            warn!(
                timeout_ms = GATEWAY_SHUTDOWN_TIMEOUT.as_millis() as u64,
                "Remote gateway shutdown timed out; continuing desktop teardown"
            );
        }

        let active_auth: Vec<ActiveAuthSession> = self
            .auth_sessions
            .lock()
            .await
            .drain()
            .map(|(_, session)| session)
            .collect();
        for session in active_auth {
            if let ActiveAuthSessionKind::CodexNative(cancel) = session.kind {
                cancel.cancel_and_wait(Duration::from_secs(2)).await;
            }
        }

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
                self.kimi_provider.shutdown_pool(),
                self.minimax_provider.shutdown_pool(),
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
                        let claude = Arc::clone(&provider.claude);
                        let opencode = Arc::clone(&provider.opencode);
                        let pi = Arc::clone(&provider.pi);
                        drains.spawn(async move {
                            tokio::join!(
                                agy.shutdown_pool(),
                                codex.shutdown_pool(),
                                claude.shutdown_all(),
                                opencode.shutdown_pool(),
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

fn build_generic_acp_config(
    definition: &CustomAcpProviderConfig,
    overrides: &ProviderConfig,
    remote_ssh: Option<Ssh>,
) -> Result<GenericAcpConfig> {
    let config = GenericAcpConfig::try_from(custom_acp_launch(definition, overrides))?;
    Ok(match remote_ssh {
        Some(ssh) => config.with_ssh(ssh),
        None => config,
    })
}

fn ssh_store_error(error: braid_store::StoreError) -> BraidError {
    BraidError::new(BraidError::INTERNAL, error.to_string())
}

fn map_gateway_error(error: GatewayError) -> BraidError {
    match error {
        GatewayError::InvalidConfig(msg)
        | GatewayError::UnsafeBind(msg)
        | GatewayError::InvalidInput(msg) => BraidError::new("invalid_input", msg),
        GatewayError::NotFound(msg) => BraidError::new(BraidError::NOT_FOUND, msg),
        GatewayError::BindFailed { addr, source } => BraidError::new(
            BraidError::CONFLICT,
            format!("无法监听地址 {addr}：{source}"),
        ),
        GatewayError::Core(err) => err,
        other => BraidError::new(BraidError::INTERNAL, other.to_string()),
    }
}

fn to_server_bind_mode(mode: GatewayBindMode) -> BindMode {
    match mode {
        GatewayBindMode::Tailscale => BindMode::Tailscale,
        GatewayBindMode::Loopback => BindMode::Loopback,
        GatewayBindMode::Custom => BindMode::Custom,
    }
}

fn to_protocol_bind_mode(mode: BindMode) -> GatewayBindMode {
    match mode {
        BindMode::Tailscale => GatewayBindMode::Tailscale,
        BindMode::Loopback => GatewayBindMode::Loopback,
        BindMode::Custom => GatewayBindMode::Custom,
    }
}

fn to_protocol_platform(platform: DevicePlatform) -> GatewayDevicePlatform {
    match platform {
        DevicePlatform::Android => GatewayDevicePlatform::Android,
        DevicePlatform::Ios => GatewayDevicePlatform::Ios,
        DevicePlatform::Desktop => GatewayDevicePlatform::Desktop,
        DevicePlatform::Other => GatewayDevicePlatform::Other,
    }
}

fn to_server_gateway_config(config: RemoteGatewayConfig) -> GatewayConfig {
    GatewayConfig {
        enabled: config.enabled,
        bind_mode: to_server_bind_mode(config.bind_mode),
        custom_bind_ip: config.custom_bind_ip,
        port: config.port,
        host_name: config.host_name,
        allow_lan: config.allow_lan,
    }
}

fn to_protocol_gateway_config(config: GatewayConfig) -> RemoteGatewayConfig {
    RemoteGatewayConfig {
        enabled: config.enabled,
        bind_mode: to_protocol_bind_mode(config.bind_mode),
        custom_bind_ip: config.custom_bind_ip,
        port: config.port,
        host_name: config.host_name,
        allow_lan: config.allow_lan,
    }
}

fn to_protocol_gateway_status(status: GatewayRuntimeStatus, enabled: bool) -> RemoteGatewayStatus {
    RemoteGatewayStatus {
        running: status.running,
        enabled,
        bind_mode: to_protocol_bind_mode(status.bind_mode),
        listen_addr: status.listen_addr,
        base_url: status.base_url,
        tailscale_ip: status.tailscale_ip,
        fallback_to_loopback: status.fallback_to_loopback,
        fallback_reason: status.fallback_reason,
        host_name: status.host_name,
        paired_device_count: status.paired_device_count.min(u32::MAX as usize) as u32,
        active_ws_connections: status.active_ws_connections.min(u32::MAX as usize) as u32,
    }
}

fn to_protocol_gateway_device(device: PairedDeviceSummary) -> RemoteGatewayDevice {
    RemoteGatewayDevice {
        id: device.id,
        name: device.name,
        platform: to_protocol_platform(device.platform),
        app_version: device.app_version,
        created_at: device.created_at,
        last_seen_at: device.last_seen_at,
        revoked_at: device.revoked_at,
        online: device.online,
    }
}

/// Unwraps Windows npm `.cmd`/`.bat` shims directly to `node.exe <entry.js>` when possible,
/// falling back to `cmd.exe /D /C` so ConPTY never runs AutoRun scripts or shell metacharacters.
fn prepare_pty_program(program: PathBuf, args: Vec<String>) -> (PathBuf, Vec<String>) {
    #[cfg(windows)]
    {
        let is_batch = program
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
        if is_batch {
            if let Some((node, script)) = unwrap_windows_npm_cmd(&program) {
                let mut unwrapped = Vec::with_capacity(1 + args.len());
                unwrapped.push(script.to_string_lossy().into_owned());
                unwrapped.extend(args);
                return (node, unwrapped);
            }
            let mut wrapped = Vec::with_capacity(3 + args.len());
            wrapped.push("/D".to_owned());
            wrapped.push("/C".to_owned());
            wrapped.push(program.to_string_lossy().into_owned());
            wrapped.extend(args);
            return (PathBuf::from("cmd.exe"), wrapped);
        }
    }
    (program, args)
}

#[cfg(windows)]
fn unwrap_windows_npm_cmd(cmd_path: &Path) -> Option<(PathBuf, PathBuf)> {
    let content = std::fs::read_to_string(cmd_path).ok()?;
    let cmd_dir = cmd_path.parent()?;
    for token in content.split('"') {
        let lower = token.to_ascii_lowercase();
        if (lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs"))
            && let Some(rel) = token
                .strip_prefix("%dp0%\\")
                .or_else(|| token.strip_prefix("%~dp0\\"))
                .or_else(|| token.strip_prefix("%dp0%/"))
        {
            let script = cmd_dir.join(rel.replace('/', "\\"));
            if script.is_file() {
                let local_node = cmd_dir.join("node.exe");
                let node = if local_node.is_file() {
                    local_node
                } else {
                    PathBuf::from("node.exe")
                };
                return Some((node, script));
            }
        }
    }
    None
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

    let (active_endpoint_id, endpoints) =
        sanitize_provider_endpoints(config.active_endpoint_id, config.endpoints);

    ProviderConfig {
        process_mode: config.process_mode,
        executable,
        extra_args,
        env,
        enabled: config.enabled,
        disabled_models,
        active_endpoint_id,
        endpoints,
    }
}

fn placeholder_endpoint_profile(endpoint_id: &str) -> ProviderEndpointProfile {
    ProviderEndpointProfile {
        id: endpoint_id.to_string(),
        name: endpoint_id.to_string(),
        preset: None,
        base_url: "https://example.invalid".to_string(),
        key_source: ProviderEndpointKeySource::Keychain,
        env_var_name: None,
        auth_header: Default::default(),
        wire_api: ProviderEndpointWireApi::Responses,
        default_model: None,
        models: Vec::new(),
        model_mapping: None,
        disable_nonessential_traffic: true,
    }
}

fn merge_env_entries(
    base: &[(String, String)],
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    let mut out = base.to_vec();
    for (k, v) in overrides {
        let same = |existing: &(String, String)| {
            if cfg!(windows) {
                existing.0.eq_ignore_ascii_case(k)
            } else {
                existing.0 == *k
            }
        };
        if let Some(entry) = out.iter_mut().find(|e| same(e)) {
            entry.1 = v.clone();
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

/// Resolves persisted [`ProviderConfig`] + optional active third-party endpoint into [`CodexConfig`].
async fn resolve_codex_settings(
    provider_id: &str,
    config: &ProviderConfig,
    ssh: Option<Ssh>,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> (CodexConfig, CodexProcessMode) {
    let (mut codex, mode) = to_codex_settings(config);
    if let Some(ep) = active_endpoint(config) {
        let synth = synthesize_codex_endpoint(provider_id, ep, ssh.is_some(), secret_store).await;
        if !synth.extra_args.is_empty() {
            let mut merged_args = synth.extra_args;
            merged_args.extend(codex.extra_args);
            codex.extra_args = merged_args;
        }
        if !synth.env.is_empty() {
            codex.env = merge_env_entries(&codex.env, &synth.env);
        }
        codex.custom_models = synth.custom_models;
        codex.endpoint_label = Some(synth.endpoint_label);
    }
    if let Some(ssh) = ssh {
        codex = codex.with_ssh(ssh);
    }
    (codex, mode)
}

/// Resolves persisted [`ProviderConfig`] + optional active third-party endpoint into [`ClaudeConfig`].
async fn resolve_claude_settings(
    provider_id: &str,
    config: &ProviderConfig,
    ssh: Option<Ssh>,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> ClaudeConfig {
    let mut claude = to_claude_settings(config);
    if let Some(ep) = active_endpoint(config) {
        let synth =
            synthesize_claude_endpoint(provider_id, ep, ssh.is_some(), &claude.env, secret_store)
                .await;
        let remove_set: HashSet<&str> = synth.env_remove.iter().map(String::as_str).collect();
        let filtered_base: Vec<(String, String)> = claude
            .env
            .into_iter()
            .filter(|(k, _)| !remove_set.contains(k.as_str()))
            .collect();
        claude.env = merge_env_entries(&filtered_base, &synth.env);
        claude.env_remove = synth.env_remove;
        claude.remote_env_aliases = synth.remote_env_aliases;
        claude.custom_models = synth.custom_models;
        claude.endpoint_label = Some(synth.endpoint_label);
        claude.endpoint_missing_secret = synth.missing_secret;
    }
    if let Some(ssh) = ssh {
        claude = claude.with_ssh(ssh);
    }
    claude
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

/// Converts persisted [`ProviderConfig`] into remote [`OpenCodeConfig`] and [`ProcessMode`].
pub(crate) fn to_remote_opencode_settings(
    config: &ProviderConfig,
    ssh: Ssh,
) -> (OpenCodeConfig, ProcessMode) {
    let (opencode, mode) = to_opencode_settings(config);
    (opencode.with_ssh(ssh), mode)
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

/// Converts persisted [`ProviderConfig`] into [`PresetAcpConfig`] for a built-in ACP preset.
pub(crate) fn to_preset_settings(
    config: &ProviderConfig,
    spec: &'static PresetAcpSpec,
) -> PresetAcpConfig {
    let mode = match config.process_mode {
        ProviderProcessMode::Shared => ProcessMode::Shared,
        ProviderProcessMode::PerTask => ProcessMode::PerTask,
    };
    let mut preset = PresetAcpConfig::new(spec).with_process_mode(mode);
    if let Some(exe) = &config.executable {
        preset = preset.with_executable(PathBuf::from(exe));
    }
    if !config.extra_args.is_empty() {
        preset = preset.with_extra_args(config.extra_args.clone());
    }
    if !config.env.is_empty() {
        preset = preset.with_env(
            config
                .env
                .iter()
                .map(|entry| (entry.key.clone(), entry.value.clone()))
                .collect(),
        );
    }
    preset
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

pub(crate) async fn cleanup_expired_raw_logs(store: &Store) {
    let retention_days = match store.settings().get().await {
        Ok(settings) => settings.raw_log_retention_days,
        Err(_) => return,
    };
    if retention_days == 0 {
        return;
    }

    let raw_dir = store.paths().raw_logs();
    if let Err(error) =
        tokio::task::spawn_blocking(move || purge_raw_logs(&raw_dir, retention_days)).await
    {
        warn!(%error, "Raw log cleanup task failed");
    }
}

fn purge_raw_logs(raw_dir: &Path, retention_days: u32) {
    let max_age = Duration::from_secs(u64::from(retention_days) * 86_400);
    let now = SystemTime::now();

    let Ok(entries) = fs::read_dir(raw_dir) else {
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
        if !meta.is_file() {
            continue;
        }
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
            ssh_host_id: None,
        }
    }

    #[tokio::test]
    async fn retention_uses_latest_settings_and_only_removes_expired_raw_logs() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let raw = store.paths().raw_logs();
        fs::create_dir_all(&raw).unwrap();
        let old = raw.join("old.jsonl");
        for file in [&old, &raw.join("keep.txt")] {
            fs::File::create(file)
                .unwrap()
                .set_modified(SystemTime::now() - Duration::from_secs(15 * 86400))
                .unwrap();
        }
        fs::write(raw.join("new.jsonl"), "").unwrap();
        let mut settings = store.settings().get().await.unwrap();
        settings.raw_log_retention_days = 0;
        store.settings().set(&settings).await.unwrap();
        cleanup_expired_raw_logs(&store).await;
        assert!(old.exists());
        settings.raw_log_retention_days = 14;
        store.settings().set(&settings).await.unwrap();
        cleanup_expired_raw_logs(&store).await;
        assert!(!old.exists());
        assert!(raw.join("new.jsonl").exists() && raw.join("keep.txt").exists());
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
                    ..ProviderConfig::default()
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

        // PiProvider is registered at startup before provider_list() probes and
        // auto-disables any uninstalled built-in CLIs.
        assert!(state.core().registry().get(PI_PROVIDER_ID).is_ok());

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
        assert!(
            parsed["providers"]
                .as_array()
                .is_some_and(|list| list.iter().any(|p| p["id"] == PI_PROVIDER_ID))
        );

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
        assert!(state.core().registry().get(PI_PROVIDER_ID).is_ok());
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
                ..ProviderConfig::default()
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
                additional_paths: Vec::new(),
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
                    ..ProviderConfig::default()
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
                    ..ProviderConfig::default()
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
                    additional_dirs: Vec::new(),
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
                    additional_dirs: Vec::new(),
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
    fn security_csp_allows_sandbox_srcdoc_scripts_without_asset_hash_override() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let security = &parsed["app"]["security"];
        let csp = security["csp"]
            .as_str()
            .expect("app.security.csp must be set");

        assert!(
            csp.contains("script-src 'self' 'unsafe-inline'"),
            "host CSP must permit inline scripts for inherited sandboxed srcdoc iframes: {csp}"
        );
        assert!(
            csp.contains("frame-src") && csp.contains("about:"),
            "host CSP frame-src must permit about: for srcdoc sandboxes: {csp}"
        );
        assert!(
            !csp.contains("http://[::1]:*"),
            "host CSP must not contain invalid IPv6 wildcard source http://[::1]:*: {csp}"
        );

        // Tauri 2 automatically appends SHA-256 hashes of every bundled .js asset to `script-src`
        // unless `dangerousDisableAssetCspModification` disables `"script-src"`. Per CSP3, any
        // hash in `script-src` causes Chromium/WebView2 to ignore `'unsafe-inline'`, silently
        // blocking all Layer 3 skin sandbox and HTML artifact `srcdoc` inline scripts in releases.
        let disabled = &security["dangerousDisableAssetCspModification"];
        let disables_script_src = disabled.as_bool() == Some(true)
            || disabled
                .as_array()
                .is_some_and(|list| list.iter().any(|item| item.as_str() == Some("script-src")));
        assert!(
            disables_script_src,
            "app.security.dangerousDisableAssetCspModification must disable \"script-src\" so Tauri does not inject .js SHA-256 hashes that nullify 'unsafe-inline' inside srcdoc sandboxes"
        );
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
                    ..ProviderConfig::default()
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
    async fn kimi_and_minimax_presets_register_persist_hot_reload_and_export_sanitized_diagnostics()
    {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        for id in [kimi_preset::PROVIDER_ID, minimax_preset::PROVIDER_ID] {
            assert!(state.core().registry().get(id).is_ok());
            assert!(state.core().is_provider_enabled(id));
        }
        assert_eq!(state.kimi_provider.id(), "kimi");
        assert_eq!(state.kimi_provider.display_name(), "Kimi Code");
        assert_eq!(state.minimax_provider.id(), "minimax");
        assert_eq!(state.minimax_provider.display_name(), "MiniMax Code");

        let fake_exe = data_dir.path().join("missing-kimi").join("kimi.cmd");
        let saved = state
            .provider_config_set(
                kimi_preset::PROVIDER_ID,
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: Some(format!("  {}  ", fake_exe.display())),
                    extra_args: vec![" --log-level ".into(), " warn ".into()],
                    enabled: true,
                    env: vec![ProviderEnvEntry {
                        key: " KIMI_SECRET_TOKEN ".into(),
                        value: "secret-kimi-val-104".into(),
                    }],
                    disabled_models: vec!["kimi-k2".into()],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(saved.process_mode, ProviderProcessMode::PerTask);
        assert_eq!(
            state.kimi_provider.pool().config().process_mode,
            ProcessMode::PerTask
        );
        let live = state.kimi_provider.flavor().config();
        assert_eq!(live.executable(), Some(fake_exe.as_path()));
        assert_eq!(live.extra_args(), ["--log-level", "warn"]);
        assert_eq!(
            live.env(),
            [(
                "KIMI_SECRET_TOKEN".to_string(),
                "secret-kimi-val-104".to_string()
            )]
        );

        let probe = state
            .core()
            .provider_probe(kimi_preset::PROVIDER_ID)
            .await
            .unwrap();
        assert_eq!(probe.status, ProviderStatus::NotInstalled);
        assert!(
            probe
                .status_detail
                .as_deref()
                .unwrap_or_default()
                .contains("Kimi Code"),
            "install guidance must name the preset: {:?}",
            probe.status_detail
        );

        // Hot reload MiniMax Code without a custom executable.
        state
            .provider_config_set(
                minimax_preset::PROVIDER_ID,
                ProviderConfig {
                    process_mode: ProviderProcessMode::Shared,
                    executable: None,
                    extra_args: vec!["--debug".into()],
                    enabled: true,
                    env: vec![],
                    disabled_models: vec![],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            state.minimax_provider.flavor().config().extra_args(),
            ["--debug"]
        );

        // Diagnostics expose only sanitized summaries: never env keys or values.
        let export_path = state.diagnostics_export().await.unwrap();
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(!exported.contains("secret-kimi-val-104"));
        assert!(!exported.contains("KIMI_SECRET_TOKEN"));
        let parsed: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(parsed["kimiConfigSummary"]["processMode"], "perTask");
        assert_eq!(parsed["kimiConfigSummary"]["hasCustomExecutable"], true);
        assert_eq!(parsed["kimiConfigSummary"]["extraArgCount"], 2);
        assert_eq!(parsed["kimiConfigSummary"]["envEntryCount"], 1);
        assert_eq!(parsed["minimaxConfigSummary"]["processMode"], "shared");
        assert_eq!(parsed["minimaxConfigSummary"]["extraArgCount"], 1);
        assert_eq!(parsed["minimaxConfigSummary"]["envEntryCount"], 0);

        // Disable Kimi Code and verify the choice survives a restart.
        state
            .provider_config_set(
                kimi_preset::PROVIDER_ID,
                ProviderConfig {
                    enabled: false,
                    ..saved
                },
            )
            .await
            .unwrap();
        assert!(!state.core().is_provider_enabled(kimi_preset::PROVIDER_ID));
        state.run_shutdown().await;

        let restarted = AppState::initialize(store).await.unwrap();
        assert!(
            !restarted
                .core()
                .is_provider_enabled(kimi_preset::PROVIDER_ID)
        );
        assert_eq!(
            restarted.kimi_provider.pool().config().process_mode,
            ProcessMode::PerTask
        );
        assert_eq!(
            restarted.minimax_provider.flavor().config().extra_args(),
            ["--debug"]
        );
        restarted.run_shutdown().await;
    }

    #[tokio::test]
    async fn remote_opencode_and_remote_custom_acp_lifecycle_host_sync_and_diagnostics() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        // 1. Saving a remote custom ACP referencing an unknown SSH host is rejected cleanly.
        let mut hermes = CustomAcpProviderConfig {
            id: "hermes".into(),
            display_name: "Hermes".into(),
            command: "/home/dev/.local/bin/hermes".into(),
            args: vec!["acp".into()],
            env: vec![ProviderEnvEntry {
                key: "HERMES_SECRET_KEY".into(),
                value: "super-secret-value-wp85".into(),
            }],
            process_mode: ProviderProcessMode::Shared,
            enabled: true,
            ssh_host_id: Some("ubuntu-dev".into()),
        };
        let err = state
            .custom_acp_provider_save(hermes.clone())
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::NOT_FOUND);
        assert!(err.message.contains("ubuntu-dev"));

        // 2. Add SSH host with opencodeCommand -> registers ssh:ubuntu-dev:opencode automatically.
        let mut host: SshHostConfig = serde_json::from_value(json!({
            "id": "ubuntu-dev",
            "name": "Ubuntu Dev",
            "host": "ubuntu-dev.invalid",
            "port": 2222,
            "opencodeCommand": "/home/dev/.local/bin/opencode"
        }))
        .unwrap();
        state.ssh_host_save(host.clone()).await.unwrap();

        let oc_id = "ssh:ubuntu-dev:opencode";
        assert!(state.core().is_provider_enabled(oc_id));
        assert_eq!(
            state.core().registry().get(oc_id).unwrap().display_name(),
            "OpenCode · Ubuntu Dev"
        );

        // Hot-reload remote OpenCode config (processMode, executable override, extraArgs, disabledModels).
        let oc_saved = state
            .provider_config_set(
                oc_id,
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    executable: Some(" /opt/opencode/bin/opencode ".into()),
                    extra_args: vec!["--log-level".into(), "warn".into()],
                    env: vec![ProviderEnvEntry {
                        key: "OC_REMOTE_ENV".into(),
                        value: "remote-oc-secret-val".into(),
                    }],
                    enabled: true,
                    disabled_models: vec!["opencode/big-pickle".into()],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            oc_saved.executable.as_deref(),
            Some("/opt/opencode/bin/opencode")
        );
        {
            let map = state.ssh_providers.lock().await;
            let remote = map.get("ubuntu-dev").unwrap();
            assert_eq!(
                remote.opencode.pool().config().process_mode,
                ProcessMode::PerTask
            );
            let oc_cfg = remote.opencode.flavor().config();
            assert_eq!(oc_cfg.ssh_program(), Some("/opt/opencode/bin/opencode"));
            assert_eq!(oc_cfg.extra_args, vec!["--log-level", "warn"]);
        }

        // 3. Save remote custom ACP bound to ubuntu-dev -> registers as ssh:ubuntu-dev:acp:hermes.
        let hermes_id = "ssh:ubuntu-dev:acp:hermes";
        state
            .custom_acp_provider_save(hermes.clone())
            .await
            .unwrap();
        assert!(state.core().registry().get(hermes_id).is_ok());
        assert!(state.core().is_provider_enabled(hermes_id));
        assert_eq!(
            state
                .core()
                .registry()
                .get(hermes_id)
                .unwrap()
                .display_name(),
            "Hermes"
        );

        // provider_config_set on ssh:ubuntu-dev:acp:hermes persists disabledModels & processMode.
        let hermes_overrides = state
            .provider_config_set(
                hermes_id,
                ProviderConfig {
                    process_mode: ProviderProcessMode::PerTask,
                    enabled: true,
                    disabled_models: vec!["hermes-slow".into()],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(hermes_overrides.disabled_models, vec!["hermes-slow"]);
        assert_eq!(
            state
                .provider_config_get(hermes_id)
                .await
                .unwrap()
                .disabled_models,
            vec!["hermes-slow"]
        );

        // 4. Toggling parent SSH host OFF disables both remote opencode and remote custom ACP;
        //    toggling ON restores both.
        host.enabled = false;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(!state.core().is_provider_enabled(oc_id));
        assert!(!state.core().is_provider_enabled(hermes_id));

        host.enabled = true;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(state.core().is_provider_enabled(oc_id));
        assert!(state.core().is_provider_enabled(hermes_id));

        // 5. Editing parent SSH host connection hot-reloads remote custom ACP instance.
        let before_ptr = state.custom_acp_providers.lock().await[hermes_id].clone();
        host.port = Some(2200);
        state.ssh_host_save(host.clone()).await.unwrap();
        let after_ptr = state.custom_acp_providers.lock().await[hermes_id].clone();
        assert!(!Arc::ptr_eq(&before_ptr, &after_ptr));
        assert!(state.core().is_provider_enabled(hermes_id));

        // 6. Sanitized diagnostics export includes ssh:ubuntu-dev:acp:hermes + sshHostId
        //    and NEVER leaks env values.
        let export_path = state.diagnostics_export().await.unwrap();
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(!exported.contains("super-secret-value-wp85"));
        assert!(!exported.contains("remote-oc-secret-val"));
        let diag: serde_json::Value = serde_json::from_str(&exported).unwrap();
        let custom_entries = diag["customAcpProviders"].as_array().unwrap();
        assert!(custom_entries.iter().any(|entry| {
            entry["id"] == hermes_id
                && entry["sshHostId"] == "ubuntu-dev"
                && entry["envKeys"] == json!(["HERMES_SECRET_KEY"])
        }));
        // Custom ACP provider is not duplicated in top-level built-in providers array.
        assert!(
            !diag["providers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == hermes_id)
        );

        // 7. Persists cleanly across restart (`AppState::initialize`).
        state.run_shutdown().await;
        let restarted = AppState::initialize(store.clone()).await.unwrap();
        assert!(restarted.core().registry().get(oc_id).is_ok());
        assert!(restarted.core().is_provider_enabled(oc_id));
        assert!(restarted.core().registry().get(hermes_id).is_ok());
        assert!(restarted.core().is_provider_enabled(hermes_id));
        assert_eq!(
            restarted
                .provider_config_get(hermes_id)
                .await
                .unwrap()
                .disabled_models,
            vec!["hermes-slow"]
        );

        // 8. Active task protection blocks ssh_host_delete and custom_acp_provider_delete
        //    while a running task exists on ssh:ubuntu-dev:acp:hermes.
        let remote_ws = braid_protocol::Workspace {
            id: "ws-remote-hermes".into(),
            name: "Remote Repo".into(),
            path: "/home/dev/repo".into(),
            is_git: true,
            default_provider: None,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            ssh_host_id: Some("ubuntu-dev".into()),
            pinned: false,
            archived: false,
            created_at: 1,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&remote_ws).await.unwrap();
        let live_task = braid_protocol::Task {
            id: "task-live-hermes".into(),
            workspace_id: remote_ws.id.clone(),
            title: "Running Hermes".into(),
            provider: hermes_id.into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: braid_protocol::TaskStatus::Running,
            unread: false,
            cwd: "/home/dev/repo".into(),
            worktree: None,
            parent: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
        };
        store.tasks().insert(&live_task).await.unwrap();

        let del_host_err = restarted.ssh_host_delete("ubuntu-dev").await.unwrap_err();
        assert_eq!(del_host_err.code, BraidError::CONFLICT);
        let del_acp_err = restarted
            .custom_acp_provider_delete("hermes")
            .await
            .unwrap_err();
        assert_eq!(del_acp_err.code, BraidError::CONFLICT);

        // Finish task -> ssh_host_delete succeeds and unregisters both ssh:ubuntu-dev:opencode
        // and ssh:ubuntu-dev:acp:hermes while preserving the saved custom ACP definition.
        store
            .tasks()
            .update_runtime(
                &live_task.id,
                braid_store::TaskRuntimePatch {
                    status: Some(braid_protocol::TaskStatus::Idle),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        restarted.ssh_host_delete("ubuntu-dev").await.unwrap();
        assert!(restarted.core().registry().get(oc_id).is_err());
        assert!(restarted.core().registry().get(hermes_id).is_err());
        assert!(
            !restarted
                .custom_acp_providers
                .lock()
                .await
                .contains_key(hermes_id)
        );
        // Saved config definition remains visible so user can rebind or delete it.
        let remaining = restarted.custom_acp_provider_list().await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "hermes");

        // Deleting the orphaned remote custom ACP config succeeds cleanly.
        hermes.ssh_host_id = Some("ubuntu-dev".into());
        restarted
            .custom_acp_provider_delete(&hermes.id)
            .await
            .unwrap();
        assert!(
            restarted
                .custom_acp_provider_list()
                .await
                .unwrap()
                .is_empty()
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
                    ..ProviderConfig::default()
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

    #[tokio::test]
    async fn embedded_remote_gateway_lifecycle_pairing_revocation_and_sanitized_diagnostics() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        // 1. Gateway starts disabled and stopped by default.
        let initial_cfg = state.gateway_config_get().unwrap();
        assert!(!initial_cfg.enabled);
        let initial_status = state.gateway_status();
        assert!(!initial_status.running);
        assert!(!initial_status.enabled);

        // Creating a pairing ticket while stopped is rejected clearly.
        let stopped_err = state
            .gateway_create_pairing(Some(300), None)
            .await
            .unwrap_err();
        assert_eq!(stopped_err.code, BraidError::CONFLICT);

        // Reject privileged ports (< 1024, excluding test ephemeral 0).
        let bad_port_err = state
            .gateway_config_set(RemoteGatewayConfig {
                enabled: true,
                bind_mode: GatewayBindMode::Loopback,
                custom_bind_ip: None,
                port: 80,
                host_name: Some("Desktop-WP88".into()),
                allow_lan: false,
            })
            .await
            .unwrap_err();
        assert_eq!(bad_port_err.code, "invalid_input");

        // 2. Enable gateway on loopback ephemeral port 0.
        let started = state
            .gateway_config_set(RemoteGatewayConfig {
                enabled: true,
                bind_mode: GatewayBindMode::Loopback,
                custom_bind_ip: None,
                port: 0,
                host_name: Some("Desktop-WP88".into()),
                allow_lan: false,
            })
            .await
            .unwrap();
        assert!(started.running);
        assert!(started.enabled);
        assert_eq!(started.bind_mode, GatewayBindMode::Loopback);
        assert_eq!(started.host_name, "Desktop-WP88");
        let base_url = started.base_url.clone().expect("running baseUrl");
        assert!(base_url.starts_with("http://127.0.0.1:"));

        // 3. Issue pairing ticket with standard QR SVG and exchange it through AuthService.
        let ticket = state.gateway_create_pairing(Some(300), None).await.unwrap();
        assert!(ticket.uri.starts_with("braid://pair?v=1&url="));
        assert!(
            ticket
                .qr_svg
                .starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\"")
        );
        assert!(ticket.qr_svg.contains("fill=\"#ffffff\""));
        assert!(ticket.qr_svg.contains("<path fill=\"#111827\""));

        let exchanged = state
            .gateway
            .auth()
            .exchange_pairing(
                std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                braid_server::PairExchangeRequest {
                    code: ticket.code.clone(),
                    device_name: "Pixel 9 WP88".into(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.4.0".into()),
                    client_id: None,
                },
            )
            .unwrap();

        let devices = state.gateway_device_list().unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].id, exchanged.device_id);
        assert_eq!(devices[0].name, "Pixel 9 WP88");
        assert_eq!(devices[0].platform, GatewayDevicePlatform::Android);
        assert!(devices[0].revoked_at.is_none());
        assert!(!devices[0].online);
        let devices_json = serde_json::to_string(&devices).unwrap();
        assert!(!devices_json.contains("tokenHash"));
        assert!(!devices_json.contains(&exchanged.access_token));

        // 4. Diagnostics export includes sanitized gateway summary and ZERO sensitive leakage.
        assert!(!state.local_mcp_status().unwrap().enabled);
        let local = state.local_mcp_set_enabled(true).await.unwrap();
        assert_eq!(local.base_url, started.base_url);
        let local_file = data_dir.path().join("local-mcp.json");
        let credentials: serde_json::Value =
            serde_json::from_slice(&fs::read(&local_file).unwrap()).unwrap();
        let secret = credentials["token"].as_str().unwrap();
        assert!(!serde_json::to_string(&local).unwrap().contains(secret));
        let export_path = state.diagnostics_export().await.unwrap();
        let exported = fs::read_to_string(&export_path).unwrap();
        assert!(!exported.contains(secret));
        assert!(!exported.contains(&exchanged.access_token));
        assert!(!exported.contains(&ticket.code));
        assert!(!exported.contains(&ticket.uri));
        assert!(!exported.contains(&base_url));
        assert!(!exported.contains("tokenHash"));
        assert!(!exported.contains("Desktop-WP88"));
        let diag: serde_json::Value = serde_json::from_str(&exported).unwrap();
        assert_eq!(diag["gateway"]["running"], true);
        assert_eq!(diag["gateway"]["enabled"], true);
        assert_eq!(diag["gateway"]["bindMode"], "loopback");
        assert_eq!(diag["gateway"]["fallbackToLoopback"], false);
        assert_eq!(diag["gateway"]["pairedDeviceCount"], 1);
        assert_eq!(diag["gateway"]["activeWsConnections"], 0);
        assert!(diag["gateway"].get("listenAddr").is_none());
        assert!(diag["gateway"].get("baseUrl").is_none());
        assert!(diag["gateway"].get("tailscaleIp").is_none());

        // 5. Revoke single device and revoke all.
        assert_eq!(
            state
                .gateway_device_revoke(Some("unknown-device".into()))
                .unwrap(),
            0
        );
        assert_eq!(
            state
                .gateway_device_revoke(Some(exchanged.device_id.clone()))
                .unwrap(),
            1
        );
        assert_eq!(state.gateway_status().paired_device_count, 0);
        assert!(state.gateway_device_list().unwrap()[0].revoked_at.is_some());

        // Issue & pair second device, then test revoke-all and deleting revoked history.
        let ticket2 = state.gateway_create_pairing(Some(300), None).await.unwrap();
        let exchanged2 = state
            .gateway
            .auth()
            .exchange_pairing(
                std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                braid_server::PairExchangeRequest {
                    code: ticket2.code,
                    device_name: "iPad Mini".into(),
                    platform: DevicePlatform::Ios,
                    app_version: None,
                    client_id: None,
                },
            )
            .unwrap();
        assert_eq!(state.gateway_status().paired_device_count, 1);
        assert_eq!(state.gateway_device_revoke(None).unwrap(), 1);
        assert_eq!(state.gateway_status().paired_device_count, 0);

        assert_eq!(
            state
                .gateway_device_delete(Some("unknown-device".into()))
                .unwrap(),
            0
        );
        assert_eq!(
            state
                .gateway_device_delete(Some(exchanged.device_id.clone()))
                .unwrap(),
            1
        );
        assert_eq!(state.gateway_device_list().unwrap().len(), 1);
        assert_eq!(
            state.gateway_device_list().unwrap()[0].id,
            exchanged2.device_id
        );
        assert_eq!(state.gateway_device_delete(None).unwrap(), 1);
        assert!(state.gateway_device_list().unwrap().is_empty());

        // 6. Disabling stops the listener cleanly; shutdown also stops an active listener cleanly.
        let stopped = state
            .gateway_config_set(RemoteGatewayConfig {
                enabled: false,
                bind_mode: GatewayBindMode::Loopback,
                custom_bind_ip: None,
                port: 0,
                host_name: Some("Desktop-WP88".into()),
                allow_lan: false,
            })
            .await
            .unwrap();
        assert!(!stopped.running);
        assert!(!stopped.enabled);

        // Re-enable before shutdown, then verify auto-start on restart and clean teardown.
        let restarted_status = state
            .gateway_config_set(RemoteGatewayConfig {
                enabled: true,
                bind_mode: GatewayBindMode::Loopback,
                custom_bind_ip: None,
                port: 0,
                host_name: Some("Desktop-WP88".into()),
                allow_lan: false,
            })
            .await
            .unwrap();
        assert!(restarted_status.running);
        state.run_shutdown().await;
        assert!(!state.gateway_status().running);

        assert!(!local_file.exists());
        let rebooted = AppState::initialize(store).await.unwrap();
        assert!(rebooted.local_mcp_status().unwrap().running);
        assert!(!fs::read_to_string(&local_file).unwrap().contains(secret));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !rebooted.gateway_status().running {
            assert!(
                tokio::time::Instant::now() < deadline,
                "enabled gateway must auto-start on AppState::initialize"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        rebooted.run_shutdown().await;
        assert!(!rebooted.gateway_status().running);
    }

    #[tokio::test]
    async fn wp109_ssh_host_registers_hot_reloads_remote_claude_and_sanitizes_diagnostics() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open_in(directory.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        let mut host: SshHostConfig = serde_json::from_value(json!({
            "id": "ubuntu-claude",
            "name": "Ubuntu Claude",
            "host": "ubuntu.invalid",
            "claudeCommand": "/home/dev/.local/bin/claude"
        }))
        .unwrap();
        state.ssh_host_save(host.clone()).await.unwrap();

        let claude_id = "ssh:ubuntu-claude:claude";
        let registered = state.core().registry().get(claude_id).unwrap();
        assert_eq!(registered.display_name(), "Claude Code · Ubuntu Claude");
        assert!(state.core().is_provider_enabled(claude_id));

        // Hot-reload remote Claude provider config with custom executable, extra args, and secret env.
        let secret_val = "sk-ant-wp109-super-secret-value";
        let saved_cfg = state
            .provider_config_set(
                claude_id,
                ProviderConfig {
                    process_mode: ProviderProcessMode::Shared,
                    executable: Some("/opt/claude/bin/claude".into()),
                    extra_args: vec!["--strict-mcp-config".into()],
                    env: vec![ProviderEnvEntry {
                        key: "ANTHROPIC_API_KEY".into(),
                        value: secret_val.into(),
                    }],
                    enabled: true,
                    disabled_models: vec!["haiku".into()],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(
            saved_cfg.executable.as_deref(),
            Some("/opt/claude/bin/claude")
        );
        {
            let remote = state.ssh_providers.lock().await;
            let cfg = remote.get("ubuntu-claude").unwrap().claude.config();
            assert_eq!(cfg.ssh_program(), Some("/opt/claude/bin/claude"));
            assert_eq!(cfg.extra_args, vec!["--strict-mcp-config".to_string()]);
        }

        // Exported diagnostics must include ssh:ubuntu-claude:claude metadata and NEVER leak secret env values.
        let export_path = state.diagnostics_export().await.unwrap();
        let exported_raw = fs::read_to_string(&export_path).unwrap();
        assert!(
            !exported_raw.contains(secret_val),
            "diagnostics export must never leak secret env values"
        );
        let exported_json: Value = serde_json::from_str(&exported_raw).unwrap();
        assert!(
            exported_json["providers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == claude_id)
        );

        // Disabling host disables remote Claude; toggling back re-enables; restart preserves config.
        host.enabled = false;
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(!state.core().is_provider_enabled(claude_id));

        host.enabled = true;
        host.name = "Ubuntu Claude v2".into();
        state.ssh_host_save(host.clone()).await.unwrap();
        assert!(state.core().is_provider_enabled(claude_id));
        assert_eq!(
            state
                .core()
                .registry()
                .get(claude_id)
                .unwrap()
                .display_name(),
            "Claude Code · Ubuntu Claude v2"
        );

        state.run_shutdown().await;

        let restarted = AppState::initialize(store).await.unwrap();
        assert!(restarted.core().registry().get(claude_id).is_ok());
        assert_eq!(
            restarted
                .core()
                .registry()
                .get(claude_id)
                .unwrap()
                .display_name(),
            "Claude Code · Ubuntu Claude v2"
        );
        assert_eq!(
            restarted
                .provider_config_get(claude_id)
                .await
                .unwrap()
                .executable
                .as_deref(),
            Some("/opt/claude/bin/claude")
        );

        // Deleting SSH host unregisters ssh:ubuntu-claude:claude.
        restarted.ssh_host_delete("ubuntu-claude").await.unwrap();
        assert!(restarted.core().registry().get(claude_id).is_err());
        restarted.run_shutdown().await;
    }

    #[tokio::test]
    async fn provider_auth_info_login_and_logout_lifecycle_for_mock_and_custom_acp() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store).await.unwrap();

        let mock_info = state
            .provider_auth_info(braid_provider_mock::PROVIDER_ID)
            .await
            .unwrap();
        assert!(mock_info.supports_login);
        assert!(mock_info.supports_logout);
        assert_eq!(
            mock_info.login_mode,
            braid_protocol::ProviderAuthMode::Native
        );
        assert_eq!(mock_info.auth_source.as_deref(), Some("Mock 会话"));

        let codex_info = state.provider_auth_info(CODEX_PROVIDER_ID).await.unwrap();
        assert!(codex_info.supports_login);
        assert!(codex_info.supports_logout);
        assert_eq!(codex_info.login_command, "codex login");
        assert_eq!(codex_info.logout_command.as_deref(), Some("codex logout"));

        let pi_info = state.provider_auth_info(PI_PROVIDER_ID).await.unwrap();
        assert!(pi_info.requires_target);
        assert!(pi_info.target_suggestions.iter().any(|s| s == "anthropic"));

        let custom_info = state.provider_auth_info("acp:custom-agent").await.unwrap();
        assert!(!custom_info.supports_login);
        assert!(!custom_info.supports_logout);
        assert_eq!(
            custom_info.login_mode,
            braid_protocol::ProviderAuthMode::Unsupported
        );

        // Mock login completes synchronously without touching external CLIs.
        let login_res = state
            .provider_auth_login_start(
                braid_provider_mock::PROVIDER_ID,
                ProviderAuthLoginMethod::Default,
                None,
                80,
                24,
                Arc::new(|_| {}),
            )
            .await
            .unwrap();
        assert!(matches!(
            login_res,
            ProviderAuthLoginStartResult::Completed { .. }
        ));

        // Mock logout runs cleanly and drains caches.
        let logout_res = state
            .provider_auth_logout(braid_provider_mock::PROVIDER_ID, None)
            .await
            .unwrap();
        assert!(
            logout_res
                .output
                .as_deref()
                .is_some_and(|s| s.contains("退出登录"))
        );

        // Cancelling an unknown session ID is a clean no-op.
        state
            .provider_auth_login_cancel("nonexistent-session")
            .await
            .unwrap();

        state.run_shutdown().await;
    }

    #[tokio::test]
    async fn provider_endpoints_keychain_and_codex_claude_runtime_synthesis() {
        let data_dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(data_dir.path()).await.unwrap();
        let state = AppState::initialize(store.clone()).await.unwrap();

        // 1. Save Keychain secrets for Claude and Codex endpoints (MemorySecretStore in tests).
        let claude_secret = "sk-claude-keychain-never-in-db";
        let claude_status = state
            .provider_endpoint_secret_set(
                CLAUDE_PROVIDER_ID,
                "ep-deepseek",
                claude_secret.to_string(),
            )
            .await
            .unwrap();
        assert!(claude_status.has_keychain_secret);

        let codex_secret = "sk-codex-keychain-never-in-db";
        let codex_status = state
            .provider_endpoint_secret_set(
                CODEX_PROVIDER_ID,
                "ep-openrouter",
                codex_secret.to_string(),
            )
            .await
            .unwrap();
        assert!(codex_status.has_keychain_secret);

        // 2. Activate Claude DeepSeek endpoint and verify runtime synthesis + zero DB plaintext.
        let claude_ep = ProviderEndpointProfile {
            id: "ep-deepseek".into(),
            name: "DeepSeek 官方".into(),
            preset: Some("deepseek".into()),
            base_url: "https://api.deepseek.com/anthropic/".into(),
            key_source: ProviderEndpointKeySource::Keychain,
            env_var_name: None,
            auth_header: braid_protocol::ProviderEndpointAuthHeader::AuthToken,
            wire_api: ProviderEndpointWireApi::Responses,
            default_model: Some("deepseek-chat".into()),
            models: vec!["deepseek-chat".into(), "deepseek-reasoner".into()],
            model_mapping: None,
            disable_nonessential_traffic: true,
        };
        state
            .provider_config_set(
                CLAUDE_PROVIDER_ID,
                ProviderConfig {
                    active_endpoint_id: Some("ep-deepseek".into()),
                    endpoints: vec![claude_ep],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();

        let claude_live = state.claude_provider.config();
        assert_eq!(claude_live.endpoint_label.as_deref(), Some("DeepSeek 官方"));
        assert_eq!(
            claude_live.custom_models,
            vec!["deepseek-chat".to_string(), "deepseek-reasoner".to_string()]
        );
        assert!(claude_live.env.contains(&(
            "ANTHROPIC_BASE_URL".into(),
            "https://api.deepseek.com/anthropic".into()
        )));
        assert!(
            claude_live
                .env
                .contains(&("ANTHROPIC_AUTH_TOKEN".into(), claude_secret.into()))
        );
        assert!(
            claude_live
                .env_remove
                .contains(&"ANTHROPIC_API_KEY".to_string())
        );

        let stored_claude_json = store
            .provider_configs()
            .get(CLAUDE_PROVIDER_ID)
            .await
            .unwrap()
            .unwrap()
            .to_string();
        assert!(
            !stored_claude_json.contains(claude_secret),
            "API key must NEVER be persisted to SQLite provider_configs!"
        );

        // 3. Activate Codex OpenRouter endpoint and verify process-level `-c` overrides.
        let codex_ep = ProviderEndpointProfile {
            id: "ep-openrouter".into(),
            name: "OpenRouter".into(),
            preset: Some("openrouter".into()),
            base_url: "https://openrouter.ai/api/v1".into(),
            key_source: ProviderEndpointKeySource::Keychain,
            env_var_name: None,
            auth_header: braid_protocol::ProviderEndpointAuthHeader::AuthToken,
            wire_api: ProviderEndpointWireApi::Responses,
            default_model: Some("openai/gpt-4.1".into()),
            models: vec!["openai/gpt-4.1".into()],
            model_mapping: None,
            disable_nonessential_traffic: true,
        };
        state
            .provider_config_set(
                CODEX_PROVIDER_ID,
                ProviderConfig {
                    active_endpoint_id: Some("ep-openrouter".into()),
                    endpoints: vec![codex_ep],
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();

        let codex_live = state.codex_provider.config();
        assert_eq!(codex_live.endpoint_label.as_deref(), Some("OpenRouter"));
        assert_eq!(codex_live.custom_models, vec!["openai/gpt-4.1".to_string()]);
        assert!(
            codex_live
                .extra_args
                .contains(&"model_provider=\"braid_ep_ep_openrouter\"".to_string())
        );
        assert!(codex_live.extra_args.contains(
            &"model_providers.braid_ep_ep_openrouter.wire_api=\"responses\"".to_string()
        ));
        assert!(codex_live.env.contains(&(
            braid_core::provider_endpoints::CODEX_KEYCHAIN_ENV_KEY.into(),
            codex_secret.into()
        )));

        // Verify redacted Debug on live ClaudeConfig & CodexConfig never exposes plaintext secrets.
        assert!(
            !format!("{claude_live:?}").contains(claude_secret),
            "ClaudeConfig Debug must redact secret values"
        );
        assert!(
            !format!("{codex_live:?}").contains(codex_secret),
            "CodexConfig Debug must redact secret values"
        );

        // 4. Switching back to official (`active_endpoint_id: None`) persists to DB without zombie resurrection (B3).
        let claude_cfg_before_switch = state.provider_config_get(CLAUDE_PROVIDER_ID).await.unwrap();
        assert_eq!(
            claude_cfg_before_switch.active_endpoint_id.as_deref(),
            Some("ep-deepseek")
        );
        state
            .provider_config_set(
                CLAUDE_PROVIDER_ID,
                ProviderConfig {
                    active_endpoint_id: None,
                    endpoints: claude_cfg_before_switch.endpoints,
                    ..ProviderConfig::default()
                },
            )
            .await
            .unwrap();
        let claude_after_official = state.provider_config_get(CLAUDE_PROVIDER_ID).await.unwrap();
        assert!(
            claude_after_official.active_endpoint_id.is_none(),
            "activeEndpointId must be removed from SQLite when switching back to official"
        );
        assert_eq!(claude_after_official.endpoints.len(), 1);

        // 5. Removing the last endpoint from config cleans up its Keychain secret AND persists empty endpoints to SQLite (B3).
        state
            .provider_config_set(CODEX_PROVIDER_ID, ProviderConfig::default())
            .await
            .unwrap();
        let codex_after_delete = state.provider_config_get(CODEX_PROVIDER_ID).await.unwrap();
        assert!(
            codex_after_delete.active_endpoint_id.is_none()
                && codex_after_delete.endpoints.is_empty(),
            "deleted endpoints must not resurrect on subsequent provider_config_get"
        );
        let after_delete = state
            .provider_endpoint_secret_status(CODEX_PROVIDER_ID, Some(vec!["ep-openrouter".into()]))
            .await
            .unwrap();
        assert!(!after_delete[0].has_keychain_secret);
        assert!(state.codex_provider.config().endpoint_label.is_none());

        // 6. Remote SSH providers reject local Keychain secret writes cleanly.
        assert!(
            state
                .provider_endpoint_secret_set("ssh:dev:claude", "ep-1", "sk-nope".into())
                .await
                .is_err()
        );

        state.run_shutdown().await;
    }
}
