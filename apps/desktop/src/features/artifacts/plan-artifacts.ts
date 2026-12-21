import { useSyncExternalStore } from "react";
import { ulid } from "ulid";
import { type Locale, t } from "../../i18n";
import {
  type ArtifactItem,
  extractPathsFromMarkdown,
  normalizeArtifactPath,
  resolveRelativeArtifactPath,
} from "./artifacts";

export type PlanArtifactRole = "plan" | "tasks" | "walkthrough";

export interface PlanArtifactEntry {
  artifact: ArtifactItem;
  role: PlanArtifactRole;
}

export type ChecklistItemStatus = "done" | "inProgress" | "pending";

export interface ChecklistItem {
  line: number;
  text: string;
  status: ChecklistItemStatus;
}

export interface TaskChecklistProgress {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  percent: number;
  items: ChecklistItem[];
}

export interface PlanSection {
  id: string;
  heading: string;
  level: number;
  startLine: number;
  endLine: number;
  excerpt: string;
}

export interface PlanVersionSnapshot {
  version: number;
  content: string;
  hash: string;
  savedAt: number;
  seq: number;
}

export interface PlanAnnotation {
  id: string;
  taskId: string;
  path: string;
  sectionHeading: string;
  sectionLine?: number;
  quote?: string;
  comment: string;
  createdAt: number;
  updatedAt?: number;
}

export interface NewPlanAnnotationInput {
  sectionHeading: string;
  sectionLine?: number;
  quote?: string;
  comment: string;
}

export interface CachedChecklistEntry {
  progress: TaskChecklistProgress;
  seq: number;
  updatedAt: number;
}

export const MAX_PLAN_VERSIONS = 10;
export const PLAN_VERSIONS_STORAGE_KEY = "braid-plan-versions-v1";
export const PLAN_ANNOTATIONS_STORAGE_KEY = "braid-plan-annotations-v1";

const ROLE_PRIORITY: Record<PlanArtifactRole, number> = {
  plan: 0,
  tasks: 1,
  walkthrough: 2,
};

const EMPTY_VERSIONS: readonly PlanVersionSnapshot[] = [];
const EMPTY_ANNOTATIONS: readonly PlanAnnotation[] = [];

const PLANS_DIR_RE = /(?:^|\/)plans(?:\/|$)/i;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const CHECKLIST_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX/])\]\s*(.*)$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;

function normalizePlanPathKey(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[#?].*$/, "")
    .replace(/:\d+(?::\d+)?$/, "")
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\.\//, "");
}

/** Builds a normalized lookup key scoped by `taskId + path`. */
export function planArtifactStorageKey(taskId: string, path: string): string {
  return `${taskId}::${normalizePlanPathKey(path).toLowerCase()}`;
}

/**
 * Classifies a file path as one of the three special workflow artifact roles:
 * `"plan"`, `"tasks"`, `"walkthrough"`, or `null` for regular artifacts.
 */
export function classifyPlanArtifact(rawPath: string): PlanArtifactRole | null {
  const normalized = normalizePlanPathKey(rawPath);
  if (!normalized) return null;

  const slashIdx = normalized.lastIndexOf("/");
  const leaf = (slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized)
    .trim()
    .toLowerCase();
  const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx).toLowerCase() : "";

  if (!leaf) return null;

  if (leaf === "implementation_plan.md" || leaf === "plan.md") {
    return "plan";
  }
  if (leaf === "task.md" || leaf === "tasks.md") {
    return "tasks";
  }
  if (leaf === "walkthrough.md" || leaf === "summary.md") {
    return "walkthrough";
  }
  if (leaf.endsWith(".md") && PLANS_DIR_RE.test(dir)) {
    return "plan";
  }
  return null;
}

/**
 * Partitions discovered artifacts into pinned workflow entries (plan -> tasks -> walkthrough)
 * and remaining regular artifacts.
 */
