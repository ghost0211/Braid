/** Shared desktop viewport breakpoints and media queries for shell layout coordination. */

/** Viewport width below which Titlebar menus collapse into a single compact menu button. */
export const COMPACT_MENU_BREAKPOINT = 640;

/** Viewport width below which the left sidebar collapses into the mobile overlay drawer. */
export const NARROW_SIDEBAR_BREAKPOINT = 860;

/** Viewport width below which the right task-detail panel overlays the main workspace as a drawer. */
export const RIGHT_DRAWER_BREAKPOINT = 1200;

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

/** Views that claim full desktop width and auto-collapse the sidebar on medium/narrow viewports. */
export function isWideView(view: string): boolean {
  return view === "usage" || view === "board" || view === "compare";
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
