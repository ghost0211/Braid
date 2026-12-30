//! Third-party model / compatible gateway endpoint management for built-in providers
//! (`claude`, `codex`, and their SSH remote variants).
//!
//! Security invariants:
//! - API keys are NEVER written to SQLite (`provider_configs.config_json`), NEVER returned
//!   in plaintext over IPC, and NEVER logged in tracing or error messages.
//! - Local secrets use OS native Keychain (`keyring`: Windows Credential Manager, macOS
//!   Keychain, Linux Secret Service / kernel keyutils) or reference an external environment
//!   variable.
//! - SSH remote hosts use environment-variable indirection so secrets are resolved strictly
//!   on the remote host and never exposed on local `ssh` command-line arguments.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use braid_protocol::{
    ProviderConfig, ProviderEndpointAuthHeader, ProviderEndpointKeySource,
    ProviderEndpointModelMapping, ProviderEndpointProfile, ProviderEndpointSecretStatus,
    ProviderEndpointTestRequest, ProviderEndpointTestResult, ProviderEndpointWireApi,
};
use parking_lot::RwLock;
use reqwest::{Client, Url};
use serde_json::Value;
use tracing::warn;

use crate::error::{BraidError, Result};
use crate::provider_auth::{BuiltinAuthKind, parse_auth_provider};
use crate::voice::is_valid_env_var_name;

/// OS Keychain service identifier dedicated to Braid third-party provider endpoints.
pub const KEYCHAIN_SERVICE: &str = "io.braid.desktop.provider-endpoints";

/// Ephemeral child-process environment variable name used by Codex `-c model_providers.<slug>.env_key`
/// when the active local endpoint reads its API key from OS Keychain.
pub const CODEX_KEYCHAIN_ENV_KEY: &str = "BRAID_CODEX_ENDPOINT_API_KEY";

/// Error code returned when a third-party endpoint configuration or credential input is invalid.
pub const CODE_INVALID_ENDPOINT: &str = "invalid_endpoint";

/// Maximum endpoints allowed per provider configuration.
pub const MAX_ENDPOINTS_PER_PROVIDER: usize = 32;

/// Maximum custom model entries allowed on a single endpoint profile.
pub const MAX_MODELS_PER_ENDPOINT: usize = 128;

const ENDPOINT_TEST_TIMEOUT: Duration = Duration::from_secs(15);
const KEYCHAIN_OP_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_RESPONSE_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_ERROR_SNIPPET_CHARS: usize = 240;

static HTTP: LazyLock<std::result::Result<Client, reqwest::Error>> = LazyLock::new(|| {
    #[allow(
        deprecated,
        reason = "Use the same locked TLS crypto provider as Tauri's updater"
    )]
    let _ = rustls::crypto::ring::default_provider().install_default();
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .timeout(ENDPOINT_TEST_TIMEOUT)
        .user_agent(concat!("Braid/", env!("CARGO_PKG_VERSION")))
        .build()
});

/// Storage abstraction for third-party endpoint API keys.
///
/// Production builds use [`OsKeyringSecretStore`]; unit tests inject [`MemorySecretStore`]
/// so test suites never mutate the developer or CI runner's real OS Keychain.
pub trait EndpointSecretStore: Send + Sync {
    /// Reads the stored secret for `(provider_id, endpoint_id)`, or `Ok(None)` if absent.
    fn get(&self, provider_id: &str, endpoint_id: &str) -> Result<Option<String>>;

    /// Stores or replaces the secret for `(provider_id, endpoint_id)`.
    fn set(&self, provider_id: &str, endpoint_id: &str, secret: &str) -> Result<()>;

    /// Deletes the secret for `(provider_id, endpoint_id)` (idempotent if already absent).
    fn delete(&self, provider_id: &str, endpoint_id: &str) -> Result<()>;

    /// Returns `true` when a non-empty secret exists for `(provider_id, endpoint_id)`.
    fn has(&self, provider_id: &str, endpoint_id: &str) -> Result<bool> {
        Ok(self
            .get(provider_id, endpoint_id)?
            .is_some_and(|v| !v.trim().is_empty()))
    }
}

fn keychain_account(provider_id: &str, endpoint_id: &str) -> String {
    format!("{provider_id}::{endpoint_id}")
}

/// OS-native Keychain store backed by `keyring` (Windows Credential Manager, macOS Keychain,
/// Linux Secret Service via pure-Rust D-Bus). All blocking calls use a bounded timeout.
#[derive(Debug, Default)]
pub struct OsKeyringSecretStore;

impl OsKeyringSecretStore {
    pub fn new() -> Self {
        Self
    }

    fn entry(provider_id: &str, endpoint_id: &str) -> Result<keyring::Entry> {
        let account = keychain_account(provider_id, endpoint_id);
        keyring::Entry::new(KEYCHAIN_SERVICE, &account).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!(
                    "无法访问系统密钥链（请检查系统密钥环是否已解锁，或改用环境变量引用模式）：{err}"
                ),
            )
        })
    }
}

impl EndpointSecretStore for OsKeyringSecretStore {
    fn get(&self, provider_id: &str, endpoint_id: &str) -> Result<Option<String>> {
        let entry = Self::entry(provider_id, endpoint_id)?;
        match entry.get_password() {
            Ok(secret) => {
                let trimmed = secret.trim().to_string();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed))
                }
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(BraidError::new(
                BraidError::INTERNAL,
                format!("读取系统密钥链失败（可改用环境变量引用模式）：{err}"),
            )),
        }
    }

    fn set(&self, provider_id: &str, endpoint_id: &str, secret: &str) -> Result<()> {
        let entry = Self::entry(provider_id, endpoint_id)?;
        entry.set_password(secret).map_err(|err| {
            BraidError::new(
                BraidError::INTERNAL,
                format!(
                    "写入系统密钥链失败（请确认系统密钥环可用，或改用环境变量引用模式）：{err}"
                ),
            )
        })
    }

    fn delete(&self, provider_id: &str, endpoint_id: &str) -> Result<()> {
        let entry = Self::entry(provider_id, endpoint_id)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(BraidError::new(
                BraidError::INTERNAL,
                format!("删除系统密钥链凭据失败：{err}"),
            )),
        }
    }
}

