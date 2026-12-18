//! Provider registration, capability probing, and TTL-cached model discovery.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use braid_protocol::{
    ModelInfo, ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus, ProviderUsage,
    SlashCommand,
};
use futures::future::join_all;
use parking_lot::RwLock;
use tokio::sync::{OwnedRwLockReadGuard, RwLock as AsyncRwLock, broadcast};

use crate::error::{BraidError, Result};
use crate::event_bus::CoreEvent;
use crate::provider::Provider;

/// Default TTL (10 minutes) for cached probe results and model lists.
pub const DEFAULT_CACHE_TTL: Duration = Duration::from_secs(10 * 60);

#[derive(Clone)]
struct CachedEntry<T> {
    value: T,
    fetched_at: Instant,
}

impl<T> CachedEntry<T> {
    fn is_fresh(&self, ttl: Duration) -> bool {
        self.fetched_at.elapsed() < ttl
    }
}

type CommandsCacheMap = HashMap<(ProviderId, String), CachedEntry<Vec<SlashCommand>>>;

/// Manages registered [`Provider`] adapters and caches probe/model/command metadata.
pub struct ProviderRegistry {
    providers: RwLock<Vec<(ProviderId, Arc<dyn Provider>)>>,
    disabled: RwLock<HashSet<ProviderId>>,
    config_generation: AtomicU64,
    probe_cache: RwLock<HashMap<ProviderId, CachedEntry<ProviderInfo>>>,
    models_cache: RwLock<HashMap<ProviderId, CachedEntry<Vec<ModelInfo>>>>,
    commands_cache: RwLock<CommandsCacheMap>,
    activity: RwLock<HashMap<ProviderId, Arc<AsyncRwLock<()>>>>,
    events_tx: broadcast::Sender<CoreEvent>,
    cache_ttl: Duration,
}

impl ProviderRegistry {
    /// Creates a registry with the default 10-minute cache TTL.
    pub fn new(events_tx: broadcast::Sender<CoreEvent>) -> Self {
        Self::with_cache_ttl(events_tx, DEFAULT_CACHE_TTL)
    }

    /// Creates a registry with a custom cache TTL (useful in tests).
    pub fn with_cache_ttl(events_tx: broadcast::Sender<CoreEvent>, cache_ttl: Duration) -> Self {
        Self {
            providers: RwLock::new(Vec::new()),
            disabled: RwLock::new(HashSet::new()),
            config_generation: AtomicU64::new(0),
            probe_cache: RwLock::new(HashMap::new()),
            models_cache: RwLock::new(HashMap::new()),
            commands_cache: RwLock::new(HashMap::new()),
            activity: RwLock::new(HashMap::new()),
            events_tx,
            cache_ttl,
        }
    }

    /// Registers or replaces a provider adapter and clears stale cache entries for its ID.
    pub fn register(&self, provider: Arc<dyn Provider>) {
        let id = provider.id();
        let _config = self.disabled.write();
        {
            let mut list = self.providers.write();
            if let Some(existing) = list.iter_mut().find(|(existing_id, _)| existing_id == &id) {
                existing.1 = provider;
            } else {
                list.push((id.clone(), provider));
            }
        }
        self.invalidate(&id);
    }

    /// Unregisters a provider and invalidates its cached metadata.
    pub fn unregister(&self, id: &str) {
        let mut disabled = self.disabled.write();
        self.providers
            .write()
            .retain(|(provider_id, _)| provider_id != id);
        disabled.remove(id);
        self.invalidate(id);
    }

    /// Returns a registered provider by ID.
    pub fn get(&self, provider_id: &str) -> Result<Arc<dyn Provider>> {
        self.ensure_enabled(provider_id)?;
        self.get_registered(provider_id)
    }

