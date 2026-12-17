import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AppShell } from "../app/AppShell";
import { StatusIcon, ToastViewport, TooltipProvider } from "../components/ui";
import { BoardView } from "../features/board/BoardView";
import { CompareSidebar, CompareView } from "../features/compare";
import { PreviewPanel, resetPreviewMemory } from "../features/preview";
import { SettingsNav, SettingsView } from "../features/settings";
import { TaskRow } from "../features/sidebar/TaskRow";
import { createSeedState } from "../lib/ipc/mock/seed";
import { useCompareStore } from "../stores/compare";
import { useProvidersStore } from "../stores/providers";
import { bindAppearance, useSettingsStore } from "../stores/settings";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function hexToLinearRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const linearize = (c: number) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return [linearize(r), linearize(g), linearize(b)];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToLinearRgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseThemeTokens(css: string): {
  dark: Record<string, string>;
  light: Record<string, string>;
} {
  const darkMatch = /:root,\s*:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/.exec(
    css,
  );
  const lightMatch = /:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/.exec(css);
  const parseBlock = (block: string) => {
    const tokens: Record<string, string> = {};
    for (const match of block.matchAll(
      /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\b/g,
    )) {
      tokens[match[1]] = match[2].toLowerCase();
    }
    return tokens;
  };
  return {
    dark: darkMatch ? parseBlock(darkMatch[1]) : {},
    light: lightMatch ? parseBlock(lightMatch[1]) : {},
  };
}

function assertAllIconButtonsAccessible(container: HTMLElement) {
  const buttons = container.querySelectorAll<HTMLButtonElement>("button");
  const missing: string[] = [];
  for (const button of buttons) {
    const visibleText = (button.textContent ?? "").trim();
    const ariaLabel = button.getAttribute("aria-label")?.trim() ?? "";
    const ariaLabelledBy = button.getAttribute("aria-labelledby")?.trim() ?? "";
    const htmlLabel = button.id
      ? container.querySelector(`label[for="${CSS.escape(button.id)}"]`)
      : null;
    if (!visibleText && !ariaLabel && !ariaLabelledBy && !htmlLabel) {
      missing.push(button.outerHTML.slice(0, 140));
    }
  }
  expect(missing).toEqual([]);
}

