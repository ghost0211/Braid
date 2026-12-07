import type { SshHostConfig } from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";
import { useProvidersStore } from "./providers";

interface SshHostsState {
  hosts: SshHostConfig[];
  load: () => Promise<void>;
  save: (host: SshHostConfig) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

/** Saved host identities shared by settings, the workspace picker and sidebar. */
export const useSshHostsStore = create<SshHostsState>((set) => ({
  hosts: [],
  load: async () => set({ hosts: await api.sshHostList() }),
  save: async (host) => {
    const saved = await api.sshHostSave(host);
    set(({ hosts }) => ({
      hosts: hosts.some(({ id }) => id === saved.id)
        ? hosts.map((item) => (item.id === saved.id ? saved : item))
        : [...hosts, saved],
    }));
    void useProvidersStore.getState().load().catch(console.error);
  },
  remove: async (id) => {
    await api.sshHostDelete(id);
    set(({ hosts }) => ({ hosts: hosts.filter((host) => host.id !== id) }));
    useProvidersStore.setState(({ providers }) => ({
      providers: providers.filter(
        (provider) => !provider.id.startsWith(`ssh:${id}:`),
      ),
    }));
  },
}));
