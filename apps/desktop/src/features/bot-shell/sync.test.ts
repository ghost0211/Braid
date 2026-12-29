import type {
  BotRun,
  BotSummary,
  Task,
  TaskEvent,
  TaskEventEnvelope,
} from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMockApi } from "../../lib/ipc/mock";
import { BOT_ACTIVE_POLL_INTERVAL_MS, useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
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

  test("BUG-08c: ignores 50 high-frequency streaming delta events (0 botList calls) and refreshes only on milestone events or task status transitions", async () => {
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

    useBotsStore.getState().setApi(mockApi);

    const controller = createBotShellSyncController({
      client: stubClient,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
      eventCoalesceMs: 80,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(botListSpy).toHaveBeenCalledTimes(1);
    botListSpy.mockClear();

    // Send 50 consecutive streaming delta events -> ZERO botList calls!
    const deltaTypes = [
      "agentMessageDelta",
      "messageDelta",
      "thinkingDelta",
      "reasoningDelta",
      "toolOutputDelta",
      "rawChunk",
    ] as const;
    for (let i = 1; i <= 50; i += 1) {
      const eventType = deltaTypes[(i - 1) % deltaTypes.length];
      for (const cb of eventListeners) {
        cb({
          taskId: "task-bot-sync-1",
          seq: i,
          ts: Date.now(),
          turnId: "turn-stream",
          event: {
            type: eventType,
            itemId: "m-stream",
            text: `delta-${i}`,
          } as unknown as TaskEvent,
        });
      }
    }

    // Advance below the 3s fallback poll window -> strictly 0 event-driven refreshes!
    await vi.advanceTimersByTimeAsync(2_500);
    expect(botListSpy).toHaveBeenCalledTimes(0);

    // Milestone event: permissionRequested -> triggers 1 coalesced refresh.
    for (const cb of eventListeners) {
      cb({
        taskId: "task-bot-sync-1",
        seq: 51,
        ts: Date.now(),
        turnId: "turn-stream",
        event: {
          type: "permissionRequested",
          requestId: "perm-1",
          itemId: "item-1",
          title: "Run test",
          detail: null,
          options: [],
        },
      });
    }
    await vi.advanceTimersByTimeAsync(80);
    expect(botListSpy).toHaveBeenCalledTimes(1);

    // Milestone event: turnCompleted -> triggers 1 coalesced refresh.
    for (const cb of eventListeners) {
      cb({
        taskId: "task-bot-sync-1",
        seq: 52,
        ts: Date.now(),
        turnId: "turn-stream",
        event: {
          type: "turnCompleted",
          turnId: "turn-stream",
          stopReason: "endTurn",
          usage: null,
          durationMs: 100,
        },
      });
    }
    await vi.advanceTimersByTimeAsync(80);
    expect(botListSpy).toHaveBeenCalledTimes(2);

    controller.dispose();
  });

  test("BUG-01 & BUG-08b: arms polling immediately on startRun without selectedBotRunId, syncs async plan & cross-page terminal state, and stops polling cleanly when settled", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Silent Poll Bot",
      avatar: "bot",
      purpose: "Verify silent polling sync",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const botListSpy = vi.spyOn(mockApi, "botList");
    useBotsStore.getState().setApi(mockApi);
    useUiStore.setState({
      view: "bots",
      selectedBotId: bot.id,
      selectedBotRunId: null,
    });

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    // Start silent async plan while ui.selectedBotRunId is null.
    const started = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Silent poll repro",
      );
    expect(started.status).toBe("planning");
    // Store update immediately arms fallback polling!
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    // Advance backend to awaitingPlan with ZERO task events.
    expect(mockApi.advanceAsyncTransitions(started.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    const syncedPlan = useBotsStore.getState().runsById[started.id];
    expect(syncedPlan?.status).toBe("awaitingPlan");
    expect(syncedPlan?.plan?.items).toHaveLength(2);

    // Confirm plan -> executing, then navigate AWAY to main view before run settles!
    await useBotsStore.getState().confirmPlan(
      started.id,
      syncedPlan?.revision as number,
      (syncedPlan?.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    useUiStore.setState({ view: "main", selectedBotRunId: null });

    expect(mockApi.advanceAsyncTransitions(started.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    // Terminal state synced even while user is away from Bots view, and poll timer stopped!
    expect(useBotsStore.getState().runsById[started.id]?.status).toBe("review");
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    const callsAtSettled = botListSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(botListSpy.mock.calls.length).toBe(callsAtSettled);

    // Even if a stale cached detail remains `executing`, authoritative summaries keep poll stopped.
    useBotsStore.setState((state) => ({
      runsById: {
        ...state.runsById,
        [started.id]: {
          ...(state.runsById[started.id] as BotRun),
          status: "executing",
          revision: 1,
        },
      },
    }));
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    controller.dispose();
  });

  test("WP-167 P2-01 (review transient detail failure): recovers terminal review detail via bounded backoff retry without reviving active poll or extra botList calls", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Transient Detail Retry Bot",
      avatar: "bot",
      purpose: "Verify transient terminal detail failure recovery",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const botListSpy = vi.spyOn(mockApi, "botList");
    useBotsStore.getState().setApi(mockApi);
    useUiStore.setState({
      view: "bots",
      selectedBotId: bot.id,
      selectedBotRunId: null,
    });

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getDebugState().hasPollTimer).toBe(false);

    const started = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Transient detail repro",
      );
    expect(started.status).toBe("planning");
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    // Advance planning -> awaitingPlan
    expect(mockApi.advanceAsyncTransitions(started.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    const syncedPlan = useBotsStore.getState().runsById[started.id];
    expect(syncedPlan?.status).toBe("awaitingPlan");

    // Confirm plan -> executing
    await useBotsStore.getState().confirmPlan(
      started.id,
      syncedPlan?.revision as number,
      (syncedPlan?.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    await vi.advanceTimersByTimeAsync(0);

    // Inject transient botRunGet failure during the terminal poll transition!
    const detailProbe = vi
      .spyOn(mockApi, "botRunGet")
      .mockRejectedValue(new Error("temporary ipc error"));

    expect(mockApi.advanceAsyncTransitions(started.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    // Summary is review so active polling stopped, while bounded detail retry timer is armed.
    expect(useBotsStore.getState().summaries[0].currentRun?.status).toBe(
      "review",
    );
    expect(useBotsStore.getState().runsById[started.id]?.status).toBe(
      "executing",
    );
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);
    expect(detailProbe).toHaveBeenCalledTimes(1);

    const botListCallsAtSettled = botListSpy.mock.calls.length;

    // +1000ms -> Retry #1 fails while botRunGet is still down (0 extra botList calls!).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(detailProbe).toHaveBeenCalledTimes(2);
    expect(controller.getDebugState().detailRetryAttempts).toBe(1);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);
    expect(botListSpy.mock.calls.length).toBe(botListCallsAtSettled);

    // Service recovers; Retry #2 at +2000ms automatically pulls `review` and stops all timers!
    detailProbe.mockRestore();
    const recoveredDetailSpy = vi.spyOn(mockApi, "botRunGet");
    await vi.advanceTimersByTimeAsync(60_000);

    expect(useBotsStore.getState().runsById[started.id]?.status).toBe("review");
    expect(recoveredDetailSpy).toHaveBeenCalledTimes(1);
    expect(botListSpy.mock.calls.length).toBe(botListCallsAtSettled);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(controller.getDebugState().detailRetryAttempts).toBe(0);
    expect(controller.getDebugState().detailRetryExhausted).toBe(false);

    controller.dispose();
  });

  test("WP-167 P2-01: enforces 5-step exponential backoff (1s-2s-4s-8s-16s), pauses when hidden, resets on focus or manual retry, and leaks zero timers on dispose", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Bounded Backoff Bot",
      avatar: "bot",
      purpose: "Verify bounded detail retry exhaustion and resume",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const botListSpy = vi.spyOn(mockApi, "botList");
    useBotsStore.getState().setApi(mockApi);
    useUiStore.setState({
      view: "bots",
      selectedBotId: bot.id,
      selectedBotRunId: null,
    });

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    const started = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Exhaust backoff",
      );
    expect(mockApi.advanceAsyncTransitions(started.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    const awaiting = useBotsStore.getState().runsById[started.id];
    await useBotsStore.getState().confirmPlan(
      started.id,
      awaiting?.revision as number,
      (awaiting?.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    await vi.advanceTimersByTimeAsync(0);

    const failSpy = vi
      .spyOn(mockApi, "botRunGet")
      .mockRejectedValue(new Error("persistent ipc outage"));

    expect(mockApi.advanceAsyncTransitions(started.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    const botListCallsBeforeRetries = botListSpy.mock.calls.length;
    expect(failSpy).toHaveBeenCalledTimes(1);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

    // Pause while hidden -> clears detail retry timer and executes 0 retries while hidden!
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(failSpy).toHaveBeenCalledTimes(1);

    // Resume visibility -> triggers resume refresh (1 call) and arms fresh 1s->2s->4s->8s->16s schedule!
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(failSpy).toHaveBeenCalledTimes(2);
    const botListAfterResume = botListSpy.mock.calls.length;
    expect(botListAfterResume).toBe(botListCallsBeforeRetries + 1);

    // Exact 5-step exponential schedule: 1s, 2s, 4s, 8s, 16s with ZERO extra botList calls!
    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      await vi.advanceTimersByTimeAsync(expectedDelays[i]);
      expect(failSpy).toHaveBeenCalledTimes(3 + i);
      expect(controller.getDebugState().detailRetryAttempts).toBe(i + 1);
      expect(botListSpy.mock.calls.length).toBe(botListAfterResume);
    }

    // Exhausted after 5 retries -> timer stopped completely and store flags exhausted!
    expect(controller.getDebugState().detailRetryExhausted).toBe(true);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[started.id],
    ).toBe(true);

    // Waiting 60 seconds causes ZERO further detail or summary calls.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failSpy).toHaveBeenCalledTimes(7);
    expect(botListSpy.mock.calls.length).toBe(botListAfterResume);

    // Manual loadRunDetail while still failing resets retry counter and re-arms fresh 1s retry!
    await expect(
      useBotsStore.getState().loadRunDetail(started.id),
    ).rejects.toThrow(/persistent ipc outage/);
    expect(controller.getDebugState().detailRetryAttempts).toBe(0);
    expect(controller.getDebugState().detailRetryExhausted).toBe(false);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

    // Service recovers -> next 1s retry automatically settles and stops all timers!
    failSpy.mockRestore();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useBotsStore.getState().runsById[started.id]?.status).toBe("review");
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().detailRetryAttempts).toBe(0);
    expect(controller.getDebugState().detailRetryExhausted).toBe(false);

    // Disposing while a detail retry timer is armed leaves zero active timers.
    useBotsStore.setState((state) => ({
      runsById: {
        ...state.runsById,
        [started.id]: {
          ...(state.runsById[started.id] as BotRun),
          status: "executing",
          revision: 1,
        },
      },
    }));
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);
    controller.dispose();
    expect(controller.getDebugState().disposed).toBe(true);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasCoalesceTimer).toBe(false);
  });

  test("WP-170 P2-03 (Scenario A - Astra AUDIT169 multi-bot): exhausted Bot A makes strictly 0 extra botRunGet calls over 60s while Bot B continues active 3s polling and detail sync", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const botA = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Exhausted Bot A",
      avatar: "bot",
      purpose: "Verify per-run detail retry exhaustion isolation",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botB = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Active Polling Bot B",
      avatar: "bot",
      purpose: "Keep active 3s polling alive alongside exhausted Bot A",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    const botListSpy = vi.spyOn(mockApi, "botList");
    useBotsStore.getState().setApi(mockApi);
    useUiStore.setState({
      view: "bots",
      selectedBotId: botA.id,
      selectedBotRunId: null,
    });

    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    // Move Bot A to executing, then start Bot B in planning (keeps 3s poll active).
    const runA = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Bot A exhaust",
      );
    expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    const awaitingA = useBotsStore.getState().runsById[runA.id];
    await useBotsStore.getState().confirmPlan(
      runA.id,
      awaitingA?.revision as number,
      (awaitingA?.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    await vi.advanceTimersByTimeAsync(0);

    const runB = await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Bot B active",
      );
    await vi.advanceTimersByTimeAsync(0);

    // Fail botRunGet for runA persistently while allowing runB to succeed.
    const origRunGet = mockApi.botRunGet.bind(mockApi);
    const runGetSpy = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (runId) => {
        if (runId === runA.id) {
          throw new Error("persistent ipc outage for runA");
        }
        return origRunGet(runId);
      });

    // Bot A finishes to review on backend; Bot B remains planning.
    expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    // Advance 40s so Bot A exhausts all 5 exponential retries (1s+2s+4s+8s+16s = 31s).
    await vi.advanceTimersByTimeAsync(40_000);
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );
    expect(controller.getDebugState().detailRetryExhausted).toBe(true);
    expect(controller.getDebugState().exhaustedDetailRunIds).toEqual([runA.id]);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(controller.getDebugState().hasPollTimer).toBe(true);

    const callsForRunA = () =>
      runGetSpy.mock.calls.filter((call) => call[0] === runA.id).length;
    const n = callsForRunA();
    // 1 initial poll attempt + 5 bounded backoff retries = strictly 6 calls!
    expect(n).toBe(6);

    const botListBefore60s = botListSpy.mock.calls.length;

    // Advance 60 seconds (20 active polls for Bot B): runA MUST receive 0 extra botRunGet calls!
    await vi.advanceTimersByTimeAsync(60_000);
    expect(botListSpy.mock.calls.length).toBeGreaterThanOrEqual(
      botListBefore60s + 19,
    );
    expect(callsForRunA()).toBe(n);

    // While runA stays exhausted, Bot B advances planning -> awaitingPlan and syncs cleanly!
    expect(mockApi.advanceAsyncTransitions(runB.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    expect(useBotsStore.getState().runsById[runB.id]?.status).toBe(
      "awaitingPlan",
    );
    expect(useBotsStore.getState().runsById[runB.id]?.plan?.items).toHaveLength(
      2,
    );
    // Still strictly 0 extra botRunGet calls for exhausted runA!
    expect(callsForRunA()).toBe(n);

    controller.dispose();
  });

  test("WP-170 P2-03 (Scenario B): exhausted Run automatically clears and recovers when summary revision advances or user clicks manual retry", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const botA = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Recoverable Bot A",
      avatar: "bot",
      purpose: "Verify fingerprint change & manual recovery",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botB = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Active Companion Bot B",
      avatar: "bot",
      purpose: "Keep polling active",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useBotsStore.getState().setApi(mockApi);
    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    // Start Run A -> planning; Run B -> planning.
    const runA = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Recover A",
      );
    await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Companion B",
      );
    await vi.advanceTimersByTimeAsync(0);

    const origRunGet = mockApi.botRunGet.bind(mockApi);
    let failRunA = true;
    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (runId) => {
      if (runId === runA.id && failRunA) {
        throw new Error("outage on runA");
      }
      return origRunGet(runId);
    });

    // 1. Run A transitions planning -> awaitingPlan while failing -> exhausts retries.
    expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS + 40_000);
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );
    expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("planning");

    // Backend advances Run A's revision/status (cancel on backend) and IPC recovers ->
    // next poll sees new summary fingerprint, auto-clears exhaustion, and syncs Run A!
    failRunA = false;
    await mockApi.botRunCancel(runA.id);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("cancelled");
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runA.id],
    ).toBeUndefined();
    expect(controller.getDebugState().detailRetryExhausted).toBe(false);

    // 2. Start a second run on Bot A, exhaust retries, then recover via manual loadRunDetail!
    const runA2 = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Manual recover A2",
      );
    await vi.advanceTimersByTimeAsync(0);

    let failRunA2 = true;
    vi.mocked(mockApi.botRunGet).mockImplementation(async (runId) => {
      if (runId === runA2.id && failRunA2) {
        throw new Error("outage on runA2");
      }
      return origRunGet(runId);
    });

    expect(mockApi.advanceAsyncTransitions(runA2.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS + 40_000);
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA2.id]).toBe(
      true,
    );

    // User clicks manual "Retry loading details" -> clears exhaustion and pulls awaitingPlan!
    failRunA2 = false;
    await useBotsStore.getState().loadRunDetail(runA2.id);
    expect(useBotsStore.getState().runsById[runA2.id]?.status).toBe(
      "awaitingPlan",
    );
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runA2.id],
    ).toBeUndefined();
    expect(controller.getDebugState().detailRetryExhausted).toBe(false);

    controller.dispose();
  });

  test("WP-170 P2-03 (Scenario C): two Bots failing simultaneously track independent per-run backoff budgets without cross-exhaustion", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const botA = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Independent Bot A",
      avatar: "bot",
      purpose: "Staggered failure A",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const botB = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Independent Bot B",
      avatar: "bot",
      purpose: "Staggered failure B",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useBotsStore.getState().setApi(mockApi);
    const controller = createBotShellSyncController({
      client: mockApi,
      pollIntervalMs: BOT_ACTIVE_POLL_INTERVAL_MS,
    });
    controller.start();
    await vi.advanceTimersByTimeAsync(0);

    const runA = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Stagger A",
      );
    const runB = await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Stagger B",
      );
    await vi.advanceTimersByTimeAsync(0);

    const origRunGet = mockApi.botRunGet.bind(mockApi);
    let failRunB = true;
    const runGetSpy = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (runId) => {
        if (runId === runA.id) {
          throw new Error("persistent outage A");
        }
        if (runId === runB.id && failRunB) {
          throw new Error("transient outage B");
        }
        return origRunGet(runId);
      });

    // t=0: Run A advances first and enters backoff at poll (+3s).
    expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    // Advance 9s so Run A has completed 3 retries (at +1s, +3s, +7s -> attempts=3).
    await vi.advanceTimersByTimeAsync(9_000);
    expect(controller.getDebugState().detailRetryAttemptsByRun[runA.id]).toBe(
      3,
    );

    // Now Run B advances and starts failing at its own poll (+3s) with attempts=0!
    expect(mockApi.advanceAsyncTransitions(runB.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    // Advance 20s: Run A hits attempts=5 and exhausts (at +15s and +31s from first fail),
    // while Run B is STILL mid-backoff (NOT exhausted) and keeps its timer active!
    await vi.advanceTimersByTimeAsync(20_000);
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runB.id],
    ).toBeUndefined();
    expect(controller.getDebugState().exhaustedDetailRunIds).toEqual([runA.id]);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);
    expect(
      controller.getDebugState().detailRetryAttemptsByRun[runB.id],
    ).toBeLessThan(5);

    const runACallsAtExhaust = runGetSpy.mock.calls.filter(
      (c) => c[0] === runA.id,
    ).length;
    expect(runACallsAtExhaust).toBe(6);

    // Restore Run B -> Run B recovers cleanly on its own next backoff tick while Run A gets 0 calls!
    failRunB = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(useBotsStore.getState().runsById[runB.id]?.status).toBe(
      "awaitingPlan",
    );
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runB.id],
    ).toBeUndefined();
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    expect(runGetSpy.mock.calls.filter((c) => c[0] === runA.id).length).toBe(
      runACallsAtExhaust,
    );

    controller.dispose();
  });
});