export function partitionPlanArtifacts(artifacts: readonly ArtifactItem[]): {
  pinned: PlanArtifactEntry[];
  regular: ArtifactItem[];
} {
  const pinned: PlanArtifactEntry[] = [];
  const regular: ArtifactItem[] = [];

  for (const artifact of artifacts) {
    if (artifact.kind === "markdown" && !artifact.inlineImage) {
      const role = classifyPlanArtifact(artifact.path);
      if (role) {
        pinned.push({ artifact, role });
        continue;
      }
    }
    regular.push(artifact);
  }

  pinned.sort((a, b) => {
    const roleDiff = ROLE_PRIORITY[a.role] - ROLE_PRIORITY[b.role];
    if (roleDiff !== 0) return roleDiff;
    if (b.artifact.lastSeq !== a.artifact.lastSeq) {
      return b.artifact.lastSeq - a.artifact.lastSeq;
    }
    if (b.artifact.lastTs !== a.artifact.lastTs) {
      return b.artifact.lastTs - a.artifact.lastTs;
    }
    return a.artifact.path.localeCompare(b.artifact.path, "en", {
      numeric: true,
      sensitivity: "base",
    });
  });

  return { pinned, regular };
}

/**
 * Parses Markdown checkboxes (`- [x]`, `- [ ]`, `- [/]`, `* [x]`, `1. [x]`)
 * while strictly ignoring checklist-like lines inside fenced code blocks.
 */
export function parseTaskChecklist(markdown: string): TaskChecklistProgress {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const items: ChecklistItem[] = [];

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (activeFenceChar !== null) {
      const closeRe = new RegExp(
        `^\\s*${activeFenceChar}{${activeFenceLen},}\\s*$`,
      );
      if (closeRe.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = line.slice(fenceMatch[0].length);
      if (marker[0] !== "`" || !rest.includes("`")) {
        activeFenceChar = marker[0] as "`" | "~";
        activeFenceLen = marker.length;
        continue;
      }
    }

    const checkMatch = CHECKLIST_LINE_RE.exec(line);
    if (!checkMatch) continue;

    const mark = checkMatch[1];
    const text = checkMatch[2].trim();
    const status: ChecklistItemStatus =
      mark === "x" || mark === "X"
        ? "done"
        : mark === "/"
          ? "inProgress"
          : "pending";
    items.push({
      line: i + 1,
      text,
      status,
    });
  }

  let done = 0;
  let inProgress = 0;
  let pending = 0;
  for (const item of items) {
    if (item.status === "done") done += 1;
    else if (item.status === "inProgress") inProgress += 1;
    else pending += 1;
  }

  const total = items.length;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;

  return {
    total,
    done,
    inProgress,
    pending,
    percent,
    items,
  };
}

function summarizeExcerpt(lines: readonly string[], maxChars = 180): string {
  const compact = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !FENCE_OPEN_RE.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Extracts Markdown heading sections (or paragraph blocks when a plan has no headings)
 * so users can attach review annotations to concrete plan sections.
 */
export function extractPlanSections(markdown: string): PlanSection[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];
  const lines = normalized.split("\n");

  const headings: Array<{
    heading: string;
    level: number;
    lineIdx: number;
  }> = [];

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeFenceChar !== null) {
      const closeRe = new RegExp(
        `^\\s*${activeFenceChar}{${activeFenceLen},}\\s*$`,
      );
      if (closeRe.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = line.slice(fenceMatch[0].length);
      if (marker[0] !== "`" || !rest.includes("`")) {
        activeFenceChar = marker[0] as "`" | "~";
        activeFenceLen = marker.length;
        continue;
      }
    }
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      headings.push({
        level: headingMatch[1].length,
        heading: headingMatch[2].trim(),
        lineIdx: i,
      });
    }
  }

  if (headings.length > 0) {
    const sections: PlanSection[] = [];
    if (headings[0].lineIdx > 0) {
      const introLines = lines.slice(0, headings[0].lineIdx);
      const excerpt = summarizeExcerpt(introLines);
      if (excerpt) {
        sections.push({
          id: "sec-intro",
          heading: excerpt.slice(0, 60),
          level: 0,
          startLine: 1,
          endLine: headings[0].lineIdx,
          excerpt,
        });
      }
    }

    for (let idx = 0; idx < headings.length; idx += 1) {
      const current = headings[idx];
      const nextLineIdx = headings[idx + 1]?.lineIdx ?? lines.length;
      const bodyLines = lines.slice(current.lineIdx + 1, nextLineIdx);
      sections.push({
        id: `sec-${current.lineIdx + 1}`,
        heading: current.heading,
        level: current.level,
        startLine: current.lineIdx + 1,
        endLine: Math.max(current.lineIdx + 1, nextLineIdx),
        excerpt: summarizeExcerpt(bodyLines),
      });
    }
    return sections;
  }

  // Fallback when document has no headings: split into non-empty paragraphs.
  const sections: PlanSection[] = [];
  let start = -1;
  for (let i = 0; i <= lines.length; i += 1) {
    const isBlank = i === lines.length || lines[i].trim().length === 0;
    if (!isBlank && start < 0) {
      start = i;
    } else if (isBlank && start >= 0) {
      const slice = lines.slice(start, i);
      const excerpt = summarizeExcerpt(slice);
      if (excerpt) {
        sections.push({
          id: `para-${start + 1}`,
          heading: excerpt.slice(0, 60),
          level: 0,
          startLine: start + 1,
          endLine: i,
          excerpt,
        });
      }
      start = -1;
    }
  }
  return sections;
}

