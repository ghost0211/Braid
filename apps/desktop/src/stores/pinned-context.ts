import type { TaskId } from "@braid/protocol-ts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type PinnedContextRole = "user" | "agent";

export interface PinnedContextItem {
  /** Transcript item ID, unique within a task. */
  itemId: string;
  /** Event sequence number used to keep pinned items in chronological order. */
  seq: number;
  /** Speaker role of the pinned message. */
  role: PinnedContextRole;
  /** Normalized message text captured when pinned. */
  text: string;
  /** Epoch milliseconds when the item was pinned. */
  pinnedAt: number;
}

export interface PinContextInput {
  itemId: string;
  seq: number;
  role: PinnedContextRole;
  text: string;
}

interface PinnedContextState {
  byTask: Partial<Record<TaskId, readonly PinnedContextItem[]>>;
  pinItem: (taskId: TaskId, input: PinContextInput) => PinnedContextItem | null;
  unpinItem: (taskId: TaskId, itemId: string) => void;
  togglePin: (taskId: TaskId, input: PinContextInput) => boolean;
  isPinned: (taskId: TaskId, itemId: string) => boolean;
  clearTask: (taskId: TaskId) => void;
  pruneTasks: (existingTaskIds: Iterable<TaskId>) => number;
}

export const PINNED_CONTEXT_STORAGE_KEY = "braid-pinned-context";
export const EMPTY_PINNED_CONTEXT: readonly PinnedContextItem[] = [];
export const MAX_PINNED_TEXT_CHARS = 2400;
export const MAX_PINS_PER_TASK = 30;

