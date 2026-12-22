/** Local persistence for per-comparison arena layout and column-view preferences. */

export type CompareLayoutMode = "scroll" | "grid";
export type CompareVisibleCols = 2 | 3 | 4;
export type CompareGridLayout = "2x2" | "3x2";

export interface CompareArenaPrefs {
  layoutMode: CompareLayoutMode;
  visibleCols: CompareVisibleCols;
  gridLayout: CompareGridLayout;
  syncScroll: boolean;
  hiddenTaskIds: string[];
  pinnedTaskId: string | null;
}

export const COMPARE_ARENA_PREFS_STORAGE_KEY = "braid-compare-arena-prefs-v1";

export const DEFAULT_COMPARE_ARENA_PREFS: Readonly<CompareArenaPrefs> =
  Object.freeze({
    layoutMode: "scroll",
    visibleCols: 3,
    gridLayout: "2x2",
    syncScroll: false,
    hiddenTaskIds: [],
    pinnedTaskId: null,
  });

type StoredPrefs = Record<string, CompareArenaPrefs>;

function sanitizeVisibleCols(value: unknown): CompareVisibleCols {
  return value === 2 || value === 3 || value === 4
    ? value
    : DEFAULT_COMPARE_ARENA_PREFS.visibleCols;
}

function sanitizeLayoutMode(value: unknown): CompareLayoutMode {
  return value === "grid" || value === "scroll"
    ? value
    : DEFAULT_COMPARE_ARENA_PREFS.layoutMode;
}

function sanitizeGridLayout(value: unknown): CompareGridLayout {
  return value === "2x2" || value === "3x2"
    ? value
    : DEFAULT_COMPARE_ARENA_PREFS.gridLayout;
}

function sanitizeHiddenTaskIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) {
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function sanitizePrefs(raw: unknown): CompareArenaPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_COMPARE_ARENA_PREFS, hiddenTaskIds: [] };
  }
  const record = raw as Record<string, unknown>;
  return {
    layoutMode: sanitizeLayoutMode(record.layoutMode),
    visibleCols: sanitizeVisibleCols(record.visibleCols),
    gridLayout: sanitizeGridLayout(record.gridLayout),
    syncScroll:
      typeof record.syncScroll === "boolean"
        ? record.syncScroll
        : DEFAULT_COMPARE_ARENA_PREFS.syncScroll,
    hiddenTaskIds: sanitizeHiddenTaskIds(record.hiddenTaskIds),
    pinnedTaskId:
      typeof record.pinnedTaskId === "string" && record.pinnedTaskId.length > 0
        ? record.pinnedTaskId
        : null,
  };
}

function readAllPrefs(): StoredPrefs {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(COMPARE_ARENA_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: StoredPrefs = {};
    for (const [comparisonId, rawPrefs] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!comparisonId) continue;
      result[comparisonId] = sanitizePrefs(rawPrefs);
    }
    return result;
  } catch {
    return {};
  }
}

function writeAllPrefs(prefs: StoredPrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      COMPARE_ARENA_PREFS_STORAGE_KEY,
      JSON.stringify(prefs),
    );
  } catch {
    /* Storage may be unavailable or full. */
  }
}

/** Loads persisted arena preferences for a comparison with safe validation fallback. */
export function loadCompareArenaPrefs(
  comparisonId: string | null | undefined,
): CompareArenaPrefs {
  if (!comparisonId) {
    return { ...DEFAULT_COMPARE_ARENA_PREFS, hiddenTaskIds: [] };
  }
  const all = readAllPrefs();
  const prefs = all[comparisonId];
  if (!prefs) {
    return { ...DEFAULT_COMPARE_ARENA_PREFS, hiddenTaskIds: [] };
  }
  return {
    ...prefs,
    hiddenTaskIds: [...prefs.hiddenTaskIds],
  };
}

/** Persists arena preferences for one comparison. */
export function saveCompareArenaPrefs(
  comparisonId: string,
  prefs: CompareArenaPrefs,
): CompareArenaPrefs {
  if (!comparisonId) return sanitizePrefs(prefs);
  const sanitized = sanitizePrefs(prefs);
  const all = readAllPrefs();
  all[comparisonId] = sanitized;
  writeAllPrefs(all);
  return sanitized;
}

/** Removes persisted arena preferences for a comparison. */
export function clearCompareArenaPrefs(comparisonId: string): void {
  if (!comparisonId) return;
  const all = readAllPrefs();
  if (!(comparisonId in all)) return;
  delete all[comparisonId];
  writeAllPrefs(all);
}
