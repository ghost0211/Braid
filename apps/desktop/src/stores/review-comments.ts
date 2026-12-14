import type { TaskId } from "@braid/protocol-ts";
import { ulid } from "ulid";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type ReviewCommentSide = "old" | "new" | "file";

export interface ReviewComment {
  id: string;
  taskId: TaskId;
  filePath: string;
  startLine: number;
  endLine: number;
  side: ReviewCommentSide;
  snippet: string;
  body: string;
  createdAt: number;
  updatedAt?: number;
}

export interface NewReviewCommentInput {
  taskId: TaskId;
  filePath: string;
  startLine: number;
  endLine: number;
  side: ReviewCommentSide;
  snippet: string;
  body: string;
}

interface ReviewCommentsState {
  byTask: Partial<Record<TaskId, readonly ReviewComment[]>>;
  addComment: (input: NewReviewCommentInput) => ReviewComment;
  updateComment: (taskId: TaskId, id: string, body: string) => boolean;
  removeComment: (taskId: TaskId, id: string) => void;
  removeComments: (taskId: TaskId, ids: readonly string[]) => void;
  clearTaskComments: (taskId: TaskId) => void;
}

export const EMPTY_REVIEW_COMMENTS: readonly ReviewComment[] = [];
export const MAX_REVIEW_SNIPPET_LINES = 20;

const reviewCommentStorage = {
  getItem: (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Keep in-memory review comments working when storage is full or unavailable.
    }
  },
  removeItem: (key: string) => {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage cleanup errors.
    }
  },
};

/** Normalizes Windows/POSIX path separators and leading `./` for grouping & lookups. */
export function normalizeReviewPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Formats a 1-based line or range as `L42` or `L42-L48`. */
export function formatLineRange(startLine: number, endLine: number): string {
  const start = Math.max(1, Math.floor(startLine));
  const end = Math.max(start, Math.floor(endLine));
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

/** Truncates oversized snippets to avoid bloating prompts when selecting huge blocks. */
export function truncateSnippet(
  snippet: string,
  maxLines = MAX_REVIEW_SNIPPET_LINES,
): string {
  const normalized = snippet.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length <= maxLines) return normalized;
  const kept = lines.slice(0, maxLines).join("\n");
  const omitted = lines.length - maxLines;
  return `${kept}\n... (+${omitted} lines)`;
}

function inferFenceLanguage(filePath: string): string {
  const clean = normalizeReviewPath(filePath);
  const name = clean.split("/").pop()?.toLowerCase() ?? "";
  const ext = name.includes(".") ? (name.split(".").pop() ?? "") : "";
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return "ts";
    case "tsx":
      return "tsx";
    case "js":
    case "mjs":
    case "cjs":
      return "js";
    case "jsx":
      return "jsx";
    case "rs":
      return "rust";
    case "py":
      return "python";
    case "css":
      return "css";
    case "json":
      return "json";
    case "md":
    case "markdown":
      return "markdown";
    case "sql":
      return "sql";
    case "sh":
    case "bash":
      return "bash";
    case "ps1":
      return "powershell";
    case "yml":
    case "yaml":
      return "yaml";
    case "toml":
      return "toml";
    case "html":
      return "html";
    default:
      return "";
  }
}

function codeFenceFor(snippet: string): string {
  let longestRun = 0;
  const matches = snippet.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > longestRun) longestRun = run.length;
    }
  }
  return "`".repeat(Math.max(3, longestRun + 1));
}

function sideDescriptor(side: ReviewCommentSide): string {
  if (side === "old") return " (before/old)";
  if (side === "new") return " (after/new)";
  return "";
}