/// Deterministic in-memory secret store for tests (never touches the host OS Keychain).
#[derive(Debug, Default)]
pub struct MemorySecretStore {
    entries: RwLock<HashMap<String, String>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl EndpointSecretStore for MemorySecretStore {
    fn get(&self, provider_id: &str, endpoint_id: &str) -> Result<Option<String>> {
        Ok(self
            .entries
            .read()
            .get(&keychain_account(provider_id, endpoint_id))
            .cloned())
    }

    fn set(&self, provider_id: &str, endpoint_id: &str, secret: &str) -> Result<()> {
        self.entries.write().insert(
            keychain_account(provider_id, endpoint_id),
            secret.to_string(),
        );
        Ok(())
    }

    fn delete(&self, provider_id: &str, endpoint_id: &str) -> Result<()> {
        self.entries
            .write()
            .remove(&keychain_account(provider_id, endpoint_id));
        Ok(())
    }
}

/// Returns `true` when `provider_id` supports Braid's third-party model / gateway endpoints
/// (`claude`, `codex`, and their `ssh:<host>:{claude,codex}` variants).
pub fn supports_third_party_endpoints(provider_id: &str) -> bool {
    parse_auth_provider(provider_id)
        .is_some_and(|p| matches!(p.kind, BuiltinAuthKind::Claude | BuiltinAuthKind::Codex))
}

/// Returns `true` when `provider_id` is a Claude provider (local or SSH remote).
pub fn is_claude_provider_id(provider_id: &str) -> bool {
    parse_auth_provider(provider_id).is_some_and(|p| p.kind == BuiltinAuthKind::Claude)
}

/// Returns `true` when `provider_id` is a Codex provider (local or SSH remote).
pub fn is_codex_provider_id(provider_id: &str) -> bool {
    parse_auth_provider(provider_id).is_some_and(|p| p.kind == BuiltinAuthKind::Codex)
}

/// Validates an endpoint profile identifier (`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`).
pub fn validate_endpoint_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "端点 ID 不能为空且长度不得超过 64 个字符。",
        ));
    }
    let mut bytes = trimmed.bytes();
    let first = bytes.next().unwrap_or_default();
    if !first.is_ascii_alphanumeric()
        || !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "端点 ID 仅支持字母、数字、连字符和下划线。",
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates and normalizes an HTTP(S) gateway base URL (strips trailing slashes,
/// rejects control characters, embedded credentials, and non-HTTP schemes).
pub fn validate_endpoint_base_url(raw: &str) -> Result<String> {
    if raw.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "网关 Base URL 不能包含控制字符。",
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "请填写网关 Base URL（例如 https://api.deepseek.com/anthropic）。",
        ));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "网关 Base URL 不能包含空白字符。",
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|err| {
        BraidError::new(
            CODE_INVALID_ENDPOINT,
            format!("网关 Base URL 格式无效：{err}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "网关 Base URL 仅支持 http:// 或 https:// 协议。",
        ));
    }
    if parsed.host_str().is_none() {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "网关 Base URL 缺少有效主机名。",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "请勿在 Base URL 中内嵌用户名或密码，密钥请通过系统密钥链或环境变量配置。",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "网关 Base URL 不应包含查询参数或锚点（#）。",
        ));
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

/// Sanitizes a single [`ProviderEndpointProfile`] before persisting into `ProviderConfig`.
/// Returns `None` if `id` or `base_url` is empty/invalid.
pub fn sanitize_endpoint_profile(
    profile: ProviderEndpointProfile,
) -> Option<ProviderEndpointProfile> {
    let id = validate_endpoint_id(&profile.id).ok()?;
    let base_url = validate_endpoint_base_url(&profile.base_url).ok()?;
    let name = {
        let trimmed = profile.name.trim();
        if trimmed.is_empty() {
            id.clone()
        } else {
            trimmed.chars().take(80).collect()
        }
    };
    let preset = profile
        .preset
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_var_name = profile
        .env_var_name
        .map(|s| s.trim().to_string())
        .filter(|s| is_valid_env_var_name(s));
    let default_model = profile
        .default_model
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control));

    let mut seen_models = HashSet::new();
    let mut models = Vec::new();
    for raw in profile.models {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
            continue;
        }
        if seen_models.insert(trimmed.to_ascii_lowercase()) {
            models.push(trimmed.to_string());
            if models.len() >= MAX_MODELS_PER_ENDPOINT {
                break;
            }
        }
    }

    let model_mapping = profile.model_mapping.and_then(|mapping| {
        let clean = |v: Option<String>| {
            v.map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        };
        let sanitized = ProviderEndpointModelMapping {
            sonnet: clean(mapping.sonnet),
            opus: clean(mapping.opus),
            haiku: clean(mapping.haiku),
        };
        if sanitized.sonnet.is_none() && sanitized.opus.is_none() && sanitized.haiku.is_none() {
            None
        } else {
            Some(sanitized)
        }
    });

    Some(ProviderEndpointProfile {
        id,
        name,
        preset,
        base_url,
        key_source: profile.key_source,
        env_var_name,
        auth_header: profile.auth_header,
        wire_api: profile.wire_api,
        default_model,
        models,
        model_mapping,
        disable_nonessential_traffic: profile.disable_nonessential_traffic,
    })
}

/// Sanitizes `endpoints` and `active_endpoint_id` inside a [`ProviderConfig`].
pub fn sanitize_provider_endpoints(
    active_endpoint_id: Option<String>,
    endpoints: Vec<ProviderEndpointProfile>,
) -> (Option<String>, Vec<ProviderEndpointProfile>) {
    let mut seen = HashSet::new();
    let mut cleaned = Vec::new();
    for profile in endpoints {
        if let Some(valid) = sanitize_endpoint_profile(profile)
            && seen.insert(valid.id.clone())
        {
            cleaned.push(valid);
            if cleaned.len() >= MAX_ENDPOINTS_PER_PROVIDER {
                break;
            }
        }
    }
    let active = active_endpoint_id
        .map(|s| s.trim().to_string())
        .filter(|id| !id.is_empty() && cleaned.iter().any(|ep| ep.id == *id));
    (active, cleaned)
}

