import type { BotSummary, Task, TaskEventEnvelope } from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMockApi } from "../../lib/ipc/mock";
import { BOT_ACTIVE_POLL_INTERVAL_MS, useBotsStore } from "../../stores/bots";
import { createBotShellSyncController } from "./sync";

function makeSummary(
  status: "executing" | "review" | "accepted",
  activeTaskIds: string[] = [],
): BotSummary {
  const now = Date.now();
  return {
    id: "bot-sync-1",
    revision: 1,
    name: "同步测试 Bot",
    avatar: "bot",
    purpose: "Verify polling",
    workspaceId: "ws-braid",
    workspaceName: "Braid",
    workspaceMissing: false,
    coordinatorProvider: "agy",
    workerCount: 1,
    enabled: true,
    archived: false,
    memoryRevision: "mem-rev-1",
    currentRun: {
      id: "run-sync-1",
      botId: "bot-sync-1",
      requestId: "req-sync-1",
      revision: 1,
      mode: "plan",
      goalPreview: "测试轮询与事件同步",
      status,
      stepCount: 1,
      completedStepCount: status === "executing" ? 0 : 1,
      pendingCount: status === "review" ? 1 : 0,
      ...(status === "review" ? { pendingKind: "reviewAccept" as const } : {}),
      taskIds: ["task-bot-sync-1"],
      activeTaskIds,
      verificationStatus: "unverified",
      createdAt: now - 10_000,
      updatedAt: now - 1_000,
    },
    pendingCount: status === "review" ? 1 : 0,
    ...(status === "review" ? { pendingKind: "reviewAccept" as const } : {}),
    pendingActions:
      status === "review"
        ? [
            {
              kind: "reviewAccept",
              botId: "bot-sync-1",
              runId: "run-sync-1",
              createdAt: now - 1_000,
            },
          ]
        : [],
    activeTaskIds,
    dailyUsage: {
      utcDay: "2026-12-29",
      resetsAt: now + 3_600_000,
      stepsUsed: 1,
      stepsLimit: 20,
      tokensUsed: 500,
      tokenCompleteness: "complete",
    },
    createdAt: now - 50_000,
    updatedAt: now - 1_000,
  };
}

