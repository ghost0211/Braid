//! Headless `BraidCore` and Provider initialization for the standalone `braid-server` CLI.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use braid_acp::{
    AcpPoolConfig, GenericAcpConfig, GenericAcpProvider, ProcessMode, custom_acp_provider_id,
    generic_acp_provider,
};
use braid_core::BraidCore;
use braid_core::provider::Provider;
use braid_core::provider_endpoints::{
    EndpointSecretStore, OsKeyringSecretStore, active_endpoint, synthesize_claude_endpoint,
    synthesize_codex_endpoint,
};
use braid_core::ssh::Ssh;
use braid_git::Git;
use braid_protocol::{
    CustomAcpProviderConfig, ProviderConfig, ProviderEnvEntry, ProviderProcessMode, SshHostConfig,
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
use braid_provider_mock::{MockProvider, PROVIDER_ID as MOCK_PROVIDER_ID};
use braid_provider_opencode::{
    OpenCodeConfig, OpenCodeProvider, PROVIDER_ID as OPENCODE_PROVIDER_ID,
    opencode_provider_with_config,
};
use braid_provider_pi::{
    PROVIDER_ID as PI_PROVIDER_ID, PiConfig, PiProvider, pi_provider_with_config,
};
use braid_store::Store;
use tracing::{info, warn};

use crate::config::GatewayError;

const CORE_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
const POOL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

struct RemoteHostProviders {
    host: SshHostConfig,
    agy: Arc<AgyProvider>,
    codex: Arc<CodexProvider>,
    opencode: Arc<OpenCodeProvider>,
    pi: Arc<PiProvider>,
}

impl RemoteHostProviders {
    async fn shutdown(&self) {
        tokio::join!(
            self.agy.shutdown_pool(),
            self.codex.shutdown_pool(),
            self.opencode.shutdown_pool(),
            self.pi.shutdown_all(),
        );
    }
}

/// Standalone headless runtime owning [`BraidCore`] and all registered local, SSH, and custom ACP providers.
pub struct HeadlessRuntime {
    core: Arc<BraidCore>,
    agy_provider: Option<Arc<AgyProvider>>,
    codex_provider: Option<Arc<CodexProvider>>,
    claude_provider: Option<Arc<ClaudeProvider>>,
    opencode_provider: Option<Arc<OpenCodeProvider>>,
    pi_provider: Option<Arc<PiProvider>>,
    ssh_providers: HashMap<String, RemoteHostProviders>,
    custom_acp_providers: HashMap<String, Arc<GenericAcpProvider>>,
}

impl HeadlessRuntime {
    /// Initializes a standalone [`BraidCore`] backed by `<data_dir>/braid.db`.
    ///
    /// When `mock_only` is `true`, only [`MockProvider`] is registered (ideal for zero-CLI smoke testing
    /// and Android client development). Otherwise all built-in, SSH, and custom ACP providers configured
    /// in SQLite are registered cleanly.
    pub async fn initialize(
        data_dir: impl AsRef<Path>,
        mock_only: bool,
    ) -> Result<Self, GatewayError> {
        let store = Store::open_in(data_dir.as_ref())
            .await
            .map_err(|err| GatewayError::Store(err.to_string()))?;
        let paths = store.paths().clone();
        tokio::fs::create_dir_all(paths.logs()).await?;
        tokio::fs::create_dir_all(paths.raw_logs()).await?;

        let git = match Git::detect().await {
            Ok(git) => Some(git),
            Err(err) => {
                warn!(error = %err, "Git executable not detected; Git features will be unavailable");
                None
            }
        };

        let core = Arc::new(BraidCore::with_git(store.clone(), git));

        if mock_only {
            let mock = Arc::new(MockProvider::new());
            core.register_provider(mock as Arc<dyn Provider>);
            core.set_provider_enabled(MOCK_PROVIDER_ID, true);
            if let Err(err) = core.recover_interrupted_tasks().await {
                warn!(error = %err, "Failed to recover interrupted tasks during mock startup");
            }
            info!(
                data_dir = %paths.data_dir().display(),
                "Headless Braid runtime initialized in mock-only mode"
            );
            return Ok(Self {
                core,
                agy_provider: None,
                codex_provider: None,
                claude_provider: None,
                opencode_provider: None,
                pi_provider: None,
                ssh_providers: HashMap::new(),
                custom_acp_providers: HashMap::new(),
            });
        }

        let agy_cfg = load_provider_config(&store, AGY_PROVIDER_ID).await?;
        let (agy_settings, agy_mode) = to_agy_settings(&agy_cfg, &paths.logs());
        let agy_provider = Arc::new(agy_provider_with_config(
            agy_settings,
            AcpPoolConfig {
                process_mode: agy_mode,
                ..AcpPoolConfig::default()
            },
        ));

        let secret_store: Arc<dyn EndpointSecretStore> = Arc::new(OsKeyringSecretStore::new());

        let codex_cfg = load_provider_config(&store, CODEX_PROVIDER_ID).await?;
        let (codex_settings, codex_mode) =
            resolve_codex_settings(CODEX_PROVIDER_ID, &codex_cfg, None, &secret_store).await;
        let codex_provider = Arc::new(codex_provider_with_config(
            codex_settings,
            CodexPoolConfig {
                process_mode: codex_mode,
                ..CodexPoolConfig::default()
            },
        ));

        let claude_cfg = load_provider_config(&store, CLAUDE_PROVIDER_ID).await?;
        let claude_settings =
            resolve_claude_settings(CLAUDE_PROVIDER_ID, &claude_cfg, None, &secret_store).await;
        let claude_provider = Arc::new(claude_provider_with_config(claude_settings));

        let opencode_cfg = load_provider_config(&store, OPENCODE_PROVIDER_ID).await?;
        let (opencode_settings, opencode_mode) = to_opencode_settings(&opencode_cfg);
        let opencode_provider = Arc::new(opencode_provider_with_config(
            opencode_settings,
            AcpPoolConfig {
                process_mode: opencode_mode,
                ..AcpPoolConfig::default()
            },
        ));

        let pi_cfg = load_provider_config(&store, PI_PROVIDER_ID).await?;
        let pi_provider = Arc::new(pi_provider_with_config(to_pi_settings(&pi_cfg)));

        core.register_provider(Arc::clone(&agy_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&codex_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&claude_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&opencode_provider) as Arc<dyn Provider>);
        core.register_provider(Arc::clone(&pi_provider) as Arc<dyn Provider>);
        core.set_provider_enabled(AGY_PROVIDER_ID, agy_cfg.enabled);
        core.set_provider_enabled(CODEX_PROVIDER_ID, codex_cfg.enabled);
        core.set_provider_enabled(CLAUDE_PROVIDER_ID, claude_cfg.enabled);
        core.set_provider_enabled(OPENCODE_PROVIDER_ID, opencode_cfg.enabled);
        core.set_provider_enabled(PI_PROVIDER_ID, pi_cfg.enabled);

        if should_register_mock(&store).await {
            let mock = Arc::new(MockProvider::new());
            core.register_provider(mock as Arc<dyn Provider>);
            let mock_enabled = load_provider_config(&store, MOCK_PROVIDER_ID)
                .await?
                .enabled;
            core.set_provider_enabled(MOCK_PROVIDER_ID, mock_enabled);
        }

        // Register saved SSH remote providers
        let mut ssh_providers = HashMap::new();
        for host in store
            .ssh_hosts()
            .list()
            .await
            .map_err(|err| GatewayError::Store(err.to_string()))?
        {
            let host_id = host.id.clone();
            let remote_agy = load_provider_config(&store, &format!("ssh:{host_id}:agy")).await?;
            let remote_codex =
                load_provider_config(&store, &format!("ssh:{host_id}:codex")).await?;
            let remote_opencode =
                load_provider_config(&store, &format!("ssh:{host_id}:opencode")).await?;
            let remote_pi = load_provider_config(&store, &format!("ssh:{host_id}:pi")).await?;

            match register_remote_host(
                &core,
                &host,
                &remote_agy,
                &remote_codex,
                &remote_opencode,
                &remote_pi,
                &secret_store,
            )
            .await
            {
                Ok(registered) => {
                    ssh_providers.insert(host_id, registered);
                }
                Err(err) => {
                    warn!(host_id = %host.id, error = %err, "Skipping invalid saved SSH host");
                }
            }
        }

        // Register saved custom ACP providers (local and SSH)
        let mut custom_acp_providers = HashMap::new();
        for definition in store
            .custom_acp_providers()
            .list()
            .await
            .map_err(|err| GatewayError::Store(err.to_string()))?
        {
            let provider_id =
                custom_acp_provider_id(&definition.id, definition.ssh_host_id.as_deref());
            let overrides = load_provider_config(&store, &provider_id).await?;
            let (host_enabled, remote_ssh) = match definition
                .ssh_host_id
                .as_deref()
                .map(str::trim)
                .filter(|h| !h.is_empty())
            {
                Some(host_id) => match ssh_providers.get(host_id) {
                    Some(remote) => match Ssh::new(remote.host.clone()) {
                        Ok(ssh) => (remote.host.enabled, Some(ssh)),
                        Err(err) => {
                            warn!(host_id, error = %err, "Skipping remote custom ACP provider with invalid SSH transport");
                            continue;
                        }
                    },
                    None => {
                        warn!(host_id, slug = %definition.id, "Skipping remote custom ACP provider because its SSH host is missing");
                        continue;
                    }
                },
                None => (true, None),
            };

            match build_generic_acp_config(&definition, &overrides, remote_ssh) {
                Ok(cfg) => {
                    let provider = Arc::new(generic_acp_provider(cfg));
                    core.register_provider(provider.clone());
                    core.set_provider_enabled(&provider_id, host_enabled && definition.enabled);
                    custom_acp_providers.insert(provider_id, provider);
                }
                Err(err) => {
                    warn!(slug = %definition.id, error = %err, "Skipping invalid saved custom ACP provider");
                }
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
            ssh_hosts = ssh_providers.len(),
            custom_acp = custom_acp_providers.len(),
            "Headless Braid runtime initialized"
        );

        Ok(Self {
            core,
            agy_provider: Some(agy_provider),
            codex_provider: Some(codex_provider),
            claude_provider: Some(claude_provider),
            opencode_provider: Some(opencode_provider),
            pi_provider: Some(pi_provider),
            ssh_providers,
            custom_acp_providers,
        })
    }

    /// Returns the shared [`BraidCore`] facade.
    pub fn core(&self) -> &Arc<BraidCore> {
        &self.core
    }

    /// Gracefully shuts down `BraidCore` and drains all provider process pools.
    pub async fn shutdown(&self) {
        if tokio::time::timeout(CORE_SHUTDOWN_TIMEOUT, self.core.shutdown())
            .await
            .is_err()
        {
            warn!("Timed out waiting for BraidCore::shutdown; draining provider pools");
        }

        let _ = tokio::time::timeout(POOL_SHUTDOWN_TIMEOUT, async {
            if let Some(agy) = &self.agy_provider {
                agy.shutdown_pool().await;
            }
            if let Some(codex) = &self.codex_provider {
                codex.shutdown_pool().await;
            }
            if let Some(claude) = &self.claude_provider {
                claude.shutdown_all().await;
            }
            if let Some(opencode) = &self.opencode_provider {
                opencode.shutdown_pool().await;
            }
            if let Some(pi) = &self.pi_provider {
                pi.shutdown_all().await;
            }
            for remote in self.ssh_providers.values() {
                remote.shutdown().await;
            }
            for custom in self.custom_acp_providers.values() {
                custom.shutdown_pool().await;
            }
        })
        .await;
    }
}

async fn register_remote_host(
    core: &BraidCore,
    host: &SshHostConfig,
    agy_cfg: &ProviderConfig,
    codex_cfg: &ProviderConfig,
    opencode_cfg: &ProviderConfig,
    pi_cfg: &ProviderConfig,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> Result<RemoteHostProviders, String> {
    let base_ssh = Ssh::new(host.clone()).map_err(|e| e.to_string())?;
    let agy_ssh = override_host_command(host, agy_cfg, |h, cmd| h.agy_command = Some(cmd))
        .unwrap_or_else(|| base_ssh.clone());
    let codex_ssh = override_host_command(host, codex_cfg, |h, cmd| h.codex_command = Some(cmd))
        .unwrap_or_else(|| base_ssh.clone());
    let opencode_ssh =
        override_host_command(host, opencode_cfg, |h, cmd| h.opencode_command = Some(cmd))
            .unwrap_or_else(|| base_ssh.clone());
    let pi_ssh =
        override_host_command(host, pi_cfg, |h, cmd| h.pi_command = Some(cmd)).unwrap_or(base_ssh);

    let (agy_settings, agy_mode) = to_agy_settings(agy_cfg, &core.store().paths().logs());
    let agy = Arc::new(agy_provider_with_config(
        agy_settings.with_ssh(agy_ssh),
        AcpPoolConfig {
            process_mode: agy_mode,
            ..AcpPoolConfig::default()
        },
    ));
    let remote_codex_id = format!("ssh:{}:codex", host.id);
    let (codex_settings, codex_mode) =
        resolve_codex_settings(&remote_codex_id, codex_cfg, Some(codex_ssh), secret_store).await;
    let codex = Arc::new(codex_provider_with_config(
        codex_settings,
        CodexPoolConfig {
            process_mode: codex_mode,
            ..CodexPoolConfig::default()
        },
    ));
    let (opencode_settings, opencode_mode) = to_opencode_settings(opencode_cfg);
    let opencode = Arc::new(opencode_provider_with_config(
        opencode_settings.with_ssh(opencode_ssh),
        AcpPoolConfig {
            process_mode: opencode_mode,
            ..AcpPoolConfig::default()
        },
    ));
    let pi = Arc::new(pi_provider_with_config(
        to_pi_settings(pi_cfg).with_ssh(pi_ssh),
    ));

    core.register_provider(Arc::clone(&agy) as Arc<dyn Provider>);
    core.register_provider(Arc::clone(&codex) as Arc<dyn Provider>);
    core.register_provider(Arc::clone(&opencode) as Arc<dyn Provider>);
    core.register_provider(Arc::clone(&pi) as Arc<dyn Provider>);
    core.set_provider_enabled(&agy.id(), host.enabled && agy_cfg.enabled);
    core.set_provider_enabled(&codex.id(), host.enabled && codex_cfg.enabled);
    core.set_provider_enabled(&opencode.id(), host.enabled && opencode_cfg.enabled);
    core.set_provider_enabled(&pi.id(), host.enabled && pi_cfg.enabled);

    Ok(RemoteHostProviders {
        host: host.clone(),
        agy,
        codex,
        opencode,
        pi,
    })
}

fn override_host_command(
    host: &SshHostConfig,
    cfg: &ProviderConfig,
    apply: impl FnOnce(&mut SshHostConfig, String),
) -> Option<Ssh> {
    let exe = cfg.executable.as_ref()?;
    let mut cloned = host.clone();
    apply(&mut cloned, exe.clone());
    Ssh::new(cloned).ok()
}

fn build_generic_acp_config(
    definition: &CustomAcpProviderConfig,
    overrides: &ProviderConfig,
    remote_ssh: Option<Ssh>,
) -> braid_core::error::Result<GenericAcpConfig> {
    let mut effective = definition.clone();
    effective.args.extend(overrides.extra_args.iter().cloned());
    effective.env.extend(overrides.env.iter().cloned());
    let config = GenericAcpConfig::try_from(effective)?;
    Ok(match remote_ssh {
        Some(ssh) => config.with_ssh(ssh),
        None => config,
    })
}

async fn load_provider_config(
    store: &Store,
    provider_id: &str,
) -> Result<ProviderConfig, GatewayError> {
    let raw = store
        .provider_configs()
        .get(provider_id)
        .await
        .map_err(|err| GatewayError::Store(err.to_string()))?;

    let Some(value) = raw else {
        return Ok(ProviderConfig::default());
    };

    match serde_json::from_value::<ProviderConfig>(value) {
        Ok(parsed) => Ok(sanitize_provider_config(parsed)),
        Err(err) => {
            warn!(provider_id, error = %err, "Stored provider config had unexpected shape; using defaults");
            Ok(ProviderConfig::default())
        }
    }
}

fn sanitize_provider_config(config: ProviderConfig) -> ProviderConfig {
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
    let mut seen = HashSet::new();
    let disabled_models = config
        .disabled_models
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
        .collect();

    let (active_endpoint_id, endpoints) =
        braid_core::provider_endpoints::sanitize_provider_endpoints(
            config.active_endpoint_id,
            config.endpoints,
        );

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

fn to_agy_settings(config: &ProviderConfig, logs_dir: &Path) -> (AgyConfig, ProcessMode) {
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

fn to_codex_settings(config: &ProviderConfig) -> (CodexConfig, CodexProcessMode) {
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

fn merge_env_entries(
    base: &[(String, String)],
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    let mut out = base.to_vec();
    for (k, v) in overrides {
        if let Some(existing) = out.iter_mut().find(|(ek, _)| ek == k) {
            existing.1 = v.clone();
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

async fn resolve_codex_settings(
    provider_id: &str,
    config: &ProviderConfig,
    ssh: Option<Ssh>,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> (CodexConfig, CodexProcessMode) {
    let (mut codex, mode) = to_codex_settings(config);
    if let Some(ep) = active_endpoint(config) {
        let synth = synthesize_codex_endpoint(provider_id, ep, ssh.is_some(), secret_store).await;
        let mut combined_args = synth.extra_args;
        combined_args.extend(codex.extra_args);
        codex.extra_args = combined_args;
        codex.env = merge_env_entries(&codex.env, &synth.env);
        codex.custom_models = synth.custom_models;
        codex.endpoint_label = Some(synth.endpoint_label);
    }
    if let Some(ssh) = ssh {
        codex = codex.with_ssh(ssh);
    }
    (codex, mode)
}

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

fn to_opencode_settings(config: &ProviderConfig) -> (OpenCodeConfig, ProcessMode) {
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

fn to_claude_settings(config: &ProviderConfig) -> ClaudeConfig {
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

fn to_pi_settings(config: &ProviderConfig) -> PiConfig {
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

async fn should_register_mock(store: &Store) -> bool {
    if env_flag_enabled("BRAID_DISABLE_MOCK") {
        return false;
    }
    if env_flag_enabled("BRAID_ENABLE_MOCK") {
        return true;
    }
    matches!(
        store
            .provider_configs()
            .get(MOCK_PROVIDER_ID)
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
