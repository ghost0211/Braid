import type {
  ProviderId,
  ProviderInfo,
  ProviderStatus,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";

/** Process execution mode persisted under provider_configs.config_json.processMode. */
export type ProviderProcessMode = "shared" | "perTask";

/** Key-value environment override stored in provider_configs.config_json.env. */
export interface ProviderEnvEntry {
  key: string;
  value: string;
}

/** Local representation of a row in the provider_configs table. */
export interface ProviderConfig {
  processMode: ProviderProcessMode;
  executable: string | null;
  extraArgs: string[];
  env: ProviderEnvEntry[];
}

const PROVIDER_CONFIGS_KEY = "braid:provider-configs";

export const defaultProviderConfig: ProviderConfig = {
  processMode: "shared",
  executable: null,
  extraArgs: [],
  env: [],
};

export const providerStatusLabels: Record<ProviderStatus, string> = {
  ready: "可用",
  notLoggedIn: "未登录",
  notInstalled: "未安装",
  error: "异常",
  checking: "检测中",
};

interface ProviderGuide {
  loginCommand: string;
  installHint: string;
  loginHint: string;
  defaultExecutable: string;
  defaultVersion: string;
}

const builtinGuides: Record<string, ProviderGuide> = {
  agy: {
    loginCommand: "agy",
    installHint: "请先安装 Antigravity CLI 并确认 agy 在 PATH 中可用。",
    loginHint: "请在终端运行 agy 完成交互登录，然后点击重新检测。",
    defaultExecutable: "C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe",
    defaultVersion: "1.5.24",
  },
  codex: {
    loginCommand: "codex login",
    installHint: "请先安装 OpenAI Codex CLI 并确认 codex 在 PATH 中可用。",
    loginHint: "请在终端运行 codex login 完成登录，然后点击重新检测。",
    defaultExecutable: "C:\\Users\\demo\\AppData\\Local\\codex\\codex.exe",
    defaultVersion: "0.42.0",
  },
  claude: {
    loginCommand: "claude login",
    installHint: "请先安装 Claude Code CLI 并确认 claude 在 PATH 中可用。",
    loginHint: "请在终端运行 claude login 完成登录，然后点击重新检测。",
    defaultExecutable: "C:\\Users\\demo\\.local\\bin\\claude.exe",
    defaultVersion: "2.1.18",
  },
  mock: {
    loginCommand: "mock",
    installHint: "内置 Mock Agent 无需额外安装。",
    loginHint: "内置 Mock Agent 无需登录。",
    defaultExecutable: "mock://in-process",
    defaultVersion: "0.1.0-mock",
  },
};

function guideFor(providerId: ProviderId): ProviderGuide {
  return (
    builtinGuides[providerId] ?? {
      loginCommand: `${providerId} login`,
      installHint: `请确认 ${providerId} 可执行文件已安装并在 PATH 中可用。`,
      loginHint: `请在终端完成 ${providerId} 登录后重新检测。`,
      defaultExecutable: providerId,
      defaultVersion: "0.1.0",
    }
  );
}

/** Returns the terminal login command associated with a provider. */
export function getProviderLoginCommand(provider: ProviderInfo): string {
  const fromDetail = provider.statusDetail?.match(/`([^`]+)`/)?.[1]?.trim();
  if (fromDetail) return fromDetail;
  return guideFor(provider.id).loginCommand;
}

/** Returns user-facing remediation text when a provider is not ready. */
export function getProviderStatusHint(provider: ProviderInfo): string | null {
  if (provider.statusDetail?.trim()) return provider.statusDetail.trim();
  const guide = guideFor(provider.id);
  switch (provider.status) {
    case "notInstalled":
      return guide.installHint;
    case "notLoggedIn":
      return guide.loginHint;
    case "error":
      return "检测该 Provider 时发生异常，请检查可执行路径与启动参数后重试。";
    default:
      return null;
  }
}

/** Copies text to clipboard with a DOM fallback for environments without navigator.clipboard. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

function sanitizeConfig(raw: unknown): ProviderConfig {
  if (!raw || typeof raw !== "object") return { ...defaultProviderConfig };
  const record = raw as Record<string, unknown>;
  const processMode: ProviderProcessMode =
    record.processMode === "perTask" ? "perTask" : "shared";
  const executable =
    typeof record.executable === "string" && record.executable.trim().length > 0
      ? record.executable.trim()
      : null;
  const extraArgs = Array.isArray(record.extraArgs)
    ? record.extraArgs
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  const env = Array.isArray(record.env)
    ? record.env
        .filter(
          (item): item is ProviderEnvEntry =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as ProviderEnvEntry).key === "string" &&
            typeof (item as ProviderEnvEntry).value === "string",
        )
        .map((item) => ({ key: item.key, value: item.value }))
    : [];
  return { processMode, executable, extraArgs, env };
}

function loadStoredConfigs(): Record<ProviderId, ProviderConfig> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(PROVIDER_CONFIGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const next: Record<ProviderId, ProviderConfig> = {};
    for (const [id, value] of Object.entries(parsed)) {
      next[id] = sanitizeConfig(value);
    }
    return next;
  } catch {
    return {};
  }
}

function persistConfigs(configs: Record<ProviderId, ProviderConfig>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PROVIDER_CONFIGS_KEY, JSON.stringify(configs));
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

interface ProviderConfigsState {
  configs: Record<ProviderId, ProviderConfig>;
  getConfig: (providerId: ProviderId) => ProviderConfig;
  updateConfig: (
    providerId: ProviderId,
    patch: Partial<ProviderConfig>,
  ) => ProviderConfig;
  resetAll: () => void;
}

/**
 * Local state backing provider_configs.config_json until WP-14 exposes
 * provider_config_get / provider_config_set IPC commands.
 */
export const useProviderConfigsStore = create<ProviderConfigsState>(
  (set, get) => ({
    configs: loadStoredConfigs(),
    getConfig: (providerId) =>
      get().configs[providerId] ?? defaultProviderConfig,
    updateConfig: (providerId, patch) => {
      const current = get().configs[providerId] ?? defaultProviderConfig;
      const merged = sanitizeConfig({ ...current, ...patch });
      const next = { ...get().configs, [providerId]: merged };
      set({ configs: next });
      persistConfigs(next);
      return merged;
    },
    resetAll: () => {
      set({ configs: {} });
      persistConfigs({});
    },
  }),
);

/**
 * Updates a provider's simulated status in mock mode so all readiness states
 * (ready, notLoggedIn, notInstalled, error) can be inspected without mutating IPC contracts.
 */
export function setMockProviderStatus(
  providerId: ProviderId,
  status: Exclude<ProviderStatus, "checking">,
): void {
  if (!isMockApi) return;
  const guide = guideFor(providerId);
  useProvidersStore.setState(({ providers }) => ({
    providers: providers.map((provider) => {
      if (provider.id !== providerId) return provider;
      if (status === "ready") {
        return {
          ...provider,
          status: "ready",
          version: provider.version ?? guide.defaultVersion,
          executable: provider.executable ?? guide.defaultExecutable,
          statusDetail: null,
        };
      }
      if (status === "notLoggedIn") {
        return {
          ...provider,
          status: "notLoggedIn",
          version: provider.version ?? guide.defaultVersion,
          executable: provider.executable ?? guide.defaultExecutable,
          statusDetail: guide.loginHint,
        };
      }
      if (status === "notInstalled") {
        return {
          ...provider,
          status: "notInstalled",
          version: null,
          executable: null,
          statusDetail: guide.installHint,
        };
      }
      return {
        ...provider,
        status: "error",
        statusDetail: `启动 ${provider.displayName || provider.id} 失败，请检查 CLI 版本与环境配置。`,
      };
    }),
  }));
}