/**
 * Finds image artifacts associated with a walkthrough report, prioritizing:
 * 1) images explicitly referenced in the walkthrough Markdown,
 * 2) images residing in the same directory (e.g. Antigravity brain folder),
 * 3) remaining task image artifacts.
 */
export function findWalkthroughScreenshots(
  walkthrough: ArtifactItem,
  allArtifacts: readonly ArtifactItem[],
  markdownText?: string | null,
  taskCwd?: string | null,
): ArtifactItem[] {
  const images = allArtifacts.filter((item) => item.kind === "image");
  if (images.length === 0) return [];

  const byLowerPath = new Map<string, ArtifactItem>();
  for (const img of images) {
    if (!img.inlineImage) {
      byLowerPath.set(normalizePlanPathKey(img.path).toLowerCase(), img);
    }
  }

  const ordered: ArtifactItem[] = [];
  const seenIds = new Set<string>();
  const pushUnique = (img: ArtifactItem) => {
    if (seenIds.has(img.id)) return;
    seenIds.add(img.id);
    ordered.push(img);
  };

  if (markdownText) {
    for (const rawCandidate of extractPathsFromMarkdown(markdownText)) {
      const candidates = [
        resolveRelativeArtifactPath(walkthrough.path, rawCandidate, taskCwd),
        normalizeArtifactPath(rawCandidate, taskCwd),
      ];
      for (const resolved of candidates) {
        if (!resolved) continue;
        const matched = byLowerPath.get(
          normalizePlanPathKey(resolved).toLowerCase(),
        );
        if (matched) {
          pushUnique(matched);
          break;
        }
      }
    }
  }

  const walkthroughDir = normalizePlanPathKey(
    walkthrough.directory,
  ).toLowerCase();
  for (const img of images) {
    if (img.inlineImage) continue;
    const imgDir = normalizePlanPathKey(img.directory).toLowerCase();
    if (imgDir === walkthroughDir) {
      pushUnique(img);
    }
  }

  for (const img of images) {
    pushUnique(img);
  }

  return ordered;
}