    fn get_registered(&self, provider_id: &str) -> Result<Arc<dyn Provider>> {
        self.providers
            .read()
            .iter()
            .find(|(id, _)| id == provider_id)
            .map(|(_, provider)| Arc::clone(provider))
            .ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("Provider '{provider_id}' not found"),
                )
            })
    }

    /// Updates availability and invalidates metadata whenever the setting changes.
    pub fn set_enabled(&self, provider_id: &str, enabled: bool) {
        let mut disabled = self.disabled.write();
        let changed = if enabled {
            disabled.remove(provider_id)
        } else {
            disabled.insert(provider_id.to_owned())
        };
        if !changed {
            return;
        }
        self.invalidate(provider_id);
        if !enabled && let Ok(provider) = self.get_registered(provider_id) {
            let _ = self
                .events_tx
                .send(CoreEvent::ProviderUpdated(disabled_info(
                    provider_id,
                    provider.as_ref(),
                )));
        }
    }

    /// Returns whether the user has enabled this provider.
    pub fn is_enabled(&self, provider_id: &str) -> bool {
        !self.disabled.read().contains(provider_id)
    }

    pub(crate) fn ensure_enabled(&self, provider_id: &str) -> Result<()> {
        if !self.is_enabled(provider_id) {
            return Err(BraidError::new(
                BraidError::CONFLICT,
                "该 Provider 已在设置中停用，请先在设置 → Providers 中启用。",
            ));
        }
        Ok(())
    }

    pub(crate) fn activity_lock(&self, id: &str) -> Arc<AsyncRwLock<()>> {
        if let Some(lock) = self.activity.read().get(id) {
            return Arc::clone(lock);
        }
        Arc::clone(self.activity.write().entry(id.to_owned()).or_default())
    }

    /// Serializes replacement with task starts and metadata requests for this provider.
    pub async fn lock_for_replacement(&self, id: &str) -> tokio::sync::OwnedRwLockWriteGuard<()> {
        self.activity_lock(id).write_owned().await
    }

    pub(crate) fn try_activity(&self, id: &str) -> Result<OwnedRwLockReadGuard<()>> {
        self.activity_lock(id)
            .try_read_owned()
            .map_err(|_| BraidError::new(BraidError::CONFLICT, "正在更新中，请稍候。"))
    }

    /// Lists all registered providers, reusing fresh probe results within the TTL
    /// and probing stale entries concurrently.
    pub async fn list(&self) -> Vec<ProviderInfo> {
        let snapshot = self.providers.read().clone();
        let futures = snapshot.into_iter().map(|(id, provider)| async move {
            if let Some(cached) = self.fresh_probe(&id) {
                return Some(cached);
            }
            let Ok(_activity) = self.try_activity(&id) else {
                return Some(
                    self.probe_cache
                        .read()
                        .get(&id)
                        .map(|entry| entry.value.clone())
                        .unwrap_or_else(|| ProviderInfo {
                            status: ProviderStatus::Checking,
                            status_detail: None,
                            ..disabled_info(&id, provider.as_ref())
                        }),
                );
            };
            let provider = self.get_registered(&id).ok()?;
            Some(self.probe_provider(&id, provider, false).await)
        });
        join_all(futures).await.into_iter().flatten().collect()
    }

    /// Selects registered local adapters that implement the import protocol.
    pub(crate) fn external_session_providers(&self) -> Vec<String> {
        self.providers
            .read()
            .iter()
            .filter(|(_, provider)| provider.supports_external_sessions())
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// Forces a fresh probe of the given provider and broadcasts [`CoreEvent::ProviderUpdated`]
    /// if the provider state changed.
    pub async fn probe(&self, provider_id: &str) -> Result<ProviderInfo> {
        let _activity = self.try_activity(provider_id)?;
        let provider = self.get_registered(provider_id)?;
        Ok(self.probe_provider(provider_id, provider, false).await)
    }

    /// Probes a registered provider directly without consulting `disabled`, used when
    /// re-checking an auto-disabled uninstalled built-in on explicit user reprobe.
    pub(crate) async fn probe_unfiltered(&self, provider_id: &str) -> Result<ProviderInfo> {
        let _activity = self.try_activity(provider_id)?;
        let provider = self.get_registered(provider_id)?;
        Ok(provider.probe().await)
    }

    /// Returns the synthetic disabled [`ProviderInfo`] for a registered provider.
    pub(crate) fn disabled_info_for(&self, provider_id: &str) -> Option<ProviderInfo> {
        self.get_registered(provider_id)
            .ok()
            .map(|provider| disabled_info(provider_id, provider.as_ref()))
    }

    /// Stores a fresh probe result in the cache and broadcasts `ProviderUpdated` if changed.
    pub(crate) fn record_probe_result(&self, provider_id: &str, info: ProviderInfo) {
        let changed = {
            let mut cache = self.probe_cache.write();
            let prev = cache.insert(
                provider_id.to_owned(),
                CachedEntry {
                    value: info.clone(),
                    fetched_at: Instant::now(),
                },
            );
            prev.map(|entry| entry.value) != Some(info.clone())
        };
        if changed {
            let _ = self.events_tx.send(CoreEvent::ProviderUpdated(info));
        }
    }

    /// Returns a fresh cached [`ProviderInfo`] for `provider_id` if available, otherwise probes
    /// once and populates the cache.
    pub async fn cached_or_probe(&self, provider_id: &str) -> Result<ProviderInfo> {
        let _activity = self.try_activity(provider_id)?;
        self.cached_or_probe_under_guard(provider_id).await
    }

    pub(crate) async fn cached_or_probe_under_guard(
        &self,
        provider_id: &str,
    ) -> Result<ProviderInfo> {
        if let Some(cached) = self.fresh_probe(provider_id) {
            return Ok(cached);
        }
        let provider = self.get_registered(provider_id)?;
        Ok(self.probe_provider(provider_id, provider, false).await)
    }

    pub(crate) async fn refresh_after_update(
        &self,
        provider_id: &str,
        provider: Arc<dyn Provider>,
    ) -> ProviderInfo {
        {
            let _config = self.disabled.write();
            self.invalidate(provider_id);
        }
        self.probe_provider(provider_id, provider, true).await
    }

    /// Returns available models for the provider, using the 10-minute cache unless `refresh` is set.
    pub async fn list_models(&self, provider_id: &str, refresh: bool) -> Result<Vec<ModelInfo>> {
        let _activity = self.try_activity(provider_id)?;
        let provider = self.get_registered(provider_id)?;
        let Some(generation) = self.enabled_generation(provider_id) else {
            return Ok(Vec::new());
        };
        if !refresh && let Some(cached) = self.fresh_models(provider_id) {
            return Ok(cached);
        }

        let models = if refresh {
            provider.list_models_fresh().await
        } else {
            provider.list_models().await
        };
        let disabled = self.disabled.read();
        if disabled.contains(provider_id) {
            return Ok(Vec::new());
        }
        let models = models?;
        if self.config_generation.load(Ordering::Relaxed) == generation {
            self.models_cache.write().insert(
                provider_id.to_owned(),
                CachedEntry {
                    value: models.clone(),
                    fetched_at: Instant::now(),
                },
            );
        }
        Ok(models)
    }

    /// Fetches live usage metrics for a provider when supported.
    pub async fn usage(&self, provider_id: &str) -> Result<Option<ProviderUsage>> {
        let provider = self.get_registered(provider_id)?;
        let _activity = self.try_activity(provider_id)?;
        if !self.is_enabled(provider_id) {
            return Ok(None);
        }
        let usage = provider.usage().await;
        if self.is_enabled(provider_id) {
            usage
        } else {
            Ok(None)
        }
    }

    // Called with the configuration write lock held so in-flight probes cannot restore old caches.
    fn invalidate(&self, provider_id: &str) {
        self.config_generation.fetch_add(1, Ordering::Relaxed);
        self.probe_cache.write().remove(provider_id);
        self.models_cache.write().remove(provider_id);
        self.commands_cache
            .write()
            .retain(|(id, _), _| id != provider_id);
    }

    fn enabled_generation(&self, provider_id: &str) -> Option<u64> {
        let disabled = self.disabled.read();
        (!disabled.contains(provider_id)).then(|| self.config_generation.load(Ordering::Relaxed))
    }

    /// Returns available slash commands for `(provider_id, cwd)`, using the 10-minute
    /// TTL cache and falling back to [`Provider::list_commands`].
    pub async fn list_commands(
        &self,
        provider_id: &str,
        cwd: Option<&Path>,
    ) -> Result<Vec<SlashCommand>> {
        let _activity = self.try_activity(provider_id)?;
        let provider = self.get_registered(provider_id)?;
        let Some(generation) = self.enabled_generation(provider_id) else {
            return Ok(Vec::new());
        };
        let cwd_key = normalize_cwd_cache_key(provider_id, cwd);
        if let Some(cached) = self.fresh_commands(provider_id, &cwd_key) {
            return Ok(cached);
        }

        let commands = provider.list_commands(cwd).await;
        let disabled = self.disabled.read();
        if disabled.contains(provider_id) {
            return Ok(Vec::new());
        }
        let commands = commands?;
        if !commands.is_empty() && self.config_generation.load(Ordering::Relaxed) == generation {
            self.commands_cache.write().insert(
                (provider_id.to_owned(), cwd_key),
                CachedEntry {
                    value: commands.clone(),
                    fetched_at: Instant::now(),
                },
            );
        }
        Ok(commands)
    }

    /// Hot-updates the `(provider_id, cwd)` slash-command cache when an active session
    /// reports [`braid_protocol::TaskEvent::CommandsAvailable`].
    pub fn update_commands_cache(
        &self,
        provider_id: &str,
        cwd: Option<&Path>,
        commands: Vec<SlashCommand>,
    ) {
        if commands.is_empty() {
            return;
        }
        let cwd_key = normalize_cwd_cache_key(provider_id, cwd);
        self.commands_cache.write().insert(
            (provider_id.to_owned(), cwd_key),
            CachedEntry {
                value: commands,
                fetched_at: Instant::now(),
            },
        );
    }

    fn fresh_probe(&self, provider_id: &str) -> Option<ProviderInfo> {
        let disabled = self.disabled.read();
        if disabled.contains(provider_id) {
            return None;
        }
        self.fresh_cached_result(provider_id)
    }

    fn fresh_cached_result(&self, provider_id: &str) -> Option<ProviderInfo> {
        let cache = self.probe_cache.read();
        cache
            .get(provider_id)
            .filter(|entry| entry.is_fresh(self.cache_ttl))
            .map(|entry| entry.value.clone())
    }

    fn fresh_models(&self, provider_id: &str) -> Option<Vec<ModelInfo>> {
        let cache = self.models_cache.read();
        cache
            .get(provider_id)
            .filter(|entry| entry.is_fresh(self.cache_ttl))
            .map(|entry| entry.value.clone())
    }

    fn fresh_commands(&self, provider_id: &str, cwd_key: &str) -> Option<Vec<SlashCommand>> {
        let cache = self.commands_cache.read();
        cache
            .get(&(provider_id.to_owned(), cwd_key.to_owned()))
            .filter(|entry| entry.is_fresh(self.cache_ttl))
            .map(|entry| entry.value.clone())
    }

    async fn probe_provider(
        &self,
        provider_id: &str,
        provider: Arc<dyn Provider>,
        after_update: bool,
    ) -> ProviderInfo {
        let Some(generation) = self.enabled_generation(provider_id) else {
            return disabled_info(provider_id, provider.as_ref());
        };
        let info = provider.probe().await;
        let disabled = self.disabled.read();
        if disabled.contains(provider_id) {
            return disabled_info(provider_id, provider.as_ref());
        }
        if !after_update && self.config_generation.load(Ordering::Relaxed) != generation {
            return self.fresh_cached_result(provider_id).unwrap_or(info);
        }
        let changed = {
            let mut cache = self.probe_cache.write();
            let prev = cache.insert(
                provider_id.to_owned(),
                CachedEntry {
                    value: info.clone(),
                    fetched_at: Instant::now(),
                },
            );
            prev.map(|entry| entry.value) != Some(info.clone())
        };
        if changed {
            let _ = self
                .events_tx
                .send(CoreEvent::ProviderUpdated(info.clone()));
        }
        info
    }
}

