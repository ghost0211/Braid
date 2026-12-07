import type {
  ProviderConfig,
  ProviderInfo,
  ProviderUsage,
} from "@braid/protocol-ts";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useProviderConfigsStore } from "../settings/provider-meta";

const inflightSnapshots = new Map<string, ProviderUsage | null>();
let lastManualRefreshAt: number | null = null;
const refreshListeners = new Set<() => void>();

export function isQuotaProviderEnabled(
  provider: ProviderInfo,
  config?: ProviderConfig,
): boolean {
  return config?.enabled ?? provider.statusDetail !== "已停用";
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
  notifyRefreshState();
}

/**
 * Manually fetches quota snapshots for all ready usage-capable providers.
 * Never called on timers, startup, or turn completion — strictly user-initiated.
 */
export async function refreshAllProviderUsage(): Promise<void> {
  const { providers, loadUsage, usage } = useProvidersStore.getState();
  const { configs } = useProviderConfigsStore.getState();
  const targets = providers.filter(
    (provider) =>
      isQuotaProviderEnabled(provider, configs[provider.id]) &&
      canQueryUsage(provider),
  );
  if (targets.length === 0) {
    lastManualRefreshAt = Date.now();
    notifyRefreshState();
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

  lastManualRefreshAt = Date.now();
  notifyRefreshState();
}

/** Returns manual refresh trigger, loading state, and last refresh timestamp. */
export function useManualProviderUsageRefresh() {
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(
    lastManualRefreshAt,
  );

  useEffect(() => {
    const sync = () => setLastRefreshedAt(lastManualRefreshAt);
    refreshListeners.add(sync);
    sync();
    return () => {
      refreshListeners.delete(sync);
    };
  }, []);

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshAllProviderUsage();
    } finally {
      setRefreshing(false);
    }
  }, []);

  return { refreshing, lastRefreshedAt, refreshAll };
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
