import type {
  ProviderConfig,
  ProviderInfo,
  ProviderUsage,
} from "@braid/protocol-ts";
import { useCallback, useEffect, useState } from "react";
import { en, zhCN } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useProviderConfigsStore } from "../settings/provider-meta";

const inflightSnapshots = new Map<string, ProviderUsage | null>();
let lastManualRefreshAt: number | null = null;
const lastRefreshAtByScope = new Map<string, number>();
const refreshListeners = new Set<() => void>();

export function isQuotaProviderEnabled(
  provider: ProviderInfo,
  config?: ProviderConfig,
): boolean {
  return (
    config?.enabled ??
    (provider.statusDetail !== zhCN["status.provider.disabled"] &&
      provider.statusDetail !== en["status.provider.disabled"])
  );
}

export function canQueryUsage(provider: ProviderInfo): boolean {
  return provider.status === "ready" && provider.capabilities.usage;
}

function notifyRefreshState(): void {
  for (const listener of refreshListeners) listener();
}

function keepLatestUsage(providerId: string, snapshot: ProviderUsage): void {
  useProvidersStore.setState((state) => {
    const current = state.usage[providerId];
    if (
      current === snapshot ||
      (current && current.fetchedAt > snapshot.fetchedAt)
    ) {
      return state;
    }
    return { usage: { ...state.usage, [providerId]: snapshot } };
  });
}

/** Resets module-level manual refresh metadata (used by tests). */
export function resetManualUsageRefreshState(): void {
  inflightSnapshots.clear();
  lastManualRefreshAt = null;
  lastRefreshAtByScope.clear();
  notifyRefreshState();
}

/**
 * Manually fetches quota snapshots for a specific subset of ready usage-capable providers.
 * Never called on timers, startup, or turn completion — strictly user-initiated.
 */
export async function refreshProviderUsageFor(
  providerIds: readonly string[],
  scopeKey?: string,
): Promise<void> {
  const idSet = new Set(providerIds);
  const { providers, loadUsage, usage } = useProvidersStore.getState();
  const { configs } = useProviderConfigsStore.getState();
  const targets = providers.filter(
    (provider) =>
      idSet.has(provider.id) &&
      isQuotaProviderEnabled(provider, configs[provider.id]) &&
      canQueryUsage(provider),
  );
  const recordTimestamp = () => {
    const now = Date.now();
    if (scopeKey !== undefined) {
      lastRefreshAtByScope.set(scopeKey, now);
    } else {
      lastManualRefreshAt = now;
    }
    notifyRefreshState();
  };
  if (targets.length === 0) {
    recordTimestamp();
    return;
  }

  await Promise.all(
    targets.map(async ({ id }) => {
      if (inflightSnapshots.has(id)) return;
      inflightSnapshots.set(id, usage[id] ?? null);
      try {
        await loadUsage(id);
        const snapshot = inflightSnapshots.get(id);
        if (snapshot) keepLatestUsage(id, snapshot);
      } catch {
        // Keep previous snapshot or empty state on CLI failure without breaking other providers.
      } finally {
        inflightSnapshots.delete(id);
      }
    }),
  );

  recordTimestamp();
}

/**
 * Manually fetches quota snapshots for all ready usage-capable providers.
 * Never called on timers, startup, or turn completion — strictly user-initiated.
 */
export async function refreshAllProviderUsage(): Promise<void> {
  const { providers } = useProvidersStore.getState();
  await refreshProviderUsageFor(providers.map(({ id }) => id));
}

/** Returns manual refresh triggers (global and per-scope), loading state, and refresh timestamps. */
export function useManualProviderUsageRefresh() {
  const [refreshingScopes, setRefreshingScopes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(
    lastManualRefreshAt,
  );
  const [lastRefreshedAtByScope, setLastRefreshedAtByScope] = useState<
    Record<string, number>
  >(() => Object.fromEntries(lastRefreshAtByScope));

  useEffect(() => {
    const sync = () => {
      setLastRefreshedAt(lastManualRefreshAt);
      setLastRefreshedAtByScope(Object.fromEntries(lastRefreshAtByScope));
    };
    refreshListeners.add(sync);
    sync();
    return () => {
      refreshListeners.delete(sync);
    };
  }, []);

  const beginScope = useCallback((key: string) => {
    setRefreshingScopes((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const endScope = useCallback((key: string) => {
    setRefreshingScopes((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const refreshAll = useCallback(async () => {
    beginScope("__all__");
    try {
      await refreshAllProviderUsage();
    } finally {
      endScope("__all__");
    }
  }, [beginScope, endScope]);

  const refreshFor = useCallback(
    async (providerIds: readonly string[], scopeKey: string) => {
      beginScope(scopeKey);
      try {
        await refreshProviderUsageFor(providerIds, scopeKey);
      } finally {
        endScope(scopeKey);
      }
    },
    [beginScope, endScope],
  );

  const isScopeRefreshing = useCallback(
    (scopeKey: string) =>
      refreshingScopes.has(scopeKey) || refreshingScopes.has("__all__"),
    [refreshingScopes],
  );

  return {
    refreshing: refreshingScopes.size > 0,
    isScopeRefreshing,
    lastRefreshedAt,
    lastRefreshedAtByScope,
    refreshAll,
    refreshFor,
  };
}

/**
 * Passively listens to `usageUpdated` task events (e.g. Codex `account/rateLimits/updated`)
 * without ever polling `api.providerUsage` on startup, intervals, or turn completions.
 */
export function useProviderUsageRefresh() {
  useEffect(() => {
    let active = true;

    const stopEvents = api.onTaskEvent(({ taskId, event }) => {
      if (event.type !== "usageUpdated") return;
      const receive = (providerId: string) => {
        if (
          !active ||
          !useProviderConfigsStore.getState().getConfig(providerId).enabled
        )
          return;
        const snapshot = inflightSnapshots.get(providerId);
        if (snapshot && snapshot.fetchedAt > event.usage.fetchedAt) return;
        if (inflightSnapshots.has(providerId)) {
          inflightSnapshots.set(providerId, event.usage);
        }
        keepLatestUsage(providerId, event.usage);
      };

      const task = useTasksStore
        .getState()
        .tasks.find((item) => item.id === taskId);
      if (task) {
        receive(task.provider);
      } else {
        void api
          .taskGet(taskId)
          .then(({ provider }) => receive(provider))
          .catch(() => undefined);
      }
    });

    return () => {
      active = false;
      stopEvents();
    };
  }, []);
}
