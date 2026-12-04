import type { ProviderInfo, ProviderUsage } from "@braid/protocol-ts";
import { useEffect } from "react";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";

const pollIntervalMs = 5 * 60_000;
const turnCooldownMs = 30_000;

function canRefresh(provider: ProviderInfo) {
  return provider.status === "ready" && provider.capabilities.usage;
}

function keepLatestUsage(providerId: string, snapshot: ProviderUsage) {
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

/** Keeps sidebar quotas current even when the user is viewing another task. */
export function useProviderUsageRefresh() {
  useEffect(() => {
    const pending = new Map<string, ProviderUsage | null>();
    let active = true;
    let lastRefresh = -Infinity;
    let turnTimer: number | undefined;

    const refresh = (providers: ProviderInfo[]) => {
      const { loadUsage, usage } = useProvidersStore.getState();
      for (const { id } of providers) {
        if (pending.has(id)) continue;
        lastRefresh = Date.now();
        pending.set(id, usage[id] ?? null);
        // The existing store writes the IPC reply before resolving. Keep any
        // newer snapshot received while that request was in flight.
        void loadUsage(id)
          .then(() => {
            const snapshot = pending.get(id);
            if (snapshot) keepLatestUsage(id, snapshot);
          })
          .catch(() => undefined)
          .finally(() => pending.delete(id));
      }
    };

    const refreshAll = () => {
      window.clearTimeout(turnTimer);
      turnTimer = undefined;
      refresh(useProvidersStore.getState().providers.filter(canRefresh));
    };

    const stopProviders = useProvidersStore.subscribe((state, previous) => {
      if (state.providers === previous.providers) return;
      refresh(
        state.providers.filter(
          (provider) =>
            canRefresh(provider) &&
            !previous.providers.some(
              (item) => item.id === provider.id && canRefresh(item),
            ),
        ),
      );
    });

    const stopEvents = api.onTaskEvent(({ taskId, event }) => {
      if (event.type === "turnCompleted") {
        const wait = lastRefresh + turnCooldownMs - Date.now();
        if (wait <= 0) refreshAll();
        else turnTimer ??= window.setTimeout(refreshAll, wait);
      }
      if (event.type === "usageUpdated") {
        const receive = (providerId: string) => {
          if (!active) return;
          const snapshot = pending.get(providerId);
          if (snapshot && snapshot.fetchedAt > event.usage.fetchedAt) return;
          if (pending.has(providerId)) pending.set(providerId, event.usage);
          keepLatestUsage(providerId, event.usage);
        };
        const task = useTasksStore
          .getState()
          .tasks.find((item) => item.id === taskId);
        if (task) receive(task.provider);
        else {
          void api
            .taskGet(taskId)
            .then(({ provider }) => receive(provider))
            .catch(() => undefined);
        }
      }
    });

    refreshAll();
    const poll = window.setInterval(refreshAll, pollIntervalMs);
    return () => {
      active = false;
      stopEvents();
      stopProviders();
      window.clearTimeout(turnTimer);
      window.clearInterval(poll);
    };
  }, []);
}
