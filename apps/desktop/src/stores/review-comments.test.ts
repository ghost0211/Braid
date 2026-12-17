import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  countCommentsByFile,
  countDistinctFiles,
  EMPTY_REVIEW_COMMENTS,
  formatLineRange,
  formatReviewCommentsForPrompt,
  normalizeReviewPath,
  truncateSnippet,
  useReviewCommentsStore,
} from "./review-comments";

function resetCommentsStore() {
  useReviewCommentsStore.setState({ byTask: {} });
  useReviewCommentsStore.persist.clearStorage();
  localStorage.clear();
}

beforeEach(() => {
  resetCommentsStore();
});

afterEach(() => {
  resetCommentsStore();
});

describe("review-comments store", () => {
  test("adds, updates, deletes, and isolates comments per task with persistence", () => {
    const store = useReviewCommentsStore.getState();

    const first = store.addComment({
      taskId: "task-1",
      filePath: "src/auth/login.ts",
      startLine: 48,
      endLine: 42, // reversed range gets normalized
      side: "new",
      snippet: "const ok = verify(token);\nreturn ok;",
      body: "  Validate expiry before verify()  ",
    });

    expect(first.startLine).toBe(42);
    expect(first.endLine).toBe(48);
    expect(first.body).toBe("Validate expiry before verify()");

    const second = store.addComment({
      taskId: "task-1",
      filePath: "src\\auth\\otp.ts",
      startLine: 10,
      endLine: 10,
      side: "old",
      snippet: "const ttl = 60;",
      body: "Keep 120s TTL",
    });

    const otherTask = store.addComment({
      taskId: "task-2",
      filePath: "src/auth/login.ts",
      startLine: 5,
      endLine: 7,
      side: "file",
      snippet: "import { x } from './x';",
      body: "Separate task comment",
    });

    expect(useReviewCommentsStore.getState().byTask["task-1"]).toHaveLength(2);
    expect(useReviewCommentsStore.getState().byTask["task-2"]).toHaveLength(1);

    // Persisted to localStorage
    const persistedRaw = localStorage.getItem("braid-review-comments");
    expect(persistedRaw).toContain("Validate expiry before verify()");
    expect(persistedRaw).toContain("Separate task comment");

    // Update ignores blank text and updates non-empty text
    expect(store.updateComment("task-1", first.id, "   ")).toBe(false);
    expect(
      store.updateComment("task-1", first.id, "Check expiration timestamp"),
    ).toBe(true);
    const updated = useReviewCommentsStore
      .getState()
      .byTask["task-1"]?.find((item) => item.id === first.id);
    expect(updated?.body).toBe("Check expiration timestamp");
    expect(updated?.updatedAt).toBeTypeOf("number");

    // Removing one comment in task-1 does not affect task-2
    store.removeComment("task-1", second.id);
    expect(useReviewCommentsStore.getState().byTask["task-1"]).toHaveLength(1);
    expect(useReviewCommentsStore.getState().byTask["task-2"]).toEqual([
      otherTask,
    ]);

    // Clearing task-1 leaves task-2 intact
    store.clearTaskComments("task-1");
    expect(useReviewCommentsStore.getState().byTask["task-1"]).toBeUndefined();
    expect(useReviewCommentsStore.getState().byTask["task-2"]).toHaveLength(1);

    // removeComments removes only matching IDs
    const extra = store.addComment({
      taskId: "task-2",
      filePath: "README.md",
      startLine: 1,
      endLine: 1,
      side: "file",
      snippet: "# Braid",
      body: "Keep me",
    });
    store.removeComments("task-2", [otherTask.id]);
    expect(useReviewCommentsStore.getState().byTask["task-2"]).toEqual([extra]);
  });

  test("rejects empty comment body on addComment", () => {
    expect(() =>
      useReviewCommentsStore.getState().addComment({
        taskId: "task-1",
        filePath: "a.ts",
        startLine: 1,
        endLine: 1,
        side: "new",
        snippet: "x",
        body: "   \n ",
      }),
    ).toThrow();
  });

  test("counts comments by normalized path and distinct files", () => {
    const store = useReviewCommentsStore.getState();
    store.addComment({
      taskId: "t1",
      filePath: "src\\auth\\login.ts",
      startLine: 3,
      endLine: 5,
      side: "new",
      snippet: "a",
      body: "c1",
    });
    store.addComment({
      taskId: "t1",
      filePath: "./src/auth/login.ts",
      startLine: 12,
      endLine: 12,
      side: "old",
      snippet: "b",
      body: "c2",
    });
    store.addComment({
      taskId: "t1",
      filePath: "文档/设计 规范/说明.md",
      startLine: 1,
      endLine: 2,
      side: "file",
      snippet: "# 标题",
      body: "c3",
    });

    const comments =
      useReviewCommentsStore.getState().byTask.t1 ?? EMPTY_REVIEW_COMMENTS;
    const byFile = countCommentsByFile(comments);
    expect(byFile.get("src/auth/login.ts")).toBe(2);
    expect(byFile.get("文档/设计 规范/说明.md")).toBe(1);
    expect(countDistinctFiles(comments)).toBe(2);
    expect(normalizeReviewPath(".\\src\\auth\\login.ts")).toBe(
      "src/auth/login.ts",
    );
    expect(formatLineRange(42, 42)).toBe("L42");
    expect(formatLineRange(42, 48)).toBe("L42-L48");
  });

  test("truncates snippets longer than 20 lines and formats grouped Markdown prompt", () => {
    const longLines = Array.from(
      { length: 25 },
      (_, i) => `const l${i + 1} = ${i + 1};`,
    );
    const truncated = truncateSnippet(longLines.join("\n"));
    expect(truncated).toContain("const l20 = 20;");
    expect(truncated).not.toContain("const l21 = 21;");
    expect(truncated).toContain("... (+5 lines)");

    expect(formatReviewCommentsForPrompt([])).toBe("");

    const store = useReviewCommentsStore.getState();
    store.addComment({
      taskId: "t1",
      filePath: "src/auth/login.ts",
      startLine: 40,
      endLine: 45,
      side: "new",
      snippet: "if (!user) {\n  return null;\n}",
      body: "Throw explicit AuthError instead of returning null",
    });
    store.addComment({
      taskId: "t1",
      filePath: "src/auth/otp.ts",
      startLine: 8,
      endLine: 8,
      side: "old",
      snippet: "const maxRetries = 3;",
      body: "Restore retry limit check",
    });
    store.addComment({
      taskId: "t1",
      filePath: "src\\auth\\login.ts",
      startLine: 10,
      endLine: 12,
      side: "new",
      snippet: "const code = ```raw```;",
      body: "First line\nSecond line",
    });

    const markdown = formatReviewCommentsForPrompt(
      useReviewCommentsStore.getState().byTask.t1 ?? EMPTY_REVIEW_COMMENTS,
    );

    expect(markdown).toContain("## Code Review Comments (3)");
    expect(markdown).toContain("### `src/auth/login.ts`");
    expect(markdown).toContain("### `src/auth/otp.ts`");
    // Sorted by line number within same file (L10-L12 before L40-L45)
    expect(markdown.indexOf("#### L10-L12 (after/new)")).toBeLessThan(
      markdown.indexOf("#### L40-L45 (after/new)"),
    );
    expect(markdown).toContain("#### L8 (before/old)");
    // Uses 4-backtick fence when snippet contains triple backticks
    expect(markdown).toContain("````ts\nconst code = ```raw```;\n````");
    expect(markdown).toContain(
      "> Throw explicit AuthError instead of returning null",
    );
    expect(markdown).toContain("> First line\n> Second line");
  });
});
