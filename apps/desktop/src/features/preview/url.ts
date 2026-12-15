import { invoke, isTauri } from "@tauri-apps/api/core";
import type { TranscriptItem } from "../../stores/transcript";

export type PreviewUrlErrorCode = "empty" | "blockedProtocol" | "invalidUrl";

/** Controls whether web links & project dev previews open in the built-in Preview tab or system browser. */
export type LinkOpenMode = "localPreview" | "alwaysPreview" | "system";

export const DEFAULT_LINK_OPEN_MODE: LinkOpenMode = "localPreview";

export const LINK_OPEN_MODE_STORAGE_KEY = "braid.preview.linkOpenMode.v1";
const VALID_LINK_OPEN_MODES = new Set<LinkOpenMode>([
  "localPreview",
  "alwaysPreview",
  "system",
]);
let linkOpenModeCache: LinkOpenMode | null = null;
const linkOpenModeListeners = new Set<() => void>();

/** Normalizes arbitrary persisted input into a supported {@link LinkOpenMode}. */
export function normalizeLinkOpenMode(value: unknown): LinkOpenMode {
  return typeof value === "string" &&
    VALID_LINK_OPEN_MODES.has(value as LinkOpenMode)
    ? (value as LinkOpenMode)
    : DEFAULT_LINK_OPEN_MODE;
}

/** Reads the persisted web-link open preference (defaults to `"localPreview"`). */
export function getLinkOpenMode(): LinkOpenMode {
  if (linkOpenModeCache) return linkOpenModeCache;
  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    linkOpenModeCache = DEFAULT_LINK_OPEN_MODE;
    return linkOpenModeCache;
  }
  try {
    linkOpenModeCache = normalizeLinkOpenMode(
      localStorage.getItem(LINK_OPEN_MODE_STORAGE_KEY),
    );
  } catch {
    linkOpenModeCache = DEFAULT_LINK_OPEN_MODE;
  }
  return linkOpenModeCache;
}

/** Updates and persists the web-link open preference and notifies subscribers. */
export function setLinkOpenMode(mode: LinkOpenMode): void {
  const normalized = normalizeLinkOpenMode(mode);
  linkOpenModeCache = normalized;
  if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LINK_OPEN_MODE_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota or security errors; memory cache stays intact.
    }
  }
  for (const listener of linkOpenModeListeners) {
    listener();
  }
}

/** Subscribes to changes in the persisted {@link LinkOpenMode} preference. */
export function subscribeLinkOpenMode(listener: () => void): () => void {
  linkOpenModeListeners.add(listener);
  return () => {
    linkOpenModeListeners.delete(listener);
  };
}

/** Returns true when `rawUrl` should open in the built-in Preview panel under `mode`. */
export function shouldOpenInPreview(
  rawUrl: string,
  mode: LinkOpenMode = getLinkOpenMode(),
): boolean {
  const normalized = normalizePreviewUrl(rawUrl);
  if (!normalized.ok) return false;
  if (mode === "alwaysPreview") return true;
  if (mode === "localPreview") return normalized.isLocal;
  return false;
}

export type NormalizePreviewUrlResult =
  | { ok: true; url: string; parsed: URL; isLocal: boolean }
  | { ok: false; error: PreviewUrlErrorCode; protocol?: string };

/** Safe sandbox attribute applied to the embedded preview iframe. */
export const PREVIEW_IFRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads";

const BLOCKED_PROTOCOLS = new Set([
  "javascript",
  "vbscript",
  "data",
  "file",
  "blob",
  "tauri",
  "asset",
  "about",
  "chrome",
  "edge",
  "view-source",
  "filesystem",
  "mailto",
  "tel",
  "ftp",
  "ftps",
  "ws",
  "wss",
  "ipc",
  "jar",
  "chrome-extension",
  "moz-extension",
  "ms-settings",
  "cmd",
]);

const NON_WEB_SERVICE_PORTS = new Set([
  22, 25, 110, 143, 445, 1433, 1521, 2181, 3306, 5432, 5672, 6379, 9092, 9222,
  9229, 11211, 27017,
]);

