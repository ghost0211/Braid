import type {
  ProviderEndpointAuthHeader,
  ProviderEndpointKeySource,
  ProviderEndpointProfile,
} from "@braid/protocol-ts";
import type { MessageKey } from "../../i18n";

export type EndpointProviderKind = "claude" | "codex";

export interface EndpointPresetTemplate {
  id: string;
  labelKey: MessageKey;
  nameKey: MessageKey;
  baseUrl: string;
  keySource: ProviderEndpointKeySource;
  envVarName: string | null;
  authHeader: ProviderEndpointAuthHeader;
  defaultModel: string;
  models: string[];
  disableNonessentialTraffic: boolean;
}

/** Returns `"claude"` or `"codex"` when `providerId` supports third-party model endpoints. */
export function getEndpointProviderKind(
  providerId: string,
): EndpointProviderKind | null {
  const trimmed = providerId.trim();
  if (trimmed === "claude") return "claude";
  if (trimmed === "codex") return "codex";
  if (trimmed.startsWith("ssh:")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const suffix = rest.slice(sep + 1);
      if (suffix === "claude") return "claude";
      if (suffix === "codex") return "codex";
    }
  }
  return null;
}

export const CLAUDE_ENDPOINT_PRESETS: readonly EndpointPresetTemplate[] = [
  {
    id: "deepseek",
    labelKey: "settings.providers.endpoints.preset.deepseekLabel",
    nameKey: "settings.providers.endpoints.preset.deepseekName",
    baseUrl: "https://api.deepseek.com/anthropic",
    keySource: "keychain",
    envVarName: "DEEPSEEK_API_KEY",
    authHeader: "authToken",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    disableNonessentialTraffic: true,
  },
  {
    id: "glm",
    labelKey: "settings.providers.endpoints.preset.glmLabel",
    nameKey: "settings.providers.endpoints.preset.glmName",
    baseUrl: "https://open.bigmodel.cn/api/anthropic",
    keySource: "keychain",
    envVarName: "ZHIPU_API_KEY",
    authHeader: "authToken",
    defaultModel: "glm-4.7",
    models: ["glm-4.7", "glm-4.6"],
    disableNonessentialTraffic: true,
  },
  {
    id: "kimi",
    labelKey: "settings.providers.endpoints.preset.kimiLabel",
    nameKey: "settings.providers.endpoints.preset.kimiName",
    baseUrl: "https://api.moonshot.cn/anthropic",
    keySource: "keychain",
    envVarName: "MOONSHOT_API_KEY",
    authHeader: "authToken",
    defaultModel: "kimi-k2.5",
    models: ["kimi-k2.5", "kimi-k2-thinking"],
    disableNonessentialTraffic: true,
  },
  {
    id: "minimax",
    labelKey: "settings.providers.endpoints.preset.minimaxLabel",
    nameKey: "settings.providers.endpoints.preset.minimaxName",
    baseUrl: "https://api.minimaxi.com/anthropic",
    keySource: "keychain",
    envVarName: "MINIMAX_API_KEY",
    authHeader: "authToken",
    defaultModel: "MiniMax-M2.1",
    models: ["MiniMax-M2.1"],
    disableNonessentialTraffic: true,
  },
  {
    id: "openrouter",
    labelKey: "settings.providers.endpoints.preset.openrouterLabel",
    nameKey: "settings.providers.endpoints.preset.openrouterName",
    baseUrl: "https://openrouter.ai/api",
    keySource: "keychain",
    envVarName: "OPENROUTER_API_KEY",
    authHeader: "authToken",
    defaultModel: "anthropic/claude-sonnet-4",
    models: ["anthropic/claude-sonnet-4", "deepseek/deepseek-r1"],
    disableNonessentialTraffic: true,
  },
  {
    id: "dashscope",
    labelKey: "settings.providers.endpoints.preset.dashscopeLabel",
    nameKey: "settings.providers.endpoints.preset.dashscopeName",
    baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic",
    keySource: "keychain",
    envVarName: "DASHSCOPE_API_KEY",
    authHeader: "authToken",
    defaultModel: "qwen3-coder-plus",
    models: ["qwen3-coder-plus", "qwen3-max"],
    disableNonessentialTraffic: true,
  },
  {
    id: "siliconflow",
    labelKey: "settings.providers.endpoints.preset.siliconflowLabel",
    nameKey: "settings.providers.endpoints.preset.siliconflowName",
    baseUrl: "https://api.siliconflow.cn/v1",
    keySource: "keychain",
    envVarName: "SILICONFLOW_API_KEY",
    authHeader: "authToken",
    defaultModel: "deepseek-ai/DeepSeek-V3",
    models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1"],
    disableNonessentialTraffic: true,
  },
  {
    id: "ollama",
    labelKey: "settings.providers.endpoints.preset.ollamaLabel",
    nameKey: "settings.providers.endpoints.preset.ollamaName",
    baseUrl: "http://127.0.0.1:11434",
    keySource: "none",
    envVarName: null,
    authHeader: "authToken",
    defaultModel: "qwen3-coder",
    models: ["qwen3-coder"],
    disableNonessentialTraffic: true,
  },
  {
    id: "custom",
    labelKey: "settings.providers.endpoints.preset.customLabel",
    nameKey: "settings.providers.endpoints.preset.customClaudeName",
    baseUrl: "",
    keySource: "keychain",
    envVarName: "ANTHROPIC_COMPAT_API_KEY",
    authHeader: "authToken",
    defaultModel: "",
    models: [],
    disableNonessentialTraffic: true,
  },
];

