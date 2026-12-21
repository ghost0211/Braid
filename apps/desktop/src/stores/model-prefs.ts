/**
 * Per-provider browser persistence for model favorites, recent models (max 5),
 * and last selected reasoning effort per model.
 */

import type { Effort } from "@braid/protocol-ts";
import { useSyncExternalStore } from "react";

export const MODEL_PREFS_STORAGE_KEY = "braid-model-prefs-v1";
export const MAX_RECENT_MODELS = 5;

export interface ProviderModelPrefs {
  readonly favorites: readonly string[];
  readonly recent: readonly string[];
  readonly effortByModel: Readonly<Record<string, Effort>>;
}

export type ModelPrefsMap = Record<string, ProviderModelPrefs>;

export const EMPTY_PROVIDER_MODEL_PREFS: ProviderModelPrefs = Object.freeze({
  favorites: Object.freeze([]),
  recent: Object.freeze([]),
  effortByModel: Object.freeze({}),
});

const VALID_EFFORTS: ReadonlySet<string> = new Set<Effort>([
  "low",
  "medium",
  "high",
  "xHigh",
  "max",
]);

const listeners = new Set<() => void>();

let cachedStorageAvailable = true;
let cachedRaw: string | null | undefined;
let cachedMap: ModelPrefsMap = {};
let memoryFallbackMap: ModelPrefsMap = {};

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function isValidEffort(value: unknown): value is Effort {
  return typeof value === "string" && VALID_EFFORTS.has(value);
}

function sanitizeStringList(value: unknown, maxLength?: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (maxLength !== undefined && out.length >= maxLength) {
      break;
    }
  }
  return out;
}

function sanitizeEffortMap(value: unknown): Record<string, Effort> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, Effort> = {};
  for (const [modelId, effort] of Object.entries(
    value as Record<string, unknown>,
  )) {
    const trimmed = modelId.trim();
    if (!trimmed || !isValidEffort(effort)) continue;
    out[trimmed] = effort;
  }
  return out;
}

function sanitizeProviderPrefs(raw: unknown): ProviderModelPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      favorites: [],
      recent: [],
      effortByModel: {},
    };
  }
  const record = raw as Record<string, unknown>;
  return {
    favorites: sanitizeStringList(record.favorites),
    recent: sanitizeStringList(record.recent, MAX_RECENT_MODELS),
    effortByModel: sanitizeEffortMap(record.effortByModel),
  };
}

function sanitizeModelPrefsMap(raw: unknown): ModelPrefsMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: ModelPrefsMap = {};
  for (const [providerId, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    const trimmed = providerId.trim();
    if (!trimmed) continue;
    const prefs = sanitizeProviderPrefs(value);
    if (
      prefs.favorites.length > 0 ||
      prefs.recent.length > 0 ||
      Object.keys(prefs.effortByModel).length > 0
    ) {
      out[trimmed] = prefs;
    }
  }
  return out;
}

function readRawFromStorage(): { ok: boolean; raw: string | null } {
  if (typeof localStorage === "undefined") {
    return { ok: false, raw: null };
  }
  try {
    return { ok: true, raw: localStorage.getItem(MODEL_PREFS_STORAGE_KEY) };
  } catch {
    return { ok: false, raw: null };
  }
}

function getCachedMap(): ModelPrefsMap {
  const { ok, raw } = readRawFromStorage();
  if (!ok) {
    cachedStorageAvailable = false;
    return memoryFallbackMap;
  }
  if (!cachedStorageAvailable || raw !== cachedRaw) {
    cachedStorageAvailable = true;
    cachedRaw = raw;
    if (!raw) {
      cachedMap = {};
    } else {
      try {
        cachedMap = sanitizeModelPrefsMap(JSON.parse(raw));
      } catch {
        cachedMap = {};
      }
    }
  }
  return cachedMap;
}

function persistMap(nextMap: ModelPrefsMap): void {
  const sanitized = sanitizeModelPrefsMap(nextMap);
  const serialized = JSON.stringify(sanitized);
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(MODEL_PREFS_STORAGE_KEY, serialized);
      cachedStorageAvailable = true;
      cachedRaw = serialized;
      cachedMap = sanitized;
      memoryFallbackMap = sanitized;
      notifyListeners();
      return;
    } catch {
      /* Storage may be unavailable or full; fall back to in-memory cache. */
    }
  }
  cachedStorageAvailable = false;
  cachedRaw = undefined;
  cachedMap = sanitized;
  memoryFallbackMap = sanitized;
  notifyListeners();
}

function cloneMapWithProvider(
  providerId: string,
  updater: (current: ProviderModelPrefs) => ProviderModelPrefs,
): ProviderModelPrefs {
  const trimmedProvider = providerId.trim();
  if (!trimmedProvider) return EMPTY_PROVIDER_MODEL_PREFS;
  const currentMap = getCachedMap();
  const current = currentMap[trimmedProvider] ?? EMPTY_PROVIDER_MODEL_PREFS;
  const nextProviderPrefs = sanitizeProviderPrefs(updater(current));
  const nextMap: ModelPrefsMap = {
    ...currentMap,
    [trimmedProvider]: nextProviderPrefs,
  };
  persistMap(nextMap);
  return getCachedMap()[trimmedProvider] ?? EMPTY_PROVIDER_MODEL_PREFS;
}

