import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  EMPTY_PINNED_CONTEXT,
  MAX_PINNED_TEXT_CHARS,
  PINNED_CONTEXT_STORAGE_KEY,
  sanitizePinnedByTask,
  usePinnedContextStore,
} from "./pinned-context";

function resetPinnedStore() {
  usePinnedContextStore.setState({ byTask: {} });
  usePinnedContextStore.persist.clearStorage();
  localStorage.clear();
}

beforeEach(() => {
  resetPinnedStore();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPinnedStore();
});

describe("pinned-context store", () => {
  test("pins, unpins, toggles, orders by seq, and isolates items per task", () => {
    const store = usePinnedContextStore.getState();

    expect(
      store.togglePin("task-1", {
        itemId: "agent-2",
        seq: 20,
        role: "agent",
        text: "  Keep backward compatibility with v1.37  ",
      }),
    ).toBe(true);
    expect(
      store.togglePin("task-1", {
        itemId: "user-1",
        seq: 5,
        role: "user",
        text: "Never touch SQLite migrations",
      }),
    ).toBe(true);
    expect(
      store.togglePin("task-2", {
        itemId: "user-a",
        seq: 1,
        role: "user",
        text: "Isolated task item",
      }),
    ).toBe(true);

    const task1Items = usePinnedContextStore.getState().byTask["task-1"] ?? [];
    expect(task1Items.map((item) => item.itemId)).toEqual([
      "user-1",
      "agent-2",
    ]);
    expect(task1Items[1]?.text).toBe("Keep backward compatibility with v1.37");
    expect(store.isPinned("task-1", "user-1")).toBe(true);
    expect(store.isPinned("task-1", "missing")).toBe(false);

    // Toggle an existing item unpins it.
    expect(
      store.togglePin("task-1", {
        itemId: "user-1",
        seq: 5,
        role: "user",
        text: "Never touch SQLite migrations",
      }),
    ).toBe(false);
    expect(store.isPinned("task-1", "user-1")).toBe(false);
    expect(usePinnedContextStore.getState().byTask["task-1"]).toHaveLength(1);
    expect(usePinnedContextStore.getState().byTask["task-2"]).toHaveLength(1);

    // Blank text is rejected gracefully.
    expect(
      store.pinItem("task-1", {
        itemId: "blank",
        seq: 99,
        role: "user",
        text: "   \n\t ",
      }),
    ).toBeNull();
  });

  test("persists to localStorage and rehydrates cleanly", async () => {
    const store = usePinnedContextStore.getState();
    store.pinItem("task-persist", {
      itemId: "msg-1",
      seq: 12,
      role: "agent",
      text: "Critical architecture decision",
    });

    const raw = localStorage.getItem(PINNED_CONTEXT_STORAGE_KEY);
    expect(raw).toContain("Critical architecture decision");

    // Simulate a cold start where memory is empty while localStorage still holds the snapshot.
    usePinnedContextStore.setState({ byTask: {} });
    localStorage.setItem(PINNED_CONTEXT_STORAGE_KEY, raw ?? "");
    expect(
      usePinnedContextStore.getState().byTask["task-persist"],
    ).toBeUndefined();

    await usePinnedContextStore.persist.rehydrate();
    const restored =
      usePinnedContextStore.getState().byTask["task-persist"] ??
      EMPTY_PINNED_CONTEXT;
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      itemId: "msg-1",
      seq: 12,
      role: "agent",
      text: "Critical architecture decision",
    });
  });

  test("recovers gracefully from corrupted or invalid localStorage payloads", async () => {
    localStorage.setItem(PINNED_CONTEXT_STORAGE_KEY, "{not valid json!!!");
    await usePinnedContextStore.persist.rehydrate();
    expect(usePinnedContextStore.getState().byTask).toEqual({});
    expect(localStorage.getItem(PINNED_CONTEXT_STORAGE_KEY)).toBeNull();

    // Mixed valid and invalid records inside persisted state.
    localStorage.setItem(
      PINNED_CONTEXT_STORAGE_KEY,
      JSON.stringify({
        state: {
          byTask: {
            "task-ok": [
              { itemId: "", seq: 1, role: "user", text: "bad id" },
              { itemId: "bad-role", seq: 2, role: "system", text: "nope" },
              { itemId: "bad-seq", seq: "3", role: "user", text: "nope" },
              { itemId: "blank", seq: 4, role: "user", text: "   " },
              {
                itemId: "good-1",
                seq: 10,
                role: "agent",
                text: "Valid entry",
                pinnedAt: 123,
              },
              {
                itemId: "good-1",
                seq: 11,
                role: "agent",
                text: "Duplicate id ignored",
                pinnedAt: 124,
              },
            ],
            "task-bad": "not-an-array",
          },
        },
        version: 0,
      }),
    );

    await usePinnedContextStore.persist.rehydrate();
    expect(usePinnedContextStore.getState().byTask).toEqual({
      "task-ok": [
        {
          itemId: "good-1",
          seq: 10,
          role: "agent",
          text: "Valid entry",
          pinnedAt: 123,
        },
      ],
    });

    // Direct sanitize helper also rejects non-objects and truncates oversized text.
    expect(sanitizePinnedByTask(null)).toEqual({});
    expect(sanitizePinnedByTask([])).toEqual({});
    const longText = "a".repeat(MAX_PINNED_TEXT_CHARS + 100);
    const cleaned = sanitizePinnedByTask({
      t1: [{ itemId: "big", seq: 1, role: "user", text: longText }],
    });
    expect(cleaned.t1?.[0]?.text.length).toBe(MAX_PINNED_TEXT_CHARS + 3);
  });

  test("clears single tasks and prunes deleted tasks without touching active tasks", () => {
    const store = usePinnedContextStore.getState();
    store.pinItem("t-keep", {
      itemId: "m1",
      seq: 1,
      role: "user",
      text: "Keep me",
    });
    store.pinItem("t-clear", {
      itemId: "m2",
      seq: 2,
      role: "agent",
      text: "Clear me",
    });
    store.pinItem("t-deleted", {
      itemId: "m3",
      seq: 3,
      role: "user",
      text: "Deleted task",
    });

    store.clearTask("t-clear");
    expect(usePinnedContextStore.getState().byTask["t-clear"]).toBeUndefined();
    expect(usePinnedContextStore.getState().byTask["t-keep"]).toHaveLength(1);

    const pruned = store.pruneTasks(["t-keep"]);
    expect(pruned).toBe(1);
    expect(usePinnedContextStore.getState().byTask).toEqual({
      "t-keep": expect.any(Array),
    });
  });

  test("survives localStorage quota errors without throwing", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    const item = usePinnedContextStore.getState().pinItem("task-quota", {
      itemId: "m1",
      seq: 1,
      role: "user",
      text: "Still works in memory",
    });
    expect(item?.text).toBe("Still works in memory");
    expect(usePinnedContextStore.getState().byTask["task-quota"]).toHaveLength(
      1,
    );
  });
});
