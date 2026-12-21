import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ATTENTION_PREFS_STORAGE_KEY,
  clampStallThresholdMs,
  clearAttentionPrefs,
  DEFAULT_ATTENTION_PREFS,
  DEFAULT_STALL_THRESHOLD_MS,
  getNextSnoozeExpiry,
  getSnoozeUntil,
  isItemSnoozed,
  isTaskDismissed,
  isTaskMuted,
  loadAttentionPrefs,
  MAX_STALL_THRESHOLD_MS,
  MIN_STALL_THRESHOLD_MS,
  pruneExpiredSnoozes,
  SNOOZE_1H_MS,
  SNOOZE_15M_MS,
  sanitizeAttentionPrefs,
  saveAttentionPrefs,
  useAttentionPrefsStore,
} from "./attention-prefs";

beforeEach(() => {
  localStorage.clear();
  useAttentionPrefsStore.getState().reset();
});

afterEach(() => {
  useAttentionPrefsStore.getState().reset();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("attention-prefs persistence and validation", () => {
  test("returns defaults on empty storage and persists sanitized preferences", () => {
    expect(loadAttentionPrefs()).toEqual(DEFAULT_ATTENTION_PREFS);

    const saved = saveAttentionPrefs({
      snoozedUntil: { "approval:t1:r1": 1_800_000_000_000.9 },
      mutedTaskIds: ["t1", "t2", "t1", "  "],
      mutedWorkspaceIds: ["ws-1", "ws-1"],
      dismissedSeqByTask: { t3: 12.7 },
      stallThresholdMs: 420_000.4,
    });

    expect(saved).toEqual({
      snoozedUntil: { "approval:t1:r1": 1_800_000_000_000 },
      mutedTaskIds: ["t1", "t2"],
      mutedWorkspaceIds: ["ws-1"],
      dismissedSeqByTask: { t3: 12 },
      stallThresholdMs: 420_000,
    });
    expect(loadAttentionPrefs()).toEqual(saved);

    clearAttentionPrefs();
    expect(loadAttentionPrefs()).toEqual(DEFAULT_ATTENTION_PREFS);
  });

  test("clamps stall threshold and falls back safely on corrupt JSON or invalid field shapes", () => {
    expect(clampStallThresholdMs(10_000)).toBe(MIN_STALL_THRESHOLD_MS);
    expect(clampStallThresholdMs(999_999_999)).toBe(MAX_STALL_THRESHOLD_MS);
    expect(clampStallThresholdMs(Number.NaN)).toBe(DEFAULT_STALL_THRESHOLD_MS);
    expect(clampStallThresholdMs("5m")).toBe(DEFAULT_STALL_THRESHOLD_MS);

    localStorage.setItem(ATTENTION_PREFS_STORAGE_KEY, "{not valid json");
    expect(loadAttentionPrefs()).toEqual(DEFAULT_ATTENTION_PREFS);

    localStorage.setItem(
      ATTENTION_PREFS_STORAGE_KEY,
      JSON.stringify({
        snoozedUntil: { ok: 5000, badZero: 0, badNeg: -1, badStr: "999" },
        mutedTaskIds: ["t1", 42, null, "", "t2", "t1"],
        mutedWorkspaceIds: "not-an-array",
        dismissedSeqByTask: { a: 0, b: 5, neg: -2, str: "3" },
        stallThresholdMs: 123,
      }),
    );
    expect(loadAttentionPrefs()).toEqual({
      snoozedUntil: { ok: 5000 },
      mutedTaskIds: ["t1", "t2"],
      mutedWorkspaceIds: [],
      dismissedSeqByTask: { a: 0, b: 5 },
      stallThresholdMs: MIN_STALL_THRESHOLD_MS,
    });

    expect(sanitizeAttentionPrefs([])).toEqual(DEFAULT_ATTENTION_PREFS);
    expect(sanitizeAttentionPrefs(null)).toEqual(DEFAULT_ATTENTION_PREFS);
  });

  test("degrades gracefully when localStorage throws security or quota errors", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });

    expect(loadAttentionPrefs()).toEqual(DEFAULT_ATTENTION_PREFS);
    expect(() => clearAttentionPrefs()).not.toThrow();

    const store = useAttentionPrefsStore.getState();
    store.muteTask("t-quota");
    expect(useAttentionPrefsStore.getState().mutedTaskIds).toEqual(["t-quota"]);
  });
});

