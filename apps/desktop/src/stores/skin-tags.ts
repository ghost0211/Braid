/**
 * Browser persistence for personal user-defined skin tags (`skinId -> tags[]`).
 *
 * Stored separately from skin package manifests so tags work for built-in presets,
 * downloaded community skins, and custom studio skins without modifying archive
 * hashes or losing tags on skin updates.
 */

import { useSyncExternalStore } from "react";

export const SKIN_USER_TAGS_STORAGE_KEY = "braid-skin-user-tags-v1";
export const MAX_USER_TAGS_PER_SKIN = 12;
export const MAX_USER_TAG_LENGTH = 24;

export type SkinUserTagsMap = Readonly<Record<string, readonly string[]>>;

const EMPTY_TAGS: readonly string[] = Object.freeze([]);
const listeners = new Set<() => void>();

let cachedStorageAvailable = true;
let cachedRaw: string | null | undefined;
let cachedMap: SkinUserTagsMap = Object.freeze({});
let memoryFallbackMap: SkinUserTagsMap = Object.freeze({});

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

/** Normalizes a raw user-entered tag: trims, collapses whitespace, strips commas, bounds length. */
export function normalizeUserSkinTag(raw: string): string | null {
  const cleaned = raw
    .replace(/[,，;；]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_USER_TAG_LENGTH).trim() || null;
}

/** Canonical case-insensitive comparison key for a skin tag. */
export function skinTagKey(tag: string): string {
  return tag.trim().toLowerCase();
}

function sanitizeTagList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return EMPTY_TAGS;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = normalizeUserSkinTag(item);
    if (!normalized) continue;
    const key = skinTagKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= MAX_USER_TAGS_PER_SKIN) break;
  }
  return out.length > 0 ? Object.freeze(out) : EMPTY_TAGS;
}

function parseMap(raw: string | null): SkinUserTagsMap {
  if (!raw) return Object.freeze({});
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.freeze({});
    }
    const next: Record<string, readonly string[]> = {};
    for (const [skinId, value] of Object.entries(parsed)) {
      const id = skinId.trim();
      if (!id) continue;
      const tags = sanitizeTagList(value);
      if (tags.length > 0) {
        next[id] = tags;
      }
    }
    return Object.freeze(next);
  } catch {
    return Object.freeze({});
  }
}

function readMap(): SkinUserTagsMap {
  const storage = getStorage();
  if (!storage) return memoryFallbackMap;
  try {
    const raw = storage.getItem(SKIN_USER_TAGS_STORAGE_KEY);
    if (raw === cachedRaw) return cachedMap;
    cachedRaw = raw;
    cachedMap = parseMap(raw);
    return cachedMap;
  } catch {
    cachedStorageAvailable = false;
    return memoryFallbackMap;
  }
}

function writeMap(next: SkinUserTagsMap): void {
  const frozen = Object.freeze({ ...next });
  memoryFallbackMap = frozen;
  const storage = getStorage();
  if (storage) {
    try {
      const serialized = JSON.stringify(frozen);
      storage.setItem(SKIN_USER_TAGS_STORAGE_KEY, serialized);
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

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SKIN_USER_TAGS_STORAGE_KEY) {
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

/** Reactive hook returning the full personal skin tags map (`skinId -> tags[]`). */
export function useSkinUserTags(): SkinUserTagsMap {
  return useSyncExternalStore(subscribe, readMap, readMap);
}

/** Returns personal user tags assigned to a single skin. */
export function getSkinUserTags(skinId: string): readonly string[] {
  return readMap()[skinId] ?? EMPTY_TAGS;
}

/** Adds one or more comma-separated personal tags to a skin. Returns true if changed. */
export function addSkinUserTag(skinId: string, rawInput: string): boolean {
  const id = skinId.trim();
  if (!id) return false;
  const parts = rawInput
    .split(/[,，;；]/)
    .map((part) => normalizeUserSkinTag(part))
    .filter((tag): tag is string => Boolean(tag));
  if (parts.length === 0) return false;

  const map = readMap();
  const existing = map[id] ?? EMPTY_TAGS;
  const seen = new Set(existing.map(skinTagKey));
  const next = [...existing];
  let changed = false;

  for (const tag of parts) {
    if (next.length >= MAX_USER_TAGS_PER_SKIN) break;
    const key = skinTagKey(tag);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(tag);
    changed = true;
  }

  if (!changed) return false;
  writeMap({ ...map, [id]: Object.freeze(next) });
  return true;
}

/** Removes a personal tag (case-insensitive) from a skin. Returns true if changed. */
export function removeSkinUserTag(skinId: string, tag: string): boolean {
  const id = skinId.trim();
  const target = skinTagKey(tag);
  if (!id || !target) return false;

  const map = readMap();
  const existing = map[id];
  if (!existing || existing.length === 0) return false;
  const filtered = existing.filter((item) => skinTagKey(item) !== target);
  if (filtered.length === existing.length) return false;

  const next: Record<string, readonly string[]> = { ...map };
  if (filtered.length === 0) {
    delete next[id];
  } else {
    next[id] = Object.freeze(filtered);
  }
  writeMap(next);
  return true;
}

/** Toggles a personal tag on a skin. Returns true if the tag is now present. */
export function toggleSkinUserTag(skinId: string, rawTag: string): boolean {
  const normalized = normalizeUserSkinTag(rawTag);
  if (!normalized) return false;
  const key = skinTagKey(normalized);
  const existing = getSkinUserTags(skinId);
  if (existing.some((item) => skinTagKey(item) === key)) {
    removeSkinUserTag(skinId, normalized);
    return false;
  }
  addSkinUserTag(skinId, normalized);
  return true;
}

/** Removes all personal tags for a deleted skin. */
export function pruneDeletedSkinTags(skinId: string): void {
  const map = readMap();
  if (!(skinId in map)) return;
  const next: Record<string, readonly string[]> = { ...map };
  delete next[skinId];
  writeMap(next);
}

/** Aggregates unique personal tags across all skins with usage counts. */
export function listAllUserSkinTags(
  map: SkinUserTagsMap,
  allowedSkinIds?: ReadonlySet<string>,
): Array<{ key: string; label: string; count: number }> {
  const counts = new Map<string, { label: string; count: number }>();
  for (const [skinId, tags] of Object.entries(map)) {
    if (allowedSkinIds && !allowedSkinIds.has(skinId)) continue;
    for (const tag of tags) {
      const key = skinTagKey(tag);
      const current = counts.get(key);
      if (current) {
        current.count += 1;
      } else {
        counts.set(key, { label: tag, count: 1 });
      }
    }
  }
  return [...counts.entries()]
    .map(([key, info]) => ({ key, label: info.label, count: info.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** Test-only helper resetting storage and in-memory cache cleanly. */
export function resetSkinUserTagsForTests(): void {
  cachedStorageAvailable = true;
  cachedRaw = undefined;
  cachedMap = Object.freeze({});
  memoryFallbackMap = Object.freeze({});
  try {
    window.localStorage.removeItem(SKIN_USER_TAGS_STORAGE_KEY);
  } catch {
    // Ignore restricted environments.
  }
  notifyListeners();
}
