/** Local browser persistence for shell panel sizes, sidebar collapse, and collapsed workspace groups. */

export const LAYOUT_PREFS_STORAGE_KEY = "braid-layout-prefs-v1";

export const DEFAULT_SIDEBAR_WIDTH = 236;
export const MIN_SIDEBAR_WIDTH = 190;
export const MAX_SIDEBAR_WIDTH = 360;

export const DEFAULT_PANEL_WIDTH = 380;
export const MIN_PANEL_WIDTH = 320;
export const MAX_PANEL_WIDTH = 900;

export const DEFAULT_SCRATCH_PANE_HEIGHT = 220;
export const MIN_SCRATCH_PANE_HEIGHT = 112;
export const MAX_SCRATCH_PANE_HEIGHT = 420;

export interface LayoutPrefs {
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  panelWidth: number;
  collapsedGroups: string[];
  scratchPaneHeight: number;
}

export const DEFAULT_LAYOUT_PREFS: Readonly<LayoutPrefs> = {
  sidebarCollapsed: false,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  panelWidth: DEFAULT_PANEL_WIDTH,
  collapsedGroups: [],
  scratchPaneHeight: DEFAULT_SCRATCH_PANE_HEIGHT,
};

/** Clamps a sidebar width candidate to `[190, 360]`, falling back to `236`. */
export function clampSidebarWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SIDEBAR_WIDTH;
  }
  return Math.min(
    MAX_SIDEBAR_WIDTH,
    Math.max(MIN_SIDEBAR_WIDTH, Math.round(value)),
  );
}

/** Clamps a right-panel width candidate to `[320, 900]`, falling back to `380`. */
export function clampPanelWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_PANEL_WIDTH;
  }
  return Math.min(
    MAX_PANEL_WIDTH,
    Math.max(MIN_PANEL_WIDTH, Math.round(value)),
  );
}

/** Clamps a sidebar scratch-pane max height candidate to `[112, 420]`, falling back to `220`. */
export function clampScratchPaneHeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SCRATCH_PANE_HEIGHT;
  }
  return Math.min(
    MAX_SCRATCH_PANE_HEIGHT,
    Math.max(MIN_SCRATCH_PANE_HEIGHT, Math.round(value)),
  );
}

function sanitizeCollapsedGroups(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const groups: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) {
      continue;
    }
    seen.add(item);
    groups.push(item);
  }
  return groups;
}

function sanitizeLayoutPrefs(raw: unknown): LayoutPrefs {
  if (!raw || typeof raw !== "object") {
    return {
      sidebarCollapsed: DEFAULT_LAYOUT_PREFS.sidebarCollapsed,
      sidebarWidth: DEFAULT_LAYOUT_PREFS.sidebarWidth,
      panelWidth: DEFAULT_LAYOUT_PREFS.panelWidth,
      collapsedGroups: [],
      scratchPaneHeight: DEFAULT_LAYOUT_PREFS.scratchPaneHeight,
    };
  }
  const record = raw as Record<string, unknown>;
  return {
    sidebarCollapsed:
      typeof record.sidebarCollapsed === "boolean"
        ? record.sidebarCollapsed
        : DEFAULT_LAYOUT_PREFS.sidebarCollapsed,
    sidebarWidth: clampSidebarWidth(record.sidebarWidth),
    panelWidth: clampPanelWidth(record.panelWidth),
    collapsedGroups: sanitizeCollapsedGroups(record.collapsedGroups),
    scratchPaneHeight: clampScratchPaneHeight(record.scratchPaneHeight),
  };
}

/** Reads persisted shell layout preferences with safe validation, clamping, and error fallback. */
export function loadLayoutPrefs(): LayoutPrefs {
  if (typeof localStorage === "undefined") {
    return sanitizeLayoutPrefs(null);
  }
  try {
    const raw = localStorage.getItem(LAYOUT_PREFS_STORAGE_KEY);
    if (!raw) {
      return sanitizeLayoutPrefs(null);
    }
    return sanitizeLayoutPrefs(JSON.parse(raw));
  } catch {
    return sanitizeLayoutPrefs(null);
  }
}

/** Merges and persists partial layout preferences into `localStorage`. */
export function saveLayoutPrefs(patch: Partial<LayoutPrefs>): LayoutPrefs {
  const next = sanitizeLayoutPrefs({
    ...loadLayoutPrefs(),
    ...patch,
  });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(LAYOUT_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* Storage may be unavailable or full. */
    }
  }
  return next;
}

/** Removes persisted layout preferences from `localStorage`. */
export function clearLayoutPrefs(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(LAYOUT_PREFS_STORAGE_KEY);
  } catch {
    /* Storage may be unavailable. */
  }
}