/** Reads all per-provider model preferences with corruption and storage fallback. */
export function loadModelPrefs(): ModelPrefsMap {
  return getCachedMap();
}

/** Returns preferences for a single provider (or an empty frozen snapshot when unset). */
export function getProviderModelPrefs(
  providerId?: string | null,
): ProviderModelPrefs {
  if (!providerId) return EMPTY_PROVIDER_MODEL_PREFS;
  const trimmed = providerId.trim();
  if (!trimmed) return EMPTY_PROVIDER_MODEL_PREFS;
  return getCachedMap()[trimmed] ?? EMPTY_PROVIDER_MODEL_PREFS;
}

/** Toggles whether `modelId` is starred under `providerId`. */
export function toggleFavoriteModel(
  providerId: string,
  modelId: string,
): ProviderModelPrefs {
  const trimmedModel = modelId.trim();
  if (!trimmedModel) return getProviderModelPrefs(providerId);
  return cloneMapWithProvider(providerId, (current) => {
    const exists = current.favorites.includes(trimmedModel);
    const favorites = exists
      ? current.favorites.filter((id) => id !== trimmedModel)
      : [trimmedModel, ...current.favorites];
    return {
      ...current,
      favorites,
    };
  });
}

/**
 * Records `modelId` as the most recently used model for `providerId` (deduplicated,
 * capped at 5). When `previousModelId` differs from `modelId`, it is retained right
 * after `modelId` so one-click switch-back works immediately.
 */
export function recordRecentModel(
  providerId: string,
  modelId: string,
  previousModelId?: string | null,
): ProviderModelPrefs {
  const trimmedModel = modelId.trim();
  if (!trimmedModel) return getProviderModelPrefs(providerId);
  const trimmedPrev = previousModelId?.trim() ?? "";

  return cloneMapWithProvider(providerId, (current) => {
    const next: string[] = [trimmedModel];
    if (trimmedPrev && trimmedPrev !== trimmedModel) {
      next.push(trimmedPrev);
    }
    for (const entry of current.recent) {
      if (entry === trimmedModel || entry === trimmedPrev) continue;
      next.push(entry);
      if (next.length >= MAX_RECENT_MODELS) break;
    }
    return {
      ...current,
      recent: next.slice(0, MAX_RECENT_MODELS),
    };
  });
}

/**
 * Remembers (or clears when `effort === null`) the last explicitly chosen reasoning
 * effort for `(providerId, modelId)`.
 */
export function rememberModelEffort(
  providerId: string,
  modelId: string,
  effort: Effort | null,
): ProviderModelPrefs {
  const trimmedModel = modelId.trim();
  if (!trimmedModel) return getProviderModelPrefs(providerId);
  return cloneMapWithProvider(providerId, (current) => {
    const nextEfforts: Record<string, Effort> = { ...current.effortByModel };
    if (effort === null) {
      delete nextEfforts[trimmedModel];
    } else if (isValidEffort(effort)) {
      nextEfforts[trimmedModel] = effort;
    }
    return {
      ...current,
      effortByModel: nextEfforts,
    };
  });
}

/**
 * Looks up the remembered effort for `(providerId, modelId)`, validating against
 * `supportedEfforts` when provided.
 */
export function getRememberedModelEffort(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
  supportedEfforts?: readonly Effort[],
): Effort | null {
  if (!providerId || !modelId) return null;
  const trimmedModel = modelId.trim();
  if (!trimmedModel) return null;
  const saved = getProviderModelPrefs(providerId).effortByModel[trimmedModel];
  if (!saved) return null;
  if (supportedEfforts && !supportedEfforts.includes(saved)) {
    return null;
  }
  return saved;
}

/**
 * Finds the most recently used model for `providerId` that differs from `currentModelId`
 * and is present in `availableModelIds` (when supplied).
 */
export function getPreviousModelId(
  providerId: string | null | undefined,
  currentModelId: string | null | undefined,
  availableModelIds?: readonly string[],
): string | null {
  if (!providerId) return null;
  const current = currentModelId?.trim() ?? "";
  const availableSet = availableModelIds ? new Set(availableModelIds) : null;
  const { recent } = getProviderModelPrefs(providerId);
  for (const candidate of recent) {
    if (candidate === current) continue;
    if (availableSet && !availableSet.has(candidate)) continue;
    return candidate;
  }
  return null;
}

/** Clears all persisted and in-memory model preferences. */
export function clearModelPrefs(): void {
  cachedRaw = null;
  cachedMap = {};
  memoryFallbackMap = {};
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(MODEL_PREFS_STORAGE_KEY);
    } catch {
      /* Storage may be unavailable. */
    }
  }
  notifyListeners();
}

/** Subscribes to model preference mutations within the current window. */
export function subscribeModelPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook returning a live, referentially stable preference snapshot for `providerId`. */
export function useProviderModelPrefs(
  providerId?: string | null,
): ProviderModelPrefs {
  const normalized = providerId?.trim() || "";
  return useSyncExternalStore(
    subscribeModelPrefs,
    () =>
      normalized
        ? (getCachedMap()[normalized] ?? EMPTY_PROVIDER_MODEL_PREFS)
        : EMPTY_PROVIDER_MODEL_PREFS,
    () => EMPTY_PROVIDER_MODEL_PREFS,
  );
}