/** Counts pending review comments per normalized file path. */
export function countCommentsByFile(
  comments: readonly ReviewComment[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const comment of comments) {
    const key = normalizeReviewPath(comment.filePath);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Returns the number of distinct files covered by the provided comments. */
export function countDistinctFiles(comments: readonly ReviewComment[]): number {
  const seen = new Set<string>();
  for (const comment of comments) {
    seen.add(normalizeReviewPath(comment.filePath));
  }
  return seen.size;
}

/**
 * Formats pending inline review comments into a structured Markdown block grouped by file
 * so coding agents can locate and address every item unambiguously.
 */
export function formatReviewCommentsForPrompt(
  comments: readonly ReviewComment[],
): string {
  if (comments.length === 0) return "";

  const groups = new Map<
    string,
    { displayPath: string; items: ReviewComment[] }
  >();
  for (const comment of comments) {
    const key = normalizeReviewPath(comment.filePath);
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(comment);
    } else {
      groups.set(key, {
        displayPath: key || comment.filePath,
        items: [comment],
      });
    }
  }

  const lines: string[] = [
    `## Code Review Comments (${comments.length})`,
    "Please review and address the following inline comments:",
  ];

  for (const { displayPath, items } of groups.values()) {
    const sorted = [...items].sort((a, b) => {
      if (a.startLine !== b.startLine) return a.startLine - b.startLine;
      if (a.endLine !== b.endLine) return a.endLine - b.endLine;
      return a.createdAt - b.createdAt;
    });
    const lang = inferFenceLanguage(displayPath);

    lines.push("", `### \`${displayPath}\``);

    for (const item of sorted) {
      const range = formatLineRange(item.startLine, item.endLine);
      lines.push("", `#### ${range}${sideDescriptor(item.side)}`);
      const trimmedSnippet = truncateSnippet(item.snippet).trimEnd();
      if (trimmedSnippet) {
        const fence = codeFenceFor(trimmedSnippet);
        lines.push(`${fence}${lang}`, trimmedSnippet, fence);
      }
      const commentLines = item.body.trim().replace(/\r\n/g, "\n").split("\n");
      for (const bodyLine of commentLines) {
        lines.push(bodyLine ? `> ${bodyLine}` : ">");
      }
    }
  }

  return lines.join("\n");
}

/** Per-task persisted store of pending inline review comments. */
export const useReviewCommentsStore = create<ReviewCommentsState>()(
  persist(
    (set, get) => ({
      byTask: {},
      addComment: (input) => {
        const trimmedBody = input.body.trim();
        if (!trimmedBody) {
          throw new Error("Review comment body cannot be empty");
        }
        const startLine = Math.max(
          1,
          Math.floor(Math.min(input.startLine, input.endLine)),
        );
        const endLine = Math.max(
          startLine,
          Math.floor(Math.max(input.startLine, input.endLine)),
        );
        const comment: ReviewComment = {
          id: ulid(),
          taskId: input.taskId,
          filePath: input.filePath,
          startLine,
          endLine,
          side: input.side,
          snippet: truncateSnippet(input.snippet),
          body: trimmedBody,
          createdAt: Date.now(),
        };
        set(({ byTask }) => {
          const existing = byTask[input.taskId] ?? EMPTY_REVIEW_COMMENTS;
          return {
            byTask: {
              ...byTask,
              [input.taskId]: [...existing, comment],
            },
          };
        });
        return comment;
      },
      updateComment: (taskId, id, body) => {
        const trimmedBody = body.trim();
        if (!trimmedBody) return false;
        const current = get().byTask[taskId];
        if (!current?.some((item) => item.id === id)) return false;
        const now = Date.now();
        set(({ byTask }) => {
          const list = byTask[taskId];
          if (!list) return {};
          return {
            byTask: {
              ...byTask,
              [taskId]: list.map((item) =>
                item.id === id
                  ? { ...item, body: trimmedBody, updatedAt: now }
                  : item,
              ),
            },
          };
        });
        return true;
      },
      removeComment: (taskId, id) => {
        set(({ byTask }) => {
          const list = byTask[taskId];
          if (!list) return {};
          const next = list.filter((item) => item.id !== id);
          if (next.length === list.length) return {};
          const updated = { ...byTask };
          if (next.length === 0) delete updated[taskId];
          else updated[taskId] = next;
          return { byTask: updated };
        });
      },
      removeComments: (taskId, ids) => {
        if (ids.length === 0) return;
        const removeSet = new Set(ids);
        set(({ byTask }) => {
          const list = byTask[taskId];
          if (!list) return {};
          const next = list.filter((item) => !removeSet.has(item.id));
          if (next.length === list.length) return {};
          const updated = { ...byTask };
          if (next.length === 0) delete updated[taskId];
          else updated[taskId] = next;
          return { byTask: updated };
        });
      },
      clearTaskComments: (taskId) => {
        set(({ byTask }) => {
          if (!byTask[taskId]) return {};
          const updated = { ...byTask };
          delete updated[taskId];
          return { byTask: updated };
        });
      },
    }),
    {
      name: "braid-review-comments",
      storage: createJSONStorage(() => reviewCommentStorage),
      partialize: ({ byTask }) => ({ byTask }),
    },
  ),
);

/** Subscribes to the pending review comments for a specific task. */
export function useTaskReviewComments(
  taskId: TaskId | null | undefined,
): readonly ReviewComment[] {
  return useReviewCommentsStore((state) =>
    taskId
      ? (state.byTask[taskId] ?? EMPTY_REVIEW_COMMENTS)
      : EMPTY_REVIEW_COMMENTS,
  );
}