/** Computes a deterministic fingerprint for deduplicating plan content revisions. */
export function hashPlanContent(content: string): string {
  const normalized = content.replace(/\r\n?/g, "\n");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}:${normalized.length}`;
}

/** Builds a clear implementation approval instruction for the active plan revision. */
export function buildApprovePlanPrompt(options: {
  path: string;
  version?: number;
  locale?: Locale;
}): string {
  const version = options.version && options.version > 0 ? options.version : 1;
  return t(
    "artifacts.plan.approvePrompt",
    {
      path: options.path,
      version,
    },
    options.locale,
  );
}

/**
 * Formats accumulated plan review annotations into a structured Markdown revision
 * prompt grouped by section heading so the agent revises the plan before coding.
 */
export function formatPlanAnnotationsPrompt(options: {
  path: string;
  version?: number;
  annotations: readonly PlanAnnotation[];
  locale?: Locale;
}): string {
  if (options.annotations.length === 0) return "";

  const version = options.version && options.version > 0 ? options.version : 1;
  const header = t(
    "artifacts.plan.revisePromptHeader",
    {
      path: options.path,
      version,
      count: options.annotations.length,
    },
    options.locale,
  );
  const intro = t(
    "artifacts.plan.revisePromptIntro",
    undefined,
    options.locale,
  );

  const groups = new Map<
    string,
    { heading: string; line?: number; items: PlanAnnotation[] }
  >();
  for (const annotation of options.annotations) {
    const heading =
      annotation.sectionHeading.trim() ||
      t("artifacts.plan.sectionGeneral", undefined, options.locale);
    const groupKey = `${heading.toLowerCase()}::${annotation.sectionLine ?? ""}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.items.push(annotation);
    } else {
      groups.set(groupKey, {
        heading,
        line: annotation.sectionLine,
        items: [annotation],
      });
    }
  }

  const lines: string[] = [header, "", intro];
  for (const group of groups.values()) {
    const lineSuffix = group.line && group.line > 0 ? ` (L${group.line})` : "";
    lines.push("", `### ${group.heading}${lineSuffix}`);
    for (const item of group.items) {
      const trimmedQuote = item.quote?.trim();
      if (trimmedQuote) {
        const quoteLines = trimmedQuote.replace(/\r\n?/g, "\n").split("\n");
        for (const qLine of quoteLines) {
          lines.push(qLine ? `> ${qLine}` : ">");
        }
      }
      const commentLines = item.comment
        .trim()
        .replace(/\r\n?/g, "\n")
        .split("\n");
      if (commentLines.length > 0) {
        lines.push(`- ${commentLines[0]}`);
        for (let i = 1; i < commentLines.length; i += 1) {
          lines.push(`  ${commentLines[i]}`);
        }
      }
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Frontend persistence & reactive cache for version snapshots, annotations,
// and parsed task.md checklist progress (scoped by taskId + normalized path).
// ---------------------------------------------------------------------------

type Listener = () => void;

const listeners = new Set<Listener>();
let versionsMap: Record<string, readonly PlanVersionSnapshot[]> = {};
let annotationsMap: Record<string, readonly PlanAnnotation[]> = {};
let checklistMap: Record<string, CachedChecklistEntry> = {};
let hydrated = false;

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribePlanState(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readStorageJson<T>(key: string): T | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeStorageJson(key: string, value: unknown): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / privacy mode errors; in-memory state still works.
  }
}

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;

  const storedVersions = readStorageJson<Record<string, PlanVersionSnapshot[]>>(
    PLAN_VERSIONS_STORAGE_KEY,
  );
  if (storedVersions && typeof storedVersions === "object") {
    const next: Record<string, readonly PlanVersionSnapshot[]> = {};
    for (const [key, list] of Object.entries(storedVersions)) {
      if (!Array.isArray(list)) continue;
      const valid = list
        .filter(
          (entry): entry is PlanVersionSnapshot =>
            Boolean(entry) &&
            typeof entry.version === "number" &&
            typeof entry.content === "string" &&
            typeof entry.hash === "string",
        )
        .slice(-MAX_PLAN_VERSIONS);
      if (valid.length > 0) next[key] = valid;
    }
    versionsMap = next;
  }

  const storedAnnotations = readStorageJson<Record<string, PlanAnnotation[]>>(
    PLAN_ANNOTATIONS_STORAGE_KEY,
  );
  if (storedAnnotations && typeof storedAnnotations === "object") {
    const next: Record<string, readonly PlanAnnotation[]> = {};
    for (const [key, list] of Object.entries(storedAnnotations)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter(
        (entry): entry is PlanAnnotation =>
          Boolean(entry) &&
          typeof entry.id === "string" &&
          typeof entry.comment === "string" &&
          entry.comment.trim().length > 0,
      );
      if (valid.length > 0) next[key] = valid;
    }
    annotationsMap = next;
  }
}