function normalizePinnedText(text: string): string {
  const trimmed = text.replace(/\r\n/g, "\n").trim();
  if (trimmed.length <= MAX_PINNED_TEXT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_PINNED_TEXT_CHARS)}...`;
}

function isPinnedRole(value: unknown): value is PinnedContextRole {
  return value === "user" || value === "agent";
}

function sanitizePinnedItem(raw: unknown): PinnedContextItem | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.itemId !== "string" || !candidate.itemId.trim()) {
    return null;
  }
  if (typeof candidate.seq !== "number" || !Number.isFinite(candidate.seq)) {
    return null;
  }
  if (!isPinnedRole(candidate.role)) return null;
  if (typeof candidate.text !== "string") return null;
  const text = normalizePinnedText(candidate.text);
  if (!text) return null;
  const pinnedAt =
    typeof candidate.pinnedAt === "number" &&
    Number.isFinite(candidate.pinnedAt)
      ? candidate.pinnedAt
      : 0;
  return {
    itemId: candidate.itemId.trim(),
    seq: Math.max(0, Math.floor(candidate.seq)),
    role: candidate.role,
    text,
    pinnedAt,
  };
}

/** Validates and cleans persisted pinned context maps loaded from storage. */
export function sanitizePinnedByTask(
  raw: unknown,
): Partial<Record<TaskId, readonly PinnedContextItem[]>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cleaned: Partial<Record<TaskId, readonly PinnedContextItem[]>> = {};
  for (const [taskId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!taskId.trim() || !Array.isArray(list)) continue;
    const seen = new Set<string>();
    const items: PinnedContextItem[] = [];
    for (const entry of list) {
      const sanitized = sanitizePinnedItem(entry);
      if (!sanitized || seen.has(sanitized.itemId)) continue;
      seen.add(sanitized.itemId);
      items.push(sanitized);
    }
    if (items.length === 0) continue;
    items.sort((a, b) => a.seq - b.seq || a.pinnedAt - b.pinnedAt);
    cleaned[taskId] =
      items.length > MAX_PINS_PER_TASK
        ? items.slice(items.length - MAX_PINS_PER_TASK)
        : items;
  }
  return cleaned;
}

const pinnedContextStorage = {
  getItem: (key: string) => {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const record = parsed as Record<string, unknown>;
      const innerState =
        record.state &&
        typeof record.state === "object" &&
        !Array.isArray(record.state)
          ? (record.state as Record<string, unknown>)
          : null;
      const byTask = sanitizePinnedByTask(innerState?.byTask);
      return JSON.stringify({
        state: { byTask },
        version: typeof record.version === "number" ? record.version : 0,
      });
    } catch {
      try {
        localStorage.removeItem(key);
      } catch {
        // Ignore cleanup failures when storage is unavailable.
      }
      return null;
    }
  },
  setItem: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Keep in-memory pinned items working if storage quota is exceeded.
    }
  },
  removeItem: (key: string) => {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage removal errors.
    }
  },
};

/** Per-task persisted store of messages pinned as portable handoff context. */
export const usePinnedContextStore = create<PinnedContextState>()(
  persist(
    (set, get) => ({
      byTask: {},
      pinItem: (taskId, input) => {
        if (!taskId.trim() || !input.itemId.trim()) return null;
        const text = normalizePinnedText(input.text);
        if (!text) return null;
        const item: PinnedContextItem = {
          itemId: input.itemId.trim(),
          seq: Math.max(0, Math.floor(input.seq)),
          role: input.role,
          text,
          pinnedAt: Date.now(),
        };
        set(({ byTask }) => {
          const existing = byTask[taskId] ?? EMPTY_PINNED_CONTEXT;
          const filtered = existing.filter(
            (entry) => entry.itemId !== item.itemId,
          );
          const next = [...filtered, item].sort(
            (a, b) => a.seq - b.seq || a.pinnedAt - b.pinnedAt,
          );
          const bounded =
            next.length > MAX_PINS_PER_TASK
              ? next.slice(next.length - MAX_PINS_PER_TASK)
              : next;
          return {
            byTask: {
              ...byTask,
              [taskId]: bounded,
            },
          };
        });
        return item;
      },
      unpinItem: (taskId, itemId) => {
        set(({ byTask }) => {
          const existing = byTask[taskId];
          if (!existing) return {};
          const next = existing.filter((entry) => entry.itemId !== itemId);
          if (next.length === existing.length) return {};
          const updated = { ...byTask };
          if (next.length === 0) delete updated[taskId];
          else updated[taskId] = next;
          return { byTask: updated };
        });
      },
      togglePin: (taskId, input) => {
        const alreadyPinned = get().isPinned(taskId, input.itemId);
        if (alreadyPinned) {
          get().unpinItem(taskId, input.itemId);
          return false;
        }
        return get().pinItem(taskId, input) !== null;
      },
      isPinned: (taskId, itemId) => {
        const list = get().byTask[taskId];
        return Boolean(list?.some((entry) => entry.itemId === itemId));
      },
      clearTask: (taskId) => {
        set(({ byTask }) => {
          if (!byTask[taskId]) return {};
          const updated = { ...byTask };
          delete updated[taskId];
          return { byTask: updated };
        });
      },
      pruneTasks: (existingTaskIds) => {
        const keep = new Set(existingTaskIds);
        const current = get().byTask;
        const stale = Object.keys(current).filter(
          (taskId) => !keep.has(taskId),
        );
        if (stale.length === 0) return 0;
        set(({ byTask }) => {
          const updated: Partial<Record<TaskId, readonly PinnedContextItem[]>> =
            {};
          for (const [taskId, items] of Object.entries(byTask)) {
            if (keep.has(taskId) && items && items.length > 0) {
              updated[taskId] = items;
            }
          }
          return { byTask: updated };
        });
        return stale.length;
      },
    }),
    {
      name: PINNED_CONTEXT_STORAGE_KEY,
      storage: createJSONStorage(() => pinnedContextStorage),
      partialize: ({ byTask }) => ({ byTask }),
      merge: (persisted, current) => {
        const raw =
          persisted && typeof persisted === "object"
            ? (persisted as { byTask?: unknown }).byTask
            : undefined;
        return {
          ...current,
          byTask: sanitizePinnedByTask(raw),
        };
      },
    },
  ),
);

/** Subscribes to the chronological list of pinned context items for a task. */
export function useTaskPinnedContext(
  taskId: TaskId | null | undefined,
): readonly PinnedContextItem[] {
  return usePinnedContextStore((state) =>
    taskId
      ? (state.byTask[taskId] ?? EMPTY_PINNED_CONTEXT)
      : EMPTY_PINNED_CONTEXT,
  );
}

/** Subscribes to whether a specific transcript item is pinned for handoff. */
export function useIsContextPinned(
  taskId: TaskId | null | undefined,
  itemId: string,
): boolean {
  return usePinnedContextStore((state) => {
    if (!taskId) return false;
    return Boolean(
      state.byTask[taskId]?.some((entry) => entry.itemId === itemId),
    );
  });
}