const NON_PAGE_PATH_PREFIXES = [
  "/@vite/",
  "/@fs/",
  "/@id/",
  "/@react-refresh",
  "/__vite_ping",
  "/node_modules/",
  "/__webpack_hmr",
  "/sockjs-node",
];

const NON_PAGE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".css",
  ".scss",
  ".less",
  ".map",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".json",
  ".xml",
  ".yaml",
  ".yml",
  ".wasm",
  ".zip",
  ".tar",
  ".gz",
  ".pdf",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check to block control-character protocol smuggling.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ANSI_ESCAPE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC escape sequence stripper for terminal output.
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const LOCAL_URL_SCAN_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?:\/[^\s"'<>`)\]}{,;\u3000-\u303f\uff00-\uffef]*)?/gi;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME_WITH_DOT_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function isValidIpv4(host: string): boolean {
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  for (let i = 1; i <= 4; i += 1) {
    const octet = Number(match[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return false;
  }
  return true;
}

function isValidHostnameWithDot(host: string): boolean {
  if (isValidIpv4(host)) return true;
  return HOSTNAME_WITH_DOT_RE.test(host);
}

function isValidPortString(portText: string): boolean {
  if (!/^\d{1,5}$/.test(portText)) return false;
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Returns true when the hostname points to localhost, loopback, or a private LAN host. */
export function isLocalPreviewHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::1" ||
    host === "0.0.0.0"
  ) {
    return true;
  }
  const ipv4 = IPV4_RE.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (!isValidIpv4(host)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * Validates and normalizes user-entered preview URLs against an explicit http/https
 * protocol whitelist. Auto-prepends `http://` for local hosts (`localhost:3000`,
 * `127.0.0.1:5173`, `[::1]:8080`) and `https://` for dotted public domains, while
 * strictly rejecting `javascript:`, `file:`, `data:`, `blob:`, `vbscript:`, `tauri:`,
 * `asset:`, and all other non-HTTP(S) schemes.
 */
export function normalizePreviewUrl(raw: string): NormalizePreviewUrlResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "empty" };
  }

  if (CONTROL_CHAR_RE.test(trimmed)) {
    const stripped = trimmed.replace(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strips control chars to classify smuggled protocols.
      /[\u0000-\u001f\u007f\s]+/g,
      "",
    );
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(stripped);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme !== "http" && scheme !== "https") {
        return {
          ok: false,
          error: "blockedProtocol",
          protocol: `${scheme}:`,
        };
      }
    }
    return { ok: false, error: "invalidUrl" };
  }

  if (trimmed.startsWith("//")) {
    return { ok: false, error: "invalidUrl" };
  }

  let candidate: string;
  let explicitHttpScheme = false;

  if (/^https?:\/\//i.test(trimmed)) {
    explicitHttpScheme = true;
    candidate = trimmed;
  } else {
    const anySchemeSlash = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
    if (anySchemeSlash) {
      return {
        ok: false,
        error: "blockedProtocol",
        protocol: `${anySchemeSlash[1].toLowerCase()}:`,
      };
    }

    const portShorthand = /^:(\d{1,5})(?:[/?#].*)?$/.exec(trimmed);
    if (portShorthand) {
      if (!isValidPortString(portShorthand[1])) {
        return { ok: false, error: "invalidUrl" };
      }
      candidate = `http://localhost${trimmed}`;
    } else if (/^\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:[/?#].*)?$/.test(trimmed)) {
      candidate = `http://${trimmed}`;
    } else {
      const boundaryIdx = trimmed.search(/[/?#]/);
      const authorityPart =
        boundaryIdx === -1 ? trimmed : trimmed.slice(0, boundaryIdx);
      const colonIdx = authorityPart.indexOf(":");

      if (colonIdx !== -1) {
        const prefix = authorityPart.slice(0, colonIdx);
        const lowerPrefix = prefix.toLowerCase();
        const afterColon = trimmed.slice(colonIdx + 1);

        if (BLOCKED_PROTOCOLS.has(lowerPrefix)) {
          return {
            ok: false,
            error: "blockedProtocol",
            protocol: `${lowerPrefix}:`,
          };
        }

        if (lowerPrefix === "http" || lowerPrefix === "https") {
          return { ok: false, error: "invalidUrl" };
        }

        const portMatch = /^(\d{1,5})(?:[/?#]|$)/.exec(afterColon);
        const hostLike =
          lowerPrefix === "localhost" || isValidHostnameWithDot(lowerPrefix);
        if (portMatch && hostLike) {
          if (!isValidPortString(portMatch[1])) {
            return { ok: false, error: "invalidUrl" };
          }
          const scheme = isLocalPreviewHost(lowerPrefix) ? "http" : "https";
          candidate = `${scheme}://${trimmed}`;
        } else if (/^[a-z][a-z0-9+.-]*$/i.test(prefix)) {
          return {
            ok: false,
            error: "blockedProtocol",
            protocol: `${lowerPrefix}:`,
          };
        } else {
          return { ok: false, error: "invalidUrl" };
        }
      } else {
        if (!authorityPart || /\s/.test(authorityPart)) {
          return { ok: false, error: "invalidUrl" };
        }
        const lowerHost = authorityPart.toLowerCase();
        if (lowerHost === "localhost" || isLocalPreviewHost(lowerHost)) {
          candidate = `http://${trimmed}`;
        } else if (isValidHostnameWithDot(lowerHost)) {
          candidate = `https://${trimmed}`;
        } else {
          return { ok: false, error: "invalidUrl" };
        }
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "invalidUrl" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "blockedProtocol",
      protocol: parsed.protocol,
    };
  }

  if (!parsed.hostname || /\s/.test(parsed.hostname)) {
    return { ok: false, error: "invalidUrl" };
  }

  if (parsed.port === "0") {
    return { ok: false, error: "invalidUrl" };
  }

  const isLocal = isLocalPreviewHost(parsed.hostname);
  if (!explicitHttpScheme && !isLocal && !parsed.hostname.includes(".")) {
    return { ok: false, error: "invalidUrl" };
  }

  return {
    ok: true,
    url: parsed.href,
    parsed,
    isLocal,
  };
}

/**
 * Opens an HTTP(S) preview URL in the system browser via Tauri's opener plugin
 * (falling back to `window.open(..., "_blank", "noopener,noreferrer")` in web mock mode).
 */
export async function openExternalPreviewUrl(rawUrl: string): Promise<boolean> {
  const normalized = normalizePreviewUrl(rawUrl);
  if (!normalized.ok) return false;
  if (isTauri()) {
    await invoke("plugin:opener|open_url", { url: normalized.url });
    return true;
  }
  window.open(normalized.url, "_blank", "noopener,noreferrer");
  return true;
}

/**
 * Opens an HTTP(S) link according to the user's {@link LinkOpenMode} preference:
 * routes to the built-in Preview panel when enabled and `openInPreview` is available,
 * otherwise falls back to the system default browser.
 */
export async function openWebLink(
  rawUrl: string,
  options?: {
    openInPreview?: (url: string) => void;
    mode?: LinkOpenMode;
  },
): Promise<boolean> {
  const normalized = normalizePreviewUrl(rawUrl);
  if (!normalized.ok) return false;
  const mode = options?.mode ?? getLinkOpenMode();
  if (options?.openInPreview && shouldOpenInPreview(normalized.url, mode)) {
    options.openInPreview(normalized.url);
    return true;
  }
  return openExternalPreviewUrl(normalized.url);
}

function stripTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)'"\]}>]+$/g, "");
}

function isLikelyWebPreviewUrl(parsed: URL): boolean {
  const port = parsed.port ? Number(parsed.port) : null;
  if (port !== null && NON_WEB_SERVICE_PORTS.has(port)) {
    return false;
  }

  const lowerPath = parsed.pathname.toLowerCase();
  for (const prefix of NON_PAGE_PATH_PREFIXES) {
    if (lowerPath.startsWith(prefix)) {
      return false;
    }
  }

  const lastSegment = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  const dotIdx = lastSegment.lastIndexOf(".");
  if (dotIdx > 0) {
    const ext = lastSegment.slice(dotIdx);
    if (NON_PAGE_EXTENSIONS.has(ext)) {
      return false;
    }
  }

  return true;
}

/**
 * Scans a raw text block (terminal stdout or agent markdown) for local dev server
 * URLs (`localhost:<port>`, `127.0.0.1:<port>`, `[::1]:<port>`, `0.0.0.0:<port>`),
 * stripping ANSI escape sequences, excluding static assets/non-web ports, and deduplicating.
 */
export function extractLocalUrlsFromText(text: string): string[] {
  if (!text) return [];
  const clean = text.replace(ANSI_ESCAPE_RE, "");
  const found: string[] = [];
  const seen = new Set<string>();

  LOCAL_URL_SCAN_RE.lastIndex = 0;
  for (const match of clean.matchAll(LOCAL_URL_SCAN_RE)) {
    const rawCandidate = stripTrailingPunctuation(match[0]);
    const portText = match[1];
    if (!isValidPortString(portText)) continue;

    // Normalize 0.0.0.0 to localhost so the link is reachable on Windows browsers.
    const reachableCandidate = rawCandidate.replace(
      /^(https?:\/\/)0\.0\.0\.0(?=:)/i,
      "$1localhost",
    );
    const normalized = normalizePreviewUrl(reachableCandidate);
    if (!normalized.ok) continue;
    if (!isLikelyWebPreviewUrl(normalized.parsed)) continue;

    if (!seen.has(normalized.url)) {
      seen.add(normalized.url);
      found.push(normalized.url);
    }
  }

  return found;
}

/**
 * Extracts unique local dev server URLs from a task's folded transcript items
 * (command/tool outputs and agent replies), ordered newest-turn first.
 */
export function extractLocalPreviewUrls(
  items: readonly TranscriptItem[],
  maxResults = 8,
): string[] {
  if (items.length === 0 || maxResults <= 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();

  const pushUrls = (urls: readonly string[]) => {
    for (const url of urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      result.push(url);
      if (result.length >= maxResults) return true;
    }
    return false;
  };

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "tool" && item.output) {
      if ("terminal" in item.output) {
        if (pushUrls(extractLocalUrlsFromText(item.output.terminal.output))) {
          return result;
        }
      } else if ("text" in item.output) {
        if (pushUrls(extractLocalUrlsFromText(item.output.text.text))) {
          return result;
        }
      }
    } else if (item.kind === "agent" && item.text) {
      if (pushUrls(extractLocalUrlsFromText(item.text))) {
        return result;
      }
    }
  }

  return result;
}

/** Formats a preview URL into a compact label for detected-server chips. */
export function formatPreviewChipLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const prefix = parsed.protocol === "https:" ? "https://" : "";
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${prefix}${parsed.host}${path}${parsed.search}`;
  } catch {
    return url;
  }
}

/* -------------------------------------------------------------------------- */
/* Per-task & per-workspace URL memory + in-session history stack             */
/* -------------------------------------------------------------------------- */

const PREVIEW_MEMORY_STORAGE_KEY = "braid.preview.urls.v1";
const MAX_TASK_MEMORY = 100;
const MAX_WORKSPACE_MEMORY = 50;

interface PreviewMemoryPayload {
  byTask: Record<string, string>;
  byWorkspace: Record<string, string>;
}

export interface PreviewHistorySnapshot {
  entries: string[];
  index: number;
}

let memoryCache: PreviewMemoryPayload | null = null;
const sessionHistoryByTask = new Map<string, PreviewHistorySnapshot>();

function trimRecord(
  record: Record<string, string>,
  limit: number,
): Record<string, string> {
  const entries = Object.entries(record);
  if (entries.length <= limit) return record;
  return Object.fromEntries(entries.slice(entries.length - limit));
}

function readStorageMemory(): PreviewMemoryPayload {
  if (memoryCache) return memoryCache;
  const fallback: PreviewMemoryPayload = { byTask: {}, byWorkspace: {} };
  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    memoryCache = fallback;
    return memoryCache;
  }
  try {
    const raw = localStorage.getItem(PREVIEW_MEMORY_STORAGE_KEY);
    if (!raw) {
      memoryCache = fallback;
      return memoryCache;
    }
    const parsed = JSON.parse(raw) as Partial<PreviewMemoryPayload>;
    const byTask: Record<string, string> = {};
    const byWorkspace: Record<string, string> = {};
    if (parsed.byTask && typeof parsed.byTask === "object") {
      for (const [key, value] of Object.entries(parsed.byTask)) {
        if (typeof value === "string") {
          const checked = normalizePreviewUrl(value);
          if (checked.ok) byTask[key] = checked.url;
        }
      }
    }
    if (parsed.byWorkspace && typeof parsed.byWorkspace === "object") {
      for (const [key, value] of Object.entries(parsed.byWorkspace)) {
        if (typeof value === "string") {
          const checked = normalizePreviewUrl(value);
          if (checked.ok) byWorkspace[key] = checked.url;
        }
      }
    }
    memoryCache = {
      byTask: trimRecord(byTask, MAX_TASK_MEMORY),
      byWorkspace: trimRecord(byWorkspace, MAX_WORKSPACE_MEMORY),
    };
  } catch {
    memoryCache = fallback;
  }
  return memoryCache;
}

function writeStorageMemory(payload: PreviewMemoryPayload): void {
  memoryCache = payload;
  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    return;
  }
  try {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or security errors; memory cache stays intact.
  }
}

/** Remembers the last validated preview URL for both the task and its workspace. */
export function rememberPreviewUrl(
  taskId: string | null | undefined,
  workspaceId: string | null | undefined,
  rawUrl: string,
): void {
  const checked = normalizePreviewUrl(rawUrl);
  if (!checked.ok) return;
  const current = readStorageMemory();
  const nextByTask = { ...current.byTask };
  const nextByWorkspace = { ...current.byWorkspace };

  if (taskId) {
    delete nextByTask[taskId];
    nextByTask[taskId] = checked.url;
  }
  if (workspaceId) {
    delete nextByWorkspace[workspaceId];
    nextByWorkspace[workspaceId] = checked.url;
  }

  writeStorageMemory({
    byTask: trimRecord(nextByTask, MAX_TASK_MEMORY),
    byWorkspace: trimRecord(nextByWorkspace, MAX_WORKSPACE_MEMORY),
  });
}

/** Resolves the remembered preview URL for a task, falling back to its workspace. */
export function getRememberedPreviewUrl(
  taskId: string | null | undefined,
  workspaceId: string | null | undefined,
): string | null {
  const current = readStorageMemory();
  const candidate =
    (taskId ? current.byTask[taskId] : undefined) ??
    (workspaceId ? current.byWorkspace[workspaceId] : undefined);
  if (!candidate) return null;
  const checked = normalizePreviewUrl(candidate);
  return checked.ok ? checked.url : null;
}

/** Returns the in-session back/forward history snapshot for a task, if any. */
export function getTaskPreviewHistory(
  taskId: string | null | undefined,
): PreviewHistorySnapshot | null {
  if (!taskId) return null;
  const snapshot = sessionHistoryByTask.get(taskId);
  if (!snapshot) return null;
  return { entries: [...snapshot.entries], index: snapshot.index };
}

/** Stores the in-session back/forward history snapshot for a task. */
export function setTaskPreviewHistory(
  taskId: string | null | undefined,
  entries: readonly string[],
  index: number,
): void {
  if (!taskId) return;
  if (entries.length === 0) {
    sessionHistoryByTask.delete(taskId);
    return;
  }
  sessionHistoryByTask.set(taskId, {
    entries: [...entries],
    index: Math.max(0, Math.min(index, entries.length - 1)),
  });
}

/** Resets in-memory preview caches (and optionally localStorage) for tests. */
export function resetPreviewMemory(clearStorage = true): void {
  memoryCache = null;
  linkOpenModeCache = null;
  sessionHistoryByTask.clear();
  if (
    clearStorage &&
    typeof window !== "undefined" &&
    typeof localStorage !== "undefined"
  ) {
    try {
      localStorage.removeItem(PREVIEW_MEMORY_STORAGE_KEY);
      localStorage.removeItem(LINK_OPEN_MODE_STORAGE_KEY);
    } catch {
      // Ignore storage access errors in restricted environments.
    }
  }
  for (const listener of linkOpenModeListeners) {
    listener();
  }
}