/** Returns stored version snapshots for a task artifact (oldest to newest). */
export function getPlanVersions(
  taskId: string,
  path: string,
): readonly PlanVersionSnapshot[] {
  ensureHydrated();
  return versionsMap[planArtifactStorageKey(taskId, path)] ?? EMPTY_VERSIONS;
}

/**
 * Records a content snapshot for `taskId + path`.
 * Deduplicates consecutive identical revisions, increments monotonic version
 * numbers on changes, and retains at most `MAX_PLAN_VERSIONS` (10) snapshots.
 */
export function recordPlanSnapshot(
  taskId: string,
  path: string,
  content: string,
  meta: { seq?: number; savedAt?: number } = {},
): {
  versions: readonly PlanVersionSnapshot[];
  changed: boolean;
  latest: PlanVersionSnapshot;
} {
  ensureHydrated();
  const key = planArtifactStorageKey(taskId, path);
  const normalized = content.replace(/\r\n?/g, "\n");
  const hash = hashPlanContent(normalized);
  const existing = versionsMap[key] ?? EMPTY_VERSIONS;
  const last = existing[existing.length - 1];

  if (last && last.hash === hash && last.content === normalized) {
    return { versions: existing, changed: false, latest: last };
  }

  const nextSnapshot: PlanVersionSnapshot = {
    version: (last?.version ?? 0) + 1,
    content: normalized,
    hash,
    savedAt: meta.savedAt ?? Date.now(),
    seq: meta.seq ?? 0,
  };

  const nextList = [...existing, nextSnapshot].slice(-MAX_PLAN_VERSIONS);
  versionsMap = { ...versionsMap, [key]: nextList };
  writeStorageJson(PLAN_VERSIONS_STORAGE_KEY, versionsMap);
  notifyListeners();

  return { versions: nextList, changed: true, latest: nextSnapshot };
}

/** Returns remembered review annotations for `taskId + path`. */
export function getPlanAnnotations(
  taskId: string,
  path: string,
): readonly PlanAnnotation[] {
  ensureHydrated();
  return (
    annotationsMap[planArtifactStorageKey(taskId, path)] ?? EMPTY_ANNOTATIONS
  );
}

/** Appends a new review annotation for `taskId + path`. */
export function addPlanAnnotation(
  taskId: string,
  path: string,
  input: NewPlanAnnotationInput,
): PlanAnnotation {
  ensureHydrated();
  const trimmedComment = input.comment.trim();
  if (!trimmedComment) {
    throw new Error("Plan annotation comment cannot be empty");
  }
  const key = planArtifactStorageKey(taskId, path);
  const annotation: PlanAnnotation = {
    id: ulid(),
    taskId,
    path,
    sectionHeading: input.sectionHeading.trim(),
    sectionLine: input.sectionLine,
    quote: input.quote?.trim() || undefined,
    comment: trimmedComment,
    createdAt: Date.now(),
  };
  const existing = annotationsMap[key] ?? EMPTY_ANNOTATIONS;
  annotationsMap = { ...annotationsMap, [key]: [...existing, annotation] };
  writeStorageJson(PLAN_ANNOTATIONS_STORAGE_KEY, annotationsMap);
  notifyListeners();
  return annotation;
}

/** Updates an existing annotation's text or metadata. */
export function updatePlanAnnotation(
  taskId: string,
  path: string,
  id: string,
  patch: { comment: string; sectionHeading?: string; quote?: string },
): boolean {
  ensureHydrated();
  const trimmedComment = patch.comment.trim();
  if (!trimmedComment) return false;
  const key = planArtifactStorageKey(taskId, path);
  const existing = annotationsMap[key];
  if (!existing?.some((item) => item.id === id)) return false;

  const now = Date.now();
  const nextList = existing.map((item) =>
    item.id === id
      ? {
          ...item,
          comment: trimmedComment,
          sectionHeading:
            patch.sectionHeading !== undefined
              ? patch.sectionHeading.trim()
              : item.sectionHeading,
          quote:
            patch.quote !== undefined
              ? patch.quote.trim() || undefined
              : item.quote,
          updatedAt: now,
        }
      : item,
  );
  annotationsMap = { ...annotationsMap, [key]: nextList };
  writeStorageJson(PLAN_ANNOTATIONS_STORAGE_KEY, annotationsMap);
  notifyListeners();
  return true;
}

