import type { ProviderInfo, ProviderUsage } from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";

interface ProvidersState {
  providers: ProviderInfo[];
  usage: Record<string, ProviderUsage | null>;
  load: () => Promise<void>;
  connect: () => () => void;
  probe: (id: string) => Promise<ProviderInfo>;
  loadUsage: (id: string) => Promise<void>;
}

/** Provider detection, live status, and on-demand quota. */
export const useProvidersStore = create<ProvidersState>((set, get) => {
  const upsert = (provider: ProviderInfo) =>
    set(({ providers }) => ({
      providers: providers.some((item) => item.id === provider.id)
        ? providers.map((item) => (item.id === provider.id ? provider : item))
        : [...providers, provider],
    }));
  const pendingUsage = new Map<string, Promise<void>>();
  return {
    providers: [],
    usage: {},
    load: async () => {
      const before = new Map(
        get().providers.map((provider) => [provider.id, provider]),
      );
      const loaded = await api.providerList();
      set(({ providers }) => ({
        providers: [
          ...new Map(
            [
              ...loaded,
              ...providers.filter(
                (provider) => before.get(provider.id) !== provider,
              ),
            ].map((provider) => [provider.id, provider]),
          ).values(),
        ],
      }));
    },
    connect: () => api.onProviderUpdated(upsert),
    probe: async (id) => {
      const provider = await api.providerProbe(id);
      upsert(provider);
      return provider;
    },
    loadUsage: (id) => {
      if (pendingUsage.has(id)) return pendingUsage.get(id) as Promise<void>;
      const loading = api
        .providerUsage(id)
        .then((usage) =>
          set((state) => ({ usage: { ...state.usage, [id]: usage } })),
        )
        .finally(() => pendingUsage.delete(id));
      pendingUsage.set(id, loading);
      return loading;
    },
  };
});