/// Returns the currently active third-party endpoint on `config`, if any.
pub fn active_endpoint(config: &ProviderConfig) -> Option<&ProviderEndpointProfile> {
    let active_id = config.active_endpoint_id.as_deref()?;
    config.endpoints.iter().find(|ep| ep.id == active_id)
}

/// Collects the deduplicated ordered model IDs declared by an endpoint (`default_model` first).
pub fn collect_endpoint_models(endpoint: &ProviderEndpointProfile) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(default_model) = endpoint
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && seen.insert(default_model.to_ascii_lowercase())
    {
        out.push(default_model.to_string());
    }
    for model in &endpoint.models {
        let trimmed = model.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_ascii_lowercase()) {
            out.push(trimmed.to_string());
        }
    }
    if let Some(mapping) = &endpoint.model_mapping {
        for mapped in [
            mapping.sonnet.as_deref(),
            mapping.opus.as_deref(),
            mapping.haiku.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            let trimmed = mapped.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_ascii_lowercase()) {
                out.push(trimmed.to_string());
            }
        }
    }
    out
}

/// Async wrapper to read a secret from `store` inside `spawn_blocking` with a bounded timeout.
pub async fn read_endpoint_secret(
    store: Arc<dyn EndpointSecretStore>,
    provider_id: String,
    endpoint_id: String,
) -> Result<Option<String>> {
    let task = tokio::task::spawn_blocking(move || store.get(&provider_id, &endpoint_id));
    tokio::time::timeout(KEYCHAIN_OP_TIMEOUT, task)
        .await
        .map_err(|_| {
            BraidError::new(
                BraidError::INTERNAL,
                "读取系统密钥链超时（请检查系统密钥环是否已解锁，或改用环境变量引用模式）。",
            )
        })?
        .map_err(|err| BraidError::new(BraidError::INTERNAL, format!("密钥链任务异常：{err}")))?
}

/// Async wrapper to save a validated API key into `store` inside `spawn_blocking` with a bounded timeout.
pub async fn save_endpoint_secret(
    store: Arc<dyn EndpointSecretStore>,
    provider_id: String,
    endpoint_id: String,
    secret: String,
) -> Result<()> {
    let endpoint_id = validate_endpoint_id(&endpoint_id)?;
    let trimmed = secret.trim().to_string();
    if trimmed.is_empty() {
        return Err(BraidError::new(CODE_INVALID_ENDPOINT, "API Key 不能为空。"));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(BraidError::new(
            CODE_INVALID_ENDPOINT,
            "API Key 不能包含换行或控制字符。",
        ));
    }
    let task = tokio::task::spawn_blocking(move || store.set(&provider_id, &endpoint_id, &trimmed));
    tokio::time::timeout(KEYCHAIN_OP_TIMEOUT, task)
        .await
        .map_err(|_| {
            BraidError::new(
                BraidError::INTERNAL,
                "写入系统密钥链超时（请检查系统密钥环是否已解锁，或改用环境变量引用模式）。",
            )
        })?
        .map_err(|err| BraidError::new(BraidError::INTERNAL, format!("密钥链任务异常：{err}")))?
}

/// Async wrapper to delete a secret from `store` inside `spawn_blocking` with a bounded timeout.
pub async fn delete_endpoint_secret(
    store: Arc<dyn EndpointSecretStore>,
    provider_id: String,
    endpoint_id: String,
) -> Result<()> {
    let endpoint_id = validate_endpoint_id(&endpoint_id)?;
    let task = tokio::task::spawn_blocking(move || store.delete(&provider_id, &endpoint_id));
    tokio::time::timeout(KEYCHAIN_OP_TIMEOUT, task)
        .await
        .map_err(|_| BraidError::new(BraidError::INTERNAL, "删除系统密钥链凭据超时，请稍后重试。"))?
        .map_err(|err| BraidError::new(BraidError::INTERNAL, format!("密钥链任务异常：{err}")))?
}

/// Queries non-secret credential presence for a list of endpoint profiles with a bounded timeout.
pub async fn query_endpoint_secret_statuses(
    store: Arc<dyn EndpointSecretStore>,
    provider_id: String,
    endpoints: Vec<ProviderEndpointProfile>,
) -> Vec<ProviderEndpointSecretStatus> {
    let is_remote = parse_auth_provider(&provider_id).is_some_and(|p| p.ssh_host_id.is_some());
    let fallback: Vec<ProviderEndpointSecretStatus> = endpoints
        .iter()
        .map(|ep| ProviderEndpointSecretStatus {
            endpoint_id: ep.id.clone(),
            has_keychain_secret: false,
            env_var_present: if is_remote {
                false
            } else {
                ep.env_var_name
                    .as_deref()
                    .filter(|name| is_valid_env_var_name(name))
                    .and_then(|name| std::env::var(name).ok())
                    .is_some_and(|val| !val.trim().is_empty())
            },
        })
        .collect();
    let task = tokio::task::spawn_blocking(move || {
        endpoints
            .into_iter()
            .map(|ep| {
                let has_keychain_secret = if is_remote {
                    false
                } else {
                    store.has(&provider_id, &ep.id).unwrap_or(false)
                };
                let env_var_present = if is_remote {
                    false
                } else {
                    ep.env_var_name
                        .as_deref()
                        .filter(|name| is_valid_env_var_name(name))
                        .and_then(|name| std::env::var(name).ok())
                        .is_some_and(|val| !val.trim().is_empty())
                };
                ProviderEndpointSecretStatus {
                    endpoint_id: ep.id,
                    has_keychain_secret,
                    env_var_present,
                }
            })
            .collect()
    });
    match tokio::time::timeout(KEYCHAIN_OP_TIMEOUT, task).await {
        Ok(Ok(list)) => list,
        Ok(Err(_)) | Err(_) => {
            warn!("Keychain status query timed out or failed; falling back to env-only status");
            fallback
        }
    }
}

