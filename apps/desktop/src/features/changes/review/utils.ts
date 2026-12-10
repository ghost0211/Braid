import type { FileChangeKind, FileDiff, TaskStatus } from "@braid/protocol-ts";
import { t } from "../../../i18n";
import { useUiStore } from "../../../stores/ui";

const OVERSIZED_CHARS = 1_500_000;
const OVERSIZED_LINES = 30_000;

export interface ReviewEntryHint {
  taskId: string;
  scope?: string;
  path?: string | null;
}

let pendingReviewEntry: ReviewEntryHint | null = null;

/** Stores the current scope/file when navigating from ChangesPanel into ReviewView. */
export function setReviewEntryHint(hint: ReviewEntryHint): void {
  pendingReviewEntry = hint;
}

/** Consumes a pending review entry hint if it matches the active task. */
export function consumeReviewEntryHint(taskId: string): ReviewEntryHint | null {
  if (!pendingReviewEntry || pendingReviewEntry.taskId !== taskId) {
    return null;
  }
  const hint = pendingReviewEntry;
  pendingReviewEntry = null;
  return hint;
}

/** Normalizes Windows and POSIX separators for consistent path comparisons. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Formats a protocol FileChangeKind into a single-letter badge and localized label. */
export function formatChangeKind(change: FileChangeKind): {
  letter: "A" | "M" | "D" | "R";
  label: string;
  from?: string;
} {
  if (change === "added")
    return { letter: "A", label: t("changes.kind.added") };
  if (change === "modified")
    return { letter: "M", label: t("changes.kind.modified") };
  if (change === "deleted")
    return { letter: "D", label: t("changes.kind.deleted") };
  return {
    letter: "R",
    label: t("changes.kind.renamed"),
    from: change.renamed.from,
  };
}

/** Returns true when a task is actively running and file revert must be blocked. */
export function isTaskActiveForRevert(status: TaskStatus): boolean {
  return (
    status === "running" ||
    status === "starting" ||
    status === "awaitingApproval"
  );
}

/** Returns a human-readable tooltip explaining why file revert is disabled, or null if allowed. */
export function revertDisabledReason(status: TaskStatus): string | null {
  if (status === "running") return t("review.revertBlocked.running");
  if (status === "starting") return t("review.revertBlocked.starting");
  if (status === "awaitingApproval") return t("review.revertBlocked.approval");
  return null;
}

/** Counts newline-delimited lines in text. */
export function countLines(text: string | null): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/** Returns true when a file diff exceeds inline rendering thresholds. */
export function isOversizedDiff(diff: FileDiff): boolean {
  const totalChars = (diff.oldText?.length ?? 0) + (diff.newText?.length ?? 0);
  if (totalChars > OVERSIZED_CHARS) return true;
  const maxLines = Math.max(countLines(diff.oldText), countLines(diff.newText));
  return maxLines > OVERSIZED_LINES;
}

/** Extracts a displayable error message from unknown thrown values or BraidError objects. */
export function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

/**
 * Returns true when focus is inside an editable form control or contenteditable region.
 * Read-only CodeMirror editors (`editable: false`) are intentionally excluded so J/K/Esc keep working.
 */
export function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest('[contenteditable="true"], [contenteditable=""]'),
  );
}

/** Returns true when a modal dialog, menu, listbox, or command palette is open above ReviewView. */
export function hasBlockingOverlay(): boolean {
  if (useUiStore.getState().paletteOpen) return true;
  return Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]',
    ),
  );
}

/** Picks the next file to select after reverting a path, preferring the next sibling then previous. */
export function pickNextPathAfterRevert(
  orderedPaths: readonly string[],
  currentPath: string | null,
  revertedPath: string,
): string | null {
  const targetNorm = normalizePath(revertedPath);
  const remaining = orderedPaths.filter(
    (path) => normalizePath(path) !== targetNorm,
  );
  if (remaining.length === 0) return null;
  if (currentPath && normalizePath(currentPath) !== targetNorm) {
    return currentPath;
  }
  const removedIndex = orderedPaths.findIndex(
    (path) => normalizePath(path) === targetNorm,
  );
  if (removedIndex < 0) return remaining[0] ?? null;
  return remaining[Math.min(removedIndex, remaining.length - 1)] ?? null;
}