describe("BotShellSyncController anti-leak, coalescing, sleep/wake & error backoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useBotsStore.getState().reset();
  });

  afterEach(() => {
    useBotsStore.getState().setApi(null);
    useBotsStore.getState().reset();
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  test("polls at 3000ms only while active, never calls botMemoryGet, stops completely when idle and on dispose", async () => {
    const mockApi = createMockApi({ bots: { seedDefault: false } });
    let activeMode = true;
    const botListSpy = vi
      .spyOn(mockApi, "botList")
      .mockImplementation(async () =>
        activeMode
          ? [makeSummary("executing", ["task-bot-sync-1"])]
          : [makeSummary("review", [])],
      );
    const botMemoryGetSpy = vi.spyOn(mockApi, "botMemoryGet");

    useBotsStore.getState().setApi(mockApi);

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();

    // Flush initial load.
    await vi.advanceTimersByTimeAsync(0);
    expect(botListSpy).toHaveBeenCalledTimes(1);
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    // Advances 3000ms -> 1 fallback poll.
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    expect(botListSpy).toHaveBeenCalledTimes(2);
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    // Run transitions to review (slot released / idle) -> next poll sees idle and stops scheduling!
    activeMode = false;
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    expect(botListSpy).toHaveBeenCalledTimes(3);
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    // Waiting 30 seconds while idle causes ZERO extra botList calls!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(botListSpy).toHaveBeenCalledTimes(3);
    expect(botMemoryGetSpy).not.toHaveBeenCalled();

    controller.dispose();
    expect(controller.getDebugState().disposed).toBe(true);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasCoalesceTimer).toBe(false);
  });

  test("coalesces burst/duplicate task events for Bot tasks and ignores ordinary tasks", async () => {
    const mockApi = createMockApi({ bots: { seedDefault: false } });
    const eventListeners = new Set<(env: TaskEventEnvelope) => void>();
    const updateListeners = new Set<(task: Task) => void>();

    const stubClient = {
      onTaskEvent: (cb: (env: TaskEventEnvelope) => void) => {
        eventListeners.add(cb);
        return () => {
          eventListeners.delete(cb);
        };
      },
      onTaskUpdated: (cb: (task: Task) => void) => {
        updateListeners.add(cb);
        return () => {
          updateListeners.delete(cb);
        };
      },
    };

    const botListSpy = vi
      .spyOn(mockApi, "botList")
      .mockResolvedValue([makeSummary("executing", ["task-bot-sync-1"])]);
    const botMemoryGetSpy = vi.spyOn(mockApi, "botMemoryGet");

    useBotsStore.getState().setApi(mockApi);

    const controller = createBotShellSyncController({
      client: stubClient,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
      eventCoalesceMs: 80,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(botListSpy).toHaveBeenCalledTimes(1);

    // 1. Events on an ordinary (non-Bot) task trigger ZERO refreshes.
    for (let i = 1; i <= 5; i += 1) {
      for (const cb of eventListeners) {
        cb({
          taskId: "task-ordinary-chat",
          seq: i,
          ts: Date.now(),
          turnId: "turn-ord",
          event: { type: "messageDelta", itemId: "m1", text: "hi" },
        });
      }
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(botListSpy).toHaveBeenCalledTimes(1);

    // 2. Burst of 15 duplicate/rapid events on tracked Bot task coalesces into 1 single refresh.
    for (let i = 0; i < 15; i += 1) {
      for (const cb of eventListeners) {
        cb({
          taskId: "task-bot-sync-1",
          seq: i === 14 ? 50 : 2, // includes duplicates + lag gap
          ts: Date.now(),
          turnId: "turn-b1",
          event: { type: "messageDelta", itemId: "m2", text: "chunk" },
        });
      }
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(botListSpy).toHaveBeenCalledTimes(2);
    expect(botMemoryGetSpy).not.toHaveBeenCalled();

    controller.dispose();
    expect(eventListeners.size).toBe(0);
    expect(updateListeners.size).toBe(0);
  });

  test("deduplicates sleep/wake visibilitychange + focus storm and pauses poll while hidden", async () => {
    const mockApi = createMockApi({ bots: { seedDefault: false } });
    const botListSpy = vi
      .spyOn(mockApi, "botList")
      .mockResolvedValue([makeSummary("executing", ["task-bot-sync-1"])]);

    useBotsStore.getState().setApi(mockApi);

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
      resumeCooldownMs: 300,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(botListSpy).toHaveBeenCalledTimes(1);
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    // Window goes hidden (sleep / minimized) -> poll timer pauses immediately.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(botListSpy).toHaveBeenCalledTimes(1);

    // Wake storm: visibilitychange -> visible + multiple focus events in rapid succession.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);

    // Coalesced into strictly 1 resume refresh and 1 poll timer.
    expect(botListSpy).toHaveBeenCalledTimes(2);
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    controller.dispose();
  });

  test("backs off and pauses cleanly on botList service errors without unhandled rejections or timer leaks", async () => {
    const mockApi = createMockApi({ bots: { seedDefault: false } });
    // Pre-populate an active run so polling is active when service starts failing.
    useBotsStore.getState().setApi(mockApi);
    useBotsStore.setState({
      summaries: [makeSummary("executing", ["task-bot-sync-1"])],
      summariesReady: true,
    });

    const botListSpy = vi
      .spyOn(mockApi, "botList")
      .mockRejectedValue(new Error("bot service temporarily unavailable"));

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: 1_000,
      maxBackoffMs: 8_000,
    });
    controller.start();

    // Error 1 (initial): backoff 2000ms
    await vi.advanceTimersByTimeAsync(0);
    expect(botListSpy).toHaveBeenCalledTimes(1);
    expect(controller.getDebugState().consecutiveErrors).toBe(1);
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    // Error 2 after 2000ms: backoff 4000ms
    await vi.advanceTimersByTimeAsync(2_000);
    expect(botListSpy).toHaveBeenCalledTimes(2);
    expect(controller.getDebugState().consecutiveErrors).toBe(2);

    // Error 3 after 4000ms: backoff 8000ms
    await vi.advanceTimersByTimeAsync(4_000);
    expect(botListSpy).toHaveBeenCalledTimes(3);
    expect(controller.getDebugState().consecutiveErrors).toBe(3);

    // Error 4 after 8000ms
    await vi.advanceTimersByTimeAsync(8_000);
    expect(botListSpy).toHaveBeenCalledTimes(4);
    expect(controller.getDebugState().consecutiveErrors).toBe(4);

    // Error 5 after 8000ms -> pauses auto-polling completely!
    await vi.advanceTimersByTimeAsync(8_000);
    expect(botListSpy).toHaveBeenCalledTimes(5);
    expect(controller.getDebugState().pollPausedOnErrors).toBe(true);
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    // Waiting 60 seconds causes ZERO further leaked polls.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(botListSpy).toHaveBeenCalledTimes(5);

    // Service recovers -> window focus resumes cleanly and resets consecutiveErrors to 0!
    botListSpy.mockResolvedValue([makeSummary("review", [])]);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(botListSpy).toHaveBeenCalledTimes(6);
    expect(controller.getDebugState().consecutiveErrors).toBe(0);
    expect(controller.getDebugState().pollPausedOnErrors).toBe(false);
    // Settled to review -> idle, no poll timer left running!
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    controller.dispose();
  });

  test("disposing while an in-flight botList promise is pending never re-arms any timer", async () => {
    const mockApi = createMockApi({ bots: { seedDefault: false } });
    let resolveList!: (value: BotSummary[]) => void;
    vi.spyOn(mockApi, "botList").mockImplementation(
      () =>
        new Promise<BotSummary[]>((resolve) => {
          resolveList = resolve;
        }),
    );

    useBotsStore.getState().setApi(mockApi);
    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();

    // Dispose BEFORE botList resolves.
    controller.dispose();
    resolveList([makeSummary("executing", ["task-bot-sync-1"])]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(controller.getDebugState().disposed).toBe(true);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasCoalesceTimer).toBe(false);
  });
});
