import { emit, TauriEvent } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../components/ui";
import {
  buildShortcutList,
  findShortcutConflict,
} from "../features/settings/shortcuts-data";
import { t } from "../i18n";
import { isMac, platformShortcut, shortcutLabel } from "../lib/platform";
import { useUiStore } from "../stores/ui";
import { MacFullscreenControls } from "./MacFullscreenControls";
import {
  bindShortcuts,
  effectiveShortcut,
  normalizeKeyEventToShortcut,
} from "./shortcuts";
import { Titlebar } from "./Titlebar";

vi.hoisted(() => {
  Object.defineProperties(navigator, {
    platform: { value: "MacIntel", configurable: true },
    maxTouchPoints: { value: 0, configurable: true },
  });
});

afterEach(() => {
  cleanup();
  clearMocks();
  vi.unstubAllGlobals();
});

test("Mac keeps native window controls clear and uses Dock guidance in both languages", () => {
  expect(isMac).toBe(true);
  const { container } = render(
    <TooltipProvider>
      <Titlebar />
    </TooltipProvider>,
  );
  expect(
    container.querySelector('.titlebar[data-macos="true"]'),
  ).not.toBeNull();
  expect(container.querySelector(".window-controls")).toBeNull();
  // Mac browser previews have no native application menu.
  expect(container.querySelector(".titlebar-menus")).not.toBeNull();
  expect(t("settings.general.closeWindowDesc", undefined, "zh-CN")).toContain(
    "程序坞",
  );
  expect(t("settings.general.closeWindowDesc", undefined, "en")).toContain(
    "Dock",
  );
  expect(t("md.ctrlClickEditor", { path: "Ctrl+Foo.txt" }, "en")).toContain(
    "Ctrl+Foo.txt (⌘Click",
  );
});

test("native Mac uses the system menu at both widths and keeps history and sidebar controls", async () => {
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("innerWidth", 1280);
  mockWindows("main");
  const groups = ["Braid", "File", "Edit", "View", "Window", "Help"];
  const inserted: string[] = [];
  const items = new Map<
    string,
    { enabled: boolean; action: () => Promise<void> }
  >();
  const installed = vi.fn();
  const relabel = vi.fn();
  mockIPC((cmd, payload) => {
    const args = payload as {
      rid: number;
      options: { text: string; enabled: boolean };
      handler: { onmessage: () => Promise<void> };
    };
    switch (cmd) {
      case "plugin:menu|create_default":
        return [100, "main"];
      case "plugin:menu|items":
        return groups.map((name, index) => [index, name, "Submenu"]);
      case "plugin:menu|new":
        items.set(args.options.text, {
          enabled: args.options.enabled,
          action: args.handler.onmessage,
        });
        return [items.size + 100, args.options.text];
      case "plugin:menu|insert":
        inserted.push(groups[args.rid]);
        break;
      case "plugin:menu|set_as_app_menu":
        installed();
        break;
      case "plugin:menu|set_text":
        relabel(payload);
        break;
    }
  });
  const { container } = render(
    <StrictMode>
      <TooltipProvider>
        <Titlebar />
      </TooltipProvider>
    </StrictMode>,
  );
  expect(container.querySelector(".titlebar-menus")).toBeNull();
  expect(container.querySelector(".titlebar-toggle")).not.toBeNull();
  expect(container.querySelectorAll(".titlebar-nav-btn")).toHaveLength(2);
  expect(container.querySelector(".mac-fullscreen-controls")).toBeNull();
  await waitFor(() => expect(installed).toHaveBeenCalledOnce());
  expect(inserted.sort()).toEqual(["Braid", "File", "Help", "View"]);
  expect(items.has(t("titlebar.file.importSessions"))).toBe(true);
  expect(items.get(t("titlebar.view.review"))?.enabled).toBe(false);
  await act(async () => {
    await items.get(t("titlebar.view.palette"))?.action();
  });
  expect(useUiStore.getState().paletteOpen).toBe(true);
  act(() => {
    useUiStore.getState().setPaletteOpen(false);
    vi.stubGlobal("innerWidth", 580);
    window.dispatchEvent(new Event("resize"));
  });
  expect(container.querySelector(".titlebar-menus")).toBeNull();
  await waitFor(() =>
    expect(relabel).toHaveBeenCalledWith(
      expect.objectContaining({ text: t("titlebar.showSidebar") }),
    ),
  );
  expect(installed).toHaveBeenCalledOnce();
});

