import { create } from "zustand";

/** Local browser persistence for multi-task attention preferences (snooze, mute, dismissals, stall threshold). */

export const ATTENTION_PREFS_STORAGE_KEY = "braid-attention-prefs-v1";

export const DEFAULT_STALL_THRESHOLD_MS = 5 * 60 * 1000;
export const MIN_STALL_THRESHOLD_MS = 60 * 1000;
export const MAX_STALL_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export const SNOOZE_15M_MS = 15 * 60 * 1000;
export const SNOOZE_1H_MS = 60 * 60 * 1000;

export interface AttentionPrefs {
  /** Map of inbox item ID (or task ID) -> epoch ms until which the item is snoozed. */
  snoozedUntil: Record<string, number>;
  /** Task IDs excluded from urgent badges and default active inbox views. */
  mutedTaskIds: string[];
  /** Workspace IDs excluded from urgent badges and default active inbox views. */
  mutedWorkspaceIds: string[];
  /** Local dismissal cursor per task ID -> `task.lastEventSeq` at dismissal time. */
  dismissedSeqByTask: Record<string, number>;
  /** Local-only inactivity threshold (ms) before a running task is marked stalled. */
  stallThresholdMs: number;
}

export const DEFAULT_ATTENTION_PREFS: Readonly<AttentionPrefs> = {
  snoozedUntil: {},
  mutedTaskIds: [],
  mutedWorkspaceIds: [],
  dismissedSeqByTask: {},
  stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
};

/** Clamps a stall threshold candidate to `[60_000, 86_400_000]`, falling back to `300_000` (5 min). */
export function clampStallThresholdMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_STALL_THRESHOLD_MS;
  }
  return Math.min(
    MAX_STALL_THRESHOLD_MS,
    Math.max(MIN_STALL_THRESHOLD_MS, Math.round(value)),
  );
}

function sanitizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function sanitizeNumericRecord(
  value: unknown,
  minValue: number,
): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (
      key.length === 0 ||
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw < minValue
    ) {
      continue;
    }
    result[key] = Math.floor(raw);
  }
  return result;
}

/** Validates and normalizes an untrusted attention-prefs payload with safe defaults. */
export function sanitizeAttentionPrefs(raw: unknown): AttentionPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      snoozedUntil: {},
      mutedTaskIds: [],
      mutedWorkspaceIds: [],
      dismissedSeqByTask: {},
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    };
  }
  const record = raw as Record<string, unknown>;
  return {
    snoozedUntil: sanitizeNumericRecord(record.snoozedUntil, 1),
    mutedTaskIds: sanitizeIdList(record.mutedTaskIds),
    mutedWorkspaceIds: sanitizeIdList(record.mutedWorkspaceIds),
    dismissedSeqByTask: sanitizeNumericRecord(record.dismissedSeqByTask, 0),
    stallThresholdMs: clampStallThresholdMs(record.stallThresholdMs),
  };
}

/** Removes expired snooze entries whose deadline is `<= nowMs`. */
export function pruneExpiredSnoozes(
  snoozedUntil: Readonly<Record<string, number>>,
  nowMs = Date.now(),
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [key, until] of Object.entries(snoozedUntil)) {
    if (Number.isFinite(until) && until > nowMs) {
      next[key] = until;
    }
  }
  return next;
}

/** Returns whether a task is muted directly or via its workspace. */
export function isTaskMuted(
  prefs: Pick<AttentionPrefs, "mutedTaskIds" | "mutedWorkspaceIds">,
  taskId: string,
  workspaceId?: string | null,
): boolean {
  if (prefs.mutedTaskIds.includes(taskId)) return true;
  if (workspaceId && prefs.mutedWorkspaceIds.includes(workspaceId)) return true;
  return false;
}

