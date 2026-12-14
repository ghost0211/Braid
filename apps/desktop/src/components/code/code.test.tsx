import { EditorView } from "@codemirror/view";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { CodeViewer } from "./CodeViewer";
import { DiffViewer } from "./DiffViewer";
import { loadLanguageForPath, matchLanguageForPath } from "./language";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
});

describe("CodeViewer & DiffViewer", () => {
  test("matches and lazily loads languages including Windows and CJK paths", async () => {
    expect(matchLanguageForPath("src\\auth\\login.ts")?.name).toBe(
      "TypeScript",
    );
    expect(matchLanguageForPath("文档/设计 规范/说明 文档.md")?.name).toBe(
      "Markdown",
    );
    expect(matchLanguageForPath("crates/braid-git/src/lib.rs")?.name).toBe(
      "Rust",
    );

    const tsExt = await loadLanguageForPath("src/auth/login.ts");
    expect(tsExt).not.toBeNull();
    expect(matchLanguageForPath("unknown-file.xyzxyz")).toBeNull();
  });

  test("renders read-only CodeViewer and updates on text/theme changes", async () => {
    document.documentElement.dataset.theme = "dark";
    const { container, rerender } = render(
      <CodeViewer path="src/auth/otp.ts" text={"export const x = 1;\n"} />,
    );
    const wrapper = container.querySelector(".code-viewer");
    expect(wrapper?.getAttribute("data-theme")).toBe("dark");
    expect(container.querySelector(".cm-content")?.textContent).toContain(
      "export const x = 1;",
    );

    rerender(
      <CodeViewer path="src/auth/otp.ts" text={"export const x = 2;\n"} />,
    );
    expect(container.querySelector(".cm-content")?.textContent).toContain(
      "export const x = 2;",
    );

    await act(async () => {
      document.documentElement.dataset.theme = "light";
      await Promise.resolve();
    });
    expect(wrapper?.getAttribute("data-theme")).toBe("light");
  });

  test("renders DiffViewer in unified and split modes and follows dark/light themes", async () => {
    document.documentElement.dataset.theme = "dark";
    const oldText = "const a = 1;\nconst b = 2;\n";
    const newText = "const a = 1;\nconst b = 3;\nconst c = 4;\n";

    const { container, rerender } = render(
      <DiffViewer old={oldText} new={newText} mode="unified" path="a.ts" />,
    );
    const viewer = container.querySelector(".diff-viewer");
    expect(viewer?.getAttribute("data-mode")).toBe("unified");
    expect(viewer?.getAttribute("data-theme")).toBe("dark");
    expect(container.querySelectorAll(".cm-editor").length).toBe(1);

    rerender(
      <DiffViewer old={oldText} new={newText} mode="split" path="a.ts" />,
    );
    expect(viewer?.getAttribute("data-mode")).toBe("split");
    expect(container.querySelectorAll(".cm-editor").length).toBe(2);

    await act(async () => {
      document.documentElement.dataset.theme = "light";
      await Promise.resolve();
    });
    expect(viewer?.getAttribute("data-theme")).toBe("light");
  });

  test("opens a 10,000-line file diff in under 500ms", () => {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      const line = `export const line_${i} = ${i}; // sample code line for benchmark`;
      oldLines.push(line);
      if (i === 250 || i === 4500 || i === 9500) {
        newLines.push(`export const line_${i} = ${i + 1}; // modified line`);
      } else {
        newLines.push(line);
      }
    }
    const oldText = oldLines.join("\n");
    const newText = newLines.join("\n");

    const t0 = performance.now();
    const { container, unmount } = render(
      <DiffViewer old={oldText} new={newText} mode="unified" path="bench.ts" />,
    );
    const unifiedMs = performance.now() - t0;
    expect(container.querySelector(".cm-editor")).toBeTruthy();
    expect(unifiedMs).toBeLessThan(500);
    unmount();

    const t1 = performance.now();
    const splitResult = render(
      <DiffViewer old={oldText} new={newText} mode="split" path="bench.ts" />,
    );
    const splitMs = performance.now() - t1;
    expect(splitResult.container.querySelectorAll(".cm-editor").length).toBe(2);
    expect(splitMs).toBeLessThan(500);
    console.info(
      `[WP-20 perf] 10,000-line DiffViewer: unified=${unifiedMs.toFixed(1)}ms, split=${splitMs.toFixed(1)}ms`,
    );
  });

  test("CodeViewer triggers inline comments via line gutter click, shift+click, multi-line selection, and badge selection", () => {
    const onRequestComment = vi.fn();
    const onSelectComment = vi.fn();
    const lines = Array.from(
      { length: 25 },
      (_, i) => `const line${i + 1} = ${i + 1};`,
    );

    const { container } = render(
      <CodeViewer
        path="src/auth/otp.ts"
        text={lines.join("\n")}
        comments={[
          {
            id: "c-2",
            startLine: 2,
            endLine: 2,
            side: "file",
            body: "Check line 2",
          },
        ]}
        onRequestComment={onRequestComment}
        onSelectComment={onSelectComment}
      />,
    );

    // Clicking existing comment badge in review gutter invokes onSelectComment
    const existingBtn = screen.getByRole("button", {
      name: "查看第 2 行批注（共 1 条）",
      hidden: true,
    });
    expect(existingBtn.textContent).toBe("1");
    fireEvent.click(existingBtn);
    expect(onSelectComment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "c-2", startLine: 2 }),
    );

    // Clicking empty gutter trigger invokes onRequestComment for that line
    const line3Btn = screen.getByRole("button", {
      name: "批注第 3 行",
      hidden: true,
    });
    fireEvent.click(line3Btn);
    expect(onRequestComment).toHaveBeenLastCalledWith({
      startLine: 3,
      endLine: 3,
      side: "file",
      snippet: "const line3 = 3;",
    });

    // Clicking line number and Shift+clicking another line number selects multi-line range
    const lineNumbers = Array.from(
      container.querySelectorAll<HTMLElement>(
        ".cm-lineNumbers .cm-gutterElement",
      ),
    ).filter((el) => el.style.visibility !== "hidden");
    const line4El = lineNumbers.find((el) => el.textContent?.trim() === "4");
    const line6El = lineNumbers.find((el) => el.textContent?.trim() === "6");
    expect(line4El).toBeTruthy();
    expect(line6El).toBeTruthy();
    fireEvent.click(line4El as HTMLElement);
    fireEvent.click(line6El as HTMLElement, { shiftKey: true });
    expect(onRequestComment).toHaveBeenLastCalledWith({
      startLine: 4,
      endLine: 6,
      side: "file",
      snippet: "const line4 = 4;\nconst line5 = 5;\nconst line6 = 6;",
    });

    // Multi-line selection shows floating action bar and truncates > 20 lines
    const cmEditor = container.querySelector<HTMLElement>(".cm-editor");
    expect(cmEditor).toBeTruthy();
    const view = EditorView.findFromDOM(cmEditor as HTMLElement);
    expect(view).toBeTruthy();
    act(() => {
      view?.dispatch({
        selection: {
          anchor: view.state.doc.line(2).from,
          head: view.state.doc.line(24).to,
        },
      });
    });

    const selectionBtn = screen.getByRole("button", { name: /批注 L2-L24/ });
    fireEvent.click(selectionBtn);
    expect(onRequestComment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        startLine: 2,
        endLine: 24,
        side: "file",
      }),
    );
    const lastCall = onRequestComment.mock.calls.at(-1)?.[0];
    expect(lastCall.snippet).toContain("const line21 = 21;");
    expect(lastCall.snippet).toContain("... (+3 lines)");
  });

  test("DiffViewer supports inline comments across unified (including deleted lines) and split (old/new) modes", () => {
    const onRequestComment = vi.fn();
    const onSelectComment = vi.fn();
    const oldText = "const a = 1;\nconst removed = true;\nconst b = 2;\n";
    const newText = "const a = 1;\nconst added = false;\nconst b = 3;\n";

    const { container, rerender } = render(
      <DiffViewer
        old={oldText}
        new={newText}
        mode="unified"
        path="src/diff.ts"
        comments={[
          {
            id: "new-2",
            startLine: 2,
            endLine: 2,
            side: "new",
            body: "Check added line",
          },
        ]}
        onRequestComment={onRequestComment}
        onSelectComment={onSelectComment}
      />,
    );

    // Unified mode: gutter click on line 3 emits side="new"
    fireEvent.click(
      screen.getByRole("button", { name: "批注第 3 行", hidden: true }),
    );
    expect(onRequestComment).toHaveBeenLastCalledWith({
      startLine: 3,
      endLine: 3,
      side: "new",
      snippet: "const b = 3;",
    });

    // Unified mode: clicking existing comment badge triggers onSelectComment
    fireEvent.click(
      screen.getByRole("button", {
        name: "查看第 2 行批注（共 1 条）",
        hidden: true,
      }),
    );
    expect(onSelectComment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "new-2", side: "new" }),
    );

    // Unified mode: clicking a deleted line in .cm-deletedChunk emits side="old"
    const deletedLine = container.querySelector<HTMLElement>(
      ".cm-deletedChunk .cm-deletedLine",
    );
    if (deletedLine) {
      fireEvent.click(deletedLine);
      expect(onRequestComment).toHaveBeenLastCalledWith(
        expect.objectContaining({
          side: "old",
          snippet: expect.stringContaining("const removed = true;"),
        }),
      );
    }

    // Split mode: left editor emits side="old", right editor emits side="new"
    rerender(
      <DiffViewer
        old={oldText}
        new={newText}
        mode="split"
        path="src/diff.ts"
        comments={[
          {
            id: "old-2",
            startLine: 2,
            endLine: 2,
            side: "old",
            body: "Why removed?",
          },
        ]}
        onRequestComment={onRequestComment}
        onSelectComment={onSelectComment}
      />,
    );

    const editors = container.querySelectorAll<HTMLElement>(
      ".cm-mergeViewEditor",
    );
    expect(editors).toHaveLength(2);
    const leftEditor = editors[0];
    const rightEditor = editors[1];

    const oldTrigger = leftEditor.querySelector<HTMLButtonElement>(
      '.cm-review-trigger[data-line="2"]',
    );
    expect(oldTrigger?.dataset.count).toBe("1");
    if (oldTrigger) fireEvent.click(oldTrigger);
    expect(onSelectComment).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "old-2", side: "old" }),
    );

    const oldLine1 = leftEditor.querySelector<HTMLButtonElement>(
      '.cm-review-trigger[data-line="1"]',
    );
    if (oldLine1) fireEvent.click(oldLine1);
    expect(onRequestComment).toHaveBeenLastCalledWith({
      startLine: 1,
      endLine: 1,
      side: "old",
      snippet: "const a = 1;",
    });

    const newLine2 = rightEditor.querySelector<HTMLButtonElement>(
      '.cm-review-trigger[data-line="2"]',
    );
    if (newLine2) fireEvent.click(newLine2);
    expect(onRequestComment).toHaveBeenLastCalledWith({
      startLine: 2,
      endLine: 2,
      side: "new",
      snippet: "const added = false;",
    });
  });

  test("opens a 10,000-line commentable DiffViewer in under 500ms", () => {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      const line = `export const line_${i} = ${i}; // sample line`;
      oldLines.push(line);
      newLines.push(i === 250 ? `export const line_${i} = ${i + 1};` : line);
    }
    const t0 = performance.now();
    const { container } = render(
      <DiffViewer
        old={oldLines.join("\n")}
        new={newLines.join("\n")}
        mode="unified"
        path="bench.ts"
        onRequestComment={() => undefined}
      />,
    );
    const elapsedMs = performance.now() - t0;
    expect(container.querySelector(".cm-review-gutter")).toBeTruthy();
    expect(elapsedMs).toBeLessThan(500);
  });
});
