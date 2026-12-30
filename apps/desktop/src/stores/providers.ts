import type {
  ModelInfo,
  ProviderId,
  ProviderInfo,
  ProviderUpdateInfo,
  ProviderUpdateResult,
  ProviderUsage,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { t } from "../i18n";
import { api } from "../lib/ipc";

interface ProvidersState {
  providers: ProviderInfo[];
  usage: Record<string, ProviderUsage | null>;
  modelsByProvider: Record<ProviderId, ModelInfo[] | undefined>;
  loadingModels: Record<ProviderId, boolean>;
  modelsFailed: Record<ProviderId, boolean>;
  updatesByProvider: Record<ProviderId, ProviderUpdateInfo | undefined>;
  checkingUpdates: Record<ProviderId, boolean>;
  updatingProviders: Record<ProviderId, boolean>;
  load: () => Promise<void>;
  connect: () => () => void;
  upsertProvider: (provider: ProviderInfo) => void;
  probe: (id: string) => Promise<ProviderInfo>;
  loadUsage: (id: string) => Promise<void>;
  loadModels: (id: ProviderId, refresh?: boolean) => Promise<ModelInfo[]>;
  clearModelsCache: (id?: ProviderId) => void;
  checkUpdate: (
    id: ProviderId,
    force?: boolean,
  ) => Promise<ProviderUpdateInfo | null>;
  checkAllUpdates: (
    ids: readonly ProviderId[],
    force?: boolean,
  ) => Promise<void>;
  updateProvider: (id: ProviderId) => Promise<ProviderUpdateResult>;
}

const UPDATE_CHECK_TTL_MS = 120_000;

/** Provider detection, live status, shared model catalog, and on-demand quota. */
export const useProvidersStore = create<ProvidersState>((set, get) => {
  const upsert = (provider: ProviderInfo) =>
    set(({ providers }) => ({
      providers: providers.some((item) => item.id === provider.id)
        ? providers.map((item) => (item.id === provider.id ? provider : item))
        : [...providers, provider],
    }));
  const pendingUsage = new Map<string, Promise<void>>();
  const pendingModels = new Map<ProviderId, Promise<ModelInfo[]>>();
  const pendingRefresh = new Map<ProviderId, Promise<ModelInfo[]>>();
  const pendingChecks = new Map<
    ProviderId,
    Promise<ProviderUpdateInfo | null>
  >();
  const modelRequestSeq = new Map<ProviderId, number>();
  let cacheEpoch = 0;

  const bumpSeq = (id: ProviderId): number => {
    const next = (modelRequestSeq.get(id) ?? 0) + 1;
    modelRequestSeq.set(id, next);
    return next;
  };

  return {
    providers: [],
    usage: {},
    modelsByProvider: {},
    loadingModels: {},
    modelsFailed: {},
    updatesByProvider: {},
    checkingUpdates: {},
    updatingProviders: {},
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
    upsertProvider: upsert,
    probe: async (id) => {
      const provider = await api.providerProbe(id);
      upsert(provider);
      if (
        provider.status === "ready" &&
        (get().modelsByProvider[id] !== undefined || get().modelsFailed[id])
      ) {
        void get()
          .loadModels(id, true)
          .catch(() => undefined);
      }
      return provider;
    },
    checkUpdate: (id, force = false) => {
      const { providers, updatesByProvider, updatingProviders } = get();
      const cached = updatesByProvider[id];
      if (updatingProviders[id]) return Promise.resolve(cached ?? null);
      const inflight = pendingChecks.get(id);
      if (inflight) return inflight;
      const version = providers.find((provider) => provider.id === id)?.version;
      if (
        !force &&
        cached &&
        (cached.currentVersion === null || cached.currentVersion === version) &&
        Date.now() - cached.checkedAt < UPDATE_CHECK_TTL_MS
      ) {
        return Promise.resolve(cached);
      }

      set((state) => ({
        checkingUpdates: { ...state.checkingUpdates, [id]: true },
      }));
      const request = api
        .providerCheckUpdate(id)
        .catch(
          (error: unknown): ProviderUpdateInfo => ({
            providerId: id,
            status: "error",
            currentVersion: version ?? null,
            latestVersion: null,
            canAutoUpdate: false,
            error:
              error && typeof error === "object" && "message" in error
                ? String(error.message)
                : t("store.provider.checkUpdateFailed"),
            checkedAt: Date.now(),
          }),
        )
        .then((info) => {
          if (pendingChecks.get(id) === request) {
            set((state) => ({
              updatesByProvider: { ...state.updatesByProvider, [id]: info },
            }));
          }
          return info;
        })
        .finally(() => {
          if (pendingChecks.get(id) === request) {
            pendingChecks.delete(id);
            set((state) => ({
              checkingUpdates: { ...state.checkingUpdates, [id]: false },
            }));
          }
        });
      pendingChecks.set(id, request);
      return request;
    },
    checkAllUpdates: async (ids, force) => {
      await Promise.allSettled(ids.map((id) => get().checkUpdate(id, force)));
    },
    updateProvider: async (id) => {
      if (get().updatingProviders[id]) {
        throw new Error(t("store.provider.updatingInProgress"));
      }
      set((state) => ({
        updatingProviders: { ...state.updatingProviders, [id]: true },
      }));
      try {
        const result = await api.providerUpdate(id);
        pendingChecks.delete(id);
        const info: ProviderUpdateInfo = {
          providerId: id,
          status: "upToDate",
          currentVersion: result.newVersion,
          latestVersion: result.newVersion,
          canAutoUpdate: true,
          error: null,
          checkedAt: Date.now(),
        };
        upsert(result.provider);
        set((state) => ({
          updatesByProvider: { ...state.updatesByProvider, [id]: info },
          checkingUpdates: { ...state.checkingUpdates, [id]: false },
        }));
        get().clearModelsCache(id);
        void get()
          .loadModels(id, true)
          .catch(() => undefined);
        return result;
      } finally {
        set((state) => ({
          updatingProviders: { ...state.updatingProviders, [id]: false },
        }));
      }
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
    loadModels: (id, refresh = false) => {
      if (!refresh) {
        const cached = get().modelsByProvider[id];
        if (cached !== undefined) return Promise.resolve(cached);
        const inflightRefresh = pendingRefresh.get(id);
        if (inflightRefresh) return inflightRefresh;
        const inflight = pendingModels.get(id);
        if (inflight) return inflight;
      } else {
        const inflightRefresh = pendingRefresh.get(id);
        if (inflightRefresh) return inflightRefresh;
      }

      const epoch = cacheEpoch;
      const seq = bumpSeq(id);
      set((state) => ({
        loadingModels: { ...state.loadingModels, [id]: true },
        ...(refresh
          ? {}
          : { modelsFailed: { ...state.modelsFailed, [id]: false } }),
      }));

      const request = api
        .providerModels(id, refresh)
        .then(
          (models) => {
            if (epoch === cacheEpoch && modelRequestSeq.get(id) === seq) {
              set((state) => ({
                modelsByProvider: { ...state.modelsByProvider, [id]: models },
                loadingModels: { ...state.loadingModels, [id]: false },
                modelsFailed: { ...state.modelsFailed, [id]: false },
              }));
            }
            return models;
          },
          (error: unknown) => {
            if (epoch === cacheEpoch && modelRequestSeq.get(id) === seq) {
              set((state) => ({
                loadingModels: { ...state.loadingModels, [id]: false },
                modelsFailed: {
                  ...state.modelsFailed,
                  [id]: state.modelsByProvider[id] === undefined,
                },
              }));
            }
            throw error;
          },
        )
        .finally(() => {
          if (refresh) {
            if (pendingRefresh.get(id) === request) pendingRefresh.delete(id);
          } else if (pendingModels.get(id) === request) {
            pendingModels.delete(id);
          }
        });

      if (refresh) {
        pendingRefresh.set(id, request);
      } else {
        pendingModels.set(id, request);
      }
      return request;
    },
    clearModelsCache: (id) => {
      if (id) {
        bumpSeq(id);
        pendingModels.delete(id);
        pendingRefresh.delete(id);
        set((state) => {
          const { [id]: _models, ...modelsByProvider } = state.modelsByProvider;
          const { [id]: _loading, ...loadingModels } = state.loadingModels;
          const { [id]: _failed, ...modelsFailed } = state.modelsFailed;
          return { modelsByProvider, loadingModels, modelsFailed };
        });
        return;
      }
      cacheEpoch += 1;
      pendingModels.clear();
      pendingRefresh.clear();
      modelRequestSeq.clear();
      set({
        modelsByProvider: {},
        loadingModels: {},
        modelsFailed: {},
      });
    },
  };
});