/// Synthesized runtime configuration applied to `ClaudeConfig` when a third-party endpoint is active.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SynthesizedClaudeEndpoint {
    /// Non-secret + in-memory secret environment variables injected into local `claude`.
    pub env: Vec<(String, String)>,
    /// Conflicting environment variable names stripped from the child process environment.
    pub env_remove: Vec<String>,
    /// Remote shell env-var indirection pairs `(target_env_key, source_remote_var)` emitted as
    /// `export TARGET="${SOURCE}"` on SSH hosts without transmitting any secret on SSH argv.
    pub remote_env_aliases: Vec<(String, String)>,
    /// Ordered custom models exposed in Braid's model picker.
    pub custom_models: Vec<String>,
    /// Non-secret gateway name shown in `authSource` (e.g. `"DeepSeek 官方"`).
    pub endpoint_label: String,
    /// `true` when the active endpoint requires an API key (`keychain` or `envVar`)
    /// that could not be resolved locally, so readiness probing must not mark Ready.
    pub missing_secret: bool,
}

/// Synthesizes Claude Code process environment variables and model metadata for `endpoint`.
pub async fn synthesize_claude_endpoint(
    provider_id: &str,
    endpoint: &ProviderEndpointProfile,
    is_remote: bool,
    user_env: &[(String, String)],
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> SynthesizedClaudeEndpoint {
    let mut env = Vec::new();
    let mut env_remove = Vec::new();
    let mut remote_env_aliases = Vec::new();
    let mut missing_secret = false;

    if let Ok(base_url) = validate_endpoint_base_url(&endpoint.base_url) {
        env.push(("ANTHROPIC_BASE_URL".to_string(), base_url));
    }

    let (target_key, conflicting_key) = match endpoint.auth_header {
        ProviderEndpointAuthHeader::AuthToken => ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"),
        ProviderEndpointAuthHeader::ApiKey => ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"),
    };
    env_remove.push(conflicting_key.to_string());

    match endpoint.key_source {
        ProviderEndpointKeySource::Keychain => {
            if is_remote {
                missing_secret = true;
                warn!(
                    provider_id = %provider_id,
                    endpoint_id = %endpoint.id,
                    "Keychain secret source is not forwarded over SSH argv; configure envVar on remote hosts"
                );
            } else {
                match read_endpoint_secret(
                    Arc::clone(secret_store),
                    provider_id.to_string(),
                    endpoint.id.clone(),
                )
                .await
                {
                    Ok(Some(secret)) => env.push((target_key.to_string(), secret)),
                    Ok(None) => {
                        missing_secret = true;
                    }
                    Err(err) => {
                        missing_secret = true;
                        warn!(
                            provider_id = %provider_id,
                            endpoint_id = %endpoint.id,
                            error = %err.message,
                            "Unable to read Claude endpoint secret from OS Keychain"
                        );
                    }
                }
            }
        }
        ProviderEndpointKeySource::EnvVar => {
            if let Some(var_name) = endpoint
                .env_var_name
                .as_deref()
                .filter(|name| is_valid_env_var_name(name))
            {
                if is_remote {
                    remote_env_aliases.push((target_key.to_string(), var_name.to_string()));
                } else {
                    let resolved = find_env_value(user_env, var_name).or_else(|| {
                        std::env::var(var_name)
                            .ok()
                            .map(|v| v.trim().to_string())
                            .filter(|v| !v.is_empty())
                    });
                    if let Some(secret) = resolved {
                        env.push((target_key.to_string(), secret));
                    } else {
                        missing_secret = true;
                    }
                }
            } else {
                missing_secret = true;
            }
        }
        ProviderEndpointKeySource::None => {
            // Claude Code requires a non-empty auth token even against keyless local gateways (e.g. Ollama).
            env.push((target_key.to_string(), "braid-local-gateway".to_string()));
        }
    }

    let default_model = endpoint
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(model) = default_model {
        env.push(("ANTHROPIC_MODEL".to_string(), model.to_string()));
    }

    let mapping = endpoint.model_mapping.as_ref();
    let sonnet = mapping
        .and_then(|m| m.sonnet.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_model);
    let opus = mapping
        .and_then(|m| m.opus.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_model);
    let haiku = mapping
        .and_then(|m| m.haiku.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_model);

    if let Some(model) = sonnet {
        env.push((
            "ANTHROPIC_DEFAULT_SONNET_MODEL".to_string(),
            model.to_string(),
        ));
    }
    if let Some(model) = opus {
        env.push((
            "ANTHROPIC_DEFAULT_OPUS_MODEL".to_string(),
            model.to_string(),
        ));
    }
    if let Some(model) = haiku {
        env.push((
            "ANTHROPIC_DEFAULT_HAIKU_MODEL".to_string(),
            model.to_string(),
        ));
    }

    if endpoint.disable_nonessential_traffic {
        env.push((
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".to_string(),
            "1".to_string(),
        ));
    }

    SynthesizedClaudeEndpoint {
        env,
        env_remove,
        remote_env_aliases,
        custom_models: collect_endpoint_models(endpoint),
        endpoint_label: endpoint.name.clone(),
        missing_secret,
    }
}

/// Synthesized process-level Codex `-c` overrides and environment variables for a third-party endpoint.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SynthesizedCodexEndpoint {
    /// Process-level `-c key=value` flags prepended before user `extra_args`.
    pub extra_args: Vec<String>,
    /// Ephemeral environment variables (e.g. Keychain secret under `BRAID_CODEX_ENDPOINT_API_KEY`).
    pub env: Vec<(String, String)>,
    /// Ordered custom models exposed in Braid's model picker.
    pub custom_models: Vec<String>,
    /// Non-secret gateway name shown in `authSource`.
    pub endpoint_label: String,
}

