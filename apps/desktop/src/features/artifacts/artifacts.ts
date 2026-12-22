import type { FileChangeKind, FileDiffSummary } from "@braid/protocol-ts";
import { t } from "../../i18n";
import type {
  TranscriptAgentItem,
  TranscriptItem,
  TranscriptToolItem,
} from "../../stores/transcript";

export type ArtifactKind =
  | "markdown"
  | "image"
  | "html"
  | "table"
  | "document"
  | "data";
export type ArtifactFilter = "all" | ArtifactKind;
export type ArtifactSort = "recent" | "path";
export type ArtifactSource =
  | "diff"
  | "tool"
  | "message"
  | "userRef"
  | "userImage";

export interface InlineArtifactImage {
  mimeType: string;
  dataBase64: string;
}

/** A deduplicated Markdown document or image artifact discovered for a task. */
export interface ArtifactItem {
  id: string;
  kind: ArtifactKind;
  path: string;
  name: string;
  directory: string;
  source: ArtifactSource;
  sources: ArtifactSource[];
  change?: FileChangeKind;
  additions?: number;
  deletions?: number;
  lastSeq: number;
  lastTs: number;
  inlineImage?: InlineArtifactImage;
}

export interface CollectArtifactsInput {
  diffs: readonly FileDiffSummary[];
  items: readonly TranscriptItem[];
  taskCwd?: string | null;
}

/** Matches backend `MAX_IMAGE_PREVIEW_BYTES` (10 MiB). */
export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024;

export const ARTIFACT_SOURCE_LABELS: Record<ArtifactSource, string> = {
  get diff() {
    return t("artifacts.source.diff");
  },
  get tool() {
    return t("artifacts.source.tool");
  },
  get message() {
    return t("artifacts.source.message");
  },
  get userRef() {
    return t("artifacts.source.userRef");
  },
  get userImage() {
    return t("artifacts.source.userImage");
  },
};

const SOURCE_PRIORITY: Record<ArtifactSource, number> = {
  diff: 0,
  tool: 1,
  message: 2,
  userRef: 3,
  userImage: 4,
};

const MARKDOWN_EXTENSIONS = new Set(["md", "mdx"]);
const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
]);
const HTML_EXTENSIONS = new Set(["html", "htm"]);
const TABLE_EXTENSIONS = new Set(["csv", "tsv", "xlsx"]);
const DOCUMENT_EXTENSIONS = new Set(["pdf", "docx"]);
const DATA_EXTENSIONS = new Set([
  "json",
  "sql",
  "yaml",
  "yml",
  "toml",
  "xml",
  "txt",
]);
const NOISY_DIFF_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "composer.lock",
]);

const TOOL_INPUT_PATH_KEYS = [
  "path",
  "Path",
  "filePath",
  "file_path",
  "targetFile",
  "TargetFile",
  "absolutePath",
  "AbsolutePath",
  "file",
  "filename",
] as const;

