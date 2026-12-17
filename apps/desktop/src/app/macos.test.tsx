import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../components/ui";
import {
  buildShortcutList,
  findShortcutConflict,
} from "../features/settings/shortcuts-data";
import { t } from "../i18n";
import { isMac, platformShortcut, shortcutLabel } from "../lib/platform";
import { useUiStore } from "../stores/ui";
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

afterEach(cleanup);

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
