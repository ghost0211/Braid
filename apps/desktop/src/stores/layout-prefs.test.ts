import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clampPanelWidth,
  clampScratchPaneHeight,
  clampSidebarWidth,
  clearLayoutPrefs,
  DEFAULT_LAYOUT_PREFS,
  DEFAULT_SCRATCH_PANE_HEIGHT,
  LAYOUT_PREFS_STORAGE_KEY,
  loadLayoutPrefs,
  MAX_SCRATCH_PANE_HEIGHT,
  MIN_SCRATCH_PANE_HEIGHT,
  saveLayoutPrefs,
} from "./layout-prefs";
import { useUiStore } from "./ui";

beforeEach(() => {
  localStorage.clear();
  useUiStore.getState().reloadLayoutPrefs();
});

afterEach(() => {
  localStorage.clear();
  useUiStore.setState({
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
    collapsedGroups: [],
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("layout-prefs localStorage persistence", () => {
  test("returns defaults when storage is empty and persists clamped layout values", () => {
    expect(loadLayoutPrefs()).toEqual(DEFAULT_LAYOUT_PREFS);

    const saved = saveLayoutPrefs({
      sidebarCollapsed: true,
      sidebarWidth: 280.4,
      panelWidth: 512.7,
      collapsedGroups: ["ws-braid", "ws-erow-api", "ws-braid"],
      scratchPaneHeight: 299.6,
    });
    expect(saved).toEqual({
      sidebarCollapsed: true,
      sidebarWidth: 280,
      panelWidth: 513,
      collapsedGroups: ["ws-braid", "ws-erow-api"],
      scratchPaneHeight: 300,
    });
    expect(loadLayoutPrefs()).toEqual(saved);

    clearLayoutPrefs();
    expect(loadLayoutPrefs()).toEqual(DEFAULT_LAYOUT_PREFS);
  });

  test("clamps out-of-range widths and falls back cleanly on invalid types or corrupt JSON", () => {
    expect(clampSidebarWidth(100)).toBe(190);
    expect(clampSidebarWidth(999)).toBe(360);
    expect(clampSidebarWidth(Number.NaN)).toBe(236);
    expect(clampSidebarWidth("wide")).toBe(236);

    expect(clampPanelWidth(120)).toBe(320);
    expect(clampPanelWidth(2000)).toBe(900);
    expect(clampPanelWidth(Number.POSITIVE_INFINITY)).toBe(380);
    expect(clampPanelWidth(null)).toBe(380);

    expect(clampScratchPaneHeight(40)).toBe(MIN_SCRATCH_PANE_HEIGHT);
    expect(clampScratchPaneHeight(MIN_SCRATCH_PANE_HEIGHT)).toBe(112);
    expect(clampScratchPaneHeight(260.4)).toBe(260);
    expect(clampScratchPaneHeight(260.6)).toBe(261);
    expect(clampScratchPaneHeight(MAX_SCRATCH_PANE_HEIGHT)).toBe(420);
    expect(clampScratchPaneHeight(999)).toBe(MAX_SCRATCH_PANE_HEIGHT);
    expect(clampScratchPaneHeight(Number.NaN)).toBe(
      DEFAULT_SCRATCH_PANE_HEIGHT,
    );
    expect(clampScratchPaneHeight(Number.NEGATIVE_INFINITY)).toBe(220);
    expect(clampScratchPaneHeight("tall")).toBe(220);
    expect(clampScratchPaneHeight(undefined)).toBe(220);
    expect(clampScratchPaneHeight(null)).toBe(220);

    localStorage.setItem(
      LAYOUT_PREFS_STORAGE_KEY,
      JSON.stringify({
        sidebarCollapsed: "not-a-bool",
        sidebarWidth: 42,
        panelWidth: 1400,
        collapsedGroups: ["ws-1", 123, "", null, "ws-2", "ws-1"],
        scratchPaneHeight: 9999,
      }),
    );
    expect(loadLayoutPrefs()).toEqual({
      sidebarCollapsed: false,
      sidebarWidth: 190,
      panelWidth: 900,
      collapsedGroups: ["ws-1", "ws-2"],
      scratchPaneHeight: 420,
    });

    // Legacy payloads saved before scratchPaneHeight existed fall back cleanly to 220.
    localStorage.setItem(
      LAYOUT_PREFS_STORAGE_KEY,
      JSON.stringify({
        sidebarCollapsed: true,
        sidebarWidth: 260,
        panelWidth: 440,
        collapsedGroups: ["ws-legacy"],
      }),
    );
    expect(loadLayoutPrefs()).toEqual({
      sidebarCollapsed: true,
      sidebarWidth: 260,
      panelWidth: 440,
      collapsedGroups: ["ws-legacy"],
      scratchPaneHeight: 220,
    });

    localStorage.setItem(LAYOUT_PREFS_STORAGE_KEY, "{broken json");
    expect(loadLayoutPrefs()).toEqual(DEFAULT_LAYOUT_PREFS);
  });

  test("degrades safely when localStorage throws security or quota errors", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    expect(loadLayoutPrefs()).toEqual(DEFAULT_LAYOUT_PREFS);
    expect(
      saveLayoutPrefs({ sidebarCollapsed: true, sidebarWidth: 300 }),
    ).toEqual({
      sidebarCollapsed: true,
      sidebarWidth: 300,
      panelWidth: 380,
      collapsedGroups: [],
      scratchPaneHeight: 220,
    });
  });

  test("syncs sidebarCollapsed and collapsedGroups with useUiStore and ignores narrow mobile toggle", () => {
    // Desktop toggle persists sidebarCollapsed.
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false })),
    );
    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(loadLayoutPrefs().sidebarCollapsed).toBe(true);

    // Narrow viewport toggle updates mobile drawer only without overwriting desktop sidebarCollapsed.
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true })),
    );
    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState().sidebarMobileOpen).toBe(true);
    expect(loadLayoutPrefs().sidebarCollapsed).toBe(true);

    // Group collapse persists and restores via reloadLayoutPrefs.
    useUiStore.getState().toggleGroup("ws-braid");
    useUiStore.getState().toggleGroup("ws-erow-api");
    expect(loadLayoutPrefs().collapsedGroups).toEqual([
      "ws-braid",
      "ws-erow-api",
    ]);

    useUiStore.setState({ sidebarCollapsed: false, collapsedGroups: [] });
    useUiStore.getState().reloadLayoutPrefs();
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(useUiStore.getState().collapsedGroups).toEqual([
      "ws-braid",
      "ws-erow-api",
    ]);
  });
});