/** Returns the active snooze expiration timestamp (> `nowMs`) for an item or its task, or `null`. */
export function getSnoozeUntil(
  prefs: Pick<AttentionPrefs, "snoozedUntil">,
  itemKey: string,
  taskId?: string | null,
  nowMs = Date.now(),
): number | null {
  const itemExpiry = prefs.snoozedUntil[itemKey];
  const taskExpiry = taskId ? prefs.snoozedUntil[taskId] : undefined;
  const activeItem =
    typeof itemExpiry === "number" && itemExpiry > nowMs ? itemExpiry : 0;
  const activeTask =
    typeof taskExpiry === "number" && taskExpiry > nowMs ? taskExpiry : 0;
  const maxExpiry = Math.max(activeItem, activeTask);
  return maxExpiry > 0 ? maxExpiry : null;
}

/** Returns whether an inbox item (or its owning task) is currently snoozed at `nowMs`. */
export function isItemSnoozed(
  prefs: Pick<AttentionPrefs, "snoozedUntil">,
  itemKey: string,
  taskId?: string | null,
  nowMs = Date.now(),
): boolean {
  return getSnoozeUntil(prefs, itemKey, taskId, nowMs) !== null;
}

/** Returns whether a task's current event sequence has already been locally dismissed. */
export function isTaskDismissed(
  prefs: Pick<AttentionPrefs, "dismissedSeqByTask">,
  taskId: string,
  lastEventSeq: number,
): boolean {
  if (!Object.hasOwn(prefs.dismissedSeqByTask, taskId)) return false;
  return lastEventSeq <= prefs.dismissedSeqByTask[taskId];
}

/** Returns the soonest future snooze expiry timestamp across all entries, or `null`. */
export function getNextSnoozeExpiry(
  snoozedUntil: Readonly<Record<string, number>>,
  nowMs = Date.now(),
): number | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const until of Object.values(snoozedUntil)) {
    if (Number.isFinite(until) && until > nowMs && until < earliest) {
      earliest = until;
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/** Reads persisted attention preferences from `localStorage` with corrupt-JSON and error fallback. */
export function loadAttentionPrefs(): AttentionPrefs {
  if (typeof localStorage === "undefined") {
    return sanitizeAttentionPrefs(null);
  }
  try {
    const raw = localStorage.getItem(ATTENTION_PREFS_STORAGE_KEY);
    if (!raw) return sanitizeAttentionPrefs(null);
    return sanitizeAttentionPrefs(JSON.parse(raw));
  } catch {
    return sanitizeAttentionPrefs(null);
  }
}

/** Persists a full or partial set of attention preferences to `localStorage`. */
export function saveAttentionPrefs(
  patch: Partial<AttentionPrefs>,
  base?: AttentionPrefs,
): AttentionPrefs {
  const next = sanitizeAttentionPrefs({
    ...(base ?? loadAttentionPrefs()),
    ...patch,
  });
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(ATTENTION_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* Storage may be unavailable or full. */
    }
  }
  return next;
}

/** Removes persisted attention preferences from `localStorage`. */
export function clearAttentionPrefs(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(ATTENTION_PREFS_STORAGE_KEY);
  } catch {
    /* Storage may be unavailable. */
  }
}

export interface AttentionPrefsState extends AttentionPrefs {
  snoozeItem: (key: string, durationMs: number, nowMs?: number) => number;
  unsnoozeItem: (key: string, taskId?: string) => void;
  pruneExpired: (nowMs?: number) => void;
  muteTask: (taskId: string) => void;
  unmuteTask: (taskId: string) => void;
  toggleMuteTask: (taskId: string) => void;
  muteWorkspace: (workspaceId: string) => void;
  unmuteWorkspace: (workspaceId: string) => void;
  toggleMuteWorkspace: (workspaceId: string) => void;
  dismissTask: (taskId: string, lastEventSeq: number) => void;
  undismissTask: (taskId: string) => void;
  setStallThresholdMs: (thresholdMs: number) => void;
  reload: () => void;
  reset: () => void;
}

function extractPrefs(state: AttentionPrefs): AttentionPrefs {
  return {
    snoozedUntil: state.snoozedUntil,
    mutedTaskIds: state.mutedTaskIds,
    mutedWorkspaceIds: state.mutedWorkspaceIds,
    dismissedSeqByTask: state.dismissedSeqByTask,
    stallThresholdMs: state.stallThresholdMs,
  };
}

