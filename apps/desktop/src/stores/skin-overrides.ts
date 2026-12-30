/**
 * Browser persistence for per-skin live display overrides (`skinId -> override`).
 *
 * Stored separately from skin package manifests so users can freely tune panel glass blur,
 * panel opacity, and background scrim darkness on any built-in, marketplace, or custom skin
 * in real time without duplicating the skin or altering package SHA-256 hashes.
 */

import { useSyncExternalStore } from "react";

export const SKIN_DISPLAY_OVERRIDES_STORAGE_KEY =
  "braid-skin-display-overrides-v1";

export const MIN_OVERRIDE_PANEL_BLUR_PX = 0;
export const MAX_OVERRIDE_PANEL_BLUR_PX = 24;
export const MIN_OVERRIDE_PANEL_OPACITY = 0.45;
export const MAX_OVERRIDE_PANEL_OPACITY = 1;
export const MIN_OVERRIDE_BG_SCRIM_OPACITY = 0;
export const MAX_OVERRIDE_BG_SCRIM_OPACITY = 0.8;
export const MIN_OVERRIDE_COMPOSER_BLUR_PX = 0;
export const MAX_OVERRIDE_COMPOSER_BLUR_PX = 24;
export const MIN_OVERRIDE_COMPOSER_OPACITY = 0.25;
export const MAX_OVERRIDE_COMPOSER_OPACITY = 1;

export interface SkinDisplayOverride {
  /** Override frosted panel backdrop blur radius in px (`0..24`). */
  panelBlurPx?: number;
  /** Override frosted panel surface opacity (`0.45..1`). */
  panelOpacity?: number;
  /** Override app wallpaper scrim opacity (`0..0.8`). */
  bgScrimOpacity?: number;
  /** Override frosted composer backdrop blur radius in px (`0..24`). */
  composerBlurPx?: number;
  /** Override frosted composer card opacity (`0.25..1`). */
  composerOpacity?: number;
}

export type SkinDisplayOverridesMap = Readonly<
  Record<string, Readonly<SkinDisplayOverride>>
>;

export const SKIN_DISPLAY_PRESETS = {
  crisp: {
    panelBlurPx: 0,
    panelOpacity: 0.62,
    bgScrimOpacity: 0.08,
    composerBlurPx: 10,
    composerOpacity: 0.56,
  },
  softGlass: {
    panelBlurPx: 4,
    panelOpacity: 0.68,
    bgScrimOpacity: 0.14,
    composerBlurPx: 14,
    composerOpacity: 0.62,
  },
  highReadability: {
    panelBlurPx: 10,
    panelOpacity: 0.82,
    bgScrimOpacity: 0.24,
    composerBlurPx: 16,
    composerOpacity: 0.78,
  },
} as const satisfies Record<string, Required<SkinDisplayOverride>>;

export type SkinDisplayPresetId = keyof typeof SKIN_DISPLAY_PRESETS;

const listeners = new Set<() => void>();

let cachedStorageAvailable = true;
let cachedRaw: string | null | undefined;
let cachedMap: SkinDisplayOverridesMap = Object.freeze({});
let memoryFallbackMap: SkinDisplayOverridesMap = Object.freeze({});

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function getStorage(): Storage | null {
  if (!cachedStorageAvailable || typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    cachedStorageAvailable = false;
    return null;
  }
}

export function clampOverridePanelBlurPx(value: number): number {
  if (!Number.isFinite(value)) return MIN_OVERRIDE_PANEL_BLUR_PX;
  return Math.round(
    Math.min(
      MAX_OVERRIDE_PANEL_BLUR_PX,
      Math.max(MIN_OVERRIDE_PANEL_BLUR_PX, value),
    ),
  );
}

export function clampOverridePanelOpacity(value: number): number {
  if (!Number.isFinite(value)) return 0.68;
  return (
    Math.round(
      Math.min(
        MAX_OVERRIDE_PANEL_OPACITY,
        Math.max(MIN_OVERRIDE_PANEL_OPACITY, value),
      ) * 100,
    ) / 100
  );
}

export function clampOverrideBgScrimOpacity(value: number): number {
  if (!Number.isFinite(value)) return 0.14;
  return (
    Math.round(
      Math.min(
        MAX_OVERRIDE_BG_SCRIM_OPACITY,
        Math.max(MIN_OVERRIDE_BG_SCRIM_OPACITY, value),
      ) * 100,
    ) / 100
  );
}

export function clampOverrideComposerBlurPx(value: number): number {
  if (!Number.isFinite(value)) return MIN_OVERRIDE_COMPOSER_BLUR_PX;
  return Math.round(
    Math.min(
      MAX_OVERRIDE_COMPOSER_BLUR_PX,
      Math.max(MIN_OVERRIDE_COMPOSER_BLUR_PX, value),
    ),
  );
}

export function clampOverrideComposerOpacity(value: number): number {
  if (!Number.isFinite(value)) return 0.62;
  return (
    Math.round(
      Math.min(
        MAX_OVERRIDE_COMPOSER_OPACITY,
        Math.max(MIN_OVERRIDE_COMPOSER_OPACITY, value),
      ) * 100,
    ) / 100
  );
}

