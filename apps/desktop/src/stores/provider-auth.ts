import type { ProviderAuthInfo, ProviderId } from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";

export type ProviderAuthDialogAction = "login" | "logout";

export interface ProviderAuthDialogRequest {
  providerId: ProviderId;
  action: ProviderAuthDialogAction;
  initialTarget?: string | null;
}

interface ProviderAuthState {
  request: ProviderAuthDialogRequest | null;
  authInfoByProvider: Record<ProviderId, ProviderAuthInfo | undefined>;
  openLogin: (providerId: ProviderId, initialTarget?: string | null) => void;
  openLogout: (providerId: ProviderId, initialTarget?: string | null) => void;
  close: () => void;
  loadAuthInfo: (providerId: ProviderId) => Promise<ProviderAuthInfo | null>;
  setAuthSource: (providerId: ProviderId, authSource: string | null) => void;
}

/** Shared modal state and cached non-secret auth metadata for `/login` and `/logout`. */
export const useProviderAuthStore = create<ProviderAuthState>((set) => ({
  request: null,
  authInfoByProvider: {},
  openLogin: (providerId, initialTarget = null) =>
    set({ request: { providerId, action: "login", initialTarget } }),
  openLogout: (providerId, initialTarget = null) =>
    set({ request: { providerId, action: "logout", initialTarget } }),
  close: () => set({ request: null }),
  loadAuthInfo: async (providerId) => {
    try {
      const info = await api.providerAuthInfo(providerId);
      set((state) => ({
        authInfoByProvider: { ...state.authInfoByProvider, [providerId]: info },
      }));
      return info;
    } catch {
      return null;
    }
  },
  setAuthSource: (providerId, authSource) =>
    set((state) => {
      const existing = state.authInfoByProvider[providerId];
      if (!existing) return state;
      return {
        authInfoByProvider: {
          ...state.authInfoByProvider,
          [providerId]: { ...existing, authSource },
        },
      };
    }),
}));
