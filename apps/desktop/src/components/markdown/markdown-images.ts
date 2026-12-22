import type { TaskId, WorkspaceId } from "@braid/protocol-ts";
import { api } from "../../lib/ipc";
import {
  type TranscriptItem,
  useTranscriptStore,
} from "../../stores/transcript";
import { isScratchWorkspace } from "../../stores/workspaces";

export interface MarkdownImageContext {
  taskId: TaskId;
  /** Task workspace root directory (used to convert in-workspace absolute paths to relative paths). */
  cwd?: string;
  /** Workspace ID for bare-filename lookup when an agent writes `![alt](screenshot.png)`. */
  workspaceId?: WorkspaceId | null;
  /** Optional path of the Markdown file currently being previewed (resolves `./img.png` relative to its folder). */
  basePath?: string;
}

export type ResolvedMarkdownImageTarget =
  | { kind: "direct"; url: string }
  | { kind: "local"; path: string; rawPath: string }
  | { kind: "invalid" };

export type LoadedMarkdownImage =
  | { status: "loaded"; dataUrl: string; resolvedPath: string }
  | { status: "oversized"; resolvedPath: string; size: number }
  | { status: "error"; resolvedPath: string; message?: string };

interface CacheEntry {
  result: LoadedMarkdownImage;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 64;
const SUCCESS_TTL_MS = 60_000;
const FAILURE_TTL_MS = 5_000;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|svg\+xml);/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const IMAGE_PATH_RE =
  /([A-Za-z]:[\\/][^\s"'`<>()[\]{}]+|\/[^\s"'`<>()[\]{}]+|[A-Za-z0-9_.\-\u4e00-\u9fff][^\s"'`<>()[\]{}]*)\.(?:png|jpe?g|gif|webp|bmp|svg)\b/gi;

const imageCache = new Map<string, CacheEntry>();
const inFlightLoads = new Map<string, Promise<LoadedMarkdownImage>>();

/** Clears cached inline Markdown images (primarily for test isolation). */
export function clearMarkdownImageCache(): void {
  imageCache.clear();
  inFlightLoads.clear();
}

/** Returns whether a URL is an allowlisted inline image `data:` URI (never HTML/script). */
export function isSafeImageDataUrl(url: string): boolean {
  return SAFE_DATA_IMAGE_RE.test(url.trim());
}

function safeDecode(value: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function isAbsoluteFilePath(path: string): boolean {
  return path.startsWith("/") || WINDOWS_DRIVE_RE.test(path);
}

function stripFragmentAndQuery(raw: string): string {
  return raw.replace(/[#?].*$/, "");
}

function pathLeaf(path: string): string {
  const clean = normalizeSlashes(path).replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function resolveAgainstBasePath(basePath: string, relativeRef: string): string {
  const cleanBase = normalizeSlashes(basePath);
  const slash = cleanBase.lastIndexOf("/");
  const baseDir = slash >= 0 ? cleanBase.slice(0, slash) : "";
  const isPosixRoot = cleanBase.startsWith("/");
  const driveMatch = /^([A-Za-z]:)(?:\/|$)/.exec(cleanBase);
  const drivePrefix = driveMatch ? driveMatch[1] : "";

  const baseWithoutPrefix = drivePrefix
    ? baseDir.slice(drivePrefix.length)
    : isPosixRoot
      ? baseDir.slice(1)
      : baseDir;

  const segments = baseWithoutPrefix
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  for (const part of normalizeSlashes(relativeRef).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!drivePrefix && !isPosixRoot) {
        segments.push("..");
      }
    } else {
      segments.push(part);
    }
  }
  const joined = segments.join("/");
  if (drivePrefix)
    return joined ? `${drivePrefix}/${joined}` : `${drivePrefix}/`;
  if (isPosixRoot) return `/${joined}`;
  return joined;
}

function toWorkspaceRelativeIfInside(
  cwd: string | undefined,
  rawPath: string,
): string {
  const cleanPath = normalizeSlashes(rawPath).replace(/^\.\//, "");
  if (!cwd) return cleanPath;
  const cleanCwd = normalizeSlashes(cwd).replace(/\/+$/, "");
  if (!cleanCwd) return cleanPath;

  const isWinCwd = WINDOWS_DRIVE_RE.test(cleanCwd);
  const pathCmp = isWinCwd ? cleanPath.toLowerCase() : cleanPath;
  const cwdCmp = isWinCwd ? cleanCwd.toLowerCase() : cleanCwd;
  if (pathCmp.startsWith(`${cwdCmp}/`)) {
    return cleanPath.slice(cleanCwd.length + 1);
  }
  return cleanPath;
}

/** Classifies and normalizes a Markdown `<img src>` into a direct URL or controlled local/SSH path. */
export function resolveMarkdownImageTarget(
  rawSrc: string | undefined,
  context?: MarkdownImageContext,
): ResolvedMarkdownImageTarget {
  const trimmed = rawSrc?.trim();
  if (!trimmed) return { kind: "invalid" };

  if (isSafeImageDataUrl(trimmed)) {
    return { kind: "direct", url: trimmed };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: "direct", url: trimmed };
  }

  let extracted: string | null = null;
  if (/^file:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      extracted = safeDecode(parsed.pathname).replace(/^\/([A-Za-z]:)/, "$1");
    } catch {
      return { kind: "invalid" };
    }
  } else if (WINDOWS_DRIVE_RE.test(trimmed)) {
    extracted = safeDecode(stripFragmentAndQuery(trimmed));
  } else if (SCHEME_RE.test(trimmed)) {
    // Reject unknown/unsafe schemes like javascript:, data:text/html, blob:, etc.
    return { kind: "invalid" };
  } else if (trimmed.startsWith("#")) {
    return { kind: "invalid" };
  } else {
    extracted = safeDecode(stripFragmentAndQuery(trimmed));
  }

  if (!extracted) return { kind: "invalid" };

  let resolved = normalizeSlashes(extracted);
  if (context?.basePath && !isAbsoluteFilePath(resolved)) {
    resolved = resolveAgainstBasePath(context.basePath, resolved);
  }
  resolved = toWorkspaceRelativeIfInside(context?.cwd, resolved);
  if (!resolved) return { kind: "invalid" };

  return { kind: "local", path: resolved, rawPath: extracted };
}

function cacheKey(taskId: string, path: string): string {
  return `${taskId}::${path}`;
}

/** Synchronously reads a non-expired cached inline image result (zero flicker across virtual scroll). */
export function getCachedMarkdownImage(
  taskId: string,
  path: string,
): LoadedMarkdownImage | null {
  const key = cacheKey(taskId, path);
  const entry = imageCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    imageCache.delete(key);
    return null;
  }
  // Refresh LRU recency.
  imageCache.delete(key);
  imageCache.set(key, entry);
  return entry.result;
}

function writeCache(
  taskId: string,
  path: string,
  result: LoadedMarkdownImage,
): void {
  const key = cacheKey(taskId, path);
  if (imageCache.has(key)) imageCache.delete(key);
  while (imageCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    imageCache.delete(oldest);
  }
  const ttl = result.status === "loaded" ? SUCCESS_TTL_MS : FAILURE_TTL_MS;
  imageCache.set(key, { result, expiresAt: Date.now() + ttl });
}

function collectTranscriptCandidatesForLeaf(
  items: readonly TranscriptItem[] | undefined,
  cwd: string | undefined,
  bareFilename: string,
): string[] {
  if (!items || items.length === 0) return [];
  const target = bareFilename.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();

  const consider = (raw: string | undefined) => {
    if (!raw) return;
    let normalized = raw.trim();
    if (/^file:/i.test(normalized)) {
      try {
        normalized = safeDecode(new URL(normalized).pathname).replace(
          /^\/([A-Za-z]:)/,
          "$1",
        );
      } catch {
        return;
      }
    }
    normalized = toWorkspaceRelativeIfInside(
      cwd,
      stripFragmentAndQuery(normalized),
    );
    if (!normalized || pathLeaf(normalized).toLowerCase() !== target) return;
    if (!normalized.includes("/")) return;
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
    }
  };

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "file") {
      consider(item.path);
    } else if (item.kind === "tool") {
      for (const loc of item.locations) {
        consider(loc.path);
      }
      if (item.input && typeof item.input === "object") {
        for (const value of Object.values(
          item.input as Record<string, unknown>,
        )) {
          if (typeof value === "string") consider(value);
        }
      }
    } else if (item.kind === "agent") {
      IMAGE_PATH_RE.lastIndex = 0;
      for (const match of item.text.matchAll(IMAGE_PATH_RE)) {
        consider(match[0]);
      }
    }
  }
  return out;
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String(err.code).toLowerCase() : "";
  if (code === "not_found") return true;
  const msg = "message" in err ? String(err.message).toLowerCase() : "";
  return msg.includes("not found") || msg.includes("no such file");
}

async function tryReadImage(
  taskId: TaskId,
  path: string,
): Promise<LoadedMarkdownImage> {
  const result = await api.fileRead(taskId, path);
  if (
    result.dataBase64 &&
    result.mimeType?.toLowerCase().startsWith("image/")
  ) {
    return {
      status: "loaded",
      dataUrl: `data:${result.mimeType};base64,${result.dataBase64}`,
      resolvedPath: path,
    };
  }
  if (result.binary && !result.dataBase64 && result.size > 0) {
    return { status: "oversized", resolvedPath: path, size: result.size };
  }
  return { status: "error", resolvedPath: path };
}

/**
 * Loads an inline Markdown image through Braid's controlled `api.fileRead` IPC,
 * with LRU caching, in-flight deduplication, and bare-filename lookup fallback.
 */
export async function loadMarkdownImage(
  path: string,
  context: MarkdownImageContext,
  forceReload = false,
): Promise<LoadedMarkdownImage> {
  const key = cacheKey(context.taskId, path);
  if (forceReload) {
    imageCache.delete(key);
  } else {
    const cached = getCachedMarkdownImage(context.taskId, path);
    if (cached) return cached;
  }

  const existing = inFlightLoads.get(key);
  if (existing) return existing;

  const taskPromise = (async (): Promise<LoadedMarkdownImage> => {
    try {
      const primary = await tryReadImage(context.taskId, path);
      writeCache(context.taskId, path, primary);
      return primary;
    } catch (firstErr) {
      const isBareName = !path.includes("/") && !path.includes("\\");
      if (isBareName && isNotFoundError(firstErr)) {
        const candidates = new Set<string>();
        const transcriptItems =
          useTranscriptStore.getState().tasks[context.taskId]?.items;
        for (const candidate of collectTranscriptCandidatesForLeaf(
          transcriptItems,
          context.cwd,
          path,
        )) {
          candidates.add(candidate);
        }

        if (
          candidates.size === 0 &&
          context.workspaceId &&
          !isScratchWorkspace(context.workspaceId)
        ) {
          try {
            const matches = await api.workspaceSearchFiles(
              context.workspaceId,
              path,
              20,
            );
            const target = path.toLowerCase();
            for (const match of matches) {
              if (pathLeaf(match).toLowerCase() === target) {
                candidates.add(normalizeSlashes(match));
              }
            }
          } catch {
            // Remote SSH workspaces or unavailable index simply fall through.
          }
        }

        for (const candidate of candidates) {
          try {
            const fallback = await tryReadImage(context.taskId, candidate);
            writeCache(context.taskId, path, fallback);
            return fallback;
          } catch {
            // Try next candidate.
          }
        }
      }

      const message =
        firstErr && typeof firstErr === "object" && "message" in firstErr
          ? String(firstErr.message)
          : undefined;
      const failed: LoadedMarkdownImage = {
        status: "error",
        resolvedPath: path,
        message,
      };
      writeCache(context.taskId, path, failed);
      return failed;
    } finally {
      inFlightLoads.delete(key);
    }
  })();

  inFlightLoads.set(key, taskPromise);
  return taskPromise;
}

/** Formats image byte size for oversized inline fallback labels. */
export function formatMarkdownImageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