export const CODEX_ENDPOINT_PRESETS: readonly EndpointPresetTemplate[] = [
  {
    id: "openrouter",
    labelKey: "settings.providers.endpoints.preset.openrouterLabel",
    nameKey: "settings.providers.endpoints.preset.openrouterResponsesName",
    baseUrl: "https://openrouter.ai/api/v1",
    keySource: "keychain",
    envVarName: "OPENROUTER_API_KEY",
    authHeader: "authToken",
    defaultModel: "openai/gpt-4.1",
    models: ["openai/gpt-4.1", "anthropic/claude-sonnet-4"],
    disableNonessentialTraffic: true,
  },
  {
    id: "dashscope",
    labelKey: "settings.providers.endpoints.preset.dashscopeLabel",
    nameKey: "settings.providers.endpoints.preset.dashscopeName",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    keySource: "keychain",
    envVarName: "DASHSCOPE_API_KEY",
    authHeader: "authToken",
    defaultModel: "qwen3-coder-plus",
    models: ["qwen3-coder-plus", "qwen3-max"],
    disableNonessentialTraffic: true,
  },
  {
    id: "deepseek",
    labelKey: "settings.providers.endpoints.preset.deepseekLabel",
    nameKey: "settings.providers.endpoints.preset.deepseekResponsesName",
    baseUrl: "https://api.deepseek.com/v1",
    keySource: "keychain",
    envVarName: "DEEPSEEK_API_KEY",
    authHeader: "authToken",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    disableNonessentialTraffic: true,
  },
  {
    id: "glm",
    labelKey: "settings.providers.endpoints.preset.glmLabel",
    nameKey: "settings.providers.endpoints.preset.glmName",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    keySource: "keychain",
    envVarName: "ZHIPU_API_KEY",
    authHeader: "authToken",
    defaultModel: "glm-4.7",
    models: ["glm-4.7"],
    disableNonessentialTraffic: true,
  },
  {
    id: "ollama",
    labelKey: "settings.providers.endpoints.preset.ollamaLabel",
    nameKey: "settings.providers.endpoints.preset.ollamaName",
    baseUrl: "http://127.0.0.1:11434/v1",
    keySource: "none",
    envVarName: null,
    authHeader: "authToken",
    defaultModel: "qwen3-coder",
    models: ["qwen3-coder"],
    disableNonessentialTraffic: true,
  },
  {
    id: "lmstudio",
    labelKey: "settings.providers.endpoints.preset.lmstudioLabel",
    nameKey: "settings.providers.endpoints.preset.lmstudioName",
    baseUrl: "http://127.0.0.1:1234/v1",
    keySource: "none",
    envVarName: null,
    authHeader: "authToken",
    defaultModel: "",
    models: [],
    disableNonessentialTraffic: true,
  },
  {
    id: "custom",
    labelKey: "settings.providers.endpoints.preset.customLabel",
    nameKey: "settings.providers.endpoints.preset.customCodexName",
    baseUrl: "",
    keySource: "keychain",
    envVarName: "OPENAI_COMPAT_API_KEY",
    authHeader: "authToken",
    defaultModel: "",
    models: [],
    disableNonessentialTraffic: true,
  },
];