/** Deletes a single annotation by ID. */
export function removePlanAnnotation(
  taskId: string,
  path: string,
  id: string,
): void {
  ensureHydrated();
  const key = planArtifactStorageKey(taskId, path);
  const existing = annotationsMap[key];
  if (!existing) return;
  const nextList = existing.filter((item) => item.id !== id);
  if (nextList.length === existing.length) return;
  const updated = { ...annotationsMap };
  if (nextList.length === 0) delete updated[key];
  else updated[key] = nextList;
  annotationsMap = updated;
  writeStorageJson(PLAN_ANNOTATIONS_STORAGE_KEY, annotationsMap);
  notifyListeners();
}

/** Clears all annotations for `taskId + path`. */
export function clearPlanAnnotations(taskId: string, path: string): void {
  ensureHydrated();
  const key = planArtifactStorageKey(taskId, path);
  if (!annotationsMap[key]) return;
  const updated = { ...annotationsMap };
  delete updated[key];
  annotationsMap = updated;
  writeStorageJson(PLAN_ANNOTATIONS_STORAGE_KEY, annotationsMap);
  notifyListeners();
}

/** Caches parsed `task.md` checklist progress for cross-component display. */
export function setTaskChecklistCache(
  taskId: string,
  path: string,
  progress: TaskChecklistProgress,
  seq = 0,
): void {
  const key = planArtifactStorageKey(taskId, path);
  const prev = checklistMap[key];
  if (
    prev &&
    prev.seq === seq &&
    prev.progress.total === progress.total &&
    prev.progress.done === progress.done &&
    prev.progress.inProgress === progress.inProgress
  ) {
    return;
  }
  checklistMap = {
    ...checklistMap,
    [key]: { progress, seq, updatedAt: Date.now() },
  };
  notifyListeners();
}

/** Returns cached `task.md` checklist progress if already read. */
export function getTaskChecklistCache(
  taskId: string,
  path: string,
): CachedChecklistEntry | null {
  return checklistMap[planArtifactStorageKey(taskId, path)] ?? null;
}

/** Resets all in-memory (and optionally persisted) plan review caches (for tests). */
export function resetPlanArtifactState(clearStorage = false): void {
  versionsMap = {};
  annotationsMap = {};
  checklistMap = {};
  hydrated = false;
  if (clearStorage && typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(PLAN_VERSIONS_STORAGE_KEY);
      localStorage.removeItem(PLAN_ANNOTATIONS_STORAGE_KEY);
    } catch {
      // Ignore cleanup errors.
    }
  }
  notifyListeners();
}

/** React hook subscribing to stored version snapshots for `taskId + path`. */
export function usePlanVersions(
  taskId: string | null | undefined,
  path: string | null | undefined,
): readonly PlanVersionSnapshot[] {
  return useSyncExternalStore(subscribePlanState, () =>
    taskId && path ? getPlanVersions(taskId, path) : EMPTY_VERSIONS,
  );
}

/** React hook subscribing to stored review annotations for `taskId + path`. */
export function usePlanAnnotations(
  taskId: string | null | undefined,
  path: string | null | undefined,
): readonly PlanAnnotation[] {
  return useSyncExternalStore(subscribePlanState, () =>
    taskId && path ? getPlanAnnotations(taskId, path) : EMPTY_ANNOTATIONS,
  );
}

/** React hook subscribing to cached checklist progress for `taskId + path`. */
export function useTaskChecklist(
  taskId: string | null | undefined,
  path: string | null | undefined,
): CachedChecklistEntry | null {
  return useSyncExternalStore(subscribePlanState, () =>
    taskId && path ? getTaskChecklistCache(taskId, path) : null,
  );
}