function sanitizeOverride(raw: unknown): Readonly<SkinDisplayOverride> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: SkinDisplayOverride = {};
  if (typeof obj.panelBlurPx === "number" && Number.isFinite(obj.panelBlurPx)) {
    out.panelBlurPx = clampOverridePanelBlurPx(obj.panelBlurPx);
  }
  if (
    typeof obj.panelOpacity === "number" &&
    Number.isFinite(obj.panelOpacity)
  ) {
    out.panelOpacity = clampOverridePanelOpacity(obj.panelOpacity);
  }
  if (
    typeof obj.bgScrimOpacity === "number" &&
    Number.isFinite(obj.bgScrimOpacity)
  ) {
    out.bgScrimOpacity = clampOverrideBgScrimOpacity(obj.bgScrimOpacity);
  }
  if (
    typeof obj.composerBlurPx === "number" &&
    Number.isFinite(obj.composerBlurPx)
  ) {
    out.composerBlurPx = clampOverrideComposerBlurPx(obj.composerBlurPx);
  }
  if (
    typeof obj.composerOpacity === "number" &&
    Number.isFinite(obj.composerOpacity)
  ) {
    out.composerOpacity = clampOverrideComposerOpacity(obj.composerOpacity);
  }
  if (
    out.panelBlurPx === undefined &&
    out.panelOpacity === undefined &&
    out.bgScrimOpacity === undefined &&
    out.composerBlurPx === undefined &&
    out.composerOpacity === undefined
  ) {
    return null;
  }
  return Object.freeze(out);
}

function parseMap(raw: string | null): SkinDisplayOverridesMap {
  if (!raw) return Object.freeze({});
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.freeze({});
    }
    const next: Record<string, Readonly<SkinDisplayOverride>> = {};
    for (const [skinId, value] of Object.entries(parsed)) {
      const id = skinId.trim();
      if (!id) continue;
      const sanitized = sanitizeOverride(value);
      if (sanitized) {
        next[id] = sanitized;
      }
    }
    return Object.freeze(next);
  } catch {
    return Object.freeze({});
  }
}

function readMap(): SkinDisplayOverridesMap {
  const storage = getStorage();
  if (!storage) return memoryFallbackMap;
  try {
    const raw = storage.getItem(SKIN_DISPLAY_OVERRIDES_STORAGE_KEY);
    if (raw === cachedRaw) return cachedMap;
    cachedRaw = raw;
    cachedMap = parseMap(raw);
    return cachedMap;
  } catch {
    cachedStorageAvailable = false;
    return memoryFallbackMap;
  }
}

function writeMap(next: SkinDisplayOverridesMap): void {
  const frozen = Object.freeze({ ...next });
  memoryFallbackMap = frozen;
  const storage = getStorage();
  if (storage) {
    try {
      const serialized = JSON.stringify(frozen);
      storage.setItem(SKIN_DISPLAY_OVERRIDES_STORAGE_KEY, serialized);
      cachedRaw = serialized;
      cachedMap = frozen;
    } catch {
      cachedStorageAvailable = false;
    }
  } else {
    cachedMap = frozen;
  }
  notifyListeners();
}

/** Subscribes to display override mutations (local edits + cross-window storage events). */
export function subscribeSkinDisplayOverrides(
  listener: () => void,
): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === SKIN_DISPLAY_OVERRIDES_STORAGE_KEY
    ) {
      cachedRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

/** Reactive hook returning the full per-skin display overrides map. */
export function useSkinDisplayOverrides(): SkinDisplayOverridesMap {
  return useSyncExternalStore(subscribeSkinDisplayOverrides, readMap, readMap);
}

/** Reactive hook returning the persisted display override for a single skin (or null). */
export function useSkinDisplayOverride(
  skinId: string | null | undefined,
): Readonly<SkinDisplayOverride> | null {
  const map = useSkinDisplayOverrides();
  if (!skinId) return null;
  return map[skinId] ?? null;
}

/** Synchronously reads the display override for a skin (consumed by skin runtime CSS builder). */
export function getSkinDisplayOverride(
  skinId: string,
): Readonly<SkinDisplayOverride> | null {
  const id = skinId.trim();
  if (!id) return null;
  return readMap()[id] ?? null;
}

/** Merges a partial display override for `skinId` and persists it immediately. */
export function setSkinDisplayOverride(
  skinId: string,
  patch: Partial<SkinDisplayOverride>,
): void {
  const id = skinId.trim();
  if (!id) return;
  const map = readMap();
  const prev = map[id] ?? {};
  const merged = sanitizeOverride({ ...prev, ...patch });
  if (!merged) return;
  if (
    prev.panelBlurPx === merged.panelBlurPx &&
    prev.panelOpacity === merged.panelOpacity &&
    prev.bgScrimOpacity === merged.bgScrimOpacity &&
    prev.composerBlurPx === merged.composerBlurPx &&
    prev.composerOpacity === merged.composerOpacity
  ) {
    return;
  }
  writeMap({ ...map, [id]: merged });
}

/** Removes any custom display override for `skinId`, restoring the skin's own manifest defaults. */
export function clearSkinDisplayOverride(skinId: string): void {
  const id = skinId.trim();
  if (!id) return;
  const map = readMap();
  if (!(id in map)) return;
  const next: Record<string, Readonly<SkinDisplayOverride>> = { ...map };
  delete next[id];
  writeMap(next);
}

/** Prunes saved display overrides for a deleted skin ID. */
export function pruneDeletedSkinOverride(skinId: string): void {
  clearSkinDisplayOverride(skinId);
}

/** Resets in-memory and localStorage display override state (for unit tests). */
export function resetSkinDisplayOverridesForTests(): void {
  cachedStorageAvailable = true;
  cachedRaw = undefined;
  cachedMap = Object.freeze({});
  memoryFallbackMap = Object.freeze({});
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(SKIN_DISPLAY_OVERRIDES_STORAGE_KEY);
    } catch {
      /* ignore unavailable storage in tests */
    }
  }
  notifyListeners();
}
