import type {
  BotRun,
  BotSummary,
  Task,
  TaskEvent,
  TaskEventEnvelope,
} from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMockApi } from "../../lib/ipc/mock";
import {
  BOT_ACTIVE_POLL_INTERVAL_MS,
  selectRunSummaryFingerprint,
  useBotsStore,
} from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { openBotWorkspace } from "./navigation";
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

  test("WP-173 P2-08 (Poll isolation): hanging botRunGet for Run A does not block Run B retry recovery or active polling for Bot C", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const saveBot = (name: string) =>
      mockApi.botSave({
        id: null,
        expectedRevision: null,
        name,
        avatar: "bot",
        purpose: `Verify hanging request isolation for ${name}`,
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

    const botA = await saveBot("Hanging Bot A");
    const botB = await saveBot("Recovering Bot B");
    const botC = await saveBot("Active Polling Bot C");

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
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Hanging A",
      );
    const runB = await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Transient B",
      );
    const runC = await useBotsStore
      .getState()
      .startRun(
        botC.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Active C",
      );
    await vi.advanceTimersByTimeAsync(0);

    for (const run of [runA, runB]) {
      expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
      const awaiting = await useBotsStore.getState().loadRunDetail(run.id);
      if (!awaiting?.plan) throw new Error("expected plan");
      await useBotsStore.getState().confirmPlan(
        run.id,
        awaiting.revision,
        awaiting.plan.items.map(({ id, title, targetKey, prompt }) => ({
          id,
          title,
          targetKey,
          prompt,
        })),
      );
    }
    await vi.advanceTimersByTimeAsync(0);

    let unblockA!: () => void;
    const stalledA = new Promise<void>((resolve) => {
      unblockA = resolve;
    });
    const origGet = mockApi.botRunGet.bind(mockApi);
    let aCalls = 0;
    let bCalls = 0;
    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === runA.id) {
        aCalls += 1;
        await stalledA;
      }
      if (id === runB.id && ++bCalls === 1) {
        throw new Error("one transient failure B");
      }
      return origGet(id);
    });

    try {
      // Both A and B enter review on the same poll while C remains planning.
      expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
      expect(mockApi.advanceAsyncTransitions(runB.id)).toBe(1);

      // Poll fires at +3s: A hangs, B fails once and arms its +1s retry timer,
      // and active polling remains armed for C.
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(aCalls).toBe(1);
      expect(bCalls).toBe(1);
      expect(controller.getDebugState().hasPollTimer).toBe(true);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // +1s later: B retries independently and recovers to review!
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bCalls).toBe(2);
      expect(useBotsStore.getState().runsById[runB.id]?.status).toBe("review");
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

      // While A stays hung across further polls, C transitions planning -> awaitingPlan
      // and syncs cleanly without duplicating botRunGet(runA).
      expect(mockApi.advanceAsyncTransitions(runC.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS * 2);
      expect(useBotsStore.getState().runsById[runC.id]?.status).toBe(
        "awaitingPlan",
      );
      expect(aCalls).toBe(1);

      // When A finally unblocks, it settles cleanly too.
      unblockA();
      await vi.advanceTimersByTimeAsync(0);
      expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("review");
    } finally {
      unblockA();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test("WP-173 P2-08 (Retry isolation): hanging botRunGet during concurrent and staggered detail retries never blocks unrelated Runs' backoff or recovery", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const saveBot = (name: string) =>
      mockApi.botSave({
        id: null,
        expectedRevision: null,
        name,
        avatar: "bot",
        purpose: `Verify retry tick isolation for ${name}`,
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

    const botA = await saveBot("Retry Hang Bot A");
    const botB = await saveBot("Retry Recover Bot B");
    const botC = await saveBot("Staggered Retry Bot C");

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
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Retry Hang A",
      );
    const runB = await useBotsStore
      .getState()
      .startRun(
        botB.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Retry Recover B",
      );
    const runC = await useBotsStore
      .getState()
      .startRun(
        botC.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Staggered C",
      );
    await vi.advanceTimersByTimeAsync(0);

    for (const run of [runA, runB, runC]) {
      expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
      const awaiting = await useBotsStore.getState().loadRunDetail(run.id);
      if (!awaiting?.plan) throw new Error("expected plan");
      await useBotsStore.getState().confirmPlan(
        run.id,
        awaiting.revision,
        awaiting.plan.items.map(({ id, title, targetKey, prompt }) => ({
          id,
          title,
          targetKey,
          prompt,
        })),
      );
    }
    await vi.advanceTimersByTimeAsync(0);

    let unblockRetryA!: () => void;
    const stalledRetryA = new Promise<void>((resolve) => {
      unblockRetryA = resolve;
    });
    const origGet = mockApi.botRunGet.bind(mockApi);
    let aCalls = 0;
    let bCalls = 0;
    let cCalls = 0;

    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === runA.id) {
        aCalls += 1;
        // Initial poll fails; retry #1 hangs indefinitely!
        if (aCalls === 1) throw new Error("initial failure A");
        await stalledRetryA;
      }
      if (id === runB.id) {
        bCalls += 1;
        // Initial poll & retry #1 fail; retry #2 succeeds!
        if (bCalls <= 2) throw new Error(`transient failure B #${bCalls}`);
      }
      if (id === runC.id) {
        cCalls += 1;
        // Initial poll fails; retry #1 succeeds!
        if (cCalls === 1) throw new Error("initial failure C");
      }
      return origGet(id);
    });

    try {
      // Transition A and B together first; C remains executing for one more poll so
      // C enters backoff on a staggered schedule.
      expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
      expect(mockApi.advanceAsyncTransitions(runB.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(aCalls).toBe(1);
      expect(bCalls).toBe(1);

      // +1s: concurrent retry tick fires for BOTH A (hangs!) and B (fails #2 -> next at +2s).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(aCalls).toBe(2);
      expect(bCalls).toBe(2);
      expect(controller.getDebugState().detailRetryAttemptsByRun[runB.id]).toBe(
        1,
      );
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // +2s: B's retry #2 fires and recovers cleanly even though A is STILL hung inside retry #1!
      await vi.advanceTimersByTimeAsync(2_000);
      expect(bCalls).toBe(3);
      expect(useBotsStore.getState().runsById[runB.id]?.status).toBe("review");

      // Now C finishes on backend and fails initial fetch; C's staggered +1s retry still
      // fires on schedule and recovers while A remains hung!
      expect(mockApi.advanceAsyncTransitions(runC.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(cCalls).toBe(1);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(cCalls).toBe(2);
      expect(useBotsStore.getState().runsById[runC.id]?.status).toBe("review");
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      unblockRetryA();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test("WP-173 P2-08 (Dispose & manual supersede): late-settling hanging botRunGet after dispose leaks zero timers and manual loadRunDetail supersedes hung background fetch", async () => {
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
      name: "Dispose Safety Bot",
      avatar: "bot",
      purpose: "Verify late-settling hanging detail requests are harmless",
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

    const run = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Late settle",
      );
    await vi.advanceTimersByTimeAsync(0);

    let unblockFirst!: () => void;
    const hungFirst = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });
    const origGet = mockApi.botRunGet.bind(mockApi);
    let getCalls = 0;
    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === run.id && ++getCalls === 1) {
        await hungFirst;
        throw new Error("late failure from superseded hung fetch");
      }
      return origGet(id);
    });

    // 1. Background poll starts a hanging fetch, then user triggers manual loadRunDetail.
    expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
    expect(getCalls).toBe(1);

    const manual = await useBotsStore.getState().loadRunDetail(run.id);
    expect(manual?.status).toBe("awaitingPlan");
    expect(useBotsStore.getState().runsById[run.id]?.status).toBe(
      "awaitingPlan",
    );

    // Late rejection from hung fetch #1 must NOT corrupt error state or re-arm retry timers.
    unblockFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(useBotsStore.getState().runErrorById[run.id]).toBeNull();
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

    // 2. Dispose while another hanging fetch is pending, then resolve it -> zero leaked timers!
    await useBotsStore.getState().confirmPlan(
      run.id,
      manual?.revision as number,
      (manual?.plan?.items ?? []).map(({ id, title, targetKey, prompt }) => ({
        id,
        title,
        targetKey,
        prompt,
      })),
    );
    await vi.advanceTimersByTimeAsync(0);

    let unblockSecond!: () => void;
    const hungSecond = new Promise<void>((resolve) => {
      unblockSecond = resolve;
    });
    vi.mocked(mockApi.botRunGet).mockImplementation(async (id) => {
      if (id === run.id) {
        await hungSecond;
        throw new Error("late error after dispose");
      }
      return origGet(id);
    });

    expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);

    controller.dispose();
    unblockSecond();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(controller.getDebugState().disposed).toBe(true);
    expect(controller.getDebugState().hasPollTimer).toBe(false);
    expect(controller.getDebugState().hasCoalesceTimer).toBe(false);
    expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
  });

  test.each(["focus", "refresh"] as const)(
    "WP-174 P2-09 (%s): hung old-version fetch preserves same-version dedup across reset, never blocks newer terminal revision, and discards late response",
    async (mode) => {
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
        name: `Version Isolation Bot (${mode})`,
        avatar: "bot",
        purpose: "Verify focus/refresh does not wedge newer revision sync",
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

      const run = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:async-exec] [mock:silent-async] P2-09 version isolation",
        );
      await vi.advanceTimersByTimeAsync(0);

      // Advance backend to awaitingPlan (fp1) and capture its snapshot before cancel
      // so the hung call resolves with genuinely stale data when later unblocked.
      expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
      const origGet = mockApi.botRunGet.bind(mockApi);
      const staleFp1Snapshot = await origGet(run.id);
      expect(staleFp1Snapshot.status).toBe("awaitingPlan");

      let unblockFirst!: () => void;
      const hungFirst = new Promise<void>((resolve) => {
        unblockFirst = resolve;
      });
      let getCalls = 0;

      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
        if (id === run.id) {
          getCalls += 1;
          if (getCalls === 1) {
            await hungFirst;
            return staleFp1Snapshot;
          }
        }
        return origGet(id);
      });

      try {
        // First poll discovers awaitingPlan (fp1) and launches call #1, which hangs.
        await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS + 1_000);
        expect(getCalls).toBe(1);
        const stateAtHang = useBotsStore.getState();
        const fp1 = selectRunSummaryFingerprint(stateAtHang, run.id);
        expect(stateAtHang.runLoadingById[run.id]).toBe(true);
        expect(stateAtHang.runLoadingTargetFingerprintById[run.id]).toBe(fp1);

        // Trigger window focus or manual refresh while summary is STILL fp1:
        // same-version deduplication MUST hold (still strictly 1 call).
        if (mode === "focus") {
          window.dispatchEvent(new Event("focus"));
        } else {
          controller.triggerRefresh();
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(getCalls).toBe(1);

        // Advance backend to newer terminal revision fp2 (cancelled).
        const terminal = await mockApi.botRunCancel(run.id);
        expect(terminal.status).toBe("cancelled");

        // Next poll sees fp2 !== fp1 and immediately fetches fp2 despite hung call #1.
        await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS * 2);
        const settled = useBotsStore.getState();
        expect(getCalls).toBe(2);
        expect(settled.runsById[run.id]?.status).toBe("cancelled");
        expect(settled.runsById[run.id]?.revision).toBe(terminal.revision);
        expect(settled.runLoadingById[run.id]).toBe(false);
        expect(settled.runLoadingTargetFingerprintById[run.id]).toBeUndefined();
        expect(settled.runErrorById[run.id]).toBeNull();
        expect(controller.getDebugState().hasPollTimer).toBe(false);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

        // Late unblock of hung call #1 while controller is STILL active must NOT
        // overwrite cancelled detail, flip loading, or re-arm timers.
        unblockFirst();
        await vi.advanceTimersByTimeAsync(10_000);
        const afterLate = useBotsStore.getState();
        expect(getCalls).toBe(2);
        expect(afterLate.runsById[run.id]?.status).toBe("cancelled");
        expect(afterLate.runsById[run.id]?.revision).toBe(terminal.revision);
        expect(afterLate.runLoadingById[run.id]).toBe(false);
        expect(afterLate.runErrorById[run.id]).toBeNull();
        expect(controller.getDebugState().hasPollTimer).toBe(false);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      } finally {
        unblockFirst();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-174 P2-10: hung old-version retry never blocks newer version transient-failure backoff recovery, and late retry unblock is a no-op", async () => {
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
      name: "Retry Version Isolation Bot",
      avatar: "bot",
      purpose: "Verify hung old-version retry does not block new-version retry",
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

    const run = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] P2-10 retry isolation",
      );
    await vi.advanceTimersByTimeAsync(0);

    expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
    const origGet = mockApi.botRunGet.bind(mockApi);
    const staleFp1Snapshot = await origGet(run.id);

    let unblockHungRetry!: () => void;
    const hungRetry = new Promise<void>((resolve) => {
      unblockHungRetry = resolve;
    });
    let getCalls = 0;

    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === run.id) {
        getCalls += 1;
        // Call 1 (fp1 first fetch) and Call 3 (fp2 first fetch) fail transiently.
        if (getCalls === 1 || getCalls === 3) {
          throw new Error(`transient failure #${getCalls}`);
        }
        // Call 2 (fp1 backoff retry) hangs indefinitely, then resolves stale snapshot.
        if (getCalls === 2) {
          await hungRetry;
          return staleFp1Snapshot;
        }
      }
      return origGet(id);
    });

    try {
      // +3s poll: Call 1 fails -> arms +1s retry. +1s: Call 2 (fp1 retry) hangs.
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS + 1_000);
      expect(getCalls).toBe(2);
      expect(useBotsStore.getState().runLoadingById[run.id]).toBe(true);

      // Advance run to newer terminal revision fp2 (cancelled).
      const terminal = await mockApi.botRunCancel(run.id);
      expect(terminal.status).toBe("cancelled");

      // Next poll (+2s remaining of 3s poll cadence) launches Call 3 for fp2,
      // which fails transiently; fp2 MUST still arm its own +1s backoff retry!
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS - 1_000);
      expect(getCalls).toBe(3);
      expect(useBotsStore.getState().runLoadingById[run.id]).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // +1s backoff retry fires Call 4 and recovers cancelled cleanly!
      await vi.advanceTimersByTimeAsync(1_000);
      const settled = useBotsStore.getState();
      expect(getCalls).toBe(4);
      expect(settled.runsById[run.id]?.status).toBe("cancelled");
      expect(settled.runsById[run.id]?.revision).toBe(terminal.revision);
      expect(settled.runLoadingById[run.id]).toBe(false);
      expect(settled.runLoadingTargetFingerprintById[run.id]).toBeUndefined();
      expect(settled.runErrorById[run.id]).toBeNull();
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

      // Late unblock of hung Call 2 (old fp1 retry) while controller is active must be a no-op.
      unblockHungRetry();
      await vi.advanceTimersByTimeAsync(10_000);
      const afterLate = useBotsStore.getState();
      expect(getCalls).toBe(4);
      expect(afterLate.runsById[run.id]?.status).toBe("cancelled");
      expect(afterLate.runsById[run.id]?.revision).toBe(terminal.revision);
      expect(afterLate.runErrorById[run.id]).toBeNull();
      expect(afterLate.runLoadingById[run.id]).toBe(false);
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      unblockHungRetry();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test("WP-174 P2-09/P2-10 edge: mid-backoff unblock of hung old-version retry and external hung loadRunDetail never disrupt newer revision recovery", async () => {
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
      name: "Mid-Backoff & External Load Bot",
      avatar: "bot",
      purpose: "Verify mid-backoff old retry unblock and external hung load",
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

    const run = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Mid-backoff isolation",
      );
    await vi.advanceTimersByTimeAsync(0);

    const origGet = mockApi.botRunGet.bind(mockApi);
    let unblockExternal!: () => void;
    const hungExternal = new Promise<void>((resolve) => {
      unblockExternal = resolve;
    });
    let getCalls = 0;

    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === run.id) {
        getCalls += 1;
        if (getCalls === 1) {
          await hungExternal;
          throw new Error("late error from hung external load");
        }
        if (getCalls === 2) {
          throw new Error("transient fp2 error");
        }
      }
      return origGet(id);
    });

    try {
      // Advance backend to awaitingPlan (fp1) and refresh summaries only so run is stale
      // while inflightDetailFetchRuns is still empty.
      expect(mockApi.advanceAsyncTransitions(run.id)).toBe(1);
      await useBotsStore
        .getState()
        .refreshSummaries(undefined, { skipDetailSync: true });
      const fp1 = selectRunSummaryFingerprint(useBotsStore.getState(), run.id);

      // Simulate an external UI-triggered loadRunDetail hanging on stale fp1
      // (without going through sync.ts inflightDetailFetchRuns).
      const externalPromise = useBotsStore
        .getState()
        .loadRunDetail(run.id, { background: true })
        .catch(() => null);
      expect(getCalls).toBe(1);
      expect(
        useBotsStore.getState().runLoadingTargetFingerprintById[run.id],
      ).toBe(fp1);

      // Focus while summary is still stale fp1 -> deduplicated purely via
      // store runLoadingTargetFingerprintById (still 1 call).
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(1);

      // Run moves to cancelled (fp2); next poll sees fp2 !== fp1 and launches Call 2,
      // which fails transiently and arms a +1s backoff retry.
      const terminal = await mockApi.botRunCancel(run.id);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(getCalls).toBe(2);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // Unblock hung external Call 1 IN THE MIDDLE of fp2's backoff window (+500ms):
      // must NOT clobber fp2's error/retry schedule!
      await vi.advanceTimersByTimeAsync(500);
      unblockExternal();
      await externalPromise;
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(2);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // Remaining +500ms triggers Call 3 and recovers cancelled cleanly!
      await vi.advanceTimersByTimeAsync(500);
      const settled = useBotsStore.getState();
      expect(getCalls).toBe(3);
      expect(settled.runsById[run.id]?.status).toBe("cancelled");
      expect(settled.runsById[run.id]?.revision).toBe(terminal.revision);
      expect(settled.runErrorById[run.id]).toBeNull();
      expect(settled.runLoadingById[run.id]).toBe(false);
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      unblockExternal();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test("WP-176 P2-13: stopAll scopes lock strictly to botStopAll so hanging follow-up botRunGet never blocks subsequent stopAll calls", async () => {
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
      name: "StopAll Isolation Bot",
      avatar: "bot",
      purpose: "Verify stopAll lock is scoped strictly to botStopAll",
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

    const firstRun = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] first active run",
      );
    await vi.advanceTimersByTimeAsync(0);

    const origGet = mockApi.botRunGet.bind(mockApi);
    const origStopAll = mockApi.botStopAll.bind(mockApi);
    let releaseHungGet!: () => void;
    const hungGetGate = new Promise<void>((resolve) => {
      releaseHungGet = resolve;
    });
    let firstRunGetCalls = 0;

    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === firstRun.id) {
        firstRunGetCalls += 1;
        // Hang every detail refresh for firstRun until explicitly released.
        await hungGetGate;
      }
      return origGet(id);
    });

    let releaseFirstStop!: () => void;
    const firstStopGate = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });
    const stopSpy = vi
      .spyOn(mockApi, "botStopAll")
      .mockImplementationOnce(async () => {
        await firstStopGate;
        return origStopAll();
      });

    try {
      // Concurrent calls while botStopAll itself is in flight coalesce into 1 IPC call.
      const concurrentA = useBotsStore.getState().stopAll();
      const concurrentB = useBotsStore.getState().stopAll();
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(useBotsStore.getState().stoppingAll).toBe(true);

      releaseFirstStop();
      const [reportA, reportB] = await Promise.all([concurrentA, concurrentB]);
      expect(reportA).toBe(reportB);
      expect(reportA.requestedCount).toBe(1);

      // Lock releases immediately upon botStopAll settlement even though botRunGet(firstRun) hangs!
      expect(useBotsStore.getState().stoppingAll).toBe(false);
      expect(useBotsStore.getState().lastStopReport?.requestedCount).toBe(1);
      expect(firstRunGetCalls).toBeGreaterThanOrEqual(1);
      expect((await origGet(firstRun.id)).status).toBe("cancelled");

      // Even after 60s with firstRun detail fetch still hung, stoppingAll stays false.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(useBotsStore.getState().stoppingAll).toBe(false);

      // Start a second active run and invoke stopAll again -> MUST call backend a 2nd time!
      const secondRun = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] second active run",
        );
      await vi.advanceTimersByTimeAsync(0);
      expect(useBotsStore.getState().stoppingAll).toBe(false);

      const secondReport = await useBotsStore.getState().stopAll();
      expect(stopSpy).toHaveBeenCalledTimes(2);
      expect(secondReport.requestedCount).toBe(1);
      expect(useBotsStore.getState().stoppingAll).toBe(false);
      expect((await origGet(secondRun.id)).status).toBe("cancelled");

      // Also verify botStopAll rejection releases the lock cleanly for subsequent retries.
      stopSpy.mockRejectedValueOnce(new Error("stopAll transient ipc error"));
      await expect(useBotsStore.getState().stopAll()).rejects.toThrow(
        "stopAll transient ipc error",
      );
      expect(useBotsStore.getState().stoppingAll).toBe(false);
      expect(stopSpy).toHaveBeenCalledTimes(3);
    } finally {
      releaseFirstStop();
      releaseHungGet();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test.each(["refreshSummaries", "saveBot"] as const)(
    "WP-176 P2-16 (%s): same-version background sync reuses in-flight manual loadRunDetail, while newer fingerprint still supersedes hung load",
    async (triggerMode) => {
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
        name: `Manual Dedup Bot (${triggerMode})`,
        avatar: "bot",
        purpose: "Verify manual detail load is not superseded for same version",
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
          "[mock:async-plan] [mock:async-exec] [mock:silent-async] P2-16 manual dedup",
        );
      await vi.advanceTimersByTimeAsync(0);

      // Advance runA on backend to awaitingPlan (fp1) and sync summary only.
      expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
      await useBotsStore
        .getState()
        .refreshSummaries(undefined, { skipDetailSync: true });
      const fp1 = selectRunSummaryFingerprint(useBotsStore.getState(), runA.id);

      const origGet = mockApi.botRunGet.bind(mockApi);
      const staleFp1Snapshot = await origGet(runA.id);

      let releaseManual1!: () => void;
      const manual1Gate = new Promise<void>((resolve) => {
        releaseManual1 = resolve;
      });
      let releaseManual2!: () => void;
      const manual2Gate = new Promise<void>((resolve) => {
        releaseManual2 = resolve;
      });

      let getCalls = 0;
      let phase: "sameVersion" | "newerVersion" = "sameVersion";
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
        if (id === runA.id) {
          getCalls += 1;
          if (phase === "sameVersion") {
            if (getCalls === 1) {
              await manual1Gate;
              return origGet(id);
            }
            throw new Error("duplicate background detail fetch for same fp");
          }
          if (getCalls === 2) {
            await manual2Gate;
            return staleFp1Snapshot;
          }
        }
        return origGet(id);
      });

      try {
        // Phase 1: Manual loadRunDetail(runA) is in flight for fp1.
        const manualPromise = useBotsStore.getState().loadRunDetail(runA.id);
        expect(getCalls).toBe(1);
        expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(true);
        expect(
          useBotsStore.getState().runLoadingTargetFingerprintById[runA.id],
        ).toBe(fp1);

        // Concurrent refreshSummaries() or saveBot(botB) must reuse the in-flight manual load.
        if (triggerMode === "refreshSummaries") {
          await useBotsStore.getState().refreshSummaries();
        } else {
          await useBotsStore.getState().saveBot({
            id: null,
            expectedRevision: null,
            name: "Independent Bot B",
            avatar: "bot",
            purpose: "Unrelated bot save must not supersede runA manual load",
            rules: "",
            workspaceId: "ws-braid",
            coordinator: { key: "coordinator", provider: "agy" },
            workers: [],
            limits: botA.limits,
            enabled: true,
            archived: false,
          });
        }
        await vi.advanceTimersByTimeAsync(0);

        expect(
          selectRunSummaryFingerprint(useBotsStore.getState(), runA.id),
        ).toBe(fp1);
        expect(getCalls).toBe(1);

        releaseManual1();
        const loaded = await manualPromise;
        expect(loaded?.status).toBe("awaitingPlan");
        expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
          "awaitingPlan",
        );
        expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(false);
        expect(useBotsStore.getState().runErrorById[runA.id]).toBeNull();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(getCalls).toBe(1);

        // Phase 2: Newer fingerprint (fp2 = cancelled) MUST still supersede a hung manual load!
        phase = "newerVersion";
        const hungManual = useBotsStore.getState().loadRunDetail(runA.id);
        expect(getCalls).toBe(2);
        expect(
          useBotsStore.getState().runLoadingTargetFingerprintById[runA.id],
        ).toBe(fp1);

        const cancelled = await mockApi.botRunCancel(runA.id);
        expect(cancelled.status).toBe("cancelled");

        await useBotsStore.getState().refreshSummaries();
        await vi.advanceTimersByTimeAsync(0);

        const fp2 = selectRunSummaryFingerprint(
          useBotsStore.getState(),
          runA.id,
        );
        expect(fp2).not.toBe(fp1);
        expect(getCalls).toBe(3);
        expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
          "cancelled",
        );
        expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(false);
        expect(useBotsStore.getState().runErrorById[runA.id]).toBeNull();

        // Late unblock of superseded hung manual load returns null and leaves cancelled intact.
        releaseManual2();
        expect(await hungManual).toBeNull();
        expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
          "cancelled",
        );
        expect(useBotsStore.getState().runErrorById[runA.id]).toBeNull();
      } finally {
        releaseManual1();
        releaseManual2();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-176 P3-01: local run actions (cancelRun & confirmPlan) immediately clear detail loading/error and invalidate obsolete hanging botRunGet", async () => {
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
      name: "Local Snapshot Invalidation Bot",
      avatar: "bot",
      purpose: "Verify local run actions invalidate obsolete detail loads",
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
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] P3-01 cancel invalidation",
      );
    await vi.advanceTimersByTimeAsync(0);

    const origGet = mockApi.botRunGet.bind(mockApi);
    let releaseObsoleteCancelGet!: () => void;
    const obsoleteCancelGetGate = new Promise<void>((resolve) => {
      releaseObsoleteCancelGet = resolve;
    });
    let releaseObsoleteConfirmGet!: () => void;
    const obsoleteConfirmGetGate = new Promise<void>((resolve) => {
      releaseObsoleteConfirmGet = resolve;
    });

    let runAGetCalls = 0;
    let runBId: string | null = null;
    let runBGetCalls = 0;
    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
      if (id === runA.id) {
        runAGetCalls += 1;
        if (runAGetCalls === 1) {
          await obsoleteCancelGetGate;
          throw new Error("obsolete network error after cancel");
        }
      }
      if (runBId && id === runBId) {
        runBGetCalls += 1;
        if (runBGetCalls === 1) {
          await obsoleteConfirmGetGate;
          throw new Error("obsolete network error after confirmPlan");
        }
      }
      return origGet(id);
    });

    try {
      // Case 1: cancelRun while background botRunGet(runA) is hanging.
      expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(runAGetCalls).toBe(1);
      expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(true);
      expect(
        useBotsStore.getState().runLoadingTargetFingerprintById[runA.id],
      ).toBeDefined();

      const cancelled = await useBotsStore.getState().cancelRun(runA.id);
      expect(cancelled.status).toBe("cancelled");

      // Loading state, target fingerprint, and error must clear immediately upon local cancel.
      expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
        "cancelled",
      );
      expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(false);
      expect(
        useBotsStore.getState().runLoadingTargetFingerprintById[runA.id],
      ).toBeUndefined();
      expect(useBotsStore.getState().runErrorById[runA.id]).toBeNull();
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(false);
      expect(runAGetCalls).toBe(1);

      // Late rejection from obsolete hanging botRunGet MUST NOT attach an error banner!
      releaseObsoleteCancelGet();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(useBotsStore.getState().runsById[runA.id]?.status).toBe(
        "cancelled",
      );
      expect(useBotsStore.getState().runLoadingById[runA.id]).toBe(false);
      expect(useBotsStore.getState().runErrorById[runA.id]).toBeNull();
      expect(runAGetCalls).toBe(1);
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

      // Case 2: confirmPlan invalidates an obsolete hanging manual botRunGet as well.
      const runB = await useBotsStore
        .getState()
        .startRun(bot.id, "plan", "[mock:async-exec] [mock:silent-async] RunB");
      runBId = runB.id;
      expect(runB.status).toBe("awaitingPlan");

      const hungConfirmDetail = useBotsStore
        .getState()
        .loadRunDetail(runB.id)
        .catch(() => null);
      expect(runBGetCalls).toBe(1);
      expect(useBotsStore.getState().runLoadingById[runB.id]).toBe(true);

      const confirmed = await useBotsStore.getState().confirmPlan(
        runB.id,
        runB.revision,
        (runB.plan?.items ?? []).map((item) => ({
          id: item.id,
          title: item.title,
          targetKey: item.targetKey,
          prompt: item.prompt,
        })),
      );
      expect(confirmed.status).toBe("executing");
      expect(useBotsStore.getState().runLoadingById[runB.id]).toBe(false);
      expect(
        useBotsStore.getState().runLoadingTargetFingerprintById[runB.id],
      ).toBeUndefined();
      expect(useBotsStore.getState().runErrorById[runB.id]).toBeNull();

      releaseObsoleteConfirmGet();
      await hungConfirmDetail;
      await vi.advanceTimersByTimeAsync(0);
      expect(useBotsStore.getState().runsById[runB.id]?.status).toBe(
        "executing",
      );
      expect(useBotsStore.getState().runLoadingById[runB.id]).toBe(false);
      expect(useBotsStore.getState().runErrorById[runB.id]).toBeNull();
    } finally {
      releaseObsoleteCancelGet();
      releaseObsoleteConfirmGet();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test("WP-178 P2-18: stopAll unifies post-stop detail refresh into a single post-stop fetch, supersedes obsolete pre-stop hung loads, and falls back only for affected runs when botList fails", async () => {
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
      name: "StopAll Unified Sync Bot",
      avatar: "bot",
      purpose: "Verify single post-stop detail dispatch and botList fallback",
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

    const origGet = mockApi.botRunGet.bind(mockApi);
    const origList = mockApi.botList.bind(mockApi);
    let releaseDuplicateTrap!: () => void;
    const duplicateTrapGate = new Promise<void>((resolve) => {
      releaseDuplicateTrap = resolve;
    });
    let releasePreStopHung!: () => void;
    const preStopHungGate = new Promise<void>((resolve) => {
      releasePreStopHung = resolve;
    });

    try {
      // Part 1: Normal stopAll dispatches strictly 1 botRunGet under the post-stop
      // fingerprint; a competing 2nd request (which would hang here) must never fire.
      const run1 = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] single post-stop fetch",
        );
      await vi.advanceTimersByTimeAsync(0);

      let run1Calls = 0;
      const getSpy = vi
        .spyOn(mockApi, "botRunGet")
        .mockImplementation(async (id) => {
          if (id === run1.id) {
            run1Calls += 1;
            const snapshot = await origGet(id);
            if (run1Calls >= 2) {
              await duplicateTrapGate;
            }
            return snapshot;
          }
          return origGet(id);
        });

      const report1 = await useBotsStore.getState().stopAll();
      expect(report1.requestedCount).toBe(1);
      expect(report1.items.map((item) => item.runId)).toEqual([run1.id]);
      expect(useBotsStore.getState().stoppingAll).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(run1Calls).toBe(1);
      expect(useBotsStore.getState().runsById[run1.id]?.status).toBe(
        "cancelled",
      );
      expect(useBotsStore.getState().runLoadingById[run1.id]).toBe(false);
      expect(useBotsStore.getState().runErrorById[run1.id] ?? null).toBeNull();
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      getSpy.mockRestore();

      // Part 2: An obsolete pre-stop hanging loadRunDetail is still superseded by
      // stopAll's authoritative post-stop fingerprint (higher-version supersede intact).
      const run2 = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] supersede pre-stop hung load",
        );
      await vi.advanceTimersByTimeAsync(0);

      const staleRun2Snapshot = await origGet(run2.id);
      let run2Calls = 0;
      const getSpy2 = vi
        .spyOn(mockApi, "botRunGet")
        .mockImplementation(async (id) => {
          if (id === run2.id) {
            run2Calls += 1;
            if (run2Calls === 1) {
              await preStopHungGate;
              return staleRun2Snapshot;
            }
          }
          return origGet(id);
        });

      const hungPreStop = useBotsStore.getState().loadRunDetail(run2.id);
      expect(run2Calls).toBe(1);

      const report2 = await useBotsStore.getState().stopAll();
      expect(report2.requestedCount).toBe(1);
      expect(useBotsStore.getState().stoppingAll).toBe(false);
      await vi.advanceTimersByTimeAsync(0);

      expect(run2Calls).toBe(2);
      expect(useBotsStore.getState().runsById[run2.id]?.status).toBe(
        "cancelled",
      );
      expect(useBotsStore.getState().runLoadingById[run2.id]).toBe(false);

      // Late resolution of the superseded pre-stop fetch is a harmless no-op.
      releasePreStopHung();
      expect(await hungPreStop).toBeNull();
      expect(useBotsStore.getState().runsById[run2.id]?.status).toBe(
        "cancelled",
      );
      getSpy2.mockRestore();

      // Part 3: If botList fails right after botStopAll(), fallback refreshes ONLY
      // affected runs from report.items to cancelled, leaving unrelated selected
      // historical runs untouched and keeping stoppingAll false.
      const run3 = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] botList failure fallback",
        );
      await vi.advanceTimersByTimeAsync(0);
      // Select already-cancelled run1 (unrelated to stopAll's report.items = [run3]).
      useBotsStore.getState().selectBot(bot.id);
      useBotsStore.getState().selectRun(run1.id);

      let run1FallbackCalls = 0;
      let run3FallbackCalls = 0;
      const getSpy3 = vi
        .spyOn(mockApi, "botRunGet")
        .mockImplementation(async (id) => {
          if (id === run1.id) {
            run1FallbackCalls += 1;
            throw new Error("must not refresh unrelated selected history run");
          }
          if (id === run3.id) {
            run3FallbackCalls += 1;
          }
          return origGet(id);
        });
      const listSpy = vi
        .spyOn(mockApi, "botList")
        .mockRejectedValueOnce(new Error("transient botList outage"));

      const report3 = await useBotsStore.getState().stopAll();
      expect(report3.requestedCount).toBe(1);
      expect(report3.items.map((item) => item.runId)).toEqual([run3.id]);
      expect(useBotsStore.getState().stoppingAll).toBe(false);

      await vi.advanceTimersByTimeAsync(0);
      expect(run3FallbackCalls).toBe(1);
      expect(run1FallbackCalls).toBe(0);
      expect(useBotsStore.getState().runsById[run3.id]?.status).toBe(
        "cancelled",
      );
      expect(
        useBotsStore.getState().summaries.find((b) => b.id === bot.id)
          ?.currentRun?.status,
      ).toBe("cancelled");
      expect(useBotsStore.getState().runErrorById[run1.id] ?? null).toBeNull();
      expect(useBotsStore.getState().stoppingAll).toBe(false);

      listSpy.mockImplementation(origList);
      getSpy3.mockRestore();
      listSpy.mockRestore();
    } finally {
      releaseDuplicateTrap();
      releasePreStopHung();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test.each(["selectedReview", "selectedHistory"] as const)(
    "WP-178 P2-19 (%s): stopAll never force-refreshes unrelated selected runs or supersedes their in-flight manual loadRunDetail",
    async (mode) => {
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
        name: `StopAll Selected Isolation Bot A (${mode})`,
        avatar: "bot",
        purpose: "Verify stopAll isolates unrelated selected runs",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const selectedRun = await useBotsStore
        .getState()
        .startRun(
          botA.id,
          "plan",
          "[mock:async-plan] [mock:async-exec] [mock:silent-async] unrelated selected run",
        );
      await vi.advanceTimersByTimeAsync(0);

      let activeRunIdToStop: string;
      if (mode === "selectedReview") {
        // Advance Bot A's run to executing -> backend review while local detail stays executing.
        expect(mockApi.advanceAsyncTransitions(selectedRun.id)).toBe(1);
        const plan = await useBotsStore
          .getState()
          .loadRunDetail(selectedRun.id);
        if (!plan?.plan) throw new Error("missing plan");
        await useBotsStore.getState().confirmPlan(
          selectedRun.id,
          plan.revision,
          plan.plan.items.map(({ id, title, targetKey, prompt }) => ({
            id,
            title,
            targetKey,
            prompt,
          })),
        );

        const botB = await useBotsStore.getState().saveBot({
          id: null,
          expectedRevision: null,
          name: "StopAll Active Bot B",
          avatar: "bot",
          purpose: "Active delegation on another Bot",
          rules: "",
          workspaceId: "ws-braid",
          coordinator: { key: "coordinator", provider: "agy" },
          workers: [],
          limits: botA.limits,
          enabled: true,
          archived: false,
        });
        const runB = await useBotsStore
          .getState()
          .startRun(
            botB.id,
            "plan",
            "[mock:async-plan] [mock:silent-async] active Bot B run",
          );
        activeRunIdToStop = runB.id;
        await vi.advanceTimersByTimeAsync(0);

        useBotsStore.getState().selectBot(botA.id);
        useBotsStore.getState().selectRun(selectedRun.id);
        expect(mockApi.advanceAsyncTransitions(selectedRun.id)).toBe(1);
        await useBotsStore
          .getState()
          .refreshSummaries(undefined, { skipDetailSync: true });
        expect((await origGet(selectedRun.id)).status).toBe("review");
        expect(useBotsStore.getState().runsById[selectedRun.id]?.status).toBe(
          "executing",
        );
      } else {
        // Cancel first run so it becomes an already-cancelled history record, then start a newer active run.
        await useBotsStore.getState().cancelRun(selectedRun.id);
        const newerRun = await useBotsStore
          .getState()
          .startRun(
            botA.id,
            "plan",
            "[mock:async-plan] [mock:silent-async] newer active run",
          );
        activeRunIdToStop = newerRun.id;
        await vi.advanceTimersByTimeAsync(0);

        useBotsStore.getState().selectBot(botA.id);
        useBotsStore.getState().selectRun(selectedRun.id);
      }

      let releaseManual!: () => void;
      const manualGate = new Promise<void>((resolve) => {
        releaseManual = resolve;
      });
      let releaseDuplicate!: () => void;
      const duplicateGate = new Promise<void>((resolve) => {
        releaseDuplicate = resolve;
      });

      let selectedCalls = 0;
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (id) => {
        if (id !== selectedRun.id) return origGet(id);
        selectedCalls += 1;
        const snapshot = await origGet(id);
        if (selectedCalls === 1) {
          await manualGate;
          return snapshot;
        }
        if (mode === "selectedReview") {
          await duplicateGate;
          return snapshot;
        }
        throw new Error("spurious history detail refresh failed");
      });

      try {
        const manualPromise = useBotsStore
          .getState()
          .loadRunDetail(selectedRun.id);
        const stopPromise = useBotsStore.getState().stopAll();
        await vi.advanceTimersByTimeAsync(60_000);

        const report = await stopPromise;
        expect(report.requestedCount).toBe(1);
        expect(report.items.map((item) => item.runId)).toEqual([
          activeRunIdToStop,
        ]);
        expect(
          useBotsStore.getState().runsById[activeRunIdToStop]?.status,
        ).toBe("cancelled");

        releaseManual();
        const manualReply = await manualPromise;
        await vi.advanceTimersByTimeAsync(0);

        const expectedStatus =
          mode === "selectedReview" ? "review" : "cancelled";
        expect(selectedCalls).toBe(1);
        expect(manualReply?.status).toBe(expectedStatus);
        expect(useBotsStore.getState().runsById[selectedRun.id]?.status).toBe(
          expectedStatus,
        );
        expect(useBotsStore.getState().runLoadingById[selectedRun.id]).toBe(
          false,
        );
        expect(
          useBotsStore.getState().runErrorById[selectedRun.id] ?? null,
        ).toBeNull();
        expect(controller.getDebugState().hasPollTimer).toBe(false);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);

        if (mode === "selectedHistory") {
          // Without an in-flight manual load, stopping another newer run must make
          // strictly 0 additional botRunGet calls for the selected historical run.
          const thirdRun = await useBotsStore
            .getState()
            .startRun(
              botA.id,
              "plan",
              "[mock:async-plan] [mock:silent-async] third active run",
            );
          await vi.advanceTimersByTimeAsync(0);
          useBotsStore.getState().selectRun(selectedRun.id);

          const secondReport = await useBotsStore.getState().stopAll();
          expect(secondReport.items.map((item) => item.runId)).toEqual([
            thirdRun.id,
          ]);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(selectedCalls).toBe(1);
          expect(useBotsStore.getState().runsById[thirdRun.id]?.status).toBe(
            "cancelled",
          );
          expect(
            useBotsStore.getState().runErrorById[selectedRun.id] ?? null,
          ).toBeNull();
        }
      } finally {
        releaseManual();
        releaseDuplicate();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test.each([
    "listSuperseded",
    "autoSuperseded",
    "pendingList",
    "listError",
    "mutationSuperseded",
  ] as const)(
    "WP-180 P2-21 (%s): valid post-stop botList or fallback always converges affected run details",
    async (mode) => {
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
        name: `StopAll Summary Guard Bot (${mode})`,
        avatar: "bot",
        purpose: "Verify principled summary apply guard and post-stop fallback",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const origList = mockApi.botList.bind(mockApi);
      const store = useBotsStore.getState;

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] P2-21 active run",
      );
      const id = run.id;
      await vi.advanceTimersByTimeAsync(0);

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      let releasePending!: () => void;
      const pendingGate = new Promise<void>((resolve) => {
        releasePending = resolve;
      });

      let listCalls = 0;
      let getCalls = 0;
      vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
        const index = ++listCalls;
        if (index === 1) {
          const snapshot = await origList(include);
          await listGate;
          if (mode === "listError") {
            throw new Error("post-stop list failed");
          }
          return snapshot;
        }
        if (mode === "pendingList") {
          await pendingGate;
          return origList(include);
        }
        if (
          mode === "listSuperseded" ||
          mode === "autoSuperseded" ||
          mode === "mutationSuperseded"
        ) {
          throw new Error("subsequent list unavailable");
        }
        return origList(include);
      });
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
        if (key === id) {
          getCalls += 1;
        }
        return origGet(key);
      });

      try {
        const pendingStop = store().stopAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(store().lastStopReport?.requestedCount).toBe(1);
        expect(store().stoppingAll).toBe(false);
        expect((await origGet(id)).status).toBe("cancelled");

        if (mode === "autoSuperseded" || mode === "pendingList") {
          await vi.advanceTimersByTimeAsync(3_100);
        } else if (mode === "listSuperseded") {
          void store()
            .refreshSummaries()
            .catch(() => undefined);
          await vi.advanceTimersByTimeAsync(0);
        } else if (mode === "mutationSuperseded") {
          await store().saveBot({
            id: null,
            expectedRevision: null,
            name: "Concurrent Mutation Bot B",
            avatar: "bot",
            purpose: "Bump mutationGeneration while stopAll botList is pending",
            rules: "",
            workspaceId: "ws-braid",
            coordinator: { key: "coordinator", provider: "agy" },
            workers: [],
            limits: bot.limits,
            enabled: true,
            archived: false,
          });
          await vi.advanceTimersByTimeAsync(0);
        }

        releaseList();
        await vi.advanceTimersByTimeAsync(0);

        if (mode === "listSuperseded" || mode === "autoSuperseded") {
          expect(store().summariesError).toBeNull();
          expect(store().summariesLoading).toBe(false);
        }

        await vi.advanceTimersByTimeAsync(120_000);

        const state = store();
        expect(getCalls).toBe(1);
        expect(state.runsById[id]?.status).toBe("cancelled");
        expect(state.runLoadingById[id]).toBe(false);
        expect(state.runErrorById[id] ?? null).toBeNull();
        expect(
          state.summaries.find((b) => b.id === bot.id)?.currentRun?.status,
        ).toBe("cancelled");
        expect(controller.getDebugState().pollPausedOnErrors).toBe(false);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
        expect(controller.getDebugState().hasPollTimer).toBe(false);

        if (mode === "pendingList") {
          expect(state.summariesLoading).toBe(true);
        } else {
          expect(state.summariesLoading).toBe(false);
        }

        releasePending();
        await pendingStop;
        await vi.advanceTimersByTimeAsync(0);
        expect(store().summariesLoading).toBe(false);
      } finally {
        releaseList();
        releasePending();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-180 P2-21 (includeArchived & monotonic seq): mismatched archive filter and older overtaken botList remain strictly discarded", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const activeBot = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Active Filter Bot",
      avatar: "bot",
      purpose: "Visible when includeArchived is false",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: {
        maxWorkers: 1,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    const archivedBot = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "Archived Filter Bot",
      avatar: "bot",
      purpose: "Visible only when includeArchived is true",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [],
      limits: activeBot.limits,
      enabled: false,
      archived: true,
    });

    useBotsStore.getState().setApi(mockApi);
    const origList = mockApi.botList.bind(mockApi);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseOvertaken!: () => void;
    const overtakenGate = new Promise<void>((resolve) => {
      releaseOvertaken = resolve;
    });

    let callCount = 0;
    vi.spyOn(mockApi, "botList").mockImplementation(async (includeArchived) => {
      const idx = ++callCount;
      const snapshot = await origList(includeArchived);
      if (idx === 1) {
        await firstGate;
      } else if (idx === 3) {
        await overtakenGate;
      }
      return snapshot;
    });

    try {
      // 1. Start includeArchived=false (seq 1), then switch to includeArchived=true (seq 2).
      const p1 = useBotsStore.getState().loadSummaries(false);
      const p2 = useBotsStore.getState().loadSummaries(true);
      await p2;
      expect(useBotsStore.getState().includeArchived).toBe(true);
      expect(
        useBotsStore
          .getState()
          .summaries.map((item) => item.id)
          .sort(),
      ).toEqual([activeBot.id, archivedBot.id].sort());

      // Release older includeArchived=false response: must be strictly discarded.
      releaseFirst();
      await p1;
      expect(useBotsStore.getState().includeArchived).toBe(true);
      expect(
        useBotsStore
          .getState()
          .summaries.map((item) => item.id)
          .sort(),
      ).toEqual([activeBot.id, archivedBot.id].sort());

      // 2. Start seq 3 (delayed) and seq 4 (succeeds first) on same includeArchived=true:
      // once seq 4 has applied (latestAppliedSummariesSeq = 4), older seq 3 must not overwrite it.
      const p3 = useBotsStore
        .getState()
        .refreshSummaries(true, { skipDetailSync: true });
      // Mutate backend name externally so seq 4 carries a newer snapshot than seq 3.
      await mockApi.botSave({
        id: activeBot.id,
        expectedRevision: activeBot.revision,
        name: "Active Filter Bot Renamed",
        avatar: activeBot.avatar,
        purpose: activeBot.purpose,
        rules: activeBot.rules,
        workspaceId: activeBot.workspaceId,
        coordinator: activeBot.coordinator,
        workers: activeBot.workers,
        limits: activeBot.limits,
        enabled: true,
        archived: false,
      });
      // Force non-deduped newer list by toggling filter or bypassing inflight via false->true:
      // use a second fresh store refresh after seq 3 is captured.
      // Directly invoke loadSummaries(false) then loadSummaries(true) to get seq 4 & 5 cleanly,
      // or verify seq 3 (which captured pre-rename snapshot) is rejected after seq 5 applies.
      const p4 = useBotsStore.getState().loadSummaries(false);
      const p5 = useBotsStore.getState().loadSummaries(true);
      await Promise.all([p4, p5]);
      expect(
        useBotsStore.getState().summaries.find((b) => b.id === activeBot.id)
          ?.name,
      ).toBe("Active Filter Bot Renamed");

      releaseOvertaken();
      await p3;
      expect(
        useBotsStore.getState().summaries.find((b) => b.id === activeBot.id)
          ?.name,
      ).toBe("Active Filter Bot Renamed");
    } finally {
      releaseFirst();
      releaseOvertaken();
    }
  });

  test.each(["loadRunDetail", "openBotWorkspace"] as const)(
    "WP-180 P2-22 (%s): post-stop manual open converges even when follow-up auto sync hangs and later fails",
    async (entryPoint) => {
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
        name: `Post-Stop Manual Open Bot (${entryPoint})`,
        avatar: "bot",
        purpose:
          "Verify monotonic detail convergence on post-stop manual open before botList returns",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const origList = mockApi.botList.bind(mockApi);
      const store = useBotsStore.getState;

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] P2-22 active run",
      );
      const id = run.id;
      await vi.advanceTimersByTimeAsync(0);

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      let releaseManual!: () => void;
      const manualGate = new Promise<void>((resolve) => {
        releaseManual = resolve;
      });
      let releaseAuto!: () => void;
      const autoGate = new Promise<void>((resolve) => {
        releaseAuto = resolve;
      });

      let listCalls = 0;
      let postList = false;
      vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
        const index = ++listCalls;
        if (index === 1) {
          const snapshot = await origList(include);
          await listGate;
          return snapshot;
        }
        return origList(include);
      });
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
        if (key !== id) return origGet(key);
        const afterList = postList;
        const snapshot = await origGet(key);
        if (!afterList) {
          await manualGate;
          return snapshot;
        }
        await autoGate;
        throw new Error("late hung auto sync failed");
      });

      try {
        const pendingStop = store().stopAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(store().lastStopReport?.requestedCount).toBe(1);
        expect((await origGet(id)).status).toBe("cancelled");

        // User opens the Run after stop report returned but before botList returned.
        let manualPromise: Promise<BotRun | null> | undefined;
        if (entryPoint === "loadRunDetail") {
          manualPromise = store().loadRunDetail(id);
        } else {
          openBotWorkspace(bot.id, id, "chat");
        }

        // Post-stop botList now lands cancelled rev 2 and triggers auto sync (which hangs).
        postList = true;
        releaseList();
        await vi.advanceTimersByTimeAsync(0);

        // Manual fetch now resolves with cancelled rev 2 -> must converge immediately.
        releaseManual();
        const manualReply = manualPromise ? await manualPromise : undefined;
        await vi.advanceTimersByTimeAsync(120_000);

        const state = store();
        if (entryPoint === "loadRunDetail") {
          expect(manualReply?.status).toBe("cancelled");
        }
        expect(state.runsById[id]?.status).toBe("cancelled");
        expect(state.runLoadingById[id]).toBe(false);
        expect(state.runErrorById[id] ?? null).toBeNull();
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
        expect(controller.getDebugState().hasPollTimer).toBe(false);

        // Unblock the hanging follow-up auto fetch so it rejects late:
        // must never overwrite converged detail or set runErrorById.
        releaseAuto();
        await pendingStop;
        await vi.advanceTimersByTimeAsync(0);

        expect(store().runsById[id]?.status).toBe("cancelled");
        expect(store().runLoadingById[id]).toBe(false);
        expect(store().runErrorById[id] ?? null).toBeNull();
      } finally {
        releaseList();
        releaseManual();
        releaseAuto();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-180 P2-22 (obsolete & exited snapshots): stale awaitingPlan behind cancelled rev 3 or exited run is strictly discarded", async () => {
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
      name: "Monotonic Discard Guard Bot",
      avatar: "bot",
      purpose: "Verify obsolete older snapshots never satisfy newer summaries",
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
    const origGet = mockApi.botRunGet.bind(mockApi);
    const store = useBotsStore.getState;

    // Part A: obsolete awaitingPlan (rev 2) must be discarded when summary is already cancelled (rev 3).
    const run1 = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] obsolete snapshot test",
    );
    expect(store().runsById[run1.id]?.status).toBe("planning");
    expect(store().runsById[run1.id]?.revision).toBe(1);

    let releaseObsolete!: () => void;
    const obsoleteGate = new Promise<void>((resolve) => {
      releaseObsolete = resolve;
    });
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    let getCalls = 0;
    const getSpy = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== run1.id) return origGet(key);
        const idx = ++getCalls;
        const snapshot = await origGet(key);
        if (idx === 1) {
          await obsoleteGate;
          return snapshot;
        }
        await currentGate;
        return snapshot;
      });

    try {
      // Backend advances to awaitingPlan (rev 2); Call 1 captures awaitingPlan rev 2 and pauses.
      expect(mockApi.advanceAsyncTransitions(run1.id)).toBe(1);
      const obsoletePromise = store().loadRunDetail(run1.id);
      await vi.advanceTimersByTimeAsync(0);

      // Backend now cancels to cancelled (rev 3); summary refresh lands rev 3 and starts Call 2.
      const cancelledOnServer = await mockApi.botRunCancel(run1.id);
      expect(cancelledOnServer.revision).toBeGreaterThan(2);
      await store().refreshSummaries();
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(2);

      // Release obsolete awaitingPlan (rev 2): must be discarded and NOT stop Call 2.
      releaseObsolete();
      const obsoleteResult = await obsoletePromise;
      expect(obsoleteResult).toBeNull();
      expect(store().runsById[run1.id]?.status).toBe("planning");
      expect(store().runLoadingById[run1.id]).toBe(true);

      // Release Call 2 (cancelled rev 3): converges cleanly.
      releaseCurrent();
      await vi.advanceTimersByTimeAsync(0);
      expect(store().runsById[run1.id]?.status).toBe("cancelled");
      expect(store().runsById[run1.id]?.revision).toBe(
        cancelledOnServer.revision,
      );
      expect(store().runLoadingById[run1.id]).toBe(false);
    } finally {
      releaseObsolete();
      releaseCurrent();
      getSpy.mockRestore();
    }

    // Part B: exited run must never accept a stale active (awaitingPlan) snapshot.
    const run2 = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] exited run guard test",
    );
    expect(store().runsById[run2.id]?.status).toBe("planning");

    let releaseStaleActive!: () => void;
    const staleActiveGate = new Promise<void>((resolve) => {
      releaseStaleActive = resolve;
    });
    let releaseTerminal!: () => void;
    const terminalGate = new Promise<void>((resolve) => {
      releaseTerminal = resolve;
    });

    let run2Calls = 0;
    const getSpy2 = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== run2.id) return origGet(key);
        const idx = ++run2Calls;
        const snapshot = await origGet(key);
        if (idx === 1) {
          await staleActiveGate;
          return snapshot;
        }
        await terminalGate;
        return snapshot;
      });

    try {
      expect(mockApi.advanceAsyncTransitions(run2.id)).toBe(1);
      const staleActivePromise = store().loadRunDetail(run2.id);
      await vi.advanceTimersByTimeAsync(0);

      // Cancel run2 and start run3 on backend so bot summary currentRun switches to run3.
      await mockApi.botRunCancel(run2.id);
      const run3 = await mockApi.botRunStart({
        botId: bot.id,
        requestId: "req-exited-replacement-run",
        mode: "plan",
        goal: "[mock:async-plan] [mock:silent-async] replacement run",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(run3.id).not.toBe(run2.id);

      await store().refreshSummaries();
      await vi.advanceTimersByTimeAsync(0);
      expect(run2Calls).toBe(2);

      // Release stale active awaitingPlan snapshot for exited run2: MUST be rejected.
      releaseStaleActive();
      const staleRes = await staleActivePromise;
      expect(staleRes).toBeNull();
      expect(store().runsById[run2.id]?.status).toBe("planning");
      expect(store().runLoadingById[run2.id]).toBe(true);

      // Release terminal cancelled fetch for exited run2: converges cleanly.
      releaseTerminal();
      await vi.advanceTimersByTimeAsync(0);
      expect(store().runsById[run2.id]?.status).toBe("cancelled");
      expect(store().runLoadingById[run2.id]).toBe(false);
    } finally {
      releaseStaleActive();
      releaseTerminal();
      getSpy2.mockRestore();
    }
  });

  test.each([
    "pendingList",
    "laterPoll",
    "settledList",
    "noFailure",
    "normal",
  ] as const)(
    "WP-184 P2-25 (%s): stale run detail backoff retry recovers cleanly even while a concurrent botList refresh hangs",
    async (mode) => {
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
        name: `Summary Retry Isolation Bot (${mode})`,
        avatar: "bot",
        purpose:
          "Verify per-run detail retries are decoupled from hanging botList polls",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const origList = mockApi.botList.bind(mockApi);
      const store = useBotsStore.getState;

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] P2-25 active run",
      );
      const id = run.id;
      await vi.advanceTimersByTimeAsync(0);

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });

      let detailCalls = 0;
      let listCalls = 0;
      vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
        const index = ++listCalls;
        if (index === 1) {
          const snapshot = await origList(include);
          await listGate;
          return snapshot;
        }
        if (mode !== "settledList" && mode !== "normal") {
          await secondGate;
        }
        return origList(include);
      });
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
        if (key !== id) return origGet(key);
        const index = ++detailCalls;
        const snapshot = await origGet(key);
        if (index === 1 && mode !== "noFailure") {
          throw new Error("temporary detail error");
        }
        return snapshot;
      });

      try {
        const pendingStop = store().stopAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(store().lastStopReport?.requestedCount).toBe(1);
        expect((await origGet(id)).status).toBe("cancelled");

        if (mode !== "normal" && mode !== "laterPoll") {
          await vi.advanceTimersByTimeAsync(3_100);
        }
        releaseList();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(120_000);

        // Snapshot BEFORE releasing the hanging botList #2: detail MUST already
        // have recovered via bounded per-run retry without waiting for botList #2.
        const stateBeforeRelease = store();
        expect(
          stateBeforeRelease.summaries.find((b) => b.id === bot.id)?.currentRun
            ?.status,
        ).toBe("cancelled");
        expect(stateBeforeRelease.runsById[id]?.status).toBe("cancelled");
        expect(stateBeforeRelease.runLoadingById[id]).toBe(false);
        expect(stateBeforeRelease.runErrorById[id] ?? null).toBeNull();
        expect(detailCalls).toBe(mode === "noFailure" ? 1 : 2);
        expect(listCalls).toBe(2);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
        expect(controller.getDebugState().hasPollTimer).toBe(false);
        expect(controller.getDebugState().pollPausedOnErrors).toBe(false);

        // Releasing the hanging botList #2 afterwards must trigger 0 extra fetches.
        releaseSecond();
        await vi.advanceTimersByTimeAsync(5_000);
        await pendingStop;
        expect(detailCalls).toBe(mode === "noFailure" ? 1 : 2);
        expect(store().runsById[id]?.status).toBe("cancelled");
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      } finally {
        releaseList();
        releaseSecond();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-184 P2-25 (guards during hung botList): hidden document pauses retries, persistent detail failures exhaust after maxDetailRetries with zero extra botList calls, and dispose leaks zero timers", async () => {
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
      name: "Hung Poll Guards Bot",
      avatar: "bot",
      purpose:
        "Verify hidden-tab pause, bounded exhaustion, zero extra botList calls, and dispose safety during hung botList",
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

    const origGet = mockApi.botRunGet.bind(mockApi);
    const origList = mockApi.botList.bind(mockApi);
    const store = useBotsStore.getState;

    // Part A: Hidden document pauses detail retries during a hung botList, and
    // returning visible re-arms and recovers even while that botList still hangs.
    const run1 = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] P2-25 hidden guard",
    );
    await vi.advanceTimersByTimeAsync(0);

    let releaseHungList1!: () => void;
    const hungListGate1 = new Promise<void>((resolve) => {
      releaseHungList1 = resolve;
    });
    let listCalls1 = 0;
    let detailCalls1 = 0;
    const listSpy1 = vi
      .spyOn(mockApi, "botList")
      .mockImplementation(async (include) => {
        const index = ++listCalls1;
        if (index === 2) {
          await hungListGate1;
        }
        return origList(include);
      });
    const getSpy1 = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== run1.id) return origGet(key);
        const index = ++detailCalls1;
        if (index === 1) {
          throw new Error("transient detail error before hide");
        }
        return origGet(key);
      });

    try {
      await store().stopAll();
      await vi.advanceTimersByTimeAsync(0);
      expect(detailCalls1).toBe(1);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // Advance 200ms so the 80ms coalesced botList #2 starts and hangs, while
      // the 1000ms detail retry has not fired yet.
      await vi.advanceTimersByTimeAsync(200);
      expect(listCalls1).toBe(2);
      expect(detailCalls1).toBe(1);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // Hide document -> clears retry timer and performs 0 retries over 30s.
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(detailCalls1).toBe(1);
      expect(listCalls1).toBe(2);

      // Become visible while botList #2 is STILL hanging (deduplicating resume
      // refreshSummaries): retry timer must re-arm and recover within 1s!
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(detailCalls1).toBe(2);
      expect(listCalls1).toBe(2);
      expect(store().runsById[run1.id]?.status).toBe("cancelled");
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      releaseHungList1();
      await vi.advanceTimersByTimeAsync(0);
      listSpy1.mockRestore();
      getSpy1.mockRestore();
    }

    // Part B: Persistent detail failure during a hung botList exhausts strictly
    // after maxDetailRetries (1 initial + 5 retries = 6 calls) with 0 extra
    // botList calls, and dispose() leaks 0 timers even when hung botList settles.
    const run2 = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] P2-25 exhaustion & dispose guard",
    );
    await vi.advanceTimersByTimeAsync(0);

    let releaseHungList2!: () => void;
    const hungListGate2 = new Promise<void>((resolve) => {
      releaseHungList2 = resolve;
    });
    let listCalls2 = 0;
    let detailCalls2 = 0;
    const listSpy2 = vi
      .spyOn(mockApi, "botList")
      .mockImplementation(async (include) => {
        const index = ++listCalls2;
        if (index === 2) {
          await hungListGate2;
        }
        return origList(include);
      });
    const getSpy2 = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== run2.id) return origGet(key);
        detailCalls2 += 1;
        throw new Error("persistent detail failure during hung list");
      });

    try {
      await store().stopAll();
      await vi.advanceTimersByTimeAsync(0);
      expect(detailCalls2).toBe(1);

      // Step through 1s -> 2s -> 4s -> 8s -> 16s while botList #2 hangs.
      const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
      for (let i = 0; i < expectedDelays.length; i += 1) {
        await vi.advanceTimersByTimeAsync(expectedDelays[i]);
        expect(detailCalls2).toBe(2 + i);
        expect(controller.getDebugState().detailRetryAttempts).toBe(i + 1);
        expect(listCalls2).toBe(2);
      }

      // Strictly exhausted: 6 total calls, no retry timer, no extra botList polls.
      expect(detailCalls2).toBe(6);
      expect(controller.getDebugState().detailRetryExhausted).toBe(true);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      expect(store().runDetailRetryExhaustedById[run2.id]).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(detailCalls2).toBe(6);
      expect(listCalls2).toBe(2);

      // Re-arm a retry timer while botList #2 is still hanging, then dispose().
      controller.resetDetailRetry();
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);
      controller.dispose();
      expect(controller.getDebugState().disposed).toBe(true);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasCoalesceTimer).toBe(false);

      // Late resolution of hung botList #2 after dispose must leak 0 timers/calls.
      releaseHungList2();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(detailCalls2).toBe(6);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      expect(controller.getDebugState().hasPollTimer).toBe(false);
      expect(controller.getDebugState().hasCoalesceTimer).toBe(false);
    } finally {
      releaseHungList2();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
      listSpy2.mockRestore();
      getSpy2.mockRestore();
    }
  });

  test("WP-184 P2-25 (handoff & non-regression): newly discovered poll fingerprint fetches immediately (0ms) even with prior runErrorById, while backing-off run stays excluded", async () => {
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
      name: "Handoff Bot A",
      avatar: "bot",
      purpose: "Verify backing-off run exclusion and new-fingerprint 0ms fetch",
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
      name: "Handoff Bot B",
      avatar: "bot",
      purpose: "Keep active polling running and discover a brand-new revision",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: botA.limits,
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

    const store = useBotsStore.getState;
    const origGet = mockApi.botRunGet.bind(mockApi);

    const runA = await store().startRun(
      botA.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] Handoff A",
    );
    const runB = await store().startRun(
      botB.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] Handoff B",
    );
    await vi.advanceTimersByTimeAsync(0);

    let failRunA = true;
    let runACalls = 0;
    let runBCalls = 0;
    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
      if (key === runA.id) {
        runACalls += 1;
        if (failRunA) {
          throw new Error("runA fp1 failure");
        }
      }
      if (key === runB.id) {
        runBCalls += 1;
      }
      return origGet(key);
    });

    try {
      // Advance runA to awaitingPlan (fp1) while failing: poll at +3000ms
      // immediately fetches runA (0ms delay), fails, and arms 1s retry.
      expect(mockApi.advanceAsyncTransitions(runA.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(runACalls).toBe(1);
      expect(store().runErrorById[runA.id]).toBeTruthy();
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);

      // At t=4000ms (+1s) retry #1 fails (next retry scheduled for t=6000ms).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runACalls).toBe(2);

      // Advance runB to awaitingPlan on backend right before the t=6000ms poll:
      // at t=6000ms, the controller's poll discovers runB's brand-new fingerprint
      // and MUST fetch runB immediately (0ms delay, NOT delayed by 1s backoff).
      expect(mockApi.advanceAsyncTransitions(runB.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      // At t=6000ms: runA retry #2 fired (calls=3, next retry at t=10000ms) and
      // the 3s poll discovered runB's awaitingPlan and synced it immediately (0ms)!
      expect(runACalls).toBe(3);
      expect(runBCalls).toBe(1);
      expect(store().runsById[runB.id]?.status).toBe("awaitingPlan");

      // Advance 3s to t=9000ms (still before runA's t=10000ms retry #3):
      // runA's fp1 is unchanged so the t=9000ms poll MUST exclude runA (still 3 calls).
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(runACalls).toBe(3);
      expect(store().runErrorById[runA.id]).toBeTruthy();

      // Advance 1s to t=10000ms: retry #3 fails -> next retry scheduled at t=18000ms.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runACalls).toBe(4);
      expect(store().runErrorById[runA.id]).toBeTruthy();

      // Now backend cancels runA to brand-new fp2 while runErrorById[runA] is
      // STILL non-null from fp1, and botRunGet recovers.
      failRunA = false;
      await mockApi.botRunCancel(runA.id);
      // Advance 2_000ms to t=12000ms (exact 3s poll tick, 6s before retry #4):
      // runA's new fingerprint fp2 MUST fetch immediately (0ms) despite leftover
      // runErrorById[runA] from fp1!
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runACalls).toBe(5);
      expect(store().runsById[runA.id]?.status).toBe("cancelled");
      expect(store().runErrorById[runA.id]).toBeNull();
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test.each(["hung", "late", "normal"] as const)(
    "WP-187 P3-01 (resume %s): late same-fingerprint botList honors active per-run backoff without firing duplicate botRunGet",
    async (mode) => {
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
        name: "Resume Backoff Dedup Bot",
        avatar: "bot",
        purpose:
          "Ensure late resume botList with same fingerprint never duplicates active backoff retries",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const origList = mockApi.botList.bind(mockApi);
      const store = useBotsStore.getState;

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] P3-01 resume dedup",
      );
      await vi.advanceTimersByTimeAsync(0);

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const times: number[] = [];
      let baseTime = Date.now();
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
        if (key !== run.id) return origGet(key);
        times.push(Date.now() - baseTime);
        throw new Error("temporary detail failure");
      });

      try {
        await store().stopAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(
          store().summaries.find((b) => b.id === bot.id)?.currentRun?.status,
        ).toBe("cancelled");
        expect(times).toHaveLength(1);

        times.length = 0;
        baseTime = Date.now();
        vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
          if (mode !== "normal") {
            await listGate;
          }
          return origList(include);
        });

        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(30_990);
        if (mode === "late") {
          releaseList();
        }
        await vi.advanceTimersByTimeAsync(60_000);

        expect(store().runDetailRetryExhaustedById[run.id]).toBe(true);
        expect(controller.getDebugState().detailRetryExhausted).toBe(true);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
        expect(times).toEqual(
          mode === "normal"
            ? [0, 1_000, 3_000, 7_000, 15_000, 31_000]
            : [1_000, 3_000, 7_000, 15_000, 31_000],
        );
        expect(
          times.slice(1).every((time, idx) => time - times[idx] >= 1_000),
        ).toBe(true);

        // Even if a previously hung botList settles after exhaustion with the
        // same fingerprint, zero extra botRunGet calls may fire.
        if (mode === "hung") {
          releaseList();
          await vi.advanceTimersByTimeAsync(10_000);
          expect(times).toEqual([1_000, 3_000, 7_000, 15_000, 31_000]);
        }
      } finally {
        releaseList();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test.each(["late", "normal"] as const)(
    "WP-187 P3-01 (triggerRefresh manual %s): delayed same-fingerprint botList dedups against active backoff while fast manual refresh fetches at 0ms",
    async (mode) => {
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
        name: "Manual Refresh Backoff Dedup Bot",
        avatar: "bot",
        purpose:
          "Ensure delayed manual triggerRefresh botList honors active backoff while fast refresh fetches immediately",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const origList = mockApi.botList.bind(mockApi);
      const store = useBotsStore.getState;

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] P3-01 manual dedup",
      );
      await vi.advanceTimersByTimeAsync(0);

      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const times: number[] = [];
      let baseTime = Date.now();
      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
        if (key !== run.id) return origGet(key);
        times.push(Date.now() - baseTime);
        throw new Error("temporary detail failure");
      });

      try {
        await store().stopAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(times).toHaveLength(1);

        times.length = 0;
        baseTime = Date.now();
        vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
          if (mode === "late") {
            await listGate;
          }
          return origList(include);
        });

        controller.triggerRefresh();
        await vi.advanceTimersByTimeAsync(30_990);
        if (mode === "late") {
          releaseList();
        }
        await vi.advanceTimersByTimeAsync(60_000);

        expect(store().runDetailRetryExhaustedById[run.id]).toBe(true);
        expect(controller.getDebugState().detailRetryExhausted).toBe(true);
        expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
        expect(times).toEqual(
          mode === "normal"
            ? [0, 1_000, 3_000, 7_000, 15_000, 31_000]
            : [1_000, 3_000, 7_000, 15_000, 31_000],
        );
        expect(
          times.slice(1).every((time, idx) => time - times[idx] >= 1_000),
        ).toBe(true);
      } finally {
        releaseList();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-187 P3-01 (new fingerprint on late resume & manual botList): fetches brand-new revision immediately at 0ms even when prior fingerprint was backing off or exhausted", async () => {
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
      name: "Late New Fingerprint Bot",
      avatar: "bot",
      purpose:
        "Verify new fingerprint delivered by late resume/manual botList fetches immediately without waiting for old backoff",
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

    const origGet = mockApi.botRunGet.bind(mockApi);
    const origList = mockApi.botList.bind(mockApi);
    const store = useBotsStore.getState;

    // Part A: Active backoff on awaitingPlan (fp1) -> late resume botList at
    // t=30_990ms delivers cancelled (fp2) -> MUST fetch fp2 immediately (0ms).
    const run1 = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] P3-01 late resume new fp",
    );
    await vi.advanceTimersByTimeAsync(0);

    let failRun1 = true;
    const run1Times: number[] = [];
    let baseTime1 = Date.now();
    const getSpy1 = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== run1.id) return origGet(key);
        run1Times.push(Date.now() - baseTime1);
        if (failRun1) {
          throw new Error("fp1 detail failure");
        }
        return origGet(key);
      });

    let releaseList1!: () => void;
    const listGate1 = new Promise<void>((resolve) => {
      releaseList1 = resolve;
    });
    let listSpy1: ReturnType<typeof vi.spyOn> | null = null;

    try {
      // Transition run1 to awaitingPlan (fp1) and let poll discover it + fail once.
      expect(mockApi.advanceAsyncTransitions(run1.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(
        store().summaries.find((b) => b.id === bot.id)?.currentRun?.status,
      ).toBe("awaitingPlan");
      expect(run1Times).toHaveLength(1);

      run1Times.length = 0;
      baseTime1 = Date.now();
      listSpy1 = vi
        .spyOn(mockApi, "botList")
        .mockImplementation(async (include) => {
          await listGate1;
          return origList(include);
        });

      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(30_990);
      expect(run1Times).toEqual([1_000, 3_000, 7_000, 15_000]);

      // Backend advances to cancelled (brand-new fp2) and detail endpoint recovers.
      failRun1 = false;
      await mockApi.botRunCancel(run1.id);
      releaseList1();
      await vi.advanceTimersByTimeAsync(0);

      // Must fetch fp2 immediately at t=30_990ms (0ms delay), not wait for 31_000ms.
      expect(run1Times).toEqual([1_000, 3_000, 7_000, 15_000, 30_990]);
      expect(store().runsById[run1.id]?.status).toBe("cancelled");
      expect(store().runDetailRetryExhaustedById[run1.id]).toBeFalsy();
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      releaseList1();
      await vi.advanceTimersByTimeAsync(0);
      listSpy1?.mockRestore();
      getSpy1.mockRestore();
    }

    // Part B: Exhausted backoff on awaitingPlan (fp1) -> late manual
    // triggerRefresh() botList at t=35_000ms delivers cancelled (fp2) ->
    // MUST clear exhaustion and fetch fp2 immediately (0ms).
    const run2 = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] P3-01 late manual new fp",
    );
    await vi.advanceTimersByTimeAsync(0);

    let failRun2 = true;
    const run2Times: number[] = [];
    let baseTime2 = Date.now();
    const getSpy2 = vi
      .spyOn(mockApi, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== run2.id) return origGet(key);
        run2Times.push(Date.now() - baseTime2);
        if (failRun2) {
          throw new Error("fp1 detail failure until exhausted");
        }
        return origGet(key);
      });

    let releaseList2!: () => void;
    const listGate2 = new Promise<void>((resolve) => {
      releaseList2 = resolve;
    });
    let listSpy2: ReturnType<typeof vi.spyOn> | null = null;

    try {
      expect(mockApi.advanceAsyncTransitions(run2.id)).toBe(1);
      await vi.advanceTimersByTimeAsync(BOT_ACTIVE_POLL_INTERVAL_MS);
      expect(
        store().summaries.find((b) => b.id === bot.id)?.currentRun?.status,
      ).toBe("awaitingPlan");
      expect(run2Times).toHaveLength(1);

      run2Times.length = 0;
      baseTime2 = Date.now();
      listSpy2 = vi
        .spyOn(mockApi, "botList")
        .mockImplementation(async (include) => {
          await listGate2;
          return origList(include);
        });

      controller.triggerRefresh();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(run2Times).toEqual([1_000, 3_000, 7_000, 15_000, 31_000]);
      expect(store().runDetailRetryExhaustedById[run2.id]).toBe(true);

      failRun2 = false;
      await mockApi.botRunCancel(run2.id);
      releaseList2();
      await vi.advanceTimersByTimeAsync(0);

      expect(run2Times).toEqual([1_000, 3_000, 7_000, 15_000, 31_000, 35_000]);
      expect(store().runsById[run2.id]?.status).toBe("cancelled");
      expect(store().runDetailRetryExhaustedById[run2.id]).toBeFalsy();
      expect(controller.getDebugState().detailRetryExhausted).toBe(false);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
    } finally {
      releaseList2();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
      listSpy2?.mockRestore();
      getSpy2.mockRestore();
    }
  });

  test.each([
    "pollHung",
    "pollLate",
    "oneError",
    "manual",
    "listOK",
    "noPrior",
  ] as const)(
    "WP-190 P2-31 (%s): stopAll invalidates pre-stop background detail dedup and converges via single post-stop botRunGet",
    async (mode) => {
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
        name: "WP-190 StopAll Fallback Bot",
        avatar: "bot",
        purpose: "Verify stopAll invalidates pre-stop detail dedup on fallback",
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

      const origGet = mockApi.botRunGet.bind(mockApi);
      const origList = mockApi.botList.bind(mockApi);
      const store = useBotsStore.getState;

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] wp190 before stop",
      );
      const id = run.id;
      await vi.advanceTimersByTimeAsync(0);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let before = 0;
      let after = 0;
      let lists = 0;
      let stopping = false;
      let captured = "";

      vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
        if (key !== id) return origGet(key);
        const isPreStop = !stopping;
        if (isPreStop) before += 1;
        else after += 1;
        const snapshot = await origGet(key);
        if (isPreStop) {
          captured = snapshot.status;
          await gate;
        }
        return snapshot;
      });

      vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
        if (stopping) {
          lists += 1;
          if (mode !== "listOK" && (mode !== "oneError" || lists === 1)) {
            throw new Error("post-stop list unavailable");
          }
        }
        return origList(include);
      });

      try {
        if (mode === "manual") {
          void store().loadRunDetail(id);
          await vi.advanceTimersByTimeAsync(0);
        } else if (mode !== "noPrior") {
          expect(mockApi.advanceAsyncTransitions(id)).toBe(1);
          await vi.advanceTimersByTimeAsync(3_100);
          expect(captured).toBe("awaitingPlan");
        }
        expect(before).toBe(mode === "noPrior" ? 0 : 1);

        stopping = true;
        const report = await store().stopAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(report.requestedCount).toBe(1);
        expect((await origGet(id)).status).toBe("cancelled");

        if (mode === "pollLate") {
          release();
        }
        await vi.advanceTimersByTimeAsync(mode === "oneError" ? 500 : 120_000);

        const state = store();
        expect(state.runsById[id]?.status).toBe("cancelled");
        expect(
          state.summaries.find((b) => b.id === bot.id)?.currentRun?.status,
        ).toBe("cancelled");
        expect(state.runLoadingById[id]).toBe(false);
        expect(state.runLoadingTargetFingerprintById[id]).toBeUndefined();
        expect(controller.getDebugState().pollPausedOnErrors).toBe(false);
        expect(after).toBe(1);

        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(store().runsById[id]?.status).toBe("cancelled");
      } finally {
        release();
        controller.dispose();
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  test("WP-190 P2-31 (late pre-stop before post-stop settles): never flashes awaitingPlan or cancels post-stop recovery while botList fails", async () => {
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
      name: "WP-190 Early Late-Response Bot",
      avatar: "bot",
      purpose:
        "Ensure pre-stop awaitingPlan landing before post-stop detail never flashes or cancels recovery",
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

    const origGet = mockApi.botRunGet.bind(mockApi);
    const origList = mockApi.botList.bind(mockApi);
    const store = useBotsStore.getState;

    const run = await store().startRun(
      bot.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] wp190 late-before-post-stop",
    );
    const id = run.id;
    await vi.advanceTimersByTimeAsync(0);

    let releasePreStop!: () => void;
    const preStopGate = new Promise<void>((resolve) => {
      releasePreStop = resolve;
    });
    let releasePostStop!: () => void;
    const postStopGate = new Promise<void>((resolve) => {
      releasePostStop = resolve;
    });
    let stopping = false;
    let postStopCalls = 0;
    const observedStatuses: string[] = [];

    const unsub = useBotsStore.subscribe((state) => {
      const status = state.runsById[id]?.status;
      if (status && observedStatuses.at(-1) !== status) {
        observedStatuses.push(status);
      }
    });

    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
      if (key !== id) return origGet(key);
      const isPreStop = !stopping;
      const snapshot = await origGet(key);
      if (isPreStop) {
        await preStopGate;
      } else {
        postStopCalls += 1;
        await postStopGate;
      }
      return snapshot;
    });

    vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
      if (stopping) {
        throw new Error("post-stop list unavailable");
      }
      return origList(include);
    });

    try {
      expect(mockApi.advanceAsyncTransitions(id)).toBe(1);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(
        store().summaries.find((b) => b.id === bot.id)?.currentRun?.status,
      ).toBe("awaitingPlan");
      expect(store().runsById[id]?.status).toBe("planning");

      stopping = true;
      const report = await store().stopAll();
      await vi.advanceTimersByTimeAsync(0);
      expect(report.items[0]?.status).toBe("cancelled");
      expect(postStopCalls).toBe(1);
      expect(store().runLoadingById[id]).toBe(true);

      // Deliver stale pre-stop awaitingPlan BEFORE post-stop botRunGet finishes.
      releasePreStop();
      await vi.advanceTimersByTimeAsync(0);

      expect(store().runsById[id]?.status).toBe("planning");
      expect(observedStatuses).not.toContain("awaitingPlan");
      expect(store().runLoadingById[id]).toBe(true);

      // Now finish the post-stop botRunGet; must converge cleanly to cancelled with 1 call.
      releasePostStop();
      await vi.advanceTimersByTimeAsync(0);

      expect(postStopCalls).toBe(1);
      expect(store().runsById[id]?.status).toBe("cancelled");
      expect(
        store().summaries.find((b) => b.id === bot.id)?.currentRun?.status,
      ).toBe("cancelled");
      expect(store().runLoadingById[id]).toBe(false);
      expect(observedStatuses).not.toContain("awaitingPlan");
    } finally {
      unsub();
      releasePreStop();
      releasePostStop();
      controller.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  test("WP-190 P2-31 (post-stop request reuse & unrelated run isolation): reuses valid post-stop detail request without duplicate botRunGet and leaves unaffected runs untouched", async () => {
    const mockApi = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const botAffected = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "WP-190 Affected Bot",
      avatar: "bot",
      purpose: "Verify post-stop background/manual detail reuse",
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
    const botUnrelated = await mockApi.botSave({
      id: null,
      expectedRevision: null,
      name: "WP-190 Unrelated Bot",
      avatar: "bot",
      purpose: "Verify stopAll never invalidates unrelated non-affected run",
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
    const store = useBotsStore.getState;

    // Seed an unrelated non-active run (cancelled beforehand) and an active run to stop.
    const unrelatedRun = await store().startRun(
      botUnrelated.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] unrelated run",
    );
    await store().cancelRun(unrelatedRun.id);
    const affectedRun = await store().startRun(
      botAffected.id,
      "plan",
      "[mock:async-plan] [mock:silent-async] affected run",
    );

    const origGet = mockApi.botRunGet.bind(mockApi);
    const origList = mockApi.botList.bind(mockApi);

    let releaseUnrelated!: () => void;
    const unrelatedGate = new Promise<void>((resolve) => {
      releaseUnrelated = resolve;
    });
    let releasePostStopList!: () => void;
    const postStopListGate = new Promise<void>((resolve) => {
      releasePostStopList = resolve;
    });
    let releasePostStopDetail!: () => void;
    const postStopDetailGate = new Promise<void>((resolve) => {
      releasePostStopDetail = resolve;
    });

    let unrelatedGetCalls = 0;
    let affectedPostStopGetCalls = 0;
    let stopping = false;

    vi.spyOn(mockApi, "botRunGet").mockImplementation(async (key) => {
      if (key === unrelatedRun.id) {
        unrelatedGetCalls += 1;
        const snapshot = await origGet(key);
        await unrelatedGate;
        return snapshot;
      }
      if (key === affectedRun.id && stopping) {
        affectedPostStopGetCalls += 1;
        const snapshot = await origGet(key);
        await postStopDetailGate;
        return snapshot;
      }
      return origGet(key);
    });

    vi.spyOn(mockApi, "botList").mockImplementation(async (include) => {
      if (stopping) {
        await postStopListGate;
        throw new Error("delayed post-stop list failure");
      }
      return origList(include);
    });

    try {
      // Start an in-flight background detail fetch for the unrelated run BEFORE stopAll().
      const unrelatedFirst = store().loadRunDetail(unrelatedRun.id, {
        background: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(unrelatedGetCalls).toBe(1);
      expect(store().runLoadingById[unrelatedRun.id]).toBe(true);

      stopping = true;
      const report = await store().stopAll();
      expect(report.items.map((i) => i.runId)).toEqual([affectedRun.id]);

      // Unrelated run's in-flight background request must stay intact & still deduplicate.
      expect(store().runLoadingById[unrelatedRun.id]).toBe(true);
      const unrelatedSecond = store().loadRunDetail(unrelatedRun.id, {
        background: true,
      });
      expect(unrelatedSecond).toBe(unrelatedFirst);
      expect(unrelatedGetCalls).toBe(1);

      // Start a valid POST-stop background request while stopAll()'s botList is still pending.
      const postStopFirst = store().loadRunDetail(affectedRun.id, {
        background: true,
      });
      const postStopSecond = store().loadRunDetail(affectedRun.id, {
        background: true,
      });
      // Concurrent post-stop same-fingerprint background requests MUST still deduplicate.
      expect(postStopSecond).toBe(postStopFirst);
      expect(affectedPostStopGetCalls).toBe(1);

      // When stopAll()'s botList now fails, recoverUncoveredAffectedRuns(false) sees
      // currentSeq > reqSeqAtStop and MUST reuse the post-stop request (0 extra fetches).
      releasePostStopList();
      await vi.advanceTimersByTimeAsync(0);
      expect(affectedPostStopGetCalls).toBe(1);

      // Finish both in-flight detail requests cleanly.
      releasePostStopDetail();
      releaseUnrelated();
      await Promise.all([postStopFirst, unrelatedFirst]);
      await vi.advanceTimersByTimeAsync(0);

      expect(affectedPostStopGetCalls).toBe(1);
      expect(unrelatedGetCalls).toBe(1);
      expect(store().runsById[affectedRun.id]?.status).toBe("cancelled");
      expect(store().runLoadingById[affectedRun.id]).toBe(false);
      expect(store().runLoadingById[unrelatedRun.id]).toBe(false);
    } finally {
      releaseUnrelated();
      releasePostStopList();
      releasePostStopDetail();
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});
