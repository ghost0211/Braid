import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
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
});