fn disabled_info(provider_id: &str, provider: &dyn Provider) -> ProviderInfo {
    ProviderInfo {
        id: provider_id.to_owned(),
        display_name: provider.display_name().to_owned(),
        status: ProviderStatus::NotInstalled,
        version: None,
        executable: None,
        capabilities: ProviderCapabilities {
            load_session: false,
            set_model: false,
            set_mode: false,
            images: false,
            slash_commands: false,
            plan: false,
            usage: false,
        },
        status_detail: Some("已停用".into()),
    }
}

fn normalize_cwd_cache_key(provider_id: &str, cwd: Option<&Path>) -> String {
    if let Some(path) = cwd.filter(|_| crate::ssh::provider_host(provider_id).is_some()) {
        return crate::ssh::normalize_posix_path(&path.to_string_lossy());
    }

    match cwd {
        Some(path) => {
            let trimmed = path.to_string_lossy().trim().to_owned();
            if cfg!(windows) {
                trimmed.to_ascii_lowercase()
            } else {
                trimmed
            }
        }
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize};

    use async_trait::async_trait;
    use braid_protocol::Effort;

    use super::*;
    use crate::provider::{EventSink, ProviderSession, SessionSpec};

    struct CacheAwareProvider {
        cached_calls: AtomicUsize,
        fresh_calls: AtomicUsize,
        cached_models: RwLock<Vec<ModelInfo>>,
        fresh_models: RwLock<Vec<ModelInfo>>,
        fail_fresh: AtomicBool,
    }

    impl CacheAwareProvider {
        fn new(initial: Vec<ModelInfo>, fresh: Vec<ModelInfo>) -> Self {
            Self {
                cached_calls: AtomicUsize::new(0),
                fresh_calls: AtomicUsize::new(0),
                cached_models: RwLock::new(initial),
                fresh_models: RwLock::new(fresh),
                fail_fresh: AtomicBool::new(false),
            }
        }
    }

    #[async_trait]
    impl Provider for CacheAwareProvider {
        fn id(&self) -> ProviderId {
            "test-provider".into()
        }

        fn display_name(&self) -> &str {
            "Test Provider"
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id(),
                display_name: self.display_name().into(),
                status: ProviderStatus::Ready,
                version: Some("1.0.0".into()),
                executable: None,
                capabilities: ProviderCapabilities {
                    load_session: false,
                    set_model: true,
                    set_mode: false,
                    images: false,
                    slash_commands: false,
                    plan: false,
                    usage: false,
                },
                status_detail: None,
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            self.cached_calls.fetch_add(1, Ordering::Relaxed);
            Ok(self.cached_models.read().clone())
        }

        async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
            self.fresh_calls.fetch_add(1, Ordering::Relaxed);
            if self.fail_fresh.load(Ordering::Relaxed) {
                return Err(BraidError::new(
                    BraidError::PROVIDER_UNAVAILABLE,
                    "fresh model fetch failed",
                ));
            }
            let latest = self.fresh_models.read().clone();
            *self.cached_models.write() = latest.clone();
            Ok(latest)
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            _spec: SessionSpec,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Err(BraidError::not_implemented("start"))
        }

        async fn resume(
            &self,
            _spec: SessionSpec,
            _provider_session_id: &str,
            _sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Err(BraidError::not_implemented("resume"))
        }
    }

    fn sample_model(id: &str, is_default: bool) -> ModelInfo {
        ModelInfo {
            id: id.into(),
            display_name: id.into(),
            efforts: vec![Effort::Medium],
            is_default,
        }
    }

    #[tokio::test]
    async fn list_models_refresh_bypasses_registry_and_provider_cache() {
        let (tx, _rx) = broadcast::channel(16);
        let registry = ProviderRegistry::new(tx);
        let provider = Arc::new(CacheAwareProvider::new(
            vec![sample_model("model-v1", true)],
            vec![
                sample_model("model-v2-a", true),
                sample_model("model-v2-b", false),
            ],
        ));
        registry.register(provider.clone());

        // First non-refresh call populates registry cache via `list_models`.
        let first = registry.list_models("test-provider", false).await.unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, "model-v1");
        assert_eq!(provider.cached_calls.load(Ordering::Relaxed), 1);
        assert_eq!(provider.fresh_calls.load(Ordering::Relaxed), 0);

        // Second non-refresh call hits registry cache without invoking provider again.
        let cached = registry.list_models("test-provider", false).await.unwrap();
        assert_eq!(cached[0].id, "model-v1");
        assert_eq!(provider.cached_calls.load(Ordering::Relaxed), 1);
        assert_eq!(provider.fresh_calls.load(Ordering::Relaxed), 0);

        // `refresh = true` must call `list_models_fresh` and overwrite registry cache.
        let refreshed = registry.list_models("test-provider", true).await.unwrap();
        assert_eq!(refreshed.len(), 2);
        assert_eq!(refreshed[0].id, "model-v2-a");
        assert_eq!(refreshed[1].id, "model-v2-b");
        assert_eq!(provider.cached_calls.load(Ordering::Relaxed), 1);
        assert_eq!(provider.fresh_calls.load(Ordering::Relaxed), 1);

        // Subsequent non-refresh call serves the updated registry cache.
        let after = registry.list_models("test-provider", false).await.unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].id, "model-v2-a");
        assert_eq!(provider.cached_calls.load(Ordering::Relaxed), 1);
        assert_eq!(provider.fresh_calls.load(Ordering::Relaxed), 1);

        // Failed refresh surfaces error without wiping the previous registry cache.
        provider.fail_fresh.store(true, Ordering::Relaxed);
        let err = registry
            .list_models("test-provider", true)
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::PROVIDER_UNAVAILABLE);
        let preserved = registry.list_models("test-provider", false).await.unwrap();
        assert_eq!(preserved.len(), 2);
        assert_eq!(preserved[0].id, "model-v2-a");
    }
}
