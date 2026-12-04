//! Provider registration, capability probing, and TTL-cached model discovery.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use braid_protocol::{ModelInfo, ProviderId, ProviderInfo, ProviderUsage};
use futures::future::join_all;
use parking_lot::RwLock;
use tokio::sync::broadcast;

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

/// Manages registered [`Provider`] adapters and caches probe/model metadata.
pub struct ProviderRegistry {
    providers: RwLock<Vec<(ProviderId, Arc<dyn Provider>)>>,
    probe_cache: RwLock<HashMap<ProviderId, CachedEntry<ProviderInfo>>>,
    models_cache: RwLock<HashMap<ProviderId, CachedEntry<Vec<ModelInfo>>>>,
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
            probe_cache: RwLock::new(HashMap::new()),
            models_cache: RwLock::new(HashMap::new()),
            events_tx,
            cache_ttl,
        }
    }

    /// Registers or replaces a provider adapter and clears stale cache entries for its ID.
    pub fn register(&self, provider: Arc<dyn Provider>) {
        let id = provider.id();
        {
            let mut list = self.providers.write();
            if let Some(existing) = list.iter_mut().find(|(existing_id, _)| existing_id == &id) {
                existing.1 = provider;
            } else {
                list.push((id.clone(), provider));
            }
        }
        self.probe_cache.write().remove(&id);
        self.models_cache.write().remove(&id);
    }

    /// Returns a registered provider by ID.
    pub fn get(&self, provider_id: &str) -> Result<Arc<dyn Provider>> {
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

    /// Lists all registered providers, reusing fresh probe results within the TTL
    /// and probing stale entries concurrently.
    pub async fn list(&self) -> Vec<ProviderInfo> {
        let snapshot = self.providers.read().clone();
        let futures = snapshot.into_iter().map(|(id, provider)| async move {
            if let Some(cached) = self.fresh_probe(&id) {
                return cached;
            }
            self.probe_provider(&id, provider).await
        });
        join_all(futures).await
    }

    /// Forces a fresh probe of the given provider and broadcasts [`CoreEvent::ProviderUpdated`]
    /// if the provider state changed.
    pub async fn probe(&self, provider_id: &str) -> Result<ProviderInfo> {
        let provider = self.get(provider_id)?;
        Ok(self.probe_provider(provider_id, provider).await)
    }

    /// Returns a fresh cached [`ProviderInfo`] for `provider_id` if available, otherwise probes
    /// once and populates the cache.
    pub async fn cached_or_probe(&self, provider_id: &str) -> Result<ProviderInfo> {
        if let Some(cached) = self.fresh_probe(provider_id) {
            return Ok(cached);
        }
        let provider = self.get(provider_id)?;
        Ok(self.probe_provider(provider_id, provider).await)
    }

    /// Returns available models for the provider, using the 10-minute cache unless `refresh` is set.
    pub async fn list_models(&self, provider_id: &str, refresh: bool) -> Result<Vec<ModelInfo>> {
        let provider = self.get(provider_id)?;
        if !refresh && let Some(cached) = self.fresh_models(provider_id) {
            return Ok(cached);
        }

        let models = provider.list_models().await?;
        self.models_cache.write().insert(
            provider_id.to_owned(),
            CachedEntry {
                value: models.clone(),
                fetched_at: Instant::now(),
            },
        );
        Ok(models)
    }

    /// Fetches live usage metrics for a provider when supported.
    pub async fn usage(&self, provider_id: &str) -> Result<Option<ProviderUsage>> {
        let provider = self.get(provider_id)?;
        provider.usage().await
    }

    fn fresh_probe(&self, provider_id: &str) -> Option<ProviderInfo> {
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

    async fn probe_provider(&self, provider_id: &str, provider: Arc<dyn Provider>) -> ProviderInfo {
        let info = provider.probe().await;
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
