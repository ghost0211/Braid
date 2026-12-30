/** Shared desktop viewport breakpoints and media queries for shell layout coordination. */

/** Viewport width below which Titlebar menus collapse into a single compact menu button. */
export const COMPACT_MENU_BREAKPOINT = 640;

/** Viewport width below which the left sidebar collapses into the mobile overlay drawer. */
export const NARROW_SIDEBAR_BREAKPOINT = 860;

/**
 * Viewport width below which the right task-detail panel overlays the main workspace as an
 * opaque drawer. At or above this threshold, main conversation and right panel always stay
 * side-by-side without overlapping (minimum 320px main + 260px right + 48px rail + gaps).
 */
export const RIGHT_DRAWER_BREAKPOINT = 660;

/**
 * Viewport width below which an open right task-detail panel auto-collapses the desktop
 * left sidebar (into an on-demand overlay) so main conversation and right panel stay side-by-side
 * with comfortable widths, without mutating the user's persisted sidebar preference.
 */
export const RIGHT_PANEL_SIDEBAR_COLLAPSE_BREAKPOINT = 1020;

/**
 * Viewport width below which wide views (usage, board, compare) auto-collapse the desktop
 * sidebar to free horizontal space (~236-290px) without mutating the user's chat sidebar preference.
 */
export const WIDE_VIEW_SIDEBAR_COLLAPSE_BREAKPOINT = 1360;

/** Viewport width below which the Board switches to tighter column metrics. */
export const BOARD_COMPACT_BREAKPOINT = 1440;

export const RAIL_MEDIA_QUERY = `(width < ${NARROW_SIDEBAR_BREAKPOINT}px)`;
export const DRAWER_MEDIA_QUERY = `(width < ${RIGHT_DRAWER_BREAKPOINT}px)`;
export const WIDE_VIEW_COLLAPSE_MEDIA_QUERY = `(width < ${WIDE_VIEW_SIDEBAR_COLLAPSE_BREAKPOINT}px)`;

const SHELL_RAIL_WIDTH = 48;
const SHELL_MIN_SIDEBAR_WIDTH = 190;
const SHELL_MAX_SIDEBAR_WIDTH = 360;
const SHELL_MIN_MAIN_WITH_RIGHT = 320;
const SHELL_MIN_DOCKED_RIGHT_WIDTH = 260;
const SHELL_DEFAULT_MIN_DRAG_RIGHT_WIDTH = 320;
const SHELL_MAX_RIGHT_WIDTH = 900;

export interface ShellPanelMetricsInput {
  viewportWidth: number;
  showDesktopSidebar: boolean;
  showRight: boolean;
  sidebarWidth: number;
  panelWidth: number;
}

export interface ShellPanelMetrics {
  drawer: boolean;
  sidebar: number;
  maxSidebar: number;
  panel: number;
  minPanel: number;
  maxPanel: number;
  mainWidth: number;
}

/** Views that claim full desktop width and auto-collapse the sidebar on medium/narrow viewports. */
export function isWideView(view: string): boolean {
  return view === "usage" || view === "board" || view === "compare";
}

/**
 * Returns whether an active right task-detail panel should temporarily auto-collapse the
 * desktop left sidebar at the given viewport width so main + right remain comfortably side-by-side.
 */
export function isSidebarAutoCollapsedForRightPanel(
  rightPanelActive: boolean,
  viewportWidth: number,
): boolean {
  return (
    rightPanelActive &&
    viewportWidth >= NARROW_SIDEBAR_BREAKPOINT &&
    viewportWidth < RIGHT_PANEL_SIDEBAR_COLLAPSE_BREAKPOINT
  );
}

/**
 * Computes responsive sidebar, main, and right-panel widths so main conversation and right
 * panel stay strictly side-by-side (non-overlapping) whenever viewportWidth >= 640px.
 */
export function computeShellPanelMetrics({
  viewportWidth,
  showDesktopSidebar,
  showRight,
  sidebarWidth,
  panelWidth,
}: ShellPanelMetricsInput): ShellPanelMetrics {
  const drawer = viewportWidth < RIGHT_DRAWER_BREAKPOINT;
  const frameGap = viewportWidth < 960 ? 6 : 8;
  const workspacePaddingX = showDesktopSidebar ? 4 + frameGap : frameGap * 2;
  const splitGap = showRight && !drawer ? frameGap : 0;

  const reservedForMainAndRight =
    showRight && !drawer
      ? SHELL_MIN_MAIN_WITH_RIGHT + SHELL_MIN_DOCKED_RIGHT_WIDTH + 60
      : 420;
  const maxSidebar = Math.max(
    SHELL_MIN_SIDEBAR_WIDTH,
    Math.min(
      SHELL_MAX_SIDEBAR_WIDTH,
      viewportWidth -
        SHELL_RAIL_WIDTH -
        workspacePaddingX -
        splitGap -
        reservedForMainAndRight,
    ),
  );
  const sidebar = Math.min(sidebarWidth, maxSidebar);

  const workspaceInner = Math.max(
    0,
    viewportWidth -
      SHELL_RAIL_WIDTH -
      (showDesktopSidebar ? sidebar : 0) -
      workspacePaddingX -
      splitGap,
  );

  if (drawer) {
    const maxPanel = Math.max(
      SHELL_MIN_DOCKED_RIGHT_WIDTH,
      Math.min(
        SHELL_MAX_RIGHT_WIDTH,
        viewportWidth - SHELL_RAIL_WIDTH - frameGap * 2,
      ),
    );
    const minPanel = Math.min(SHELL_DEFAULT_MIN_DRAG_RIGHT_WIDTH, maxPanel);
    const panel = Math.min(panelWidth, maxPanel);
    return {
      drawer: true,
      sidebar,
      maxSidebar,
      panel,
      minPanel,
      maxPanel,
      mainWidth: workspaceInner,
    };
  }

  const availableForRight = Math.max(
    SHELL_MIN_DOCKED_RIGHT_WIDTH,
    workspaceInner - SHELL_MIN_MAIN_WITH_RIGHT,
  );
  const maxPanel = Math.max(
    SHELL_MIN_DOCKED_RIGHT_WIDTH,
    Math.min(
      SHELL_MAX_RIGHT_WIDTH,
      Math.floor(workspaceInner * 0.5),
      availableForRight,
    ),
  );
  const minPanel = Math.min(SHELL_DEFAULT_MIN_DRAG_RIGHT_WIDTH, maxPanel);
  const panel = Math.min(panelWidth, maxPanel);
  const mainWidth = showRight
    ? Math.max(0, workspaceInner - panel)
    : workspaceInner;

  return {
    drawer: false,
    sidebar,
    maxSidebar,
    panel,
    minPanel,
    maxPanel,
    mainWidth,
  };
}

/** Returns whether the current viewport is below the narrow mobile-sidebar threshold. */
export function isNarrowViewport(width?: number): boolean {
  if (typeof window === "undefined") {
    return (width ?? NARROW_SIDEBAR_BREAKPOINT) < NARROW_SIDEBAR_BREAKPOINT;
  }
  if (typeof width === "number") {
    return width < NARROW_SIDEBAR_BREAKPOINT;
  }
  if (window.matchMedia?.(RAIL_MEDIA_QUERY).matches) {
    return true;
  }
  return window.innerWidth < NARROW_SIDEBAR_BREAKPOINT;
}
