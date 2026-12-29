import type {
  ProviderConfig,
  ProviderEnvEntry,
  ProviderId,
  ProviderInfo,
  ProviderProcessMode,
  ProviderStatus,
  SshHostConfig,
} from "@braid/protocol-ts";
import { create } from "zustand";
import { t } from "../../i18n";
import { api, isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { sanitizeEndpoints } from "./endpoint-presets";

export type { ProviderConfig, ProviderEnvEntry, ProviderProcessMode };

const PROVIDER_CONFIGS_KEY = "braid:provider-configs";

export const defaultProviderConfig: ProviderConfig = {
  processMode: "shared",
  executable: null,
  extraArgs: [],
  env: [],
  enabled: true,
  disabledModels: [],
};

export type BuiltinRemoteProviderKind =
  | "agy"
  | "codex"
  | "claude"
  | "opencode"
  | "pi";

export type RemoteProviderIdInfo =
  | { hostId: string; kind: BuiltinRemoteProviderKind; isCustomAcp: false }
  | {
      hostId: string;
      kind: `acp:${string}`;
      slug: string;
      isCustomAcp: true;
    };

const CUSTOM_ACP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Computes the canonical provider ID for a local (`acp:<slug>`) or SSH remote (`ssh:<host>:acp:<slug>`) custom ACP agent. */
export function customAcpProviderId(
  slug: string,
  sshHostId?: string | null,
): ProviderId {
  const host = sshHostId?.trim();
  return host ? `ssh:${host}:acp:${slug}` : `acp:${slug}`;
}

/** Returns true for both local `acp:<slug>` and SSH remote `ssh:<host>:acp:<slug>` provider IDs. */
export function isCustomAcpProviderId(providerId: ProviderId): boolean {
  if (providerId.startsWith("acp:")) {
    return CUSTOM_ACP_SLUG_RE.test(providerId.slice(4));
  }
  const parsed = parseRemoteProviderId(providerId);
  return parsed?.isCustomAcp === true;
}

/** Parses `ssh:<host_id>:<agy|codex|claude|opencode|pi|acp:<slug>>` remote provider identifiers. */
export function parseRemoteProviderId(
  providerId: ProviderId,
): RemoteProviderIdInfo | null {
  if (!providerId.startsWith("ssh:")) return null;
  const rest = providerId.slice(4);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const hostId = rest.slice(0, sep);
  const kind = rest.slice(sep + 1);
  if (
    kind === "agy" ||
    kind === "codex" ||
    kind === "claude" ||
    kind === "opencode" ||
    kind === "pi"
  ) {
    return { hostId, kind, isCustomAcp: false };
  }
  if (kind.startsWith("acp:")) {
    const slug = kind.slice(4);
    if (CUSTOM_ACP_SLUG_RE.test(slug)) {
      return { hostId, kind: `acp:${slug}`, slug, isCustomAcp: true };
    }
  }
  return null;
}

/** Validates a remote POSIX command name or absolute path override. */
export function isValidRemoteCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return true;
  if (/[\r\n\0]|PRIVATE KEY-----/i.test(trimmed)) return false;
  if (trimmed.startsWith("/")) {
    return !trimmed.split("/").includes("..");
  }
  return !trimmed.startsWith("-") && /^[A-Za-z0-9._-]+$/.test(trimmed);
}

export const providerStatusLabels: Record<ProviderStatus, string> = {
  get ready() {
    return t("status.provider.ready");
  },
  get notLoggedIn() {
    return t("status.provider.notLoggedIn");
  },
  get notInstalled() {
    return t("status.provider.notInstalled");
  },
  get error() {
    return t("status.provider.error");
  },
  get checking() {
    return t("status.provider.checking");
  },
};

interface ProviderGuide {
  loginCommand: string;
  installHint: string;
  loginHint: string;
  defaultExecutable: string;
  defaultVersion: string;
}