describe("attention-prefs snooze, mute, and dismissal logic", () => {
  test("manages snooze lifecycles, expiration auto-reappearance, and pruning", () => {
    const now = 1_800_000_000_000;
    const store = useAttentionPrefsStore.getState();

    const until15m = store.snoozeItem("approval:t1:r1", SNOOZE_15M_MS, now);
    const until1h = store.snoozeItem("t2", SNOOZE_1H_MS, now);
    expect(until15m).toBe(now + SNOOZE_15M_MS);
    expect(until1h).toBe(now + SNOOZE_1H_MS);

    const state = useAttentionPrefsStore.getState();
    expect(isItemSnoozed(state, "approval:t1:r1", "t1", now + 1000)).toBe(true);
    expect(isItemSnoozed(state, "failed:t2", "t2", now + 1000)).toBe(true);
    expect(getNextSnoozeExpiry(state.snoozedUntil, now)).toBe(until15m);

    // At 15 minutes exact, first snooze expires while second remains active.
    expect(
      isItemSnoozed(state, "approval:t1:r1", "t1", now + SNOOZE_15M_MS),
    ).toBe(false);
    expect(getSnoozeUntil(state, "failed:t2", "t2", now + SNOOZE_15M_MS)).toBe(
      until1h,
    );
    expect(getNextSnoozeExpiry(state.snoozedUntil, now + SNOOZE_15M_MS)).toBe(
      until1h,
    );

    expect(
      pruneExpiredSnoozes(state.snoozedUntil, now + SNOOZE_15M_MS),
    ).toEqual({ t2: until1h });

    store.pruneExpired(now + SNOOZE_15M_MS);
    expect(useAttentionPrefsStore.getState().snoozedUntil).toEqual({
      t2: until1h,
    });

    // Unsnoozing clears by item key or task ID.
    store.unsnoozeItem("failed:t2", "t2");
    expect(useAttentionPrefsStore.getState().snoozedUntil).toEqual({});
    expect(getNextSnoozeExpiry({}, now)).toBeNull();
  });

  test("handles task/workspace muting and event-seq dismissal cursors across reload", () => {
    const store = useAttentionPrefsStore.getState();
    store.muteTask("task-a");
    store.muteWorkspace("ws-quiet");
    store.dismissTask("task-failed", 4);
    store.setStallThresholdMs(10 * 60 * 1000);

    const state = useAttentionPrefsStore.getState();
    expect(isTaskMuted(state, "task-a", "ws-other")).toBe(true);
    expect(isTaskMuted(state, "task-b", "ws-quiet")).toBe(true);
    expect(isTaskMuted(state, "task-b", "ws-other")).toBe(false);

    expect(isTaskDismissed(state, "task-failed", 4)).toBe(true);
    expect(isTaskDismissed(state, "task-failed", 3)).toBe(true);
    expect(isTaskDismissed(state, "task-failed", 5)).toBe(false);
    expect(isTaskDismissed(state, "task-other", 0)).toBe(false);

    // Reload from localStorage restores every preference cleanly.
    useAttentionPrefsStore.setState(sanitizeAttentionPrefs(null));
    expect(useAttentionPrefsStore.getState().mutedTaskIds).toEqual([]);
    useAttentionPrefsStore.getState().reload();
    expect(useAttentionPrefsStore.getState().mutedTaskIds).toEqual(["task-a"]);
    expect(useAttentionPrefsStore.getState().mutedWorkspaceIds).toEqual([
      "ws-quiet",
    ]);
    expect(useAttentionPrefsStore.getState().dismissedSeqByTask).toEqual({
      "task-failed": 4,
    });
    expect(useAttentionPrefsStore.getState().stallThresholdMs).toBe(
      10 * 60 * 1000,
    );

    // Toggle unmutes and undismiss clears cursor.
    store.toggleMuteTask("task-a");
    store.toggleMuteWorkspace("ws-quiet");
    store.undismissTask("task-failed");
    expect(useAttentionPrefsStore.getState().mutedTaskIds).toEqual([]);
    expect(useAttentionPrefsStore.getState().mutedWorkspaceIds).toEqual([]);
    expect(
      isTaskDismissed(useAttentionPrefsStore.getState(), "task-failed", 4),
    ).toBe(false);
  });
});
