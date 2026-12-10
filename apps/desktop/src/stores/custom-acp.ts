import type { CustomAcpProviderConfig } from "@braid/protocol-ts";
import { create } from "zustand";
import { reportError } from "../app/actions";
import {
  customAcpProviderId,
  useProviderConfigsStore,
} from "../features/settings/provider-meta";
import { api } from "../lib/ipc";
import { useProvidersStore } from "./providers";

interface CustomAcpState {
  items: CustomAcpProviderConfig[];
  loading: boolean;
  load: () => Promise<void>;
  save: (config: CustomAcpProviderConfig) => Promise<CustomAcpProviderConfig>;
  remove: (id: string) => Promise<void>;
}

/** Saved ACP definitions and synchronization with the shared Provider catalog. */
export const useCustomAcpStore = create<CustomAcpState>((set, get) => {
  let generation = 0;
  return {
    items: [],
    loading: false,
    load: async () => {
      const started = ++generation;
      set({ loading: true });
      try {
        const items = await api.customAcpProviderList();
        if (started === generation) set({ items });
      } finally {
        if (started === generation) set({ loading: false });
      }
    },
    save: async (config) => {
      const previous = get().items.find((item) => item.id === config.id);
      const previousId = previous
        ? customAcpProviderId(previous.id, previous.sshHostId)
        : null;
      const saved = await api.customAcpProviderSave(config);
      const id = customAcpProviderId(saved.id, saved.sshHostId);
      generation++;
      const items = get().items;
      set({
        loading: false,
        items: items.some((item) => item.id === saved.id)
          ? items.map((item) => (item.id === saved.id ? saved : item))
          : [...items, saved],
      });
      const providers = useProvidersStore.getState();
      if (previousId && previousId !== id) {
        providers.clearModelsCache(previousId);
        useProviderConfigsStore.getState().forgetConfig(previousId);
      }
      providers.clearModelsCache(id);
      await Promise.all([
        providers.load().catch(reportError),
        useProviderConfigsStore.getState().loadConfig(id).catch(reportError),
      ]);
      return saved;
    },
    remove: async (slug) => {
      const existing = get().items.find((item) => item.id === slug);
      const id = customAcpProviderId(slug, existing?.sshHostId);
      await api.customAcpProviderDelete(slug);
      generation++;
      set(({ items }) => ({
        items: items.filter((item) => item.id !== slug),
        loading: false,
      }));
      useProvidersStore.setState(({ providers }) => ({
        providers: providers.filter((provider) => provider.id !== id),
      }));
      const providers = useProvidersStore.getState();
      providers.clearModelsCache(id);
      useProviderConfigsStore.getState().forgetConfig(id);
      await providers.load().catch(reportError);
    },
  };
});