function builtinGuide(providerId: string): ProviderGuide | null {
  switch (providerId) {
    case "agy":
      return {
        loginCommand: "agy login",
        installHint: t("settings.providers.guide.agyInstall"),
        loginHint: t("settings.providers.guide.agyLogin"),
        defaultExecutable: "C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe",
        defaultVersion: "1.5.24",
      };
    case "codex":
      return {
        loginCommand: "codex login",
        installHint: t("settings.providers.guide.codexInstall"),
        loginHint: t("settings.providers.guide.codexLogin"),
        defaultExecutable: "C:\\Users\\demo\\AppData\\Local\\codex\\codex.exe",
        defaultVersion: "0.42.0",
      };
    case "claude":
      return {
        loginCommand: "claude auth login",
        installHint: t("settings.providers.guide.claudeInstall"),
        loginHint: t("settings.providers.guide.claudeLogin"),
        defaultExecutable: "C:\\Users\\demo\\.local\\bin\\claude.exe",
        defaultVersion: "2.1.18",
      };
    case "opencode":
      return {
        loginCommand: "opencode auth login",
        installHint: t("settings.providers.guide.opencodeInstall"),
        loginHint: t("settings.providers.guide.opencodeLogin"),
        defaultExecutable:
          "C:\\Users\\demo\\AppData\\Roaming\\npm\\opencode.cmd",
        defaultVersion: "2.4.5",
      };
    case "pi":
      return {
        loginCommand: "pi auth login",
        installHint: t("settings.providers.guide.piInstall"),
        loginHint: t("settings.providers.guide.piLogin"),
        defaultExecutable: "C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd",
        defaultVersion: "1.8.0",
      };
    case "kimi":
      return {
        loginCommand: "kimi",
        installHint: t("settings.providers.guide.kimiInstall"),
        loginHint: t("settings.providers.guide.kimiLogin"),
        defaultExecutable: "C:\\Users\\demo\\AppData\\Roaming\\npm\\kimi.cmd",
        defaultVersion: "1.2.0",
      };
    case "minimax":
      return {
        loginCommand: "mcode login",
        installHint: t("settings.providers.guide.minimaxInstall"),
        loginHint: t("settings.providers.guide.minimaxLogin"),
        defaultExecutable: "C:\\Users\\demo\\AppData\\Roaming\\npm\\mcode.cmd",
        defaultVersion: "1.0.0",
      };
    case "mock":
      return {
        loginCommand: "mock",
        installHint: t("settings.providers.guide.mockInstall"),
        loginHint: t("settings.providers.guide.mockLogin"),
        defaultExecutable: "mock://in-process",
        defaultVersion: "0.1.0-mock",
      };
    default:
      return null;
  }
}

function guideFor(providerId: ProviderId): ProviderGuide {
  if (isCustomAcpProviderId(providerId) || providerId.startsWith("acp:")) {
    return {
      loginCommand: "",
      installHint: t("settings.providers.guide.acpInstall"),
      loginHint: t("settings.providers.guide.acpLogin"),
      defaultExecutable: "",
      defaultVersion: "",
    };
  }
  const remote = parseRemoteProviderId(providerId);
  if (remote && !remote.isCustomAcp) {
    const base = builtinGuide(remote.kind);
    if (base) {
      return {
        ...base,
        defaultExecutable: remote.kind,
      };
    }
  }
  return (
    builtinGuide(providerId) ?? {
      loginCommand: `${providerId} login`,
      installHint: t("settings.providers.guide.genericInstall", {
        id: providerId,
      }),
      loginHint: t("settings.providers.guide.genericLogin", { id: providerId }),
      defaultExecutable: providerId,
      defaultVersion: "0.1.0",
    }
  );
}

