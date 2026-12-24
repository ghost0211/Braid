import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import {
  bindSelectionScope,
  selectActiveSelectionZone,
} from "./selection-scope";

async function readLocalText(relativePath: string): Promise<string> {
  const fsModuleName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ fsModuleName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  delete document.documentElement.dataset.selectionScoped;
});

describe("desktop selection scope & containment", () => {
  test("ui.css disables chrome selection by default while enabling inputs, zones, and cross-pane drag lock", async () => {
    const uiCss = await readLocalText("../styles/ui.css");
    expect(uiCss).toMatch(/body\s*\{[^}]*user-select:\s*none;/);
    expect(uiCss).toMatch(/input,\s*textarea[\s\S]*?user-select:\s*text;/);
    expect(uiCss).toMatch(
      /\[data-selection-zone\]\s*\{[^}]*user-select:\s*text;/,
    );
    expect(uiCss).toMatch(
      /:root\[data-selection-scoped="true"\][\s\S]*?\[data-selection-zone\]:not\(\[data-selection-active="true"\]\)/,
    );
  });

  test("pointerdown locks selection strictly to the originating zone and unlocks on pointerup", () => {
    const unbind = bindSelectionScope();
    render(
      <div>
        <aside data-testid="sidebar">
          <span>项目列表</span>
          <input data-testid="sidebar-rename" defaultValue="重命名任务" />
        </aside>
        <div data-testid="conversation" data-selection-zone="conversation">
          <p data-testid="conv-text">对话正文内容</p>
        </div>
        <div data-testid="right-panel" data-selection-zone="right-panel">
          <p data-testid="right-text">右侧计划条目</p>
        </div>
      </div>,
    );

    const sidebar = screen.getByTestId("sidebar");
    const sidebarRename = screen.getByTestId("sidebar-rename");
    const conv = screen.getByTestId("conversation");
    const convText = screen.getByTestId("conv-text");
    const right = screen.getByTestId("right-panel");
    const rightText = screen.getByTestId("right-text");

    // Drag starting in conversation locks out right panel until pointerup.
    fireEvent.pointerDown(convText, { button: 0, pointerType: "mouse" });
    expect(document.documentElement.dataset.selectionScoped).toBe("true");
    expect(conv.dataset.selectionActive).toBe("true");
    expect(right.dataset.selectionActive).toBeUndefined();

    fireEvent.pointerUp(window);
    expect(document.documentElement.dataset.selectionScoped).toBeUndefined();
    expect(conv.dataset.selectionActive).toBeUndefined();

    // Drag starting in right panel locks out conversation until pointerup.
    fireEvent.pointerDown(rightText, { button: 0, pointerType: "mouse" });
    expect(document.documentElement.dataset.selectionScoped).toBe("true");
    expect(right.dataset.selectionActive).toBe("true");
    expect(conv.dataset.selectionActive).toBeUndefined();

    fireEvent.pointerUp(window);
    expect(document.documentElement.dataset.selectionScoped).toBeUndefined();

    // Drag starting in left sidebar chrome locks out all content zones.
    fireEvent.pointerDown(sidebar, { button: 0, pointerType: "mouse" });
    expect(document.documentElement.dataset.selectionScoped).toBe("true");
    expect(conv.dataset.selectionActive).toBeUndefined();
    expect(right.dataset.selectionActive).toBeUndefined();

    fireEvent.pointerUp(window);

    // Clicking into an input inside the sidebar (editing state) leaves native input selection untouched.
    fireEvent.pointerDown(sidebarRename, { button: 0, pointerType: "mouse" });
    expect(document.documentElement.dataset.selectionScoped).toBeUndefined();
    expect(conv.dataset.selectionActive).toBeUndefined();
    expect(right.dataset.selectionActive).toBeUndefined();

    unbind();
  });

  test("Ctrl+A selects strictly within the active zone, blocks whole-shell selection on chrome, and preserves native inputs", () => {
    const unbind = bindSelectionScope();
    render(
      <div>
        <aside data-testid="sidebar">
          <span data-testid="sidebar-label">侧栏标题</span>
          <input data-testid="sidebar-input" defaultValue="可编辑输入" />
        </aside>
        <div data-testid="conversation" data-selection-zone="conversation">
          <p data-testid="conv-text">第一段对话消息</p>
        </div>
        <div data-testid="right-panel" data-selection-zone="right-panel">
          <p data-testid="right-text">右侧面板正文</p>
        </div>
      </div>,
    );

    const sidebarLabel = screen.getByTestId("sidebar-label");
    const sidebarInput = screen.getByTestId("sidebar-input");
    const convText = screen.getByTestId("conv-text");
    const rightText = screen.getByTestId("right-text");

    // Click sidebar chrome -> Ctrl+A is prevented and does not select anything.
    fireEvent.pointerDown(sidebarLabel, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    const chromeEvent = new KeyboardEvent("keydown", {
      key: "a",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    sidebarLabel.dispatchEvent(chromeEvent);
    expect(chromeEvent.defaultPrevented).toBe(true);
    expect(window.getSelection()?.toString() ?? "").toBe("");

    // Click conversation -> Ctrl+A selects ONLY conversation text (not right panel or sidebar).
    fireEvent.pointerDown(convText, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    const convEvent = new KeyboardEvent("keydown", {
      key: "a",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(convEvent);
    expect(convEvent.defaultPrevented).toBe(true);
    expect(window.getSelection()?.toString()).toBe("第一段对话消息");

    // Click right panel -> Ctrl+A selects ONLY right panel text.
    fireEvent.pointerDown(rightText, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    const rightEvent = new KeyboardEvent("keydown", {
      key: "a",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(rightEvent);
    expect(rightEvent.defaultPrevented).toBe(true);
    expect(window.getSelection()?.toString()).toBe("右侧面板正文");

    // Focus input inside sidebar -> native Ctrl+A is NOT intercepted.
    sidebarInput.focus();
    expect(selectActiveSelectionZone(sidebarInput)).toBe(false);
    const inputEvent = new KeyboardEvent("keydown", {
      key: "a",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    sidebarInput.dispatchEvent(inputEvent);
    expect(inputEvent.defaultPrevented).toBe(false);

    unbind();
  });
});
