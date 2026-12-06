import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../lib/ipc";
import {
  useAvailableCommands,
  useLastActivityText,
  useLatestPlan,
  usePendingPermissions,
  useTaskContext,
  useTranscript,
  useTranscriptStore,
  useTurns,
} from "./transcript";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("transcript hooks", () => {
  test("hydrate a cached task and expose all downstream selectors", async () => {
    const { result } = renderHook(() => {
      const transcript = useTranscript("task-awaiting");
      return {
        transcript,
        commands: useAvailableCommands("task-awaiting"),
        plan: useLatestPlan("task-awaiting"),
        turns: useTurns("task-awaiting"),
        permissions: usePendingPermissions("task-awaiting"),
        activity: useLastActivityText("task-awaiting"),
        context: useTaskContext("task-awaiting"),
      };
    });

    await waitFor(() => {
      expect(result.current.transcript?.ready).toBe(true);
      expect(result.current.transcript?.lastSeq).toBe(6);
    });
    expect(result.current.context.contextWindow).toMatchObject({
      usedTokens: 143360,
      contextWindow: 512000,
    });

    expect(result.current.turns).toHaveLength(1);
    expect(result.current.turns[0].id).toBe("turn-seed-await-1");
    expect(result.current.permissions).toHaveLength(1);
    expect(result.current.permissions[0].requestId).toBe("r-seed-1");
    expect(result.current.commands).toEqual([]);
    expect(result.current.plan).toEqual([]);
    expect(result.current.activity).toContain("等待用户确认");
    expect(result.current.transcript?.items.map((item) => item.kind)).toEqual([
      "user",
      "tool",
      "permission",
      "notice",
    ]);
  });

  test("loads history page by page until the task sequence is complete", async () => {
    const taskId = "task-pagination-unit";
    const events = Array.from({ length: 1001 }, (_, index) => ({
      taskId,
      seq: index + 1,
      ts: 1_796_364_000_000 + index,
      turnId: null,
      event: {
        type: "notice" as const,
        level: "info" as const,
        message: `notice ${index + 1}`,
      },
    }));
    const taskEvents = vi
      .spyOn(api, "taskEvents")
      .mockImplementation(async (_taskId, afterSeq, limit) =>
        events.filter((event) => event.seq > afterSeq).slice(0, limit),
      );

    useTranscriptStore.getState().ensureTask(taskId);
    await waitFor(
      () => {
        const state = useTranscriptStore.getState().tasks[taskId];
        expect(state?.ready).toBe(true);
        expect(state?.lastSeq).toBe(1001);
      },
      { timeout: 5_000 },
    );

    expect(taskEvents).toHaveBeenNthCalledWith(1, taskId, 0, 1000);
    expect(taskEvents).toHaveBeenNthCalledWith(2, taskId, 1000, 1000);
    expect(useTranscriptStore.getState().tasks[taskId].items).toHaveLength(
      1001,
    );
  });
});
