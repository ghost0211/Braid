import type { SkinSummary } from "@braid/protocol-ts";
import { api } from "../../lib/ipc";
import { skinAssetToObjectUrl } from "./runtime";

const previewUrlCache = new Map<string, string>();
const pendingLoads = new Map<string, Promise<string | null>>();
let allowedKeys = new Set<string>();
let cacheGeneration = 0;

/** Stable memory cache key isolated by skin identity, package hash/version, and asset path. */
export function skinPreviewCacheKey(skin: SkinSummary): string | null {
  const asset = skin.previewAsset?.trim();
  if (!asset) return null;
  return `${skin.id}:${skin.sha256 ?? skin.version}:${asset}`;
}

function revokeObjectUrl(url: string) {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") {
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* Ignore already-revoked or invalid URLs. */
  }
}

/** Loads a skin preview asset into a cached Blob URL without blocking `skin_list`. */
export function loadSkinPreviewUrl(
  skin: SkinSummary,
  key: string,
): Promise<string | null> {
  const cached = previewUrlCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = pendingLoads.get(key);
  if (inflight) return inflight;
  const assetPath = skin.previewAsset?.trim();
  if (!assetPath) return Promise.resolve(null);
  allowedKeys.add(key);
  const generation = cacheGeneration;
  const task = api
    .skinReadAsset(skin.id, assetPath)
    .then((asset) => {
      if (generation !== cacheGeneration || !allowedKeys.has(key)) {
        return null;
      }
      const url = skinAssetToObjectUrl(asset);
      previewUrlCache.set(key, url);
      return url;
    })
    .catch(() => null)
    .finally(() => {
      if (pendingLoads.get(key) === task) {
        pendingLoads.delete(key);
      }
    });
  pendingLoads.set(key, task);
  return task;
}

/** Revokes cached preview URLs that no longer belong to the current installed skin list. */
export function retainSkinPreviewCache(validKeys: ReadonlySet<string>) {
  allowedKeys = new Set(validKeys);
  for (const [key, url] of previewUrlCache.entries()) {
    if (!validKeys.has(key)) {
      revokeObjectUrl(url);
      previewUrlCache.delete(key);
    }
  }
}

/** Revokes every cached preview Object URL (called on unmount/reset). */
export function clearSkinPreviewCache() {
  cacheGeneration += 1;
  allowedKeys = new Set<string>();
  pendingLoads.clear();
  for (const url of previewUrlCache.values()) {
    revokeObjectUrl(url);
  }
  previewUrlCache.clear();
}

/** Exposes currently retained preview Blob URL count for leak-prevention tests. */
export function getSkinPreviewCacheSize(): number {
  return previewUrlCache.size;
}