/// Converts an endpoint ID into a safe TOML key slug (`braid_ep_<alnum_underscore>`).
pub fn codex_provider_slug(endpoint_id: &str) -> String {
    let mut slug = String::from("braid_ep_");
    for ch in endpoint_id.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
        } else {
            slug.push('_');
        }
    }
    slug
}

fn toml_string_literal(raw: &str) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    serde_json::to_string(&cleaned).unwrap_or_else(|_| "\"\"".to_string())
}

/// Synthesizes Codex `-c model_provider=...` CLI overrides without modifying `~/.codex/config.toml`.
pub async fn synthesize_codex_endpoint(
    provider_id: &str,
    endpoint: &ProviderEndpointProfile,
    is_remote: bool,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> SynthesizedCodexEndpoint {
    let mut extra_args = Vec::new();
    let mut env = Vec::new();

    let Ok(base_url) = validate_endpoint_base_url(&endpoint.base_url) else {
        return SynthesizedCodexEndpoint::default();
    };

    let slug = codex_provider_slug(&endpoint.id);
    let wire_api = match endpoint.wire_api {
        ProviderEndpointWireApi::Responses => "responses",
    };

    let push_c = |args: &mut Vec<String>, key: String, val: &str| {
        args.push("-c".to_string());
        args.push(format!("{key}={}", toml_string_literal(val)));
    };

    push_c(&mut extra_args, "model_provider".to_string(), &slug);
    push_c(
        &mut extra_args,
        format!("model_providers.{slug}.name"),
        &endpoint.name,
    );
    push_c(
        &mut extra_args,
        format!("model_providers.{slug}.base_url"),
        &base_url,
    );
    push_c(
        &mut extra_args,
        format!("model_providers.{slug}.wire_api"),
        wire_api,
    );

    match endpoint.key_source {
        ProviderEndpointKeySource::Keychain => {
            if is_remote {
                warn!(
                    provider_id = %provider_id,
                    endpoint_id = %endpoint.id,
                    "Keychain secret source is not forwarded over SSH argv; configure envVar on remote hosts"
                );
            } else {
                push_c(
                    &mut extra_args,
                    format!("model_providers.{slug}.env_key"),
                    CODEX_KEYCHAIN_ENV_KEY,
                );
                match read_endpoint_secret(
                    Arc::clone(secret_store),
                    provider_id.to_string(),
                    endpoint.id.clone(),
                )
                .await
                {
                    Ok(Some(secret)) => env.push((CODEX_KEYCHAIN_ENV_KEY.to_string(), secret)),
                    Ok(None) => {}
                    Err(err) => {
                        warn!(
                            provider_id = %provider_id,
                            endpoint_id = %endpoint.id,
                            error = %err.message,
                            "Unable to read Codex endpoint secret from OS Keychain"
                        );
                    }
                }
            }
        }
        ProviderEndpointKeySource::EnvVar => {
            if let Some(var_name) = endpoint
                .env_var_name
                .as_deref()
                .filter(|name| is_valid_env_var_name(name))
            {
                push_c(
                    &mut extra_args,
                    format!("model_providers.{slug}.env_key"),
                    var_name,
                );
            }
        }
        ProviderEndpointKeySource::None => {}
    }

    if let Some(model) = endpoint
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        push_c(&mut extra_args, "model".to_string(), model);
    }

    SynthesizedCodexEndpoint {
        extra_args,
        env,
        custom_models: collect_endpoint_models(endpoint),
        endpoint_label: endpoint.name.clone(),
    }
}

fn find_env_value(env: &[(String, String)], key: &str) -> Option<String> {
    env.iter()
        .rev()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case(key)
            } else {
                k == key
            }
        })
        .map(|(_, v)| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Builds ordered `/models` discovery URL candidates for `base_url`.
pub fn candidate_models_urls(base_url: &str) -> Vec<String> {
    let trimmed = base_url.trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("/models") {
        return vec![trimmed.to_string()];
    }
    if lower.ends_with("/v1")
        || lower.ends_with("/v1beta")
        || lower.ends_with("/v2")
        || lower.ends_with("/v3")
        || lower.ends_with("/v4")
    {
        return vec![format!("{trimmed}/models")];
    }
    vec![format!("{trimmed}/v1/models"), format!("{trimmed}/models")]
}

/// Parses OpenAI/Anthropic-compatible `/models` JSON payloads into deduplicated model IDs.
pub fn parse_models_response_body(body: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let items: Option<&[Value]> = val
        .get("data")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .or_else(|| {
            val.get("models")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
        })
        .or_else(|| val.as_array().map(Vec::as_slice));

    let Some(items) = items else {
        return Vec::new();
    };

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let candidate = item
            .as_str()
            .or_else(|| item.get("id").and_then(Value::as_str))
            .or_else(|| item.get("name").and_then(Value::as_str))
            .or_else(|| item.get("model").and_then(Value::as_str));
        let Some(raw_id) = candidate else {
            continue;
        };
        let trimmed = raw_id.trim();
        let cleaned = trimmed.strip_prefix("models/").unwrap_or(trimmed);
        if cleaned.is_empty() || cleaned.chars().any(char::is_control) {
            continue;
        }
        if seen.insert(cleaned.to_ascii_lowercase()) {
            out.push(cleaned.to_string());
            if out.len() >= MAX_MODELS_PER_ENDPOINT {
                break;
            }
        }
    }
    out
}