export function presetsForEndpointKind(
  kind: EndpointProviderKind,
): readonly EndpointPresetTemplate[] {
  return kind === "claude" ? CLAUDE_ENDPOINT_PRESETS : CODEX_ENDPOINT_PRESETS;
}

/** Generates a URL/TOML-safe unique profile ID for a new endpoint. */
export function createEndpointId(
  presetId: string,
  existing: readonly ProviderEndpointProfile[],
): string {
  const baseSlug =
    presetId
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "custom";
  const taken = new Set(existing.map((item) => item.id));
  const candidate = `ep-${baseSlug}`;
  if (!taken.has(candidate)) return candidate;
  for (let i = 2; i < 100; i += 1) {
    const next = `${candidate}-${i}`;
    if (!taken.has(next)) return next;
  }
  return `ep-${baseSlug}-${Date.now().toString(36)}`;
}

/** Sanitizes persisted endpoint arrays so frontend Zustand state matches backend validation. */
export function sanitizeEndpoints(
  rawEndpoints: unknown,
  rawActiveId: unknown,
): {
  endpoints: ProviderEndpointProfile[];
  activeEndpointId: string | null;
} {
  const endpoints: ProviderEndpointProfile[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawEndpoints)) {
    for (const item of rawEndpoints) {
      if (!item || typeof item !== "object") continue;
      const ep = item as Record<string, unknown>;
      const id = typeof ep.id === "string" ? ep.id.trim() : "";
      const baseUrl =
        typeof ep.baseUrl === "string"
          ? ep.baseUrl.trim().replace(/\/+$/, "")
          : "";
      if (!id || !baseUrl || seen.has(id)) continue;
      seen.add(id);
      const models = Array.isArray(ep.models)
        ? ep.models
            .filter((m): m is string => typeof m === "string")
            .map((m) => m.trim())
            .filter(Boolean)
        : [];
      const mapping =
        ep.modelMapping && typeof ep.modelMapping === "object"
          ? (ep.modelMapping as Record<string, unknown>)
          : null;
      endpoints.push({
        id,
        name:
          typeof ep.name === "string" && ep.name.trim().length > 0
            ? ep.name.trim()
            : id,
        preset:
          typeof ep.preset === "string" && ep.preset.trim().length > 0
            ? ep.preset.trim()
            : null,
        baseUrl,
        keySource:
          ep.keySource === "envVar" || ep.keySource === "none"
            ? ep.keySource
            : "keychain",
        envVarName:
          typeof ep.envVarName === "string" && ep.envVarName.trim().length > 0
            ? ep.envVarName.trim()
            : null,
        authHeader: ep.authHeader === "apiKey" ? "apiKey" : "authToken",
        wireApi: "responses",
        defaultModel:
          typeof ep.defaultModel === "string" &&
          ep.defaultModel.trim().length > 0
            ? ep.defaultModel.trim()
            : null,
        models,
        modelMapping: mapping
          ? {
              sonnet:
                typeof mapping.sonnet === "string" &&
                mapping.sonnet.trim().length > 0
                  ? mapping.sonnet.trim()
                  : null,
              opus:
                typeof mapping.opus === "string" &&
                mapping.opus.trim().length > 0
                  ? mapping.opus.trim()
                  : null,
              haiku:
                typeof mapping.haiku === "string" &&
                mapping.haiku.trim().length > 0
                  ? mapping.haiku.trim()
                  : null,
            }
          : null,
        disableNonessentialTraffic: ep.disableNonessentialTraffic !== false,
      });
    }
  }
  const activeEndpointId =
    typeof rawActiveId === "string" && seen.has(rawActiveId.trim())
      ? rawActiveId.trim()
      : null;
  return { endpoints, activeEndpointId };
}
