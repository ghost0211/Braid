import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clampPanelWidth,
  clampSidebarWidth,
  clearLayoutPrefs,
  DEFAULT_LAYOUT_PREFS,
  LAYOUT_PREFS_STORAGE_KEY,
  loadLayoutPrefs,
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
    });
    expect(saved).toEqual({
      sidebarCollapsed: true,
      sidebarWidth: 280,
      panelWidth: 513,
      collapsedGroups: ["ws-braid", "ws-erow-api"],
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

    localStorage.setItem(
      LAYOUT_PREFS_STORAGE_KEY,
      JSON.stringify({
        sidebarCollapsed: "not-a-bool",
        sidebarWidth: 42,
        panelWidth: 1400,
        collapsedGroups: ["ws-1", 123, "", null, "ws-2", "ws-1"],
      }),
    );
    expect(loadLayoutPrefs()).toEqual({
      sidebarCollapsed: false,
      sidebarWidth: 190,
      panelWidth: 900,
      collapsedGroups: ["ws-1", "ws-2"],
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
