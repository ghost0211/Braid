import type {
  ApprovalPolicy,
  Effort,
  ModelInfo,
  ProviderId,
  ProviderInfo,
  SlashCommand,
  WorkspaceId,
} from "@braid/protocol-ts";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/ipc";
import { isScratchWorkspace } from "../../stores/workspaces";
import { useProviderConfigsStore } from "../settings/provider-meta";

export const effortLabels: Record<Effort, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xHigh: "极高",
  max: "最高",
};

export const effortShortLabels: Record<Effort, string> = effortLabels;

const effortRank: Record<Effort, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xHigh: 3,
  max: 4,
};

/** Aligns a current effort selection to the closest legal effort supported by `model`. */
export function alignEffortForModel(
  current: Effort | null | undefined,
  model: ModelInfo | undefined,
): Effort | null {
  if (!model || model.efforts.length === 0) return null;
  if (!current) return null;
  if (model.efforts.includes(current)) return current;
  const targetRank = effortRank[current];
  return model.efforts.reduce((best, candidate) => {
    const bestDist = Math.abs(effortRank[best] - targetRank);
    const nextDist = Math.abs(effortRank[candidate] - targetRank);
    return nextDist < bestDist ? candidate : best;
  }, model.efforts[0]);
}

export const approvalLabels: Record<ApprovalPolicy, string> = {
  ask: "帮我批准",
  autoEdit: "自动编辑",
  fullAuto: "全自动",
};

export const approvalOptions = Object.entries(approvalLabels).map(
  ([value, label]) => ({ value: value as ApprovalPolicy, label }),
);

export function providerLabel(provider: ProviderInfo) {
  if (provider.id === "agy") return "agy";
  if (provider.id === "claude") return "Claude";
  return provider.displayName;
}

export function providerUnavailable(provider: ProviderInfo) {
  const labels = {
    notInstalled: "未安装",
    notLoggedIn: "未登录",
    error: "检测失败",
    checking: "检测中",
  };
  if (provider.status === "ready") return undefined;
  const status = labels[provider.status];
  return provider.statusDetail ? `${status}。${provider.statusDetail}` : status;
}

const emptyModels: ModelInfo[] = [];
const emptyDisabledModels: readonly string[] = [];
const rawModelsCache = new Map<ProviderId, readonly ModelInfo[]>();

/** Clears the cached unfiltered provider model catalog (useful for tests). */
export function clearProviderModelsCache() {
  rawModelsCache.clear();
}

/** Returns the unfiltered model catalog last fetched for `providerId`, if available. */
export function getCachedProviderModels(
  providerId?: ProviderId,
): readonly ModelInfo[] | undefined {
  return providerId ? rawModelsCache.get(providerId) : undefined;
}

export function useProviderModels(providerId?: ProviderId) {
  const [result, setResult] = useState<{
    providerId: ProviderId;
    models: ModelInfo[];
    failed?: boolean;
  }>();
  const disabledModels = useProviderConfigsStore((state) =>
    providerId
      ? (state.configs[providerId]?.disabledModels ?? emptyDisabledModels)
      : emptyDisabledModels,
  );
  const configLoaded = useProviderConfigsStore((state) =>
    providerId ? Boolean(state.loaded[providerId]) : true,
  );

  useEffect(() => {
    if (!providerId || configLoaded) return;
    void useProviderConfigsStore
      .getState()
      .loadConfig(providerId)
      .catch(() => undefined);
  }, [providerId, configLoaded]);

  useEffect(() => {
    if (!providerId) return;
    let active = true;
    void api.providerModels(providerId).then(
      (models) => {
        rawModelsCache.set(providerId, models);
        if (active) setResult({ providerId, models });
      },
      () => {
        if (active)
          setResult({ providerId, models: emptyModels, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [providerId]);

  const rawModels =
    result?.providerId === providerId
      ? (result?.models ?? emptyModels)
      : emptyModels;

  const models = useMemo(() => {
    if (rawModels.length === 0 || disabledModels.length === 0) {
      return rawModels;
    }
    const disabledSet = new Set(disabledModels);
    return rawModels.filter((model) => !disabledSet.has(model.id));
  }, [rawModels, disabledModels]);

  return {
    models,
    allModels: rawModels,
    failed: result?.providerId === providerId && result?.failed,
  };
}

const emptyCommands: readonly SlashCommand[] = [];
const COMMANDS_CACHE_TTL_MS = 5 * 60 * 1000;
const commandsCache = new Map<
  string,
  { commands: SlashCommand[]; fetchedAt: number }
>();

/** Clears the lightweight frontend command cache (useful for tests). */
export function clearProviderCommandsCache() {
  commandsCache.clear();
}

export function useProviderCommands(
  providerId?: ProviderId,
  workspaceId?: WorkspaceId | null,
  enabled = true,
) {
  const normalizedWorkspaceId =
    workspaceId && !isScratchWorkspace(workspaceId) ? workspaceId : undefined;
  const cacheKey = providerId
    ? `${providerId}::${normalizedWorkspaceId ?? ""}`
    : null;

  const cached = cacheKey && enabled ? commandsCache.get(cacheKey) : undefined;
  const cachedFresh =
    cached && Date.now() - cached.fetchedAt < COMMANDS_CACHE_TTL_MS
      ? cached.commands
      : undefined;

  const [state, setState] = useState<{
    key: string;
    commands: readonly SlashCommand[];
  }>();

  useEffect(() => {
    if (!enabled || !providerId || !cacheKey) return;
    const hit = commandsCache.get(cacheKey);
    if (hit && Date.now() - hit.fetchedAt < COMMANDS_CACHE_TTL_MS) {
      setState({ key: cacheKey, commands: hit.commands });
      return;
    }

    let active = true;
    void api.providerCommands(providerId, normalizedWorkspaceId).then(
      (commands) => {
        if (!active) return;
        commandsCache.set(cacheKey, { commands, fetchedAt: Date.now() });
        setState({ key: cacheKey, commands });
      },
      () => {
        if (active) setState({ key: cacheKey, commands: emptyCommands });
      },
    );
    return () => {
      active = false;
    };
  }, [enabled, providerId, normalizedWorkspaceId, cacheKey]);

  if (!enabled || !cacheKey) {
    return { commands: emptyCommands, pending: false };
  }
  if (state?.key === cacheKey) {
    return { commands: state.commands, pending: false };
  }
  if (cachedFresh) {
    return { commands: cachedFresh, pending: false };
  }
  return { commands: emptyCommands, pending: true };
}