fn url_origin_key(raw_url: &str) -> Option<(String, String, Option<u16>)> {
    let parsed = Url::parse(raw_url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    Some((
        parsed.scheme().to_ascii_lowercase(),
        host,
        parsed.port_or_known_default(),
    ))
}

async fn read_bounded_response_text(
    mut resp: reqwest::Response,
) -> std::result::Result<String, String> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|err| err.to_string())? {
        if buf.len().saturating_add(chunk.len()) > MAX_RESPONSE_BODY_BYTES {
            return Err(format!(
                "网关响应体超过安全上限（{} MiB），已中止读取。",
                MAX_RESPONSE_BODY_BYTES / (1024 * 1024)
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Tests gateway connectivity and discovers available models from `/models`.
///
/// Strictly in-memory: never writes `api_key_override` to disk or logs secrets.
pub async fn test_provider_endpoint(
    request: &ProviderEndpointTestRequest,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> Result<ProviderEndpointTestResult> {
    test_provider_endpoint_with_origin_guard(request, None, secret_store).await
}

/// Tests gateway connectivity while preventing cross-origin Keychain secret exfiltration:
/// when `api_key_override` is absent and `key_source == Keychain`, `persisted_base_url`
/// (if provided) MUST share the exact same `(scheme, host, port)` origin as `request.endpoint.base_url`.
pub async fn test_provider_endpoint_with_origin_guard(
    request: &ProviderEndpointTestRequest,
    persisted_base_url: Option<&str>,
    secret_store: &Arc<dyn EndpointSecretStore>,
) -> Result<ProviderEndpointTestResult> {
    let endpoint_id = validate_endpoint_id(&request.endpoint.id)?;
    let base_url = validate_endpoint_base_url(&request.endpoint.base_url)?;
    let is_claude = is_claude_provider_id(&request.provider_id);
    let is_remote =
        parse_auth_provider(&request.provider_id).is_some_and(|p| p.ssh_host_id.is_some());

    // Resolve credential in memory (override > keychain > local env var).
    let api_key: Option<String> = match request
        .api_key_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(override_key) => Some(override_key.to_string()),
        None => match request.endpoint.key_source {
            ProviderEndpointKeySource::Keychain => {
                if is_remote {
                    None
                } else {
                    if let Some(saved_url) = persisted_base_url
                        && url_origin_key(saved_url) != url_origin_key(&base_url)
                    {
                        return Ok(ProviderEndpointTestResult {
                            ok: false,
                            latency_ms: 0,
                            status_code: None,
                            models: Vec::new(),
                            message: "网关地址已变更为不同域名/端口，出于安全考虑已禁止复用旧密钥链凭据，请重新填入新 API Key 或先保存。".to_string(),
                        });
                    }
                    read_endpoint_secret(
                        Arc::clone(secret_store),
                        request.provider_id.clone(),
                        endpoint_id,
                    )
                    .await?
                }
            }
            ProviderEndpointKeySource::EnvVar => request
                .endpoint
                .env_var_name
                .as_deref()
                .filter(|name| is_valid_env_var_name(name))
                .and_then(|name| std::env::var(name).ok())
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            ProviderEndpointKeySource::None => None,
        },
    };

    if api_key.is_none() && request.endpoint.key_source != ProviderEndpointKeySource::None {
        let hint = match request.endpoint.key_source {
            ProviderEndpointKeySource::Keychain => {
                "尚未配置 API Key，请先输入 API Key 或保存到系统密钥链后再测试。"
            }
            ProviderEndpointKeySource::EnvVar => {
                if is_remote {
                    "远端环境变量无法从本机直接读取，请在测试时临时填入 API Key（不会保存）或在远端验证。"
                } else {
                    "本机未检测到指定的环境变量，请确认环境变量已设置后再测试。"
                }
            }
            ProviderEndpointKeySource::None => unreachable!(),
        };
        return Ok(ProviderEndpointTestResult {
            ok: false,
            latency_ms: 0,
            status_code: None,
            models: Vec::new(),
            message: hint.to_string(),
        });
    }

    let client = HTTP.as_ref().map_err(|err| {
        BraidError::new(
            BraidError::INTERNAL,
            format!("初始化 HTTP 客户端失败：{err}"),
        )
    })?;

    let urls = candidate_models_urls(&base_url);
    let started = Instant::now();
    let mut last_status: Option<u16> = None;
    let mut last_body_snippet = String::new();

    for (idx, url) in urls.iter().enumerate() {
        let mut req = client
            .get(url)
            .header(reqwest::header::ACCEPT, "application/json");
        if is_claude {
            req = req.header("anthropic-version", "2023-06-01");
            if let Some(key) = api_key.as_deref() {
                match request.endpoint.auth_header {
                    ProviderEndpointAuthHeader::ApiKey => {
                        req = req.header("x-api-key", key);
                    }
                    ProviderEndpointAuthHeader::AuthToken => {
                        req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"));
                    }
                }
            }
        } else if let Some(key) = api_key.as_deref() {
            req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {key}"));
        }

        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                return Ok(ProviderEndpointTestResult {
                    ok: false,
                    latency_ms,
                    status_code: None,
                    models: Vec::new(),
                    message: format!("无法连接到网关：{err}"),
                });
            }
        };

        let status = resp.status();
        let status_code = status.as_u16();
        let latency_ms = started.elapsed().as_millis() as u64;

        if status.is_redirection() {
            return Ok(ProviderEndpointTestResult {
                ok: false,
                latency_ms,
                status_code: Some(status_code),
                models: Vec::new(),
                message: format!(
                    "网关返回重定向（HTTP {status_code}），出于密钥防泄露安全策略不自动跟随跳转，请直接填写最终网关地址。"
                ),
            });
        }

        let body = match read_bounded_response_text(resp).await {
            Ok(text) => text,
            Err(msg) => {
                return Ok(ProviderEndpointTestResult {
                    ok: false,
                    latency_ms,
                    status_code: Some(status_code),
                    models: Vec::new(),
                    message: msg,
                });
            }
        };

        if status.is_success() {
            let models = parse_models_response_body(&body);
            let message = if models.is_empty() {
                format!(
                    "连接成功（HTTP {status_code}，{latency_ms}ms），但未返回模型列表，可手动填写模型 ID。"
                )
            } else {
                format!(
                    "连接成功（HTTP {status_code}，{latency_ms}ms），已拉取 {} 个可用模型。",
                    models.len()
                )
            };
            return Ok(ProviderEndpointTestResult {
                ok: true,
                latency_ms,
                status_code: Some(status_code),
                models,
                message,
            });
        }

        // If the first URL returned 404 and we have a fallback candidate (e.g. `/v1/models` -> `/models`), try it.
        if status_code == 404 && idx + 1 < urls.len() {
            last_status = Some(status_code);
            last_body_snippet = truncate_error_body(&body);
            continue;
        }

        last_status = Some(status_code);
        last_body_snippet = truncate_error_body(&body);
        break;
    }

    let latency_ms = started.elapsed().as_millis() as u64;
    let message = match last_status {
        Some(401 | 403) => format!(
            "鉴权失败（HTTP {}），请检查 API Key 或认证头格式。",
            last_status.unwrap_or(401)
        ),
        Some(404 | 405) => format!(
            "网关可达但未提供 `/models` 列表接口（HTTP {}），可跳过拉取并手动填写模型 ID。",
            last_status.unwrap_or(404)
        ),
        Some(code) if !last_body_snippet.is_empty() => {
            format!("网关返回异常（HTTP {code}）：{last_body_snippet}")
        }
        Some(code) => format!("网关返回异常（HTTP {code}）。"),
        None => "未能收到网关响应。".to_string(),
    };

    Ok(ProviderEndpointTestResult {
        ok: false,
        latency_ms,
        status_code: last_status,
        models: Vec::new(),
        message,
    })
}

fn truncate_error_body(body: &str) -> String {
    let single_line: String = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out: String = single_line.chars().take(MAX_ERROR_SNIPPET_CHARS).collect();
    if single_line.chars().count() > MAX_ERROR_SNIPPET_CHARS {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn sample_claude_endpoint() -> ProviderEndpointProfile {
        ProviderEndpointProfile {
            id: "ep-deepseek".into(),
            name: "DeepSeek 官方".into(),
            preset: Some("deepseek".into()),
            base_url: "https://api.deepseek.com/anthropic/".into(),
            key_source: ProviderEndpointKeySource::Keychain,
            env_var_name: None,
            auth_header: ProviderEndpointAuthHeader::AuthToken,
            wire_api: ProviderEndpointWireApi::Responses,
            default_model: Some("deepseek-chat".into()),
            models: vec!["deepseek-chat".into(), "deepseek-reasoner".into()],
            model_mapping: Some(ProviderEndpointModelMapping {
                sonnet: Some("deepseek-chat".into()),
                opus: Some("deepseek-reasoner".into()),
                haiku: None,
            }),
            disable_nonessential_traffic: true,
        }
    }

    #[test]
    fn validates_urls_and_sanitizes_endpoint_profiles() {
        assert_eq!(
            validate_endpoint_base_url("https://api.deepseek.com/anthropic/").unwrap(),
            "https://api.deepseek.com/anthropic"
        );
        assert!(validate_endpoint_base_url("ftp://example.com").is_err());
        assert!(validate_endpoint_base_url("https://user:pass@example.com/v1").is_err());
        assert!(validate_endpoint_base_url("https://example.com/v1?foo=bar").is_err());

        let sanitized = sanitize_endpoint_profile(sample_claude_endpoint()).unwrap();
        assert_eq!(sanitized.base_url, "https://api.deepseek.com/anthropic");
        assert_eq!(
            collect_endpoint_models(&sanitized),
            vec!["deepseek-chat", "deepseek-reasoner"]
        );
        assert_eq!(
            codex_provider_slug("ep-My_Gateway-1"),
            "braid_ep_ep_my_gateway_1"
        );
    }

    #[tokio::test]
    async fn synthesizes_claude_and_codex_endpoints_with_keychain_and_remote_env_indirection() {
        let store: Arc<dyn EndpointSecretStore> = Arc::new(MemorySecretStore::new());
        save_endpoint_secret(
            Arc::clone(&store),
            "claude".into(),
            "ep-deepseek".into(),
            "sk-local-claude-secret".into(),
        )
        .await
        .unwrap();

        let claude_ep = sanitize_endpoint_profile(sample_claude_endpoint()).unwrap();
        let synth = synthesize_claude_endpoint("claude", &claude_ep, false, &[], &store).await;
        assert!(synth.env.contains(&(
            "ANTHROPIC_BASE_URL".into(),
            "https://api.deepseek.com/anthropic".into()
        )));
        assert!(synth.env.contains(&(
            "ANTHROPIC_AUTH_TOKEN".into(),
            "sk-local-claude-secret".into()
        )));
        assert!(synth.env_remove.contains(&"ANTHROPIC_API_KEY".to_string()));
        assert!(synth.env.contains(&(
            "ANTHROPIC_DEFAULT_HAIKU_MODEL".into(),
            "deepseek-chat".into()
        )));
        assert!(synth.env.contains(&(
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
            "1".into()
        )));

        // Remote SSH Claude with EnvVar indirection must NOT put secret values into `env`!
        let mut remote_ep = claude_ep.clone();
        remote_ep.key_source = ProviderEndpointKeySource::EnvVar;
        remote_ep.env_var_name = Some("DEEPSEEK_API_KEY".into());
        let remote_synth =
            synthesize_claude_endpoint("ssh:dev:claude", &remote_ep, true, &[], &store).await;
        assert_eq!(
            remote_synth.remote_env_aliases,
            vec![("ANTHROPIC_AUTH_TOKEN".into(), "DEEPSEEK_API_KEY".into())]
        );
        assert!(
            !remote_synth
                .env
                .iter()
                .any(|(k, _)| k == "ANTHROPIC_AUTH_TOKEN")
        );

        // Local Codex with Keychain produces safe `-c` overrides and ephemeral env key.
        save_endpoint_secret(
            Arc::clone(&store),
            "codex".into(),
            "ep-deepseek".into(),
            "sk-local-codex-secret".into(),
        )
        .await
        .unwrap();
        let codex_synth = synthesize_codex_endpoint("codex", &claude_ep, false, &store).await;
        assert!(
            codex_synth
                .extra_args
                .contains(&"model_provider=\"braid_ep_ep_deepseek\"".into())
        );
        assert!(
            codex_synth
                .extra_args
                .contains(&"model_providers.braid_ep_ep_deepseek.wire_api=\"responses\"".into())
        );
        assert!(codex_synth.extra_args.contains(&format!(
            "model_providers.braid_ep_ep_deepseek.env_key=\"{CODEX_KEYCHAIN_ENV_KEY}\""
        )));
        assert_eq!(
            codex_synth.env,
            vec![(
                CODEX_KEYCHAIN_ENV_KEY.into(),
                "sk-local-codex-secret".into()
            )]
        );
    }

    #[tokio::test]
    async fn test_provider_endpoint_discovers_models_from_local_http_server() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).await.unwrap();
            let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(req_text.contains("GET /v1/models HTTP/1.1"));
            assert!(
                req_text.contains("authorization: Bearer sk-test-override")
                    || req_text.contains("Authorization: Bearer sk-test-override")
            );
            let body = r#"{"data":[{"id":"deepseek-chat"},{"id":"deepseek-reasoner"},{"id":"deepseek-chat"}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).await.unwrap();
        });

        let store: Arc<dyn EndpointSecretStore> = Arc::new(MemorySecretStore::new());
        let req = ProviderEndpointTestRequest {
            provider_id: "codex".into(),
            endpoint: ProviderEndpointProfile {
                id: "ep-test".into(),
                name: "Local Test".into(),
                preset: None,
                base_url: format!("http://{addr}/v1"),
                key_source: ProviderEndpointKeySource::Keychain,
                env_var_name: None,
                auth_header: ProviderEndpointAuthHeader::AuthToken,
                wire_api: ProviderEndpointWireApi::Responses,
                default_model: None,
                models: Vec::new(),
                model_mapping: None,
                disable_nonessential_traffic: true,
            },
            api_key_override: Some("sk-test-override".into()),
        };

        let result = test_provider_endpoint(&req, &store).await.unwrap();
        server.await.unwrap();
        assert!(result.ok, "unexpected failure: {}", result.message);
        assert_eq!(result.status_code, Some(200));
        assert_eq!(result.models, vec!["deepseek-chat", "deepseek-reasoner"]);
    }

    #[tokio::test]
    async fn blocks_http_redirects_oversized_bodies_and_cross_origin_keychain_reuse() {
        // 1. Redacted Debug on ProviderEndpointTestRequest never leaks api_key_override.
        let store: Arc<dyn EndpointSecretStore> = Arc::new(MemorySecretStore::new());
        save_endpoint_secret(
            Arc::clone(&store),
            "claude".into(),
            "ep-redirect".into(),
            "sk-top-secret-keychain".into(),
        )
        .await
        .unwrap();

        let debug_req = ProviderEndpointTestRequest {
            provider_id: "claude".into(),
            endpoint: sample_claude_endpoint(),
            api_key_override: Some("sk-override-never-print".into()),
        };
        let dbg = format!("{debug_req:?}");
        assert!(!dbg.contains("sk-override-never-print"));
        assert!(dbg.contains("[REDACTED]"));

        // 2. B4: HTTP 302 redirect is rejected outright without following or leaking `x-api-key`.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf).await.unwrap();
            let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            stream.write_all(resp.as_bytes()).await.unwrap();
        });
        let mut ep = sample_claude_endpoint();
        ep.id = "ep-redirect".into();
        ep.base_url = format!("http://{addr}/v1");
        ep.auth_header = ProviderEndpointAuthHeader::ApiKey;
        let redirect_req = ProviderEndpointTestRequest {
            provider_id: "claude".into(),
            endpoint: ep.clone(),
            api_key_override: Some("sk-secret-header".into()),
        };
        let res = test_provider_endpoint_with_origin_guard(&redirect_req, None, &store)
            .await
            .unwrap();
        server.await.unwrap();
        assert!(!res.ok);
        assert_eq!(res.status_code, Some(302));

        // 3. B4: Cross-origin Keychain reuse is blocked when base_url origin differs from persisted profile.
        let cross_origin_req = ProviderEndpointTestRequest {
            provider_id: "claude".into(),
            endpoint: ep,
            api_key_override: None,
        };
        let origin_res = test_provider_endpoint_with_origin_guard(
            &cross_origin_req,
            Some("https://api.deepseek.com/anthropic"),
            &store,
        )
        .await
        .unwrap();
        assert!(
            !origin_res.ok && origin_res.status_code.is_none(),
            "testing against a different origin must not reuse persisted Keychain secret: {origin_res:?}"
        );
        assert!(origin_res.message.contains("不同域名/端口"));

        // 4. B4: Oversized > 2 MiB response body is rejected by bounded streaming reader.
        let big_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let big_addr = big_listener.local_addr().unwrap();
        let big_server = tokio::spawn(async move {
            let (mut stream, _) = big_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf).await.unwrap();
            let oversized = vec![b'a'; MAX_RESPONSE_BODY_BYTES + 4096];
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                oversized.len()
            );
            let _ = stream.write_all(header.as_bytes()).await;
            let _ = stream.write_all(&oversized).await;
        });
        let mut big_ep = sample_claude_endpoint();
        big_ep.base_url = format!("http://{big_addr}/v1");
        let big_req = ProviderEndpointTestRequest {
            provider_id: "codex".into(),
            endpoint: big_ep,
            api_key_override: Some("sk-big".into()),
        };
        let big_res = test_provider_endpoint_with_origin_guard(&big_req, None, &store)
            .await
            .unwrap();
        let _ = big_server.await;
        assert!(!big_res.ok, "oversized response must not succeed");

        // 5. I6: Missing Keychain secret marks SynthesizedClaudeEndpoint.missing_secret = true.
        let empty_store: Arc<dyn EndpointSecretStore> = Arc::new(MemorySecretStore::new());
        let synth_missing = synthesize_claude_endpoint(
            "claude",
            &sanitize_endpoint_profile(sample_claude_endpoint()).unwrap(),
            false,
            &[],
            &empty_store,
        )
        .await;
        assert!(synth_missing.missing_secret);
    }
}