describe("WCAG AA contrast and focus-visible CSS verification", () => {
  test("dark and light body/secondary text tokens meet WCAG AA (>= 4.5:1) on all surfaces", async () => {
    const tokensCss = await readLocalText("../styles/tokens.css");
    const themes = parseThemeTokens(tokensCss);

    const surfaces = [
      "--bg-app",
      "--bg-panel",
      "--bg-elevated",
      "--bg-subtle",
      "--bg-hover",
      "--bg-selected",
    ] as const;
    const textTokens = ["--text-primary", "--text-secondary"] as const;

    for (const themeName of ["dark", "light"] as const) {
      const palette = themes[themeName];
      for (const fg of textTokens) {
        for (const bg of surfaces) {
          expect(palette[fg], `missing ${themeName} ${fg}`).toBeTruthy();
          expect(palette[bg], `missing ${themeName} ${bg}`).toBeTruthy();
          const ratio = contrastRatio(palette[fg], palette[bg]);
          expect(
            ratio,
            `${themeName} ${fg} (${palette[fg]}) on ${bg} (${palette[bg]}) = ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(
        contrastRatio(palette["--text-code"], palette["--bg-code"]),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(palette["--text-on-accent"], palette["--accent"]),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(palette["--text-on-send"], palette["--bg-send"]),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("global focus-visible rule enforces a 2px solid var(--accent) outline", async () => {
    const uiCss = await readLocalText("../styles/ui.css");
    expect(uiCss).toMatch(
      /:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--accent\)/,
    );
  });
});

describe("Rendered accessibility and live zh-CN / en switching", () => {
  let unbindAppearance: (() => void) | undefined;

  beforeEach(async () => {
    localStorage.clear();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    useCompareStore.setState({
      comparisons: structuredClone(seed.comparisons),
      ready: true,
    });
    await useProvidersStore.getState().load();
    await useSettingsStore.getState().save({
      locale: "zh-CN",
      theme: "dark",
      onboarded: true,
    });
    useUiStore.setState({
      view: "main",
      selectedTaskId: seed.tasks[0]?.id ?? null,
      selectedComparisonId: seed.comparisons[0]?.id ?? null,
      settingsCategory: "general",
      sidebarCollapsed: false,
      rightPanelOpen: true,
      rightTab: "changes",
    });
    unbindAppearance = bindAppearance();
  });

  afterEach(async () => {
    unbindAppearance?.();
    unbindAppearance = undefined;
    cleanup();
    vi.unstubAllGlobals();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    localStorage.clear();
  });

  test("main shell landmarks, icon buttons, and live switch to English update document.lang and accessible names", async () => {
    const { container } = render(
      <TooltipProvider>
        <AppShell ipc="mock" />
        <ToastViewport />
      </TooltipProvider>,
    );

    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeTruthy();
    expect(screen.getByRole("main")).toBeTruthy();
    expect(
      screen.getByRole("complementary", { name: "任务侧栏" }),
    ).toBeTruthy();
    expect(screen.getByRole("tab", { name: "变更" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "产物" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "预览" })).toBeTruthy();
    assertAllIconButtonsAccessible(container);

    // Navigate to Settings -> General and switch language to English via the interactive Select.
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    const localeSelect = await screen.findByRole("combobox", {
      name: "界面语言 / Language",
    });
    expect(localeSelect.textContent).toContain("简体中文");

    fireEvent.keyDown(localeSelect, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "English" }));

    await waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(
        screen.getByRole("navigation", { name: "Primary navigation" }),
      ).toBeTruthy();
    });

    expect(
      screen.getByRole("combobox", { name: "Interface Language / 语言" }),
    ).toBeTruthy();

    expect(screen.getByRole("heading", { name: "General" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "File" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Chat" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Board" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Compare" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Schedules" })).toBeTruthy();
    assertAllIconButtonsAccessible(container);

    // Return to Chat and confirm RightPanel tabs switched live to English.
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Changes" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Artifacts" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Preview" })).toBeTruthy();
    });
    assertAllIconButtonsAccessible(container);
  });

  test("PreviewPanel renders accessible controls in both zh-CN and en across empty and external preview states", async () => {
    resetPreviewMemory(true);
    const previewRender = render(
      <TooltipProvider>
        <PreviewPanel />
      </TooltipProvider>,
    );

    expect(screen.getByRole("region", { name: "内置浏览器预览" })).toBeTruthy();
    const addressInput = screen.getByRole("textbox", { name: "预览地址栏" });
    assertAllIconButtonsAccessible(previewRender.container);

    // Load an external HTTPS URL to expose the anti-embedding notice and dismiss button too.
    fireEvent.change(addressInput, {
      target: { value: "https://example.com" },
    });
    fireEvent.submit(addressInput.closest("form") as HTMLFormElement);
    expect(screen.getByRole("status")).toBeTruthy();
    assertAllIconButtonsAccessible(previewRender.container);

    // Switch live to English and verify all accessible labels update.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      screen.getByRole("region", { name: "Embedded browser preview" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("textbox", { name: "Preview address bar" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("group", { name: "Preview viewport presets" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open in external browser" }),
    ).toBeTruthy();
    assertAllIconButtonsAccessible(previewRender.container);
    previewRender.unmount();
    resetPreviewMemory(true);
  });

  test("Settings, Board, and Compare views render cleanly in English with accessible icon buttons and non-color statuses", async () => {
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    // 1. Settings view + nav in English
    const settingsRender = render(
      <TooltipProvider>
        <SettingsNav />
        <SettingsView initialCategory="providers" />
      </TooltipProvider>,
    );
    expect(
      screen.getByRole("complementary", { name: "Settings navigation" }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Providers" })).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Custom ACP Agents" }),
    ).toBeTruthy();
    assertAllIconButtonsAccessible(settingsRender.container);
    settingsRender.unmount();

    // 2. Board view in English
    const boardRender = render(
      <TooltipProvider>
        <BoardView />
      </TooltipProvider>,
    );
    expect(screen.getByRole("heading", { name: "Board" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Running/ })).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: /Awaiting Approval/ }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Needs Review/ })).toBeTruthy();
    assertAllIconButtonsAccessible(boardRender.container);
    boardRender.unmount();

    // 3. Compare view + sidebar in English
    const compareRender = render(
      <TooltipProvider>
        <CompareSidebar />
        <CompareView />
      </TooltipProvider>,
    );
    expect(
      screen.getByRole("complementary", {
        name: "Multi-Agent Compare sidebar",
      }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "New Compare" })).toBeTruthy();
    assertAllIconButtonsAccessible(compareRender.container);
    compareRender.unmount();
  });

  test("StatusIcon and TaskRow differentiate statuses by distinct shapes and localized ARIA labels (not color alone)", async () => {
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    const baseTask = createSeedState().tasks[0];
    const { rerender } = render(
      <TooltipProvider>
        <StatusIcon status="awaitingApproval" />
        <TaskRow
          task={{ ...baseTask, status: "awaitingApproval" }}
          selected={false}
          onSelect={() => undefined}
        />
      </TooltipProvider>,
    );
    const approvalImgs = screen.getAllByRole("img", {
      name: "Awaiting Approval",
    });
    expect(approvalImgs.length).toBe(2);
    // Both StatusIcon and TaskRow render SVG shape glyphs (Triangle) for awaitingApproval.
    for (const img of approvalImgs) {
      expect(img.querySelector("svg")).not.toBeNull();
    }

    rerender(
      <TooltipProvider>
        <StatusIcon status="failed" />
        <TaskRow
          task={{ ...baseTask, status: "failed" }}
          selected={false}
          onSelect={() => undefined}
        />
      </TooltipProvider>,
    );
    const failedImgs = screen.getAllByRole("img", { name: "Failed" });
    expect(failedImgs.length).toBe(2);
    for (const img of failedImgs) {
      expect(img.querySelector("svg")).not.toBeNull();
    }

    const row = within(screen.getByRole("button", { name: baseTask.title }));
    expect(row.getByRole("img", { name: "Failed" })).toBeTruthy();
  });
});