test("Mac fullscreen controls close, restore and minimize after native exit", async () => {
  mockWindows("main");
  const fullscreen = vi.fn().mockResolvedValue(true);
  const close = vi.fn();
  const minimize = vi.fn();
  const setFullscreen = vi.fn();
  mockIPC(
    (cmd, args) => {
      switch (cmd) {
        case "plugin:window|is_fullscreen":
          return fullscreen();
        case "plugin:window|set_fullscreen":
          return setFullscreen(args);
        case "plugin:window|minimize":
          return minimize();
        case "plugin:window|close":
          return close();
      }
    },
    { shouldMockEvents: true },
  );
  const { container, findByRole, getByRole, unmount } = render(
    <StrictMode>
      <MacFullscreenControls />
    </StrictMode>,
  );
  const resize = () =>
    emit(TauriEvent.WINDOW_RESIZED, { width: 1280, height: 800 });
  const group = await findByRole("group", {
    name: t("titlebar.windowControls"),
  });
  expect(group.querySelectorAll("button")).toHaveLength(3);
  fireEvent.click(getByRole("button", { name: t("titlebar.close") }));
  expect(close).toHaveBeenCalledOnce();
  fireEvent.click(getByRole("button", { name: t("titlebar.exitFullscreen") }));
  expect(setFullscreen).toHaveBeenCalledWith({ label: "main", value: false });
  fullscreen.mockResolvedValue(false);
  await act(resize);
  expect(container.querySelector("button")).toBeNull();
  expect(minimize).not.toHaveBeenCalled();
  fullscreen.mockResolvedValue(true);
  await act(resize);
  fireEvent.click(getByRole("button", { name: t("titlebar.minimize") }));
  expect(setFullscreen).toHaveBeenCalledTimes(2);
  await act(resize);
  expect(minimize).not.toHaveBeenCalled();
  fullscreen.mockResolvedValue(false);
  await act(resize);
  await act(resize);
  expect(minimize).toHaveBeenCalledOnce();
  expect(container.querySelector("button")).toBeNull();
  unmount();
  fullscreen.mockClear();
  await resize();
  expect(fullscreen).not.toHaveBeenCalled();
});

test("Mac uses Command for defaults, preserves explicit Control overrides and Ctrl+Tab", () => {
  const entries = buildShortcutList([], { "shell.new-task": "Ctrl+T" });
  expect(entries.find((e) => e.id === "shell.new-task")?.shortcut).toBe(
    "Ctrl+T",
  );
  expect(entries.find((e) => e.id === "shell.new-task")?.defaultShortcut).toBe(
    "Meta+N",
  );
  expect(findShortcutConflict("shell.new-task", "Meta+2", entries)?.id).toBe(
    "nav.task-index",
  );
  expect(platformShortcut("Ctrl+Tab")).toBe("Ctrl+Tab");
  expect(shortcutLabel(platformShortcut("Ctrl+Shift+R"))).toBe("⇧⌘R");
  const chord = new KeyboardEvent("keydown", {
    key: "∫",
    code: "KeyB",
    metaKey: true,
    altKey: true,
  });
  expect(normalizeKeyEventToShortcut(chord)).toBe(
    effectiveShortcut("shell.right-panel", "Ctrl+Alt+B"),
  );
});

test("Command+K toggles the palette without consuming terminal Control+K", async () => {
  const unbind = bindShortcuts();
  const press = async (meta: boolean) => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        metaKey: meta,
        ctrlKey: !meta,
        cancelable: true,
      }),
    );
    await Promise.resolve();
    return useUiStore.getState().paletteOpen;
  };
  try {
    expect(await press(false)).toBe(false);
    expect(await press(true)).toBe(true);
    expect(await press(true)).toBe(false);
  } finally {
    unbind();
  }
});