const INVALID_PATH_CHARS = /[*?<>|"\0]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const REMOTE_URL_RE = /(?:https?|ftp|mailto|data|blob):[^\s)\]>'"`]+/gi;
const MARKDOWN_LINK_RE =
  /!?\[[^\]]*\]\(\s*(?:<([^>\r\n]+)>|([^)\r\n]+?))\s*\)/g;
const INLINE_CODE_RE = /`([^`\r\n]+)`/g;
const BARE_PATH_RE =
  /(?:^|[\s([{"'：:，,；;（【「『])((?:file:\/\/\/[^\s)\]}"'，,；;）】」』]+)|(?:[A-Za-z]:[\\/][^\s)\]}"'，,；;）】」』]+)|(?:\.{1,2}[\\/])?(?:[\p{L}\p{N}._@-]+[\\/])*[\p{L}\p{N}._@-]+\.(?:mdx?|png|jpe?g|gif|webp|bmp|svg|html?|csv|tsv|xlsx|pdf|docx|json|sql|ya?ml|toml|xml|txt)(?:#[^\s)\]}"'，,；;）】」』]+|:\d+(?::\d+)?)?)(?=$|[\s)\]}"'，,；;。！？!?）】」』])/giu;

function stripDecorators(raw: string): string {
  let value = raw.trim();
  if (
    (value.startsWith("<") && value.endsWith(">")) ||
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith("`") && value.endsWith("`"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

function stripFragmentAndLine(path: string): string {
  return path.replace(/[#?].*$/, "").replace(/:\d+(?::\d+)?$/, "");
}

function safeDecodeUriComponent(value: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Classifies a path into a supported artifact kind, or `null` when unsupported. */
export function classifyArtifactPath(rawPath: string): ArtifactKind | null {
  const cleaned = stripFragmentAndLine(stripDecorators(rawPath));
  if (!cleaned) return null;
  const slashIdx = Math.max(
    cleaned.lastIndexOf("/"),
    cleaned.lastIndexOf("\\"),
  );
  const leaf = slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
  const dotIdx = leaf.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === leaf.length - 1) return null;
  const ext = leaf.slice(dotIdx + 1).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (HTML_EXTENSIONS.has(ext)) return "html";
  if (TABLE_EXTENSIONS.has(ext)) return "table";
  if (DOCUMENT_EXTENSIONS.has(ext)) return "document";
  if (DATA_EXTENSIONS.has(ext)) return "data";
  return null;
}

/** Returns true for rich visual/binary formats that should open directly in Artifacts when clicked from chat. */
export function prefersArtifactsPreview(rawPath: string): boolean {
  const kind = classifyArtifactPath(rawPath);
  return (
    kind === "image" ||
    kind === "html" ||
    kind === "table" ||
    kind === "document"
  );
}

/** Builds an ad-hoc `ArtifactItem` for opening a directly linked path in the Artifacts viewer. */
export function createAdHocArtifact(
  rawPath: string,
  taskCwd?: string | null,
): ArtifactItem | null {
  const normalized = normalizeArtifactPath(rawPath, taskCwd);
  if (!normalized) return null;
  const kind = classifyArtifactPath(normalized);
  if (!kind) return null;
  const { name, directory } = splitArtifactPath(normalized);
  return {
    id: normalized,
    kind,
    path: normalized,
    name,
    directory,
    source: "message",
    sources: ["message"],
    lastSeq: 0,
    lastTs: 0,
  };
}

function relativizeToCwd(posixPath: string, taskCwd: string): string | null {
  const normCwd = taskCwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normCwd) return null;
  if (WINDOWS_DRIVE_RE.test(normCwd)) {
    const lowerCwd = normCwd.toLowerCase();
    const lowerPath = posixPath.toLowerCase();
    if (lowerPath.startsWith(`${lowerCwd}/`)) {
      return posixPath.slice(normCwd.length + 1);
    }
    return null;
  }
  if (normCwd === "/") {
    return posixPath.startsWith("/") ? posixPath.slice(1) : null;
  }
  if (posixPath.startsWith(`${normCwd}/`)) {
    return posixPath.slice(normCwd.length + 1);
  }
  return null;
}

function collapsePosixSegments(posixPath: string): string | null {
  const rawSegments = posixPath.split("/");
  const kept: string[] = [];
  for (const segment of rawSegments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    kept.push(segment);
  }
  return kept.length > 0 ? kept.join("/") : null;
}

/**
 * Normalizes a candidate workspace path for artifact aggregation and deduplication.
 * Returns `null` for remote URLs, parent-traversal escapes, globs, outside paths, or non-artifacts.
 */
export function normalizeArtifactPath(
  rawPath: string,
  taskCwd?: string | null,
): string | null {
  let candidate = stripDecorators(rawPath);
  if (!candidate) return null;

  if (/^file:/i.test(candidate)) {
    try {
      // URL parsing collapses traversal components, including encoded ones.
      if (decodeURIComponent(candidate).split(/[\\/]/).includes(".."))
        return null;
      const parsed = new URL(candidate);
      if (parsed.host) return null;
      candidate = decodeURIComponent(parsed.pathname).replace(
        /^\/([A-Za-z]:)/,
        "$1",
      );
    } catch {
      return null;
    }
  } else if (SCHEME_RE.test(candidate) && !WINDOWS_DRIVE_RE.test(candidate)) {
    return null;
  }

  candidate = stripFragmentAndLine(candidate);
  candidate = safeDecodeUriComponent(candidate);
  candidate = candidate.replace(/\\/g, "/").replace(/\/{2,}/g, "/");

  if (!candidate || INVALID_PATH_CHARS.test(candidate)) {
    return null;
  }

  const isAbsolute =
    WINDOWS_DRIVE_RE.test(candidate) || candidate.startsWith("/");
  if (isAbsolute) {
    if (taskCwd && taskCwd.trim().length > 0) {
      const rel = relativizeToCwd(candidate, taskCwd);
      if (!rel) {
        // Discovery only. Rust authenticates the home directory and real path.
        const tail = candidate.match(
          /\/(?:\.gemini\/antigravity-cli\/brain|\.claude\/plans)\/(.+)$/i,
        )?.[1];
        if (
          !tail ||
          candidate.split("/").includes("..") ||
          tail
            .split("/")
            .some((part) =>
              /^\.|[.: ]$|:|auth|token|cred|secret|key|password|passwd|cookie|id_rsa|id_ed25519|\.pem|\.env/i.test(
                part,
              ),
            )
        )
          return null;
        return /\.(md|png|jpe?g|webp|svg)$/i.test(tail) ? candidate : null;
      }
      candidate = rel;
    } else if (candidate.split("/").includes("..")) {
      return null;
    }
  }

  const normalized =
    isAbsolute && !taskCwd ? candidate : collapsePosixSegments(candidate);
  if (!normalized) return null;

  return classifyArtifactPath(normalized) ? normalized : null;
}

/** Resolves a relative href clicked inside a Markdown artifact against that document's folder. */
export function resolveRelativeArtifactPath(
  baseFilePath: string,
  hrefPath: string,
  taskCwd?: string | null,
): string | null {
  const trimmed = stripDecorators(hrefPath);
  if (!trimmed) return null;
  if (
    /^file:/i.test(trimmed) ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    trimmed.startsWith("/")
  ) {
    return normalizeArtifactPath(trimmed, taskCwd);
  }
  if (SCHEME_RE.test(trimmed)) return null;

  const cleanedHref = safeDecodeUriComponent(
    stripFragmentAndLine(trimmed).replace(/\\/g, "/"),
  );
  if (!cleanedHref || INVALID_PATH_CHARS.test(cleanedHref)) return null;

  const { directory } = splitArtifactPath(baseFilePath);
  const stack = directory ? directory.split("/").filter(Boolean) : [];
  for (const segment of cleanedHref.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  if (!stack.length) return null;
  const joined = stack.join("/");
  if (baseFilePath.startsWith("/") || WINDOWS_DRIVE_RE.test(baseFilePath)) {
    return normalizeArtifactPath(
      baseFilePath.startsWith("/") ? `/${joined}` : joined,
      taskCwd,
    );
  }
  return joined;
}

const EMPTY_PATHS: readonly string[] = [];
const MAX_MARKDOWN_PATH_CACHE = 512;
const MAX_MARKDOWN_CACHE_TEXT_LEN = 65_536;
const markdownPathsLruCache = new Map<string, readonly string[]>();
const agentItemPathsCache = new WeakMap<
  TranscriptAgentItem,
  { text: string; paths: readonly string[] }
>();
const toolItemInputPathsCache = new WeakMap<
  TranscriptToolItem,
  { input: unknown; paths: readonly string[] }
>();

function computePathsFromMarkdown(text: string): readonly string[] {
  const masked = text.replace(REMOTE_URL_RE, (match) =>
    " ".repeat(match.length),
  );
  const candidates: string[] = [];

  const withoutLinks = masked.replace(
    MARKDOWN_LINK_RE,
    (match, angleDest?: string, bareDest?: string) => {
      if (angleDest) {
        candidates.push(angleDest.trim());
      } else if (bareDest) {
        const cleaned = bareDest
          .replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "")
          .trim();
        if (cleaned) candidates.push(cleaned);
      }
      return " ".repeat(match.length);
    },
  );

  for (const match of withoutLinks.matchAll(INLINE_CODE_RE)) {
    const value = match[1]?.trim();
    if (value && classifyArtifactPath(value)) {
      candidates.push(value);
    }
  }

  for (const match of withoutLinks.matchAll(BARE_PATH_RE)) {
    const value = match[1]?.trim();
    if (value) candidates.push(value);
  }

  return candidates.length > 0 ? candidates : EMPTY_PATHS;
}

function extractPathsFromMarkdownCached(text: string): readonly string[] {
  if (!text) return EMPTY_PATHS;
  const cached = markdownPathsLruCache.get(text);
  if (cached !== undefined) {
    markdownPathsLruCache.delete(text);
    markdownPathsLruCache.set(text, cached);
    return cached;
  }
  const result = computePathsFromMarkdown(text);
  if (text.length <= MAX_MARKDOWN_CACHE_TEXT_LEN) {
    if (markdownPathsLruCache.size >= MAX_MARKDOWN_PATH_CACHE) {
      const oldestKey = markdownPathsLruCache.keys().next().value;
      if (oldestKey !== undefined) {
        markdownPathsLruCache.delete(oldestKey);
      }
    }
    markdownPathsLruCache.set(text, result);
  }
  return result;
}

function extractAgentItemPaths(item: TranscriptAgentItem): readonly string[] {
  const cached = agentItemPathsCache.get(item);
  if (cached && cached.text === item.text) {
    return cached.paths;
  }
  const paths = extractPathsFromMarkdownCached(item.text);
  agentItemPathsCache.set(item, { text: item.text, paths });
  return paths;
}

/** Extracts candidate Markdown/image file paths referenced inside an Agent Markdown message. */
export function extractPathsFromMarkdown(text: string): string[] {
  const paths = extractPathsFromMarkdownCached(text);
  return paths.length > 0 ? [...paths] : [];
}

function extractToolInputPaths(input: unknown): readonly string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return EMPTY_PATHS;
  }
  const record = input as Record<string, unknown>;
  const results: string[] = [];
  for (const key of TOOL_INPUT_PATH_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      results.push(value);
    }
  }
  return results.length > 0 ? results : EMPTY_PATHS;
}

function extractToolItemInputPaths(
  item: TranscriptToolItem,
): readonly string[] {
  const cached = toolItemInputPathsCache.get(item);
  if (cached && cached.input === item.input) {
    return cached.paths;
  }
  const paths = extractToolInputPaths(item.input);
  toolItemInputPathsCache.set(item, { input: item.input, paths });
  return paths;
}

export function splitArtifactPath(path: string): {
  name: string;
  directory: string;
} {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) {
    return { name: normalized, directory: "" };
  }
  return {
    name: normalized.slice(idx + 1),
    directory: normalized.slice(0, idx),
  };
}

export function inferInlineImageExt(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/bmp":
      return "bmp";
    case "image/svg+xml":
      return "svg";
    default:
      return "png";
  }
}

export function estimateBase64Bytes(dataBase64: string): number {
  const trimmed = dataBase64.replace(/\s+/g, "");
  if (!trimmed) return 0;
  let padding = 0;
  if (trimmed.endsWith("==")) padding = 2;
  else if (trimmed.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function formatArtifactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatArtifactChangeKind(change: FileChangeKind): {
  letter: "A" | "M" | "D" | "R";
  label: string;
} {
  if (change === "added")
    return { letter: "A", label: t("changes.kind.added") };
  if (change === "modified")
    return { letter: "M", label: t("changes.kind.modified") };
  if (change === "deleted")
    return { letter: "D", label: t("changes.kind.deleted") };
  return { letter: "R", label: t("changes.kind.renamed") };
}

function dedupKeyForPath(
  normalizedPath: string,
  caseInsensitive: boolean,
): string {
  return caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
}

function inlineFingerprint(mimeType: string, dataBase64: string): string {
  const head = dataBase64.slice(0, 48);
  const tail = dataBase64.length > 48 ? dataBase64.slice(-24) : "";
  return `inline:${mimeType.toLowerCase()}:${dataBase64.length}:${head}:${tail}`;
}

/**
 * Aggregates and deduplicates Markdown documents and images across:
 * 1) task diff summaries (`diffTask`),
 * 2) agent messages & tool call file diffs / locations,
 * 3) user inline images and `@file` references.
 */
export function collectArtifacts({
  diffs,
  items,
  taskCwd,
}: CollectArtifactsInput): ArtifactItem[] {
  const caseInsensitive = Boolean(taskCwd && WINDOWS_DRIVE_RE.test(taskCwd));
  const byKey = new Map<string, ArtifactItem>();
  let inlineCounter = 0;

  const upsertFile = (
    rawPath: string,
    source: Exclude<ArtifactSource, "userImage">,
    meta: {
      seq?: number;
      ts?: number;
      change?: FileChangeKind;
      additions?: number;
      deletions?: number;
    } = {},
  ) => {
    const normalized = normalizeArtifactPath(rawPath, taskCwd);
    if (!normalized) return;
    const kind = classifyArtifactPath(normalized);
    if (!kind) return;
    if (source === "diff") {
      const { name } = splitArtifactPath(normalized);
      if (NOISY_DIFF_FILENAMES.has(name.toLowerCase())) return;
    }

    const key = dedupKeyForPath(normalized, caseInsensitive);
    const existing = byKey.get(key);
    const seq = meta.seq ?? 0;
    const ts = meta.ts ?? 0;

    if (!existing) {
      const { name, directory } = splitArtifactPath(normalized);
      byKey.set(key, {
        id: normalized,
        kind,
        path: normalized,
        name,
        directory,
        source,
        sources: [source],
        change: meta.change,
        additions: meta.additions,
        deletions: meta.deletions,
        lastSeq: seq,
        lastTs: ts,
      });
      return;
    }

    if (!existing.sources.includes(source)) {
      existing.sources.push(source);
      existing.sources.sort((a, b) => SOURCE_PRIORITY[a] - SOURCE_PRIORITY[b]);
      existing.source = existing.sources[0];
    }
    if (meta.change && (!existing.change || source === "diff")) {
      existing.change = meta.change;
    }
    if (meta.additions !== undefined && source === "diff") {
      existing.additions = meta.additions;
    }
    if (meta.deletions !== undefined && source === "diff") {
      existing.deletions = meta.deletions;
    }
    if (seq > existing.lastSeq) existing.lastSeq = seq;
    if (ts > existing.lastTs) existing.lastTs = ts;
  };

  const removedKeys = new Set<string>();
  const activeDiffKeys = new Set<string>();

  for (const diff of diffs) {
    if (diff.change === "deleted") {
      const removed = normalizeArtifactPath(diff.path, taskCwd);
      if (removed) removedKeys.add(dedupKeyForPath(removed, caseInsensitive));
      continue;
    }
    if (typeof diff.change === "object" && "renamed" in diff.change) {
      const oldPath = normalizeArtifactPath(diff.change.renamed.from, taskCwd);
      if (oldPath) removedKeys.add(dedupKeyForPath(oldPath, caseInsensitive));
    }
    const normalized = normalizeArtifactPath(diff.path, taskCwd);
    if (normalized) {
      activeDiffKeys.add(dedupKeyForPath(normalized, caseInsensitive));
    }
    upsertFile(diff.path, "diff", {
      change: diff.change,
      additions: diff.additions,
      deletions: diff.deletions,
    });
  }

  for (const key of activeDiffKeys) {
    removedKeys.delete(key);
  }

  const upsertTranscriptFile = (
    rawPath: string,
    source: Exclude<ArtifactSource, "userImage" | "diff">,
    meta: {
      seq?: number;
      ts?: number;
      change?: FileChangeKind;
    } = {},
  ) => {
    const normalized = normalizeArtifactPath(rawPath, taskCwd);
    if (!normalized) return;
    if (removedKeys.has(dedupKeyForPath(normalized, caseInsensitive))) return;
    upsertFile(normalized, source, meta);
  };

  for (const item of items) {
    switch (item.kind) {
      case "file": {
        if (item.change === "deleted") break;
        upsertTranscriptFile(item.path, "tool", {
          seq: item.seq,
          ts: item.ts,
          change: item.change,
        });
        break;
      }
      case "tool": {
        for (const loc of item.locations) {
          upsertTranscriptFile(loc.path, "tool", {
            seq: item.seq,
            ts: item.ts,
          });
        }
        if (item.output && "diff" in item.output) {
          upsertTranscriptFile(item.output.diff.path, "tool", {
            seq: item.seq,
            ts: item.ts,
          });
        }
        for (const candidate of extractToolItemInputPaths(item)) {
          upsertTranscriptFile(candidate, "tool", {
            seq: item.seq,
            ts: item.ts,
          });
        }
        break;
      }
      case "agent": {
        for (const candidate of extractAgentItemPaths(item)) {
          upsertTranscriptFile(candidate, "message", {
            seq: item.seq,
            ts: item.ts,
          });
        }
        break;
      }
      case "user": {
        for (const block of item.content) {
          if ("fileRef" in block) {
            upsertTranscriptFile(block.fileRef.path, "userRef", {
              seq: item.seq,
              ts: item.ts,
            });
          } else if ("image" in block) {
            const { mimeType, dataBase64 } = block.image;
            if (!dataBase64) continue;
            const key = inlineFingerprint(mimeType, dataBase64);
            const existing = byKey.get(key);
            if (existing) {
              if (item.seq > existing.lastSeq) existing.lastSeq = item.seq;
              if (item.ts > existing.lastTs) existing.lastTs = item.ts;
              continue;
            }
            inlineCounter += 1;
            const ext = inferInlineImageExt(mimeType);
            const name = t("artifacts.inlineImageName", {
              index: inlineCounter,
              ext,
            });
            byKey.set(key, {
              id: key,
              kind: "image",
              path: name,
              name,
              directory: "",
              source: "userImage",
              sources: ["userImage"],
              lastSeq: item.seq,
              lastTs: item.ts,
              inlineImage: { mimeType, dataBase64 },
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return sortArtifacts([...byKey.values()], "recent");
}

export function filterArtifacts(
  items: readonly ArtifactItem[],
  filter: ArtifactFilter,
): ArtifactItem[] {
  if (filter === "all") return [...items];
  return items.filter((item) => item.kind === filter);
}

export function sortArtifacts(
  items: readonly ArtifactItem[],
  sort: ArtifactSort,
): ArtifactItem[] {
  const copy = [...items];
  if (sort === "path") {
    return copy.sort((a, b) => {
      const inlineDiff =
        Number(Boolean(a.inlineImage)) - Number(Boolean(b.inlineImage));
      if (inlineDiff !== 0) return inlineDiff;
      return a.path.localeCompare(b.path, "en", {
        numeric: true,
        sensitivity: "base",
      });
    });
  }
  return copy.sort((a, b) => {
    if (b.lastSeq !== a.lastSeq) return b.lastSeq - a.lastSeq;
    const priorityDiff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    if (priorityDiff !== 0) return priorityDiff;
    return a.path.localeCompare(b.path, "en", {
      numeric: true,
      sensitivity: "base",
    });
  });
}