/** Returns the terminal login command associated with a provider (or SSH remote login guidance). */
export function getProviderLoginCommand(
  provider: ProviderInfo,
  sshHost?: SshHostConfig,
): string {
  const remote = parseRemoteProviderId(provider.id);
  if (remote && !remote.isCustomAcp) {
    const target = sshHost
      ? `${sshHost.user ? `${sshHost.user}@` : ""}${sshHost.host}`
      : "<host>";
    const portArg = sshHost?.port ? ` -p ${sshHost.port}` : "";
    const remoteCmd =
      remote.kind === "agy"
        ? `${sshHost?.agyCommand ?? "agy"} login --no-browser`
        : remote.kind === "claude"
          ? `${sshHost?.claudeCommand ?? "claude"} auth login`
          : remote.kind === "opencode"
            ? `${sshHost?.opencodeCommand ?? "opencode"} auth login`
            : remote.kind === "pi"
              ? `${sshHost?.piCommand ?? "pi"} auth login --no-browser <provider>`
              : `${sshHost?.codexCommand ?? "codex"} login --device-auth`;
    return `ssh -t${portArg} ${target} ${remoteCmd}`;
  }
  const fromDetail = provider.statusDetail?.match(/`([^`]+)`/)?.[1]?.trim();
  if (fromDetail) return fromDetail;
  return guideFor(provider.id).loginCommand;
}

/** Returns official installation guidance for a provider (independent of current status). */
export function getProviderInstallHint(providerId: ProviderId): string {
  return guideFor(providerId).installHint;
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
      return t("settings.providers.guide.probeError");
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
        .map((item) => ({ key: item.key.trim(), value: item.value }))
        .filter((item) => item.key.length > 0)
    : [];
  const seenDisabled = new Set<string>();
  const disabledModels: string[] = [];
  if (Array.isArray(record.disabledModels)) {
    for (const item of record.disabledModels) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seenDisabled.has(trimmed)) continue;
      seenDisabled.add(trimmed);
      disabledModels.push(trimmed);
    }
  }
  const { endpoints, activeEndpointId } = sanitizeEndpoints(
    record.endpoints,
    record.activeEndpointId,
  );
  return {
    processMode,
    executable,
    extraArgs,
    env,
    enabled: record.enabled !== false,
    disabledModels,
    ...(activeEndpointId ? { activeEndpointId } : {}),
    ...(endpoints.length > 0 ? { endpoints } : {}),
  };
}

function loadStoredConfigs(): Record<ProviderId, ProviderConfig> {
  if (!isMockApi || typeof localStorage === "undefined") return {};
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

function persistLocalConfigs(
  configs: Record<ProviderId, ProviderConfig>,
): void {
  if (!isMockApi || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PROVIDER_CONFIGS_KEY, JSON.stringify(configs));
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

const pendingWrites = new Map<ProviderId, Promise<void>>();
const writeGenerations = new Map<ProviderId, number>();

function enqueuePersist(
  providerId: ProviderId,
  config: ProviderConfig,
): Promise<void> {
  const gen = (writeGenerations.get(providerId) ?? 0) + 1;
  writeGenerations.set(providerId, gen);
  const previous = pendingWrites.get(providerId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const saved = await api.providerConfigSet(providerId, config);
      if (writeGenerations.get(providerId) === gen) {
        useProviderConfigsStore.setState((state) => {
          const updated = {
            ...state.configs,
            [providerId]: sanitizeConfig(saved),
          };
          persistLocalConfigs(updated);
          return { configs: updated };
        });
      }
    });
  pendingWrites.set(providerId, next);
  void next.catch((error) =>
    console.error(`Could not persist provider config for ${providerId}`, error),
  );
  return next;
}

interface ProviderConfigsState {
  configs: Record<ProviderId, ProviderConfig>;
  loaded: Record<ProviderId, boolean>;
  getConfig: (providerId: ProviderId) => ProviderConfig;
  loadConfig: (providerId: ProviderId) => Promise<ProviderConfig>;
  loadConfigs: (providerIds: ProviderId[]) => Promise<void>;
  updateConfig: (
    providerId: ProviderId,
    patch: Partial<ProviderConfig>,
  ) => Promise<void>;
  forgetConfig: (providerId: ProviderId) => void;
  resetAll: () => void;
}

/**
 * Zustand store backed by `provider_config_get` / `provider_config_set` IPC commands
 * (`provider_configs.config_json` in SQLite on desktop, localStorage mirror in mock mode).
 */
export const useProviderConfigsStore = create<ProviderConfigsState>(
  (set, get) => ({
    configs: loadStoredConfigs(),
    loaded: {},
    getConfig: (providerId) =>
      get().configs[providerId] ?? defaultProviderConfig,
    loadConfig: async (providerId) => {
      await pendingWrites.get(providerId)?.catch(() => undefined);
      const startGen = writeGenerations.get(providerId) ?? 0;
      const remote = sanitizeConfig(await api.providerConfigGet(providerId));
      // Do not overwrite an optimistic local edit that started while loading.
      if ((writeGenerations.get(providerId) ?? 0) === startGen) {
        set((state) => {
          const next = { ...state.configs, [providerId]: remote };
          persistLocalConfigs(next);
          return {
            configs: next,
            loaded: { ...state.loaded, [providerId]: true },
          };
        });
        return remote;
      }
      set((state) => ({
        loaded: { ...state.loaded, [providerId]: true },
      }));
      return get().configs[providerId] ?? remote;
    },
    loadConfigs: async (providerIds) => {
      await Promise.all(
        providerIds.map((providerId) =>
          get()
            .loadConfig(providerId)
            .catch(() => undefined),
        ),
      );
    },
    updateConfig: (providerId, patch) => {
      const current = get().configs[providerId] ?? defaultProviderConfig;
      const merged = sanitizeConfig({ ...current, ...patch });
      const next = { ...get().configs, [providerId]: merged };
      set({ configs: next });
      persistLocalConfigs(next);
      return enqueuePersist(providerId, merged);
    },
    resetAll: () => {
      pendingWrites.clear();
      writeGenerations.clear();
      set({ configs: {}, loaded: {} });
      persistLocalConfigs({});
    },
    forgetConfig: (providerId) => {
      writeGenerations.set(
        providerId,
        (writeGenerations.get(providerId) ?? 0) + 1,
      );
      set(({ configs, loaded }) => {
        const { [providerId]: _config, ...nextConfigs } = configs;
        const { [providerId]: _loaded, ...nextLoaded } = loaded;
        persistLocalConfigs(nextConfigs);
        return { configs: nextConfigs, loaded: nextLoaded };
      });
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
        statusDetail: t("settings.providers.guide.mockStartError", {
          name: provider.displayName || provider.id,
        }),
      };
    }),
  }));
}