/** Reactive store for multi-task attention preferences persisted in `localStorage`. */
export const useAttentionPrefsStore = create<AttentionPrefsState>(
  (set, get) => {
    const initial = loadAttentionPrefs();

    const commit = (patch: Partial<AttentionPrefs>): AttentionPrefs => {
      const next = saveAttentionPrefs(patch, extractPrefs(get()));
      set(next);
      return next;
    };

    return {
      ...initial,

      snoozeItem: (key, durationMs, nowMs = Date.now()) => {
        const trimmed = key.trim();
        const safeDuration = Math.max(1_000, Math.round(durationMs));
        const until = Math.floor(nowMs + safeDuration);
        if (!trimmed) return until;
        const pruned = pruneExpiredSnoozes(get().snoozedUntil, nowMs);
        pruned[trimmed] = until;
        commit({ snoozedUntil: pruned });
        return until;
      },

      unsnoozeItem: (key, taskId) => {
        const current = get().snoozedUntil;
        const hasKey = key in current;
        const hasTask = Boolean(taskId && taskId in current);
        if (!hasKey && !hasTask) return;
        const next = { ...current };
        delete next[key];
        if (taskId) delete next[taskId];
        commit({ snoozedUntil: next });
      },

      pruneExpired: (nowMs = Date.now()) => {
        const current = get().snoozedUntil;
        const pruned = pruneExpiredSnoozes(current, nowMs);
        if (Object.keys(pruned).length === Object.keys(current).length) return;
        commit({ snoozedUntil: pruned });
      },

      muteTask: (taskId) => {
        const trimmed = taskId.trim();
        if (!trimmed || get().mutedTaskIds.includes(trimmed)) return;
        commit({ mutedTaskIds: [...get().mutedTaskIds, trimmed] });
      },

      unmuteTask: (taskId) => {
        if (!get().mutedTaskIds.includes(taskId)) return;
        commit({
          mutedTaskIds: get().mutedTaskIds.filter((id) => id !== taskId),
        });
      },

      toggleMuteTask: (taskId) => {
        if (get().mutedTaskIds.includes(taskId)) {
          get().unmuteTask(taskId);
        } else {
          get().muteTask(taskId);
        }
      },

      muteWorkspace: (workspaceId) => {
        const trimmed = workspaceId.trim();
        if (!trimmed || get().mutedWorkspaceIds.includes(trimmed)) return;
        commit({ mutedWorkspaceIds: [...get().mutedWorkspaceIds, trimmed] });
      },

      unmuteWorkspace: (workspaceId) => {
        if (!get().mutedWorkspaceIds.includes(workspaceId)) return;
        commit({
          mutedWorkspaceIds: get().mutedWorkspaceIds.filter(
            (id) => id !== workspaceId,
          ),
        });
      },

      toggleMuteWorkspace: (workspaceId) => {
        if (get().mutedWorkspaceIds.includes(workspaceId)) {
          get().unmuteWorkspace(workspaceId);
        } else {
          get().muteWorkspace(workspaceId);
        }
      },

      dismissTask: (taskId, lastEventSeq) => {
        const trimmed = taskId.trim();
        if (!trimmed) return;
        const safeSeq = Math.max(0, Math.floor(lastEventSeq));
        if (get().dismissedSeqByTask[trimmed] === safeSeq) return;
        commit({
          dismissedSeqByTask: {
            ...get().dismissedSeqByTask,
            [trimmed]: safeSeq,
          },
        });
      },

      undismissTask: (taskId) => {
        const current = get().dismissedSeqByTask;
        if (!Object.hasOwn(current, taskId)) return;
        const next = { ...current };
        delete next[taskId];
        commit({ dismissedSeqByTask: next });
      },

      setStallThresholdMs: (thresholdMs) => {
        commit({ stallThresholdMs: clampStallThresholdMs(thresholdMs) });
      },

      reload: () => {
        set(loadAttentionPrefs());
      },

      reset: () => {
        clearAttentionPrefs();
        set(sanitizeAttentionPrefs(null));
      },
    };
  },
);
