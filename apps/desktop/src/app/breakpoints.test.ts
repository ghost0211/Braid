import { afterEach, describe, expect, it } from "vitest";
import { clearLayoutPrefs, loadLayoutPrefs } from "../stores/layout-prefs";
import { useUiStore } from "../stores/ui";
import {
  computeShellPanelMetrics,
  isSidebarAutoCollapsedForRightPanel,
  NARROW_SIDEBAR_BREAKPOINT,
  RIGHT_DRAWER_BREAKPOINT,
  RIGHT_PANEL_SIDEBAR_COLLAPSE_BREAKPOINT,
} from "./breakpoints";

const originalInnerWidth = window.innerWidth;

function setWindowWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
}

describe("shell windowed layout breakpoints & panel metrics", () => {
  afterEach(() => {
    setWindowWidth(originalInnerWidth);
    clearLayoutPrefs();
    useUiStore.setState({
      view: "main",
      selectedTaskId: null,
      sidebarCollapsed: false,
      sidebarMobileOpen: false,
      wideViewSidebarExpanded: false,
      rightPanelOpen: false,
    });
  });

  it("keeps main conversation and right panel side-by-side without overlap across all widths >= 660px", () => {
    const widths = [1920, 1440, 1280, 1150, 1020, 960, 920, 860, 820, 740, 660];
    for (const viewportWidth of widths) {
      const rightPanelAutoCollapsed = isSidebarAutoCollapsedForRightPanel(
        true,
        viewportWidth,
      );
      const showDesktopSidebar =
        viewportWidth >= NARROW_SIDEBAR_BREAKPOINT && !rightPanelAutoCollapsed;

      const metrics = computeShellPanelMetrics({
        viewportWidth,
        showDesktopSidebar,
        showRight: true,
        sidebarWidth: 236,
        panelWidth: 380,
      });

      expect(metrics.drawer, `width=${viewportWidth}`).toBe(false);
      expect(
        metrics.mainWidth,
        `width=${viewportWidth}`,
      ).toBeGreaterThanOrEqual(320);
      expect(metrics.panel, `width=${viewportWidth}`).toBeGreaterThanOrEqual(
        260,
      );
      expect(metrics.panel, `width=${viewportWidth}`).toBeLessThanOrEqual(
        metrics.maxPanel,
      );

      const frameGap = viewportWidth < 960 ? 6 : 8;
      const paddingX = showDesktopSidebar ? 4 + frameGap : frameGap * 2;
      const totalUsed =
        48 +
        (showDesktopSidebar ? metrics.sidebar : 0) +
        paddingX +
        metrics.mainWidth +
        frameGap +
        metrics.panel;
      expect(totalUsed, `width=${viewportWidth}`).toBe(viewportWidth);
    }
  });

  it("keeps all three columns side-by-side at medium desktop widths (1020-1200px)", () => {
    expect(isSidebarAutoCollapsedForRightPanel(true, 1150)).toBe(false);
    expect(isSidebarAutoCollapsedForRightPanel(true, 1020)).toBe(false);

    const m1150 = computeShellPanelMetrics({
      viewportWidth: 1150,
      showDesktopSidebar: true,
      showRight: true,
      sidebarWidth: 236,
      panelWidth: 380,
    });
    expect(m1150.drawer).toBe(false);
    expect(m1150.sidebar).toBe(236);
    expect(m1150.panel).toBe(380);
    expect(m1150.mainWidth).toBe(466);

    const m1020 = computeShellPanelMetrics({
      viewportWidth: 1020,
      showDesktopSidebar: true,
      showRight: true,
      sidebarWidth: 236,
      panelWidth: 380,
    });
    expect(m1020.drawer).toBe(false);
    expect(m1020.sidebar).toBeGreaterThanOrEqual(190);
    expect(m1020.mainWidth).toBeGreaterThanOrEqual(320);
    expect(m1020.panel).toBeGreaterThanOrEqual(260);
  });

  it("auto-collapses desktop sidebar only between 860px and 1019px when right panel is open", () => {
    expect(RIGHT_PANEL_SIDEBAR_COLLAPSE_BREAKPOINT).toBe(1020);
    expect(isSidebarAutoCollapsedForRightPanel(true, 1019)).toBe(true);
    expect(isSidebarAutoCollapsedForRightPanel(true, 920)).toBe(true);
    expect(isSidebarAutoCollapsedForRightPanel(true, 860)).toBe(true);
    expect(isSidebarAutoCollapsedForRightPanel(true, 859)).toBe(false);
    expect(isSidebarAutoCollapsedForRightPanel(false, 920)).toBe(false);
  });

  it("falls back to drawer only below 660px", () => {
    expect(RIGHT_DRAWER_BREAKPOINT).toBe(660);
    const m600 = computeShellPanelMetrics({
      viewportWidth: 600,
      showDesktopSidebar: false,
      showRight: true,
      sidebarWidth: 236,
      panelWidth: 380,
    });
    expect(m600.drawer).toBe(true);
    expect(m600.panel).toBeLessThanOrEqual(600 - 48 - 12);
    expect(m600.panel).toBeGreaterThanOrEqual(260);
  });

  it("toggles overlay sidebar without mutating persisted sidebarCollapsed when right panel auto-collapses sidebar", () => {
    setWindowWidth(920);
    useUiStore.setState({
      view: "main",
      selectedTaskId: "task-1",
      sidebarCollapsed: false,
      sidebarMobileOpen: false,
      rightPanelOpen: true,
    });

    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState().sidebarMobileOpen).toBe(true);
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);
    expect(loadLayoutPrefs().sidebarCollapsed).toBe(false);

    // Opening right panel dismisses overlay sidebar cleanly.
    useUiStore.getState().openRightPanel("plan");
    expect(useUiStore.getState().sidebarMobileOpen).toBe(false);
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
  });
});
